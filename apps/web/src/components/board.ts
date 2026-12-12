import type {
  Board,
  BoardTable,
  BoardTableType,
  OpenCounterSale,
  Reservation,
  RunningPackage,
  RunningSession,
} from "@qulo/api";
import { billEstimateAt, estimateAt, StoppedSession } from "@qulo/api";
import type { Package, PackagePhase, TableTimeLineView } from "@qulo/domain";
import {
  BillId,
  CounterSaleLabel,
  counterSaleLabelMaxLength,
  PackageId,
  packagePhaseAt,
  ReservationNote,
  reservationNoteMaxLength,
  SessionId,
  TableId,
  VenueId,
} from "@qulo/domain";
import { Clock, DateTime, Effect, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import type { LiveBoardState } from "../api/board.ts";
import {
  LiveBoard,
  MoveSession,
  StartSession,
  StopSession,
} from "../api/board.ts";
import { CancelCounterSale, StartCounterSale } from "../api/counter-sales.ts";
import { ClearReservation, ReserveTable } from "../api/reservations.ts";
import { BillOf, BillPanel, minutesText, timeIn } from "./bill.ts";
import type { OrdersOf } from "./orders.ts";
import { OrdersPanel } from "./orders.ts";
import { rupiahText } from "./rate-windows.ts";
import { SessionTimesPanel } from "./session-times.ts";

/** A refusal in plain words, next to the Table or Session it is about. */
const Problem = Schema.Struct({ about: Schema.String, text: Schema.String });

const failedText =
  "That didn’t go through. Check your internet connection and try again.";

export const BoardMessage = UiSchema.TaggedEnum({
  /** The Board arrived, with the server's clock when it was read. */
  BoardArrived: { serverNow: Schema.Finite },
  /** How far the server's clock is ahead of this tablet's. */
  MeasuredOffset: { offset: Schema.Finite },
  Ticked: { now: Schema.Finite },
  /** Opens the choice between an Open session and the Table type's Packages. */
  PressedChoose: { tableId: Schema.String },
  PressedCancelChoose: {},
  /**
   * Starts an Open session, or a Package session with `packageId`, and says
   * whether the Table was Reserved, since starting clears the flag.
   */
  PressedStart: {
    tableId: Schema.String,
    tableName: Schema.String,
    packageId: Schema.NullOr(Schema.String),
    packageName: Schema.NullOr(Schema.String),
    reserved: Schema.Boolean,
  },
  Started: {
    tableName: Schema.String,
    packageName: Schema.NullOr(Schema.String),
    reserved: Schema.Boolean,
  },
  NotStarted: { tableId: Schema.String, text: Schema.String },
  /** Opens the picker of Free Tables the Session may move to. */
  PressedMove: { sessionId: Schema.String },
  PressedCancelMove: {},
  PressedMoveTo: {
    sessionId: Schema.String,
    fromName: Schema.String,
    tableId: Schema.String,
    tableName: Schema.String,
    /** Whether the Table was Reserved, so the notice says it was cleared. */
    reserved: Schema.Boolean,
  },
  Moved: {
    fromName: Schema.String,
    tableName: Schema.String,
    reserved: Schema.Boolean,
  },
  NotMoved: { sessionId: Schema.String, text: Schema.String },
  PressedStop: { sessionId: Schema.String },
  PressedKeepPlaying: {},
  ConfirmedStop: { sessionId: Schema.String },
  Stopped: { stopped: StoppedSession },
  NotStopped: { sessionId: Schema.String, text: Schema.String },
  PressedDismiss: {},
  /** Opens the note form on a Table, with its note so far. */
  PressedReserve: { tableId: Schema.String, note: Schema.String },
  ChangedNote: { value: Schema.String },
  PressedCancelReserve: {},
  SubmittedReserve: { tableId: Schema.String, tableName: Schema.String },
  Reserved: { tableName: Schema.String },
  PressedClearReservation: {
    tableId: Schema.String,
    tableName: Schema.String,
  },
  ClearedReservation: { tableName: Schema.String },
  ReservationRefused: { tableId: Schema.String, text: Schema.String },
  /** Opens a Session's times: the form to fix them, and their history. */
  PressedTimes: { sessionId: Schema.String },
  PressedCloseTimes: {},
  /** Opens the Orders on a Bill: a Session's, or a Counter sale's. */
  PressedOrders: { id: Schema.String },
  PressedCloseOrders: {},
  /** Opens the Bill of a Session or a Counter sale. */
  PressedBill: { id: Schema.String, bill: BillOf, title: Schema.String },
  PressedCloseBill: {},
  /** Opens the Bill of the Session that just stopped, under its row. */
  PressedStoppedBill: { sessionId: Schema.String, title: Schema.String },
  /** Opens the form to start a Counter sale, with an optional label. */
  PressedNewSale: {},
  ChangedSaleLabel: { value: Schema.String },
  PressedCancelNewSale: {},
  SubmittedNewSale: {},
  SaleStarted: { billId: Schema.String, name: Schema.String },
  SaleNotStarted: { text: Schema.String },
  /** Asks to cancel a Counter sale that owes nothing. */
  PressedCancelSale: { billId: Schema.String },
  PressedKeepSale: {},
  ConfirmedCancelSale: { billId: Schema.String, name: Schema.String },
  SaleCancelled: { name: Schema.String },
  SaleNotCancelled: { billId: Schema.String, text: Schema.String },
});

const Message = BoardMessage;

/** Reads this tablet's clock, to count running time from the server's. */
const MeasureOffset = Command.make(
  "web/board/MeasureOffset",
  { args: { serverNow: Schema.Finite } },
  ({ serverNow }) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((local) =>
        Message.MeasuredOffset({ offset: serverNow - local })
      )
    )
);

const two = (value: number) => String(value).padStart(2, "0");

/** Running time as a clock: `0:07:05`, `1:17:00`. */
const clockText = (millis: number) => {
  const seconds = Math.max(0, Math.floor(millis / 1000));

  return `${Math.floor(seconds / 3600)}:${two(
    Math.floor(seconds / 60) % 60
  )}:${two(seconds % 60)}`;
};

/** The plain words for a refused start, by the error's tag. */
const startProblem = (
  failure: { readonly _tag: string; readonly tableTypeName?: string },
  tableName: string
) => {
  switch (failure._tag) {
    case "TableAlreadyPlaying": {
      return `Someone already started Table ${tableName}.`;
    }

    case "NoRateRules": {
      return `${failure.tableTypeName ?? "This Table type"} has no rates yet, so a Session can’t be priced. Set them on the Rates page first.`;
    }

    case "TableNotFound": {
      return `Table ${tableName} was archived. The Board now leaves it out.`;
    }

    case "PackageNotFound": {
      return "That Package was archived. The Board now shows the Packages you can pick.";
    }

    case "PackageNotForTableType": {
      return `That Package isn’t for ${failure.tableTypeName ?? "this Table type"}. Pick one of its own Packages.`;
    }

    case "NotAllowed": {
      return "Your Role can’t start Sessions. Ask your Venue’s Owner.";
    }

    default: {
      return failedText;
    }
  }
};

/** The plain words for a refused move, by the error's tag. */
const moveProblem = (
  failure: { readonly _tag: string; readonly tableTypeName?: string },
  tableName: string
) => {
  switch (failure._tag) {
    case "TableAlreadyPlaying": {
      return `Someone started a Session on Table ${tableName} first. Pick another Table.`;
    }

    case "TableNotFound": {
      return `Table ${tableName} was archived. Pick another Table.`;
    }

    case "AlreadyOnTable": {
      return `This Session already plays on Table ${tableName}.`;
    }

    case "NoRateRules": {
      return `${failure.tableTypeName ?? "That Table type"} has no rates yet, so a Session can’t move there. Set them on the Rates page first.`;
    }

    case "PackageStaysOnTableType": {
      return `Your Venue keeps a Package session on its Table type, so it can move only to another ${failure.tableTypeName ?? "Table of the same type"} Table.`;
    }

    case "SessionNotRunning": {
      return "Someone already stopped this Session. The Board now shows it.";
    }

    case "SessionNotFound": {
      return "This Session no longer exists. The Board now shows the Tables as they are.";
    }

    case "NotAllowed": {
      return "Your Role can’t move Sessions. Ask your Venue’s Owner.";
    }

    default: {
      return failedText;
    }
  }
};

