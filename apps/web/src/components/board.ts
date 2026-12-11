import type {
  Board,
  BoardTable,
  BoardTableType,
  RunningPackage,
  RunningSession,
} from "@qulo/api";
import { StoppedSession } from "@qulo/api";
import type { Package, PackagePhase, TableTimeLineView } from "@qulo/domain";
import {
  PackageId,
  packagePhaseAt,
  SessionId,
  TableId,
  VenueId,
} from "@qulo/domain";
import { Clock, DateTime, Effect, Option, Schema, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Subscription, UiSchema } from "effect/ui";
import { Html, HtmlSubscription } from "effect/ui/html";

import { GetBoard, StartSession, StopSession } from "../api/board.ts";
import { rupiahText } from "./rate-windows.ts";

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
  WindowFocused: {},
  Refreshed: {},
  /** Opens the choice between an Open session and the Table type's Packages. */
  PressedChoose: { tableId: Schema.String },
  PressedCancelChoose: {},
  /** Starts an Open session, or a Package session with `packageId`. */
  PressedStart: {
    tableId: Schema.String,
    tableName: Schema.String,
    packageId: Schema.NullOr(Schema.String),
    packageName: Schema.NullOr(Schema.String),
  },
  Started: {
    tableName: Schema.String,
    packageName: Schema.NullOr(Schema.String),
  },
  NotStarted: { tableId: Schema.String, text: Schema.String },
  PressedStop: { sessionId: Schema.String },
  PressedKeepPlaying: {},
  ConfirmedStop: { sessionId: Schema.String },
  Stopped: { stopped: StoppedSession },
  NotStopped: { sessionId: Schema.String, text: Schema.String },
  PressedDismiss: {},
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