/** The plain words for a refused stop, by the error's tag. */
const stopProblem = (failure: { readonly _tag: string }) => {
  switch (failure._tag) {
    case "SessionNotRunning": {
      return "Someone already stopped this Session.";
    }

    case "SessionNotFound": {
      return "This Session no longer exists. The Board now shows the Tables as they are.";
    }

    case "NotAllowed": {
      return "Your Role can’t stop Sessions. Ask your Venue’s Owner.";
    }

    default: {
      return failedText;
    }
  }
};

/** The plain words for a refused reserve or clear, by the error's tag. */
const reservationProblem = (
  failure: { readonly _tag: string },
  tableName: string
) => {
  switch (failure._tag) {
    case "TableNotFound": {
      return `Table ${tableName} was archived. The Board now leaves it out.`;
    }

    case "NotAllowed": {
      return "Your Role can’t reserve Tables. Ask your Venue’s Owner.";
    }

    default: {
      return failedText;
    }
  }
};

/** The plain words for a refused Counter sale, by the error's tag. */
const saleProblem = (failure: { readonly _tag: string }) => {
  switch (failure._tag) {
    case "CounterSaleNotFound": {
      return "Someone already cancelled this Counter sale.";
    }

    case "CounterSaleHasOrders": {
      return "This Counter sale still has Orders. Void them first, or take payment.";
    }

    case "NotAllowed": {
      return "Your Role can’t sell at the counter. Ask your Venue’s Owner.";
    }

    case "InvalidRequest": {
      return `Keep the label to ${counterSaleLabelMaxLength} characters.`;
    }

    default: {
      return failedText;
    }
  }
};

/** A Counter sale's label as typed, trimmed: none when it is blank. */
const saleLabelOf = (draft: string) => {
  const label = draft.trim();

  return label === ""
    ? Option.none()
    : Option.some(CounterSaleLabel.make(label));
};

/** What a Counter sale is called on the Board: its label, or a plain name. */
const saleName = (label: Option.Option<string>) =>
  Option.getOrElse(label, () => "Counter sale");

/** The note a person typed, trimmed: none when it is blank. */
const noteOf = (draft: string) => {
  const note = draft.trim();

  return note === "" ? Option.none() : Option.some(ReservationNote.make(note));
};

/** The id of a Table's note field. */
const noteFormId = (table: BoardTable) => `reserve-note-${table.id}`;

/** The note form's button: what it does, or that it is saving. */
const reserveButtonText = (saving: boolean, reserved: boolean) => {
  if (saving) {
    return "Saving…";
  }

  return reserved ? "Save note" : "Reserve";
};

/**
 * The notice after a start: the Table, its Package for a Package session, and
 * that starting cleared the Table's reservation when it was Reserved.
 */
const startedNotice = (
  tableName: string,
  packageName: string | null,
  reserved: boolean
) => {
  const started =
    packageName === null
      ? `Started Table ${tableName}`
      : `Started Table ${tableName} with ${packageName}`;

  return reserved ? `${started} and cleared its reservation.` : `${started}.`;
};

/** Whether any Table on the Board is playing, so the clock needs to tick. */
const anyPlaying = (live: AsyncResult.AsyncResult<LiveBoardState, unknown>) =>
  Option.exists(AsyncResult.value(live), ({ board }) =>
    board.tables.some((table) => table.status !== "free")
  );

/**
 * The Free Tables a running Session may move to, by Table type in the
 * Board's order: every other Free Table whose Table type has Rate rules. A
 * Package session stays on its Table type when the Venue says "same Table
 * type only".
 */
const moveTargetsOf = (
  read: Board,
  from: BoardTable,
  session: RunningSession
) =>
  read.tableTypes.flatMap((tableType) => {
    const allowed =
      tableType.hasRateRules &&
      (session.kind === "open" ||
        read.pricing.packageOnMove !== "same-type-only" ||
        tableType.id === from.tableTypeId);

    const tables = allowed
      ? read.tables.filter(
          (table) =>
            table.tableTypeId === tableType.id &&
            table.id !== from.id &&
            Option.isNone(table.session)
        )
      : [];

    return tables.length === 0 ? [] : [{ tableType, tables }];
  });

/** The Table type's active Packages, which a Session there can start with. */
const packagesOf = (read: Board, tableType: BoardTableType) =>
  read.packages.filter((found) => found.terms.tableTypeId === tableType.id);

/**
 * A Package's phase at the tablet's reading of the server clock, so every
 * tablet warns and shows Time's up at the same moment, between Board reads.
 */
const phaseAt = (running: RunningPackage, now: number): PackagePhase =>
  packagePhaseAt(running, DateTime.makeUnsafe(now));

/** How a Table card is marked, which colors it: by its Package's phase. */
const statusOfPhase = {
  counting: { status: "playing", label: "Playing" },
  warning: { status: "warning", label: "Ending soon" },
  "times-up": { status: "times-up", label: "Time’s up" },
} as const satisfies Record<
  PackagePhase,
  { readonly status: string; readonly label: string }
>;

/**
 * The Board: every active Table in the Venue's order, grouped by Table type,
 * with its Table status. A Playing Table counts its running time, from the
 * server's clock, and shows its table time so far, which the tablet prices
 * with the same pricing engine as the server, from the pushed Board. A
 * Package session counts down its Package, then shows Time's up. A Member
 * who may starts an Open or a Package session on a Free Table and stops a
 * running one, and sees its table time priced. Stopped Sessions wait in
 * "Awaiting payment" until checkout comes. A Member who may add Orders
 * starts a Counter sale there, a Bill for food and drinks with no Table, and
 * cancels it while nothing on it is billed. A Member who may marks any Table
 * as Reserved, with a short note, and clears it. Starting a Session on a
 * Reserved Table clears it.
 *
 * The Board is live (`LiveBoard`): every tablet gets every change within a
 * second. While the connection is down it says so, keeps the last Board and
 * reconnects.
 */
export const BoardViewNoDeps = Html.component({
  name: "BoardView",
  props: Schema.Struct({
    venueId: Schema.String,
    canStart: Schema.Boolean,
    canMove: Schema.Boolean,
    canStop: Schema.Boolean,
    canReserve: Schema.Boolean,
    canOverrideTimes: Schema.Boolean,
    canAddOrders: Schema.Boolean,
    canVoidOrders: Schema.Boolean,
    canApplyDiscounts: Schema.Boolean,
    canOverrideOrders: Schema.Boolean,
    canOverrideLines: Schema.Boolean,
    /** What the Member's Role may do at checkout, from `checkoutAllowed`. */
    canPay: Schema.Boolean,
    canKeepBalances: Schema.Boolean,
    canWriteOff: Schema.Boolean,
    /** Whether the Member may correct a Bill once it is paid: `correct-bills`. */
    canCorrect: Schema.Boolean,
    canSetMenuAvailability: Schema.Boolean,
    canManageRates: Schema.Boolean,
    canManageTables: Schema.Boolean,
  }),
  model: Schema.Struct({
    now: Schema.NullOr(Schema.Finite),
    offset: Schema.Finite,
    choosing: Schema.NullOr(Schema.String),
    starting: Schema.NullOr(Schema.String),
    /** The Session whose move picker is open. */
    moving: Schema.NullOr(Schema.String),
    /** The Table a move is on its way to. */
    movingTo: Schema.NullOr(Schema.String),
    confirmingStop: Schema.NullOr(Schema.String),
    stopping: Schema.Boolean,
    stopped: Schema.NullOr(StoppedSession),
    problem: Schema.NullOr(Problem),
    notice: Schema.NullOr(Schema.String),
    /** The Table whose note form is open. */
    reservingFor: Schema.NullOr(Schema.String),
    noteDraft: Schema.String,
    /** The Table being reserved or cleared, until the server answers. */
    savingReservation: Schema.NullOr(Schema.String),
    /** The Session whose times are open. */
    timesOf: Schema.NullOr(Schema.String),
    /** The Session or Counter sale whose Orders are open. */
    ordersOf: Schema.NullOr(Schema.String),
    /** The Session or Counter sale whose Bill is open. */
    billOf: Schema.NullOr(Schema.String),
    /**
     * The open Bill and its panel's title. When the Bill is paid, its Session
     * or Counter sale leaves the Board, and the Bill stays open on its own.
     */
    billFor: Schema.NullOr(
      Schema.Struct({ bill: BillOf, title: Schema.String })
    ),
    /** Whether the form to start a Counter sale is open. */
    newSale: Schema.Boolean,
    saleLabel: Schema.String,
    startingSale: Schema.Boolean,
    /** The Counter sale asked to cancel, and whether it is on its way. */
    confirmingCancel: Schema.NullOr(Schema.String),
    cancellingSale: Schema.Boolean,
  }),
  message: BoardMessage,
  queries: {
    board: {
      query: LiveBoard,
      args: ($) => ({ venueId: VenueId.make($.props.venueId) }),
      onChange: (result) =>
        Option.getOrUndefined(
          Option.map(AsyncResult.value(result), ({ board }) =>
            Message.BoardArrived({
              serverNow: DateTime.toEpochMillis(board.now),
            })
          )
        ),
    },
  },
}).make({
  init: () => ({
    now: null,
    offset: 0,
    choosing: null,
    starting: null,
    moving: null,
    movingTo: null,
    confirmingStop: null,
    stopping: false,
    stopped: null,
    problem: null,
    notice: null,
    reservingFor: null,
    noteDraft: "",
    savingReservation: null,
    timesOf: null,
    ordersOf: null,
    billOf: null,
    billFor: null,
    newSale: false,
    saleLabel: "",
    startingSale: false,
    confirmingCancel: null,
    cancellingSale: false,
  }),
  update: {
    BoardArrived: ($, { serverNow }) =>
      $.run(MeasureOffset.make({ serverNow })),
    MeasuredOffset: ($, { offset }) => $.evolve({ offset }),
    Ticked: ($, { now }) => $.evolve({ now }),
    PressedChoose: ($, { tableId }) =>
      $.evolve({
        choosing: tableId,
        reservingFor: null,
        moving: null,
        problem: null,
        notice: null,
        confirmingStop: null,
      }),
    PressedCancelChoose: ($) => $.evolve({ choosing: null }),
    PressedStart: (
      $,
      { tableId, tableName, packageId, packageName, reserved }
    ) =>
      $.model.starting === null
        ? $.evolve({
            choosing: null,
            starting: tableId,
            problem: null,
            notice: null,
            confirmingStop: null,
          }).run(
            StartSession.make({
              params: { venueId: VenueId.make($.props.venueId) },
              payload: {
                tableId: TableId.make(tableId),
                packageId: Option.map(Option.fromNullOr(packageId), (id) =>
                  PackageId.make(id)
                ),
              },
            }).pipe(
              Command.match({
                onSuccess: () =>
                  Message.Started({ tableName, packageName, reserved }),
                onFailure: (failure) =>
                  Message.NotStarted({
                    tableId,
                    text: startProblem(failure, tableName),
                  }),
              })
            )
          )
        : $.model,
    Started: ($, { tableName, packageName, reserved }) =>
      $.evolve({
        starting: null,
        notice: startedNotice(tableName, packageName, reserved),
      }),
    NotStarted: ($, { tableId, text }) =>
      $.evolve({ starting: null, problem: { about: tableId, text } }),
    PressedMove: ($, { sessionId }) =>
      $.evolve({
        moving: sessionId,
        choosing: null,
        reservingFor: null,
        confirmingStop: null,
        problem: null,
        notice: null,
      }),
    PressedCancelMove: ($) =>
      $.model.movingTo === null ? $.evolve({ moving: null }) : $.model,
    PressedMoveTo: ($, { sessionId, fromName, tableId, tableName, reserved }) =>
      $.model.movingTo === null
        ? $.evolve({ movingTo: tableId, problem: null }).run(
            MoveSession.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                sessionId: SessionId.make(sessionId),
              },
              payload: { tableId: TableId.make(tableId) },
            }).pipe(
              Command.match({
                onSuccess: () =>
                  Message.Moved({ fromName, tableName, reserved }),
                onFailure: (failure) =>
                  Message.NotMoved({
                    sessionId,
                    text: moveProblem(failure, tableName),
                  }),
              })
            )
          )
        : $.model,
    Moved: ($, { fromName, tableName, reserved }) =>
      $.evolve({
        moving: null,
        movingTo: null,
        notice: reserved
          ? `Moved Table ${fromName} to Table ${tableName} and cleared its reservation.`
          : `Moved Table ${fromName} to Table ${tableName}.`,
      }),
    // The picker stays open on the live Board, so another Table can be picked.
    NotMoved: ($, { sessionId, text }) =>
      $.evolve({ movingTo: null, problem: { about: sessionId, text } }),
    PressedStop: ($, { sessionId }) =>
      $.evolve({
        confirmingStop: sessionId,
        moving: null,
        choosing: null,
        problem: null,
        notice: null,
      }),
    PressedKeepPlaying: ($) => $.evolve({ confirmingStop: null }),
    ConfirmedStop: ($, { sessionId }) =>
      $.model.stopping
        ? $.model
        : $.evolve({ stopping: true, problem: null }).run(
            StopSession.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                sessionId: SessionId.make(sessionId),
              },
            }).pipe(
              Command.match({
                onSuccess: (stopped) => Message.Stopped({ stopped }),
                onFailure: (failure) =>
                  Message.NotStopped({
                    sessionId,
                    text: stopProblem(failure),
                  }),
              })
            )
          ),
    Stopped: ($, { stopped }) =>
      $.evolve({ stopping: false, confirmingStop: null, stopped }),
    NotStopped: ($, { sessionId, text }) =>
      $.evolve({
        stopping: false,
        confirmingStop: null,
        problem: { about: sessionId, text },
      }),
    PressedDismiss: ($) => $.evolve({ stopped: null }),
    PressedReserve: ($, { tableId, note }) =>
      $.evolve({
        reservingFor: tableId,
        choosing: null,
        noteDraft: note,
        problem: null,
        notice: null,
        confirmingStop: null,
      }),
    ChangedNote: ($, { value }) => $.evolve({ noteDraft: value }),
    PressedCancelReserve: ($) => $.evolve({ reservingFor: null }),
    SubmittedReserve: ($, { tableId, tableName }) =>
      $.model.savingReservation === null
        ? $.evolve({ savingReservation: tableId, problem: null }).run(
            ReserveTable.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                tableId: TableId.make(tableId),
              },
              payload: { note: noteOf($.model.noteDraft) },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Reserved({ tableName }),
                onFailure: (failure) =>
                  Message.ReservationRefused({
                    tableId,
                    text: reservationProblem(failure, tableName),
                  }),
              })
            )
          )
        : $.model,
    Reserved: ($, { tableName }) =>
      $.evolve({
        savingReservation: null,
        reservingFor: null,
        notice: `Reserved Table ${tableName}.`,
      }),
    PressedClearReservation: ($, { tableId, tableName }) =>
      $.model.savingReservation === null
        ? $.evolve({
            savingReservation: tableId,
            reservingFor: null,
            problem: null,
            notice: null,
          }).run(
            ClearReservation.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                tableId: TableId.make(tableId),
              },
            }).pipe(
              Command.match({
                onSuccess: () => Message.ClearedReservation({ tableName }),
                onFailure: (failure) =>
                  Message.ReservationRefused({
                    tableId,
                    text: reservationProblem(failure, tableName),
                  }),
              })
            )
          )
        : $.model,
    ClearedReservation: ($, { tableName }) =>
      $.evolve({
        savingReservation: null,
        notice: `Cleared the reservation on Table ${tableName}.`,
      }),
    ReservationRefused: ($, { tableId, text }) =>
      $.evolve({
        savingReservation: null,
        problem: { about: tableId, text },
      }),
    PressedTimes: ($, { sessionId }) =>
      $.evolve({
        timesOf: sessionId,
        ordersOf: null,
        billOf: null,
        moving: null,
        choosing: null,
        reservingFor: null,
        confirmingStop: null,
        problem: null,
        notice: null,
      }),
    PressedCloseTimes: ($) => $.evolve({ timesOf: null }),
    PressedOrders: ($, { id }) =>
      $.evolve({
        ordersOf: id,
        billOf: null,
        confirmingCancel: null,
        timesOf: null,
        moving: null,
        choosing: null,
        reservingFor: null,
        confirmingStop: null,
        problem: null,
        notice: null,
      }),
    PressedCloseOrders: ($) => $.evolve({ ordersOf: null }),
    PressedBill: ($, { id, bill, title }) =>
      $.evolve({
        billOf: id,
        billFor: { bill, title },
        ordersOf: null,
        confirmingCancel: null,
        timesOf: null,
        moving: null,
        choosing: null,
        reservingFor: null,
        confirmingStop: null,
        problem: null,
        notice: null,
      }),
    PressedCloseBill: ($) => $.evolve({ billOf: null }),
    PressedStoppedBill: ($, { sessionId, title }) =>
      $.evolve({
        stopped: null,
        billOf: sessionId,
        billFor: { bill: { _tag: "Session", sessionId }, title },
        ordersOf: null,
        timesOf: null,
      }),
    PressedNewSale: ($) =>
      $.evolve({
        newSale: true,
        saleLabel: "",
        problem: null,
        notice: null,
      }),
    ChangedSaleLabel: ($, { value }) => $.evolve({ saleLabel: value }),
    PressedCancelNewSale: ($) => $.evolve({ newSale: false, problem: null }),
    SubmittedNewSale: ($) => {
      if ($.model.startingSale) {
        return $.model;
      }

      const label = saleLabelOf($.model.saleLabel);

      return $.evolve({ startingSale: true, problem: null }).run(
        StartCounterSale.make({
          params: { venueId: VenueId.make($.props.venueId) },
          payload: { label },
        }).pipe(
          Command.match({
            onSuccess: (started) =>
              Message.SaleStarted({
                billId: started.billId,
                name: saleName(started.label),
              }),
            onFailure: (failure) =>
              Message.SaleNotStarted({ text: saleProblem(failure) }),
          })
        )
      );
    },
    // The new Counter sale's Orders open at once, to add the first.
    SaleStarted: ($, { billId, name }) =>
      $.evolve({
        startingSale: false,
        newSale: false,
        saleLabel: "",
        ordersOf: billId,
        billOf: null,
        timesOf: null,
        notice: `Started ${name}. Add its Orders below.`,
      }),
    SaleNotStarted: ($, { text }) =>
      $.evolve({
        startingSale: false,
        problem: { about: "new-sale", text },
      }),
    PressedCancelSale: ($, { billId }) =>
      $.evolve({
        confirmingCancel: billId,
        ordersOf: null,
        billOf: null,
        problem: null,
        notice: null,
      }),
    PressedKeepSale: ($) => $.evolve({ confirmingCancel: null }),
    ConfirmedCancelSale: ($, { billId, name }) =>
      $.model.cancellingSale
        ? $.model
        : $.evolve({ cancellingSale: true, problem: null }).run(
            CancelCounterSale.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                billId: BillId.make(billId),
              },
            }).pipe(
              Command.match({
                onSuccess: () => Message.SaleCancelled({ name }),
                onFailure: (failure) =>
                  Message.SaleNotCancelled({
                    billId,
                    text: saleProblem(failure),
                  }),
              })
            )
          ),
    SaleCancelled: ($, { name }) =>
      $.evolve({
        cancellingSale: false,
        confirmingCancel: null,
        notice: `Cancelled ${name}. It owed nothing.`,
      }),
    SaleNotCancelled: ($, { billId, text }) =>
      $.evolve({
        cancellingSale: false,
        confirmingCancel: null,
        problem: { about: billId, text },
      }),
  },
  subscriptions: ($) => [
    // The clock ticks only while a Table is playing.
    anyPlaying($.queries.board) &&
      Subscription.make(
        "board-clock",
        Stream.tick("1 second").pipe(
          Stream.mapEffect(() => Clock.currentTimeMillis),
          Stream.map((now) => Message.Ticked({ now }))
        )
      ),
  ],
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;

    const problemFor = (about: string) =>
      model.problem?.about === about
        ? h.p
            .class("alert board-problem")
            .attr("role", "alert")
            .children(model.problem.text)
        : null;

    const linesView = (
      lines: readonly TableTimeLineView[],
      time: ReturnType<typeof timeIn>
    ) => {
      // A Session that moved has one table time Line per Segment: name each
      // one's Table.
      const moved =
        new Set(lines.flatMap((line) => Option.toArray(line.tableName))).size >
        1;

      const labelOf = (line: TableTimeLineView) =>
        moved
          ? Option.match(line.tableName, {
              onNone: () => line.label,
              onSome: (name) => `${line.label}, Table ${name}`,
            })
          : line.label;

      return h.ul
        .class("board-lines")
        .children(
          ...lines.map((line) =>
            h.li
              .class("board-line")
              .children(
                h.div
                  .class("board-line-head")
                  .children(
                    h.span.children(labelOf(line)),
                    h.span.class("money").children(rupiahText(line.amount))
                  ),
                ...line.pieces.map((piece) =>
                  h.p
                    .class("muted board-piece")
                    .children(
                      `${time(piece.startedAt)}–${time(piece.endedAt)}: ${minutesText(
                        piece.billedMinutes
                      )}${
                        piece.billedMinutes === piece.minutes
                          ? ""
                          : ` billed (${minutesText(piece.minutes)} played)`
                      } at ${rupiahText(piece.hourlyRate)} an hour`
                    )
                )
              )
          )
        );
    };

    const stoppedView = (read: Board) => {
      const { stopped } = model;

      if (stopped === null) {
        return null;
      }

      const time = timeIn(read.timeZone);

      return h.section
        .class("card stack board-stopped")
        .attr("aria-live", "polite")
        .children(
          h.div.class("board-stopped-head").children(
            h.div
              .class("stack-tight")
              .children(
                h.h2.children(`Table ${stopped.tableName} stopped`),
                h.p
                  .class("muted")
                  .children(
                    `${time(stopped.startedAt)}–${time(
                      stopped.stoppedAt
                    )}, ${minutesText(stopped.minutes)} played. Awaiting payment.`
                  )
              ),
            h.div.class("board-stopped-actions").children(
              h.button
                .class("button button-primary")
                .attr("type", "button")
                .on(
                  "click",
                  Message.PressedStoppedBill({
                    sessionId: stopped.sessionId,
                    title: `Bill of Table ${stopped.tableName}`,
                  })
                )
                .children("See the Bill"),
              h.button
                .class("button button-quiet")
                .attr("type", "button")
                .on("click", Message.PressedDismiss())
                .children("Done")
            )
          ),
          linesView(stopped.lines, time),
          h.div
            .class("board-line-head board-total")
            .children(
              h.span.children("Total table time"),
              h.span.class("money").children(rupiahText(stopped.tableTime))
            )
        );
    };

    const nowOf = (read: Board) =>
      model.now === null
        ? DateTime.toEpochMillis(read.now)
        : model.now + model.offset;

    /** The note form: a new Reserved flag, or a new note for one. */
    const reserveForm = (table: BoardTable) => {
      const saving = model.savingReservation === table.id;
      const reserved = Option.isSome(table.reservation);

      return h.form
        .class("board-reserve-form")
        .attrs({
          novalidate: "",
          "aria-label": `Reserve Table ${table.name}`,
        })
        .on(
          "submit",
          Message.SubmittedReserve({
            tableId: table.id,
            tableName: table.name,
          }),
          { preventDefault: true }
        )
        .children(
          h.label
            .class("field-label")
            .attr("for", noteFormId(table))
            .children("Note (optional)"),
          h.input
            .class("input")
            .attrs({
              id: noteFormId(table),
              type: "text",
              autocomplete: "off",
              enterkeyhint: "done",
              maxlength: String(reservationNoteMaxLength),
              placeholder: "Budi, 20:00",
            })
            .value(model.noteDraft)
            .on("input", ({ value }) => Message.ChangedNote({ value })),
          h.div.class("board-reserve-actions").children(
            h.button
              .class("button button-primary")
              .attrs({ type: "submit", disabled: saving ? "" : undefined })
              .children(reserveButtonText(saving, reserved)),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancelReserve())
              .children("Cancel")
          )
        );
    };

    /** The Reserved flag and its note, on a Free or a running Table. */
    const reservationView = (table: BoardTable, reservation: Reservation) =>
      h.p.class("board-reservation").children(
        table.status === "free"
          ? Option.getOrElse(reservation.note, () => "Reserved, no note")
          : Option.match(reservation.note, {
              onNone: () => "Reserved for after this Session",
              onSome: (note) => `Next: ${note}`,
            })
      );

    /** The Reserved flag on a card, when the Table is Reserved. */
    type ReservationLine = ReturnType<typeof reservationView> | null;

    /** Reserve, or edit the note and clear, for a Member who may. */
    const reservationActions = (table: BoardTable) => {
      if (!h.props.canReserve || model.reservingFor === table.id) {
        return null;
      }

      const saving = model.savingReservation === table.id;

      return Option.match(table.reservation, {
        onNone: () =>
          h.button
            .class("button button-quiet board-action")
            .attrs({
              type: "button",
              disabled: model.savingReservation === null ? undefined : "",
            })
            .on(
              "click",
              Message.PressedReserve({ tableId: table.id, note: "" })
            )
            .children("Reserve"),
        onSome: (reservation) =>
          h.div
            .class("board-reserve-actions")
            .attr("role", "group")
            .attr("aria-label", `Reservation on Table ${table.name}`)
            .children(
              h.button
                .class("button button-quiet")
                .attrs({
                  type: "button",
                  disabled: model.savingReservation === null ? undefined : "",
                })
                .on(
                  "click",
                  Message.PressedReserve({
                    tableId: table.id,
                    note: Option.getOrElse(reservation.note, () => ""),
                  })
                )
                .children("Edit note"),
              h.button
                .class("button button-quiet")
                .attrs({
                  type: "button",
                  disabled: model.savingReservation === null ? undefined : "",
                })
                .on(
                  "click",
                  Message.PressedClearReservation({
                    tableId: table.id,
                    tableName: table.name,
                  })
                )
                .children(saving ? "Clearing…" : "Clear")
            ),
      });
    };

    /** A Table's name, with "Table" before a name that is only a number. */
    const tableName = (name: string) =>
      h.span
        .class("board-table-name")
        .children(
          /^\d+$/u.test(name)
            ? h.span.class("board-table-word").children("Table ")
            : null,
          name
        );

    /**
     * The Table's name, its Table status, and Reserved when it is. A running
     * Table's status changes as its Package runs out, so it is announced.
     */
    const cardHead = (table: BoardTable, status: string, live: boolean) =>
      h.div.class("board-table-head").children(
        tableName(table.name),
        h.span.class("board-badges").children(
          Option.isSome(table.reservation)
            ? h.span.class("board-reserved").children("Reserved")
            : null,
          h.span
            .class("board-status")
            .attr("role", live ? "status" : undefined)
            .children(status)
        )
      );

    /**
     * Start on a Free Table. With no Packages for its Table type, Start
     * starts an Open session at once. With Packages, it first offers Open or
     * one of them.
     */
    const startView = (
      table: BoardTable,
      tableType: BoardTableType,
      packages: readonly Package[]
    ) => {
      if (!h.props.canStart || !tableType.hasRateRules) {
        return null;
      }

      const disabled = model.starting === null ? undefined : "";

      const start = (chosen: Package | null) =>
        Message.PressedStart({
          tableId: table.id,
          tableName: table.name,
          packageId: chosen === null ? null : chosen.id,
          packageName: chosen === null ? null : chosen.name,
          reserved: Option.isSome(table.reservation),
        });

      if (packages.length > 0 && model.choosing === table.id) {
        return h.div
          .class("board-picker")
          .attr("role", "group")
          .attr("aria-label", `Start Table ${table.name} with`)
          .children(
            h.button
              .class("button button-primary board-action")
              .attrs({ type: "button", disabled })
              .on("click", start(null))
              .children(h.span.children("Open session")),
            ...packages.map((offered) =>
              h.button
                .class("button button-primary board-action")
                .attrs({ type: "button", disabled })
                .on("click", start(offered))
                .children(
                  h.span.children(offered.name),
                  h.span
                    .class("money")
                    .children(rupiahText(offered.terms.price))
                )
            ),
            h.button
              .class("button button-quiet board-action")
              .attr("type", "button")
              .on("click", Message.PressedCancelChoose())
              .children("Cancel")
          );
      }

      return h.button
        .class("button button-primary board-action")
        .attrs({ type: "button", disabled })
        .on(
          "click",
          packages.length > 0
            ? Message.PressedChoose({ tableId: table.id })
            : start(null)
        )
        .children(model.starting === table.id ? "Starting…" : "Start");
    };

    /** An Open session: how long it has run, and its table time so far. */
    const openBody = (
      session: RunningSession,
      now: number,
      time: ReturnType<typeof timeIn>,
      reservation: ReservationLine
    ) => {
      const running = clockText(
        now - DateTime.toEpochMillis(session.startedAt)
      );

      return h.div
        .class("board-table-body")
        .children(
          h.p
            .class("board-clock")
            .attr("aria-label", `Running for ${running}`)
            .children(running),
          h.p
            .class("muted")
            .children(
              `Since ${time(session.startedAt)} · about ${rupiahText(
                session.estimate
              )} so far`
            ),
          reservation
        );
    };

    /**
     * A Package session: the time left on its Package, then Time's up with
     * the overtime running. Qulo never stops it: a person decides.
     */
    const packageBody = (
      session: RunningSession,
      running: RunningPackage,
      now: number,
      time: ReturnType<typeof timeIn>,
      reservation: ReservationLine
    ) => {
      const runsOut = DateTime.toEpochMillis(running.runsOutAt);
      const sofar = `about ${rupiahText(session.estimate)} so far`;

      if (phaseAt(running, now) === "times-up") {
        const overtime = clockText(now - runsOut);

        return h.div
          .class("board-table-body")
          .children(
            h.p.class("board-times-up").children("Time’s up"),
            h.p
              .class("board-overtime")
              .attr("aria-label", `Overtime ${overtime}`)
              .children(`+${overtime} overtime`),
            h.p
              .class("muted")
              .children(
                h.span
                  .class("board-package-name")
                  .children(running.packageName),
                running.endedAtMove
                  ? ` ended at the move, ${time(running.runsOutAt)} · ${sofar}`
                  : ` ended ${time(running.runsOutAt)} · ${sofar}`
              ),
            reservation
          );
      }

      const left = clockText(runsOut - now);

      return h.div
        .class("board-table-body")
        .children(
          h.p
            .class("board-clock")
            .attr("aria-label", `${left} left`)
            .children(`${left} left`),
          h.p
            .class("muted")
            .children(
              h.span.class("board-package-name").children(running.packageName),
              ` · ends ${time(running.runsOutAt)}`
            ),
          h.p
            .class("muted")
            .children(`Since ${time(session.startedAt)} · ${sofar}`),
          reservation
        );
    };

    /**
     * Where a running Session can move: the Free Tables, by Table type, that
     * the "move to another Table type" Venue setting allows. A Package
     * session that leaves its Table type under "the Package ends" is told so
     * before the tap.
     */
    const movePicker = (
      read: Board,
      table: BoardTable,
      session: RunningSession
    ) => {
      const groups = moveTargetsOf(read, table, session);
      const disabled = model.movingTo === null ? undefined : "";

      const endsPackage = (tableType: BoardTableType) =>
        session.kind === "package" &&
        read.pricing.packageOnMove === "ends-at-move" &&
        tableType.id !== table.tableTypeId;

      const staysOnType =
        session.kind === "package" &&
        read.pricing.packageOnMove === "same-type-only";

      return h.div
        .class("board-move")
        .attr("role", "group")
        .attr("aria-label", `Move Table ${table.name} to`)
        .children(
          h.p.class("board-move-title").children(`Move Table ${table.name} to`),
          groups.length === 0
            ? h.p
                .class("muted")
                .children(
                  staysOnType
                    ? "No other Table of this type is free. Your Venue keeps a Package session on its Table type."
                    : "No other Table is free."
                )
            : null,
          ...groups.map(({ tableType, tables }) =>
            h.div.class("stack-tight").children(
              h.p.class("board-move-type").children(tableType.name),
              endsPackage(tableType)
                ? h.p
                    .class("muted board-move-note")
                    .children(
                      `The Package ends at the move. Time after it is priced by ${tableType.name}’s rates.`
                    )
                : null,
              h.div.class("board-move-tables").children(
                ...tables.map((target) => {
                  const reserved = Option.isSome(target.reservation);

                  return h.button
                    .class("button button-primary board-move-target")
                    .attrs({ type: "button", disabled })
                    .attr(
                      "aria-label",
                      reserved
                        ? `Table ${target.name}, reserved`
                        : `Table ${target.name}`
                    )
                    .on(
                      "click",
                      Message.PressedMoveTo({
                        sessionId: session.sessionId,
                        fromName: table.name,
                        tableId: target.id,
                        tableName: target.name,
                        reserved,
                      })
                    )
                    .children(
                      h.span.children(
                        model.movingTo === target.id ? "Moving…" : target.name
                      ),
                      reserved
                        ? h.span
                            .class("board-move-reserved")
                            .children("Reserved")
                        : null
                    );
                })
              )
            )
          ),
          staysOnType && groups.length > 0
            ? h.p
                .class("muted board-move-note")
                .children(
                  "Your Venue keeps a Package session on its Table type, so only these Tables are offered."
                )
            : null,
          h.button
            .class("button button-quiet board-action")
            .attrs({ type: "button", disabled })
            .on("click", Message.PressedCancelMove())
            .children("Cancel")
        );
    };

    /**
     * A Session's times, opened under its card or row: the form to fix them
     * for a Member who may, and their history for everyone.
     */
    const timesView = (read: Board, sessionId: string, title: string) =>
      h.section
        .class("board-times-panel stack-tight")
        .attr("aria-label", title)
        .children(
          h.div
            .class("board-times-head")
            .children(
              h.h3.class("board-move-title").children(title),
              h.button
                .class("button button-quiet")
                .attr("type", "button")
                .on("click", Message.PressedCloseTimes())
                .children("Close")
            ),
          SessionTimesPanel(h, {
            key: sessionId,
            props: {
              venueId: h.props.venueId,
              sessionId,
              timeZone: DateTime.zoneToString(read.timeZone),
              canOverride: h.props.canOverrideTimes,
            },
          })
        );

    const ordersView = (bill: OrdersOf, title: string) =>
      h.section
        .class("board-times-panel stack-tight")
        .attr("aria-label", title)
        .children(
          h.div
            .class("board-times-head")
            .children(
              h.h3.class("board-move-title").children(title),
              h.button
                .class("button button-quiet")
                .attr("type", "button")
                .on("click", Message.PressedCloseOrders())
                .children("Close")
            ),
          OrdersPanel(h, {
            key: bill._tag === "Session" ? bill.sessionId : bill.billId,
            props: {
              venueId: h.props.venueId,
              bill,
              canAdd: h.props.canAddOrders,
              canVoid: h.props.canVoidOrders,
              canSetAvailability: h.props.canSetMenuAvailability,
            },
          })
        );

    /** Opens the Orders on a Session's Bill or a Counter sale, for every Member. */
    const ordersButton = (id: string) =>
      h.button
        .class("button button-quiet board-action")
        .attr("type", "button")
        .on("click", Message.PressedOrders({ id }))
        .children("Orders");

    const billView = (read: Board, bill: BillOf, title: string) =>
      h.section
        .class("board-times-panel stack-tight")
        .attr("aria-label", title)
        .children(
          h.div
            .class("board-times-head")
            .children(
              h.h3.class("board-move-title").children(title),
              h.button
                .class("button button-quiet")
                .attr("type", "button")
                .on("click", Message.PressedCloseBill())
                .children("Close")
            ),
          BillPanel(h, {
            key: bill._tag === "Session" ? bill.sessionId : bill.billId,
            props: {
              venueId: h.props.venueId,
              bill,
              timeZone: DateTime.zoneToString(read.timeZone),
              canDiscount: h.props.canApplyDiscounts,
              canOverrideOrders: h.props.canOverrideOrders,
              canOverrideLines: h.props.canOverrideLines,
              canPay: h.props.canPay,
              canKeepBalances: h.props.canKeepBalances,
              canWriteOff: h.props.canWriteOff,
              canCorrect: h.props.canCorrect,
            },
          })
        );

    /** Opens the Bill of a Session or a Counter sale, for every Member. */
    const billButton = (bill: BillOf, title: string) =>
      h.button
        .class("button button-quiet board-action")
        .attr("type", "button")
        .on(
          "click",
          Message.PressedBill({
            id: bill._tag === "Session" ? bill.sessionId : bill.billId,
            bill,
            title,
          })
        )
        .children("Bill");

    /**
     * A running Session's Bill so far, priced on the tablet as the server
     * prices it, when it is more than the table time: with food and drinks,
     * service charge or tax.
     */
    const billSoFar = (read: Board, session: RunningSession, now: number) => {
      const estimate = billEstimateAt(read, session, DateTime.makeUnsafe(now));

      return estimate.total === estimate.tableTime
        ? null
        : h.p
            .class("board-food board-food-total")
            .children(
              h.span.children("Bill so far"),
              h.span.class("money").children(rupiahText(estimate.total))
            );
    };

    /** What the Orders on a Session's Bill cost, once there are some. */
    const foodLine = (ordersTotal: number) =>
      ordersTotal > 0
        ? h.p
            .class("board-food")
            .children(
              h.span.children("Food and drinks"),
              h.span.class("money").children(rupiahText(ordersTotal))
            )
        : null;

    /**
     * Opens a Session's times: "Fix times" for a Member who may, else its
     * history once an Override changed them. None otherwise.
     */
    const timesButton = (sessionId: string, overridden: boolean) => {
      if (!h.props.canOverrideTimes && !overridden) {
        return null;
      }

      return h.button
        .class("button button-quiet board-action")
        .attr("type", "button")
        .on("click", Message.PressedTimes({ sessionId }))
        .children(h.props.canOverrideTimes ? "Fix times" : "Fixed times");
    };

    /** Says an Override changed a Session's times. */
    const fixedBadge = (overridden: boolean) =>
      overridden
        ? h.span
            .class("board-fixed")
            .attr("title", "A Member fixed this Session's times")
            .children("Times fixed")
        : null;

    /**
     * The panel open in a running Session's card, if any: its times, its
     * Orders or its Bill so far. The card then takes the whole row.
     */
    const runningPanel = (
      read: Board,
      table: BoardTable,
      session: RunningSession
    ) => {
      const { sessionId } = session;

      if (model.timesOf === sessionId) {
        return timesView(read, sessionId, `Times on Table ${table.name}`);
      }

      if (model.ordersOf === sessionId) {
        return ordersView(
          { _tag: "Session", sessionId },
          `Orders on Table ${table.name}`
        );
      }

      if (model.billOf === sessionId) {
        return billView(
          read,
          { _tag: "Session", sessionId },
          `Bill so far, Table ${table.name}`
        );
      }

      return null;
    };

    /** What a Member may do with a running Session, from its card. */
    const runningActions = (table: BoardTable, session: RunningSession) =>
      h.div.class("board-actions").children(
        h.props.canMove
          ? h.button
              .class("button button-quiet board-action")
              .attr("type", "button")
              .on(
                "click",
                Message.PressedMove({ sessionId: session.sessionId })
              )
              .children("Move")
          : null,
        h.props.canStop
          ? h.button
              .class("button button-quiet board-action board-action-stop")
              .attr("type", "button")
              .on(
                "click",
                Message.PressedStop({ sessionId: session.sessionId })
              )
              .children("Stop")
          : null,
        ordersButton(session.sessionId),
        billButton(
          { _tag: "Session", sessionId: session.sessionId },
          `Bill so far, Table ${table.name}`
        ),
        timesButton(session.sessionId, session.timesOverridden)
      );

    const tableCard = (
      read: Board,
      table: BoardTable,
      tableType: BoardTableType
    ) => {
      const time = timeIn(read.timeZone);
      const editingNote = model.reservingFor === table.id;

      const reservation = Option.match(table.reservation, {
        onNone: () => null,
        onSome: (flag) => reservationView(table, flag),
      });

      return Option.match(table.session, {
        onNone: () =>
          h.li
            .class("board-table")
            .attrs({
              "data-status": "free",
              "data-reserved": Option.isSome(table.reservation)
                ? "true"
                : undefined,
            })
            .children(
              cardHead(table, "Free", false),
              h.div.class("board-table-body").children(reservation),
              editingNote ? reserveForm(table) : null,
              editingNote
                ? null
                : startView(table, tableType, packagesOf(read, tableType)),
              model.choosing === table.id ? null : reservationActions(table),
              problemFor(table.id)
            ),
        onSome: (session) => {
          const confirming = model.confirmingStop === session.sessionId;
          const moving = model.moving === session.sessionId;
          const panel = runningPanel(read, table, session);
          const now = nowOf(read);

          const phase = Option.map(session.package, (running) =>
            phaseAt(running, now)
          );

          const marked =
            statusOfPhase[
              Option.getOrElse(phase, (): PackagePhase => "counting")
            ];

          // Priced on the tablet, as the server prices it, so it stays
          // current between pushes.
          const priced = {
            ...session,
            estimate: estimateAt(read, session, DateTime.makeUnsafe(now))
              .amount,
          };

          return h.li
            .class(
              moving || panel !== null
                ? "board-table board-table-moving"
                : "board-table"
            )
            .attrs({
              "data-status": marked.status,
              "data-reserved": Option.isSome(table.reservation)
                ? "true"
                : undefined,
            })
            .children(
              cardHead(table, marked.label, true),
              fixedBadge(session.timesOverridden),
              Option.match(session.package, {
                onNone: () => openBody(priced, now, time, reservation),
                onSome: (running) =>
                  packageBody(priced, running, now, time, reservation),
              }),
              foodLine(session.ordersTotal),
              billSoFar(read, session, now),
              editingNote ? reserveForm(table) : null,
              moving ? movePicker(read, table, session) : null,
              panel,
              !confirming && !moving && !editingNote && panel === null
                ? runningActions(table, session)
                : null,
              confirming
                ? h.div
                    .class("board-confirm")
                    .attr("role", "group")
                    .attr("aria-label", `Stop Table ${table.name}?`)
                    .children(
                      h.button
                        .class("button button-danger board-action")
                        .attrs({
                          type: "button",
                          disabled: model.stopping ? "" : undefined,
                        })
                        .on(
                          "click",
                          Message.ConfirmedStop({
                            sessionId: session.sessionId,
                          })
                        )
                        .children(model.stopping ? "Stopping…" : "Stop now"),
                      h.button
                        .class("button button-quiet board-action")
                        .attr("type", "button")
                        .on("click", Message.PressedKeepPlaying())
                        .children("Keep playing")
                    )
                : null,
              confirming ? null : reservationActions(table),
              // A refused start stays on its Table after the Board shows it
              // playing.
              problemFor(table.id),
              problemFor(session.sessionId)
            );
        },
      });
    };

    const tableTypeSection = (read: Board, tableType: BoardTableType) => {
      const tables = read.tables.filter(
        (table) => table.tableTypeId === tableType.id
      );

      if (tables.length === 0) {
        return null;
      }

      const ratesHref = `${venueHref}/rates`;

      return h.section
        .class("stack-tight board-group")
        .attr("aria-label", tableType.name)
        .children(
          h.h2.class("board-group-title").children(tableType.name),
          tableType.hasRateRules
            ? null
            : h.p
                .class("muted")
                .children(
                  `${tableType.name} has no rates yet, so Sessions can’t start on these Tables. `,
                  h.props.canManageRates
                    ? h.a
                        .attr("href", ratesHref)
                        .children("Set them on the Rates page.")
                    : "Ask someone who manages rates to set them."
                ),
          h.ul
            .class("board-grid")
            .children(
              ...tables.map((table) => tableCard(read, table, tableType))
            )
        );
    };

    /** The form to start a Counter sale, with an optional label. */
    const newSaleForm = () =>
      h.form
        .class("board-reserve-form board-sale-form")
        .attrs({ novalidate: "", "aria-label": "Start a Counter sale" })
        .on("submit", Message.SubmittedNewSale(), { preventDefault: true })
        .children(
          h.label
            .class("field-label")
            .attr("for", "counter-sale-label")
            .children("Label (optional)"),
          h.input
            .class("input")
            .attrs({
              id: "counter-sale-label",
              type: "text",
              autocomplete: "off",
              enterkeyhint: "done",
              maxlength: String(counterSaleLabelMaxLength),
              placeholder: "Bar, Budi",
              disabled: model.startingSale ? "" : undefined,
            })
            .value(model.saleLabel)
            .on("input", ({ value }) => Message.ChangedSaleLabel({ value })),
          h.div.class("board-reserve-actions").children(
            h.button
              .class("button button-primary")
              .attrs({
                type: "submit",
                disabled: model.startingSale ? "" : undefined,
              })
              .children(
                model.startingSale ? "Starting…" : "Start Counter sale"
              ),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancelNewSale())
              .children("Cancel")
          ),
          problemFor("new-sale")
        );

    /**
     * An open Counter sale in "Awaiting payment": its label, when it
     * started and its food and drinks. A Member who may adds its Orders, and
     * cancels it while nothing on it is billed.
     */
    const saleRow = (
      read: Board,
      sale: OpenCounterSale,
      time: ReturnType<typeof timeIn>
    ) => {
      const name = saleName(sale.label);
      const confirming = model.confirmingCancel === sale.billId;
      const ordering = model.ordersOf === sale.billId;
      const billing = model.billOf === sale.billId;
      const cancellable = h.props.canAddOrders && sale.billedOrders === 0;

      return h.li.class("board-awaiting-row board-sale-row").children(
        h.span.class("board-table-name").children(name),
        h.span
          .class("muted")
          .children(
            Option.isSome(sale.label)
              ? `Counter sale · since ${time(sale.openedAt)}`
              : `Since ${time(sale.openedAt)}`
          ),
        h.span
          .class("board-awaiting-money")
          .children(
            h.span
              .class("money")
              .attr("title", "Food and drinks")
              .children(rupiahText(sale.ordersTotal))
          ),
        confirming || ordering || billing
          ? null
          : h.div.class("board-awaiting-actions").children(
              ordersButton(sale.billId),
              billButton(
                { _tag: "CounterSale", billId: sale.billId },
                `Bill of ${name}`
              ),
              cancellable
                ? h.button
                    .class("button button-quiet board-action")
                    .attrs({
                      type: "button",
                      "aria-label": `Cancel ${name}`,
                    })
                    .on(
                      "click",
                      Message.PressedCancelSale({ billId: sale.billId })
                    )
                    .children("Cancel sale")
                : null
            ),
        confirming
          ? h.div
              .class("board-confirm")
              .attr("role", "group")
              .attr("aria-label", `Cancel ${name}?`)
              .children(
                h.button
                  .class("button button-danger board-action")
                  .attrs({
                    type: "button",
                    disabled: model.cancellingSale ? "" : undefined,
                  })
                  .on(
                    "click",
                    Message.ConfirmedCancelSale({
                      billId: sale.billId,
                      name,
                    })
                  )
                  .children(
                    model.cancellingSale ? "Cancelling…" : "Cancel sale"
                  ),
                h.button
                  .class("button button-quiet board-action")
                  .attr("type", "button")
                  .on("click", Message.PressedKeepSale())
                  .children("Keep it")
              )
          : null,
        problemFor(sale.billId),
        ordering
          ? ordersView(
              { _tag: "CounterSale", billId: sale.billId },
              `Orders on ${name}`
            )
          : null,
        billing
          ? billView(
              read,
              { _tag: "CounterSale", billId: sale.billId },
              `Bill of ${name}`
            )
          : null
      );
    };

    /**
     * The open Bill once its Session or Counter sale has left the Board,
     * because this tablet or another one closed it. It stays open, so the
     * Member still sees the change to give back.
     */
    const closedBillView = (read: Board) => {
      const id = model.billOf;
      const open = model.billFor;

      if (id === null || open === null) {
        return null;
      }

      const onBoard =
        read.awaitingPayment.some((session) => session.sessionId === id) ||
        read.counterSales.some((sale) => sale.billId === id) ||
        read.tables.some((table) =>
          Option.exists(table.session, (session) => session.sessionId === id)
        );

      return onBoard ? null : billView(read, open.bill, open.title);
    };

    const awaitingView = (read: Board) => {
      const empty =
        read.awaitingPayment.length === 0 && read.counterSales.length === 0;

      const closed = closedBillView(read);

      if (empty && !h.props.canAddOrders && closed === null) {
        return null;
      }

      const time = timeIn(read.timeZone);

      return h.section
        .class("stack-tight board-awaiting")
        .attr("aria-label", "Awaiting payment")
        .children(
          h.div
            .class("board-awaiting-head")
            .children(
              h.h2.class("board-group-title").children("Awaiting payment"),
              h.props.canAddOrders && !model.newSale
                ? h.button
                    .class("button button-quiet board-action")
                    .attr("type", "button")
                    .on("click", Message.PressedNewSale())
                    .children("New Counter sale")
                : null
            ),
          model.newSale ? newSaleForm() : null,
          closed,
          empty
            ? h.p
                .class("muted")
                .children(
                  "Nothing awaits payment. Sell food and drinks without a Table with a Counter sale."
                )
            : null,
          h.ul.class("board-awaiting-list").children(
            ...read.counterSales.map((sale) => saleRow(read, sale, time)),
            ...read.awaitingPayment.map((session) =>
              h.li.class("board-awaiting-row").children(
                tableName(session.tableName),
                h.span
                  .class("muted")
                  .children(
                    `${time(session.startedAt)}–${time(
                      session.stoppedAt
                    )} · ${minutesText(session.minutes)}`,
                    fixedBadge(session.timesOverridden)
                  ),
                h.span
                  .class("board-awaiting-money")
                  .children(
                    h.span
                      .class("money")
                      .attr("title", "Table time")
                      .children(rupiahText(session.tableTime)),
                    session.ordersTotal > 0
                      ? h.span
                          .class("muted board-awaiting-food")
                          .children(
                            `+ ${rupiahText(session.ordersTotal)} food and drinks`
                          )
                      : null
                  ),
                model.timesOf === session.sessionId ||
                  model.ordersOf === session.sessionId ||
                  model.billOf === session.sessionId
                  ? null
                  : h.div.class("board-awaiting-actions").children(
                      ordersButton(session.sessionId),
                      billButton(
                        {
                          _tag: "Session",
                          sessionId: session.sessionId,
                        },
                        `Bill of Table ${session.tableName}`
                      ),
                      timesButton(session.sessionId, session.timesOverridden)
                    ),
                model.timesOf === session.sessionId
                  ? timesView(
                      read,
                      session.sessionId,
                      `Times on Table ${session.tableName}`
                    )
                  : null,
                model.ordersOf === session.sessionId
                  ? ordersView(
                      { _tag: "Session", sessionId: session.sessionId },
                      `Orders on Table ${session.tableName}`
                    )
                  : null,
                model.billOf === session.sessionId
                  ? billView(
                      read,
                      { _tag: "Session", sessionId: session.sessionId },
                      `Bill of Table ${session.tableName}`
                    )
                  : null
              )
            )
          ),
          read.moreAwaitingPayment
            ? h.p
                .class("muted")
                .children("Older Sessions awaiting payment are not shown.")
            : null,
          read.moreCounterSales
            ? h.p.class("muted").children("Older Counter sales are not shown.")
            : null
        );
    };

    return AsyncResult.match(h.queries.board, {
      onInitial: () => h.p.class("loading").children("Loading the Board…"),
      onFailure: () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            Option.isSome(AsyncResult.error(h.queries.board))
              ? "You can no longer see this Venue’s Board. Ask its Owner if you think that’s wrong."
              : "Qulo couldn’t load the Board. Check your internet connection and reload the page."
          ),
      onSuccess: ({ value: { board: read, live } }) =>
        h.div
          .class("board stack")
          .children(
            live
              ? null
              : h.p
                  .class("board-reconnecting")
                  .attr("role", "status")
                  .children(
                    "Reconnecting… The Board may be behind until it’s back."
                  ),
            model.notice === null
              ? null
              : h.p
                  .class("notice")
                  .attr("role", "status")
                  .children(model.notice),
            stoppedView(read),
            read.tables.length === 0
              ? h.div
                  .class("card empty-state")
                  .children(
                    h.h2.children("No Tables yet"),
                    h.p
                      .class("muted")
                      .children(
                        h.props.canManageTables
                          ? h.a
                              .attr("href", `${venueHref}/tables`)
                              .children("Add your Tables on the Tables page.")
                          : "Ask your Venue’s Owner to add the Tables."
                      )
                  )
              : null,
            ...read.tableTypes.map((tableType) =>
              tableTypeSection(read, tableType)
            ),
            awaitingView(read)
          ),
    });
  },
});

export const BoardView = BoardViewNoDeps.pipe(
  Component.provide(LiveBoard.layer),
  Component.provide(StartSession.layer),
  Component.provide(MoveSession.layer),
  Component.provide(StopSession.layer),
  Component.provide(ReserveTable.layer),
  Component.provide(ClearReservation.layer),
  Component.provide(StartCounterSale.layer),
  Component.provide(CancelCounterSale.layer)
);