/** Reads the Board again, as when the tablet comes back to it. */
const RefreshBoard = Command.make(
  "web/board/RefreshBoard",
  { args: { venueId: Schema.String } },
  ({ venueId }) =>
    GetBoard.invalidate({ params: { venueId: VenueId.make(venueId) } }).pipe(
      Effect.as(Message.Refreshed())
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

/** Minutes as people say them: "45 min", "1 h", "1 h 17 min". */
const minutesText = (minutes: number) => {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;

  if (hours === 0) {
    return `${rest} min`;
  }

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
};

/** A time in the Venue's time zone, such as `17:30`. */
const timeIn = (timeZone: DateTime.TimeZone) => {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: DateTime.zoneToString(timeZone),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  return (instant: DateTime.Utc) =>
    format.format(DateTime.toEpochMillis(instant));
};

/** The plain words for a refused start, by the error's tag. */
const startProblem = (
  failure: { readonly _tag: string; readonly tableTypeName?: string },
  tableName: string
) => {
  switch (failure._tag) {
    case "TableAlreadyPlaying": {
      return `Someone already started Table ${tableName}. The Board now shows it.`;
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

/** The plain words for a refused stop, by the error's tag. */
const stopProblem = (failure: { readonly _tag: string }) => {
  switch (failure._tag) {
    case "SessionNotRunning": {
      return "Someone already stopped this Session. The Board now shows it.";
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

/** Whether any Table on the Board is playing, so the clock needs to tick. */
const anyPlaying = (board: AsyncResult.AsyncResult<Board, unknown>) =>
  Option.exists(AsyncResult.value(board), (read) =>
    read.tables.some((table) => table.status !== "free")
  );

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
 * server's clock, and shows its table time so far, which the server prices
 * with the pricing engine. A Member who may starts a Session on a Free Table
 * and stops a running one, and sees its table time priced. Stopped Sessions
 * wait in "Awaiting payment" until checkout comes.
 *
 * It reads the Board again after this tablet's own starts and stops, when
 * the tablet comes back to it, and every minute (`GetBoard`). Every tablet
 * sees the change within a second once the live Board comes (#22).
 */
export const BoardViewNoDeps = Html.component({
  name: "BoardView",
  props: Schema.Struct({
    venueId: Schema.String,
    canStart: Schema.Boolean,
    canStop: Schema.Boolean,
    canManageRates: Schema.Boolean,
    canManageTables: Schema.Boolean,
  }),
  model: Schema.Struct({
    now: Schema.NullOr(Schema.Finite),
    offset: Schema.Finite,
    choosing: Schema.NullOr(Schema.String),
    starting: Schema.NullOr(Schema.String),
    confirmingStop: Schema.NullOr(Schema.String),
    stopping: Schema.Boolean,
    stopped: Schema.NullOr(StoppedSession),
    problem: Schema.NullOr(Problem),
    notice: Schema.NullOr(Schema.String),
  }),
  message: BoardMessage,
  queries: {
    board: {
      query: GetBoard,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
      onChange: (result) =>
        Option.getOrUndefined(
          Option.map(AsyncResult.value(result), (read) =>
            Message.BoardArrived({
              serverNow: DateTime.toEpochMillis(read.now),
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
    confirmingStop: null,
    stopping: false,
    stopped: null,
    problem: null,
    notice: null,
  }),
  update: {
    BoardArrived: ($, { serverNow }) =>
      $.run(MeasureOffset.make({ serverNow })),
    MeasuredOffset: ($, { offset }) => $.evolve({ offset }),
    Ticked: ($, { now }) => $.evolve({ now }),
    WindowFocused: ($) =>
      $.run(RefreshBoard.make({ venueId: $.props.venueId })),
    Refreshed: ($) => $.model,
    PressedChoose: ($, { tableId }) =>
      $.evolve({
        choosing: tableId,
        problem: null,
        notice: null,
        confirmingStop: null,
      }),
    PressedCancelChoose: ($) => $.evolve({ choosing: null }),
    PressedStart: ($, { tableId, tableName, packageId, packageName }) =>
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
                onSuccess: () => Message.Started({ tableName, packageName }),
                onFailure: (failure) =>
                  Message.NotStarted({
                    tableId,
                    text: startProblem(failure, tableName),
                  }),
              })
            )
          )
        : $.model,
    Started: ($, { tableName, packageName }) =>
      $.evolve({
        starting: null,
        notice:
          packageName === null
            ? `Started Table ${tableName}.`
            : `Started Table ${tableName} with ${packageName}.`,
      }),
    NotStarted: ($, { tableId, text }) =>
      $.evolve({ starting: null, problem: { about: tableId, text } }).run(
        RefreshBoard.make({ venueId: $.props.venueId })
      ),
    PressedStop: ($, { sessionId }) =>
      $.evolve({
        confirmingStop: sessionId,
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
      }).run(RefreshBoard.make({ venueId: $.props.venueId })),
    PressedDismiss: ($) => $.evolve({ stopped: null }),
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
    HtmlSubscription.onWindow("focus", () => Message.WindowFocused()),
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
    ) =>
      h.ul
        .class("board-lines")
        .children(
          ...lines.map((line) =>
            h.li
              .class("board-line")
              .children(
                h.div
                  .class("board-line-head")
                  .children(
                    h.span.children(line.label),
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
          h.div
            .class("board-stopped-head")
            .children(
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
              h.button
                .class("button button-quiet")
                .attr("type", "button")
                .on("click", Message.PressedDismiss())
                .children("Done")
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
      time: ReturnType<typeof timeIn>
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
            )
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
      time: ReturnType<typeof timeIn>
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
                ` ended ${time(running.runsOutAt)} · ${sofar}`
              )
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
            .children(`Since ${time(session.startedAt)} · ${sofar}`)
        );
    };

    const tableCard = (
      read: Board,
      table: BoardTable,
      tableType: BoardTableType
    ) => {
      const time = timeIn(read.timeZone);

      return Option.match(table.session, {
        onNone: () =>
          h.li
            .class("board-table")
            .attr("data-status", "free")
            .children(
              h.div
                .class("board-table-head")
                .children(
                  h.span.class("board-table-name").children(table.name),
                  h.span.class("board-status").children("Free")
                ),
              h.div.class("board-table-body"),
              startView(table, tableType, packagesOf(read, tableType)),
              problemFor(table.id)
            ),
        onSome: (session) => {
          const confirming = model.confirmingStop === session.sessionId;
          const now = nowOf(read);

          const phase = Option.map(session.package, (running) =>
            phaseAt(running, now)
          );

          const marked =
            statusOfPhase[
              Option.getOrElse(phase, (): PackagePhase => "counting")
            ];

          return h.li
            .class("board-table")
            .attr("data-status", marked.status)
            .children(
              h.div
                .class("board-table-head")
                .children(
                  h.span.class("board-table-name").children(table.name),
                  h.span
                    .class("board-status")
                    .attr("role", "status")
                    .children(marked.label)
                ),
              Option.match(session.package, {
                onNone: () => openBody(session, now, time),
                onSome: (running) => packageBody(session, running, now, time),
              }),
              h.props.canStop && !confirming
                ? h.button
                    .class("button button-quiet board-action")
                    .attr("type", "button")
                    .on(
                      "click",
                      Message.PressedStop({ sessionId: session.sessionId })
                    )
                    .children("Stop")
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

    const awaitingView = (read: Board) => {
      if (read.awaitingPayment.length === 0) {
        return null;
      }

      const time = timeIn(read.timeZone);

      return h.section
        .class("stack-tight board-awaiting")
        .attr("aria-label", "Awaiting payment")
        .children(
          h.h2.class("board-group-title").children("Awaiting payment"),
          h.ul
            .class("board-awaiting-list")
            .children(
              ...read.awaitingPayment.map((session) =>
                h.li
                  .class("board-awaiting-row")
                  .children(
                    h.span
                      .class("board-table-name")
                      .children(session.tableName),
                    h.span
                      .class("muted")
                      .children(
                        `${time(session.startedAt)}–${time(
                          session.stoppedAt
                        )} · ${minutesText(session.minutes)}`
                      ),
                    h.span
                      .class("money")
                      .children(rupiahText(session.tableTime))
                  )
              )
            ),
          read.moreAwaitingPayment
            ? h.p
                .class("muted")
                .children("Older Sessions awaiting payment are not shown.")
            : null,
          h.p
            .class("muted")
            .children(
              "Checkout comes later. Until then, take payment as you do now."
            )
        );
    };

    return AsyncResult.match(h.queries.board, {
      onInitial: () => h.p.class("loading").children("Loading the Board…"),
      onFailure: () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "Qulo couldn’t load the Board. Check your internet connection and reload the page."
          ),
      onSuccess: ({ value: read }) =>
        h.div
          .class("board stack")
          .children(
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
  Component.provide(GetBoard.layer),
  Component.provide(StartSession.layer),
  Component.provide(StopSession.layer)
);
