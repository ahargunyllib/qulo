import type { Bill, SessionSegment, TableTime } from "@qulo/domain";
import {
  Discount,
  Package,
  PackageId,
  PackageName,
  PackagePhase,
  PricingSettings,
  priceTableTime,
  showBill,
  RateRules,
  RateRulesVersion,
  OverrideReason,
  OverrideReasonInput,
  OverriddenTime,
  Rupiah,
  SegmentId,
  SessionId,
  SessionKind,
  SessionTimeChange,
  SessionTimesProblem,
  TableId,
  TableName,
  TableStatus,
  TableTimeLineView,
  TableTypeId,
  TableTypeName,
  Timestamp,
  UserId,
  VenueId,
} from "@qulo/domain";
import type { DateTime } from "effect";
import { Option, Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { OpenCounterSale } from "./counter-sales.ts";
import { PackageNotFound } from "./packages.ts";
import { Reservation } from "./reservations.ts";
import { TableNotFound } from "./tables.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * A Session is already running on the Table, so no other can start there:
 * someone else started it first. The Board shows it once it reloads.
 */
export class TableAlreadyPlaying extends Schema.TaggedError<TableAlreadyPlaying>()(
  "TableAlreadyPlaying",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Table's Table type has no Rate rules yet, so a Session there couldn't
 * be priced. A Member with `manage-rates` sets them on the Rates page.
 */
export class NoRateRules extends Schema.TaggedError<NoRateRules>()(
  "NoRateRules",
  { tableTypeName: TableTypeName },
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Package belongs to another Table type than the Table's, so it can't
 * start there. The start picker offers only the Table type's own Packages.
 */
export class PackageNotForTableType extends Schema.TaggedError<PackageNotForTableType>()(
  "PackageNotForTableType",
  { tableTypeName: TableTypeName },
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The Session already plays on the Table it would move to. */
export class AlreadyOnTable extends Schema.TaggedError<AlreadyOnTable>()(
  "AlreadyOnTable",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Venue keeps a Package session on its Table type (the "same Table type
 * only" answer to "move to another Table type"), so it can move only to
 * another Table of `tableTypeName`.
 */
export class PackageStaysOnTableType extends Schema.TaggedError<PackageStaysOnTableType>()(
  "PackageStaysOnTableType",
  { tableTypeName: TableTypeName },
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The Venue has no Session with this id. */
export class SessionNotFound extends Schema.TaggedError<SessionNotFound>()(
  "SessionNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** The Session already stopped: someone else stopped it first. */
export class SessionNotRunning extends Schema.TaggedError<SessionNotRunning>()(
  "SessionNotRunning",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Override of a Session's times was refused, so nothing changed: the
 * times would fall out of order, in the future, or too far from the ones
 * recorded. `segmentId` is the Segment it is about, and `message` says it in
 * plain words.
 */
export class SessionTimesRefused extends Schema.TaggedError<SessionTimesRefused>()(
  "SessionTimesRefused",
  {
    problem: SessionTimesProblem,
    segmentId: Schema.OptionFromNullOr(SegmentId),
    message: Schema.String,
  },
  { httpApiStatus: HttpStatus.fromLiteral("UnprocessableEntity") }
) {}

/**
 * An active Table type on the Board. Without Rate rules, no Session can
 * start on its Tables.
 */
export const BoardTableType = Schema.Struct({
  id: TableTypeId,
  name: TableTypeName,
  hasRateRules: Schema.Boolean,
});

export type BoardTableType = typeof BoardTableType.Type;

/**
 * A running Package session's Package, as it copied it when it started:
 * when it runs out by the server clock, when the Board warns (none when the
 * Venue doesn't warn), and its phase at the Board's `now`. A tablet moves
 * through the phases between reads with `packagePhaseAt`, from the server's
 * clock. `endedAtMove` says the Package ran out at a move to another Table
 * type, by the "the Package ends" answer.
 */
export const RunningPackage = Schema.Struct({
  packageId: PackageId,
  packageName: PackageName,
  minutes: Schema.Int,
  runsOutAt: Timestamp,
  warnsAt: Schema.OptionFromNullOr(Timestamp),
  endedAtMove: Schema.Boolean,
  phase: PackagePhase,
});

export type RunningPackage = typeof RunningPackage.Type;

/**
 * A Segment of a running Session, as the tablet prices it: its Table type,
 * the Rate rules version that prices it, and its times. The last one is
 * still running.
 */
export const RunningSegment = Schema.Struct({
  tableTypeId: TableTypeId,
  rateRulesVersion: RateRulesVersion,
  startedAt: Timestamp,
  endedAt: Schema.OptionFromNullOr(Timestamp),
});

export type RunningSegment = typeof RunningSegment.Type;

/**
 * The Session running on a Table. `minutes` and `estimate` are its time and
 * table time so far, in whole rupiah, priced by the pricing engine at the
 * Board's `now`: for a Package session, the Package's price and any
 * overtime. `pricedAs` and `segments` are what the engine priced, so a
 * tablet prices it again as time passes, with `estimateAt`.
 */
export const RunningSession = Schema.Struct({
  sessionId: SessionId,
  kind: Schema.Literals(["open", "package"]),
  startedAt: Timestamp,
  minutes: Schema.Int,
  estimate: Rupiah,
  package: Schema.OptionFromNullOr(RunningPackage),
  pricedAs: SessionKind,
  segments: Schema.Array(RunningSegment),
  /** Whether an Override changed any of its times. `startedAt` is the effective start. */
  timesOverridden: Schema.Boolean,
  /** Food and drinks: what the Orders on its Bill that aren't voided cost. */
  ordersTotal: Rupiah,
  /** The discount on its Bill, as given, which the Bill so far takes off. */
  discount: Schema.OptionFromNullOr(Discount),
});

export type RunningSession = typeof RunningSession.Type;

/**
 * An active Table on the Board, with its Table status, its running Session,
 * and its Reserved flag, which a Free or a Playing Table may carry.
 */
export const BoardTable = Schema.Struct({
  id: TableId,
  name: TableName,
  tableTypeId: TableTypeId,
  status: TableStatus,
  session: Schema.OptionFromNullOr(RunningSession),
  reservation: Schema.OptionFromNullOr(Reservation),
});

export type BoardTable = typeof BoardTable.Type;

/** A stopped Session that isn't paid yet, with its priced table time. */
export const AwaitingPayment = Schema.Struct({
  sessionId: SessionId,
  tableName: TableName,
  startedAt: Timestamp,
  stoppedAt: Timestamp,
  minutes: Schema.Int,
  tableTime: Rupiah,
  /**
   * Whether an Override changed any of its times. The times, minutes and
   * table time are the effective ones, priced again after the Override.
   */
  timesOverridden: Schema.Boolean,
  /** Food and drinks: what the Orders on its Bill that aren't voided cost. */
  ordersTotal: Rupiah,
});

export type AwaitingPayment = typeof AwaitingPayment.Type;

/** One version of a Table type's Rate rules, which prices running Segments. */
export const BoardRateRules = Schema.Struct({
  tableTypeId: TableTypeId,
  version: RateRulesVersion,
  rules: RateRules,
});

export type BoardRateRules = typeof BoardRateRules.Type;

/**
 * The Board: every active Table in the Venue's order with its Table status,
 * the newest Sessions awaiting payment, and the newest open Counter sales.
 * `now` is the server clock when the Board was read or pushed, so a tablet
 * counts running time from it, not from its own clock. Times show in the
 * Venue's `timeZone`. `pricing` and `rateRules` are what prices the running
 * Sessions: the Venue's pricing settings now, and every Rate rules version
 * their Segments use. The move picker reads `pricing.packageOnMove` to offer
 * only the Tables a Package session may move to.
 */
export const Board = Schema.Struct({
  now: Timestamp,
  timeZone: Schema.TimeZoneNamedFromString,
  tableTypes: Schema.Array(BoardTableType),
  tables: Schema.Array(BoardTable),
  /** The active Packages a Session can start with, as the Packages page orders them. */
  packages: Schema.Array(Package),
  /** The newest Sessions awaiting payment, newest first. */
  awaitingPayment: Schema.Array(AwaitingPayment),
  /** Whether more Sessions await payment than are listed. */
  moreAwaitingPayment: Schema.Boolean,
  /**
   * The newest open Counter sales, newest first. The "Awaiting payment"
   * list shows them beside the Sessions.
   */
  counterSales: Schema.Array(OpenCounterSale),
  /** Whether more Counter sales are open than are listed. */
  moreCounterSales: Schema.Boolean,
  pricing: PricingSettings,
  rateRules: Schema.Array(BoardRateRules),
});

export type Board = typeof Board.Type;

/**
 * A running Session's Segments as pricing reads them, each with the Rate
 * rules version from the Board that prices it.
 */
const pricedSegmentsOf = (
  board: Pick<Board, "rateRules">,
  session: Pick<RunningSession, "segments">
): readonly SessionSegment[] =>
  session.segments.map((segment) => {
    const version = board.rateRules.find(
      (rules) =>
        rules.tableTypeId === segment.tableTypeId &&
        rules.version === segment.rateRulesVersion
    );

    // The Board carries every version its Segments use, so this is a bug.
    if (version === undefined) {
      throw new Error(
        `The Board has no Rate rules version ${segment.rateRulesVersion} of ${segment.tableTypeId}`
      );
    }

    return {
      tableTypeId: segment.tableTypeId,
      startedAt: segment.startedAt,
      endedAt: segment.endedAt,
      rateRules: version.rules,
    };
  });

/**
 * A running Session's table time so far, at `until`, from the pricing engine:
 * each Segment by its own Rate rules version, with the Board's pricing
 * settings. The server prices `estimate` with it at the Board's `now`, and a
 * tablet prices it again as its clock ticks, so the estimate stays current
 * between pushes.
 */
export const estimateAt = (
  board: Pick<Board, "pricing" | "rateRules">,
  session: Pick<RunningSession, "pricedAs" | "segments">,
  until: DateTime.Utc
): TableTime =>
  priceTableTime({
    settings: board.pricing,
    kind: session.pricedAs,
    segments: pricedSegmentsOf(board, session),
    until,
  });

/**
 * A running Session's Bill so far, at `until`: the table time as
 * `estimateAt` prices it, food and drinks, then service charge, tax and
 * total rounding, with the Board's pricing settings and the discount on
 * its Bill, as `showBill` prices the Bill the server shows. The Board
 * carries only what the Orders cost, not each Order, so they are one Line
 * here. The discount, service charge and tax read only that sum, so the
 * total is the same.
 */
export const billEstimateAt = (
  board: Pick<Board, "pricing" | "rateRules">,
  session: Pick<
    RunningSession,
    "pricedAs" | "segments" | "ordersTotal" | "discount"
  >,
  until: DateTime.Utc
): Bill =>
  showBill({
    settings: board.pricing,
    billFor: {
      kind: "session",
      session: session.pricedAs,
      segments: pricedSegmentsOf(board, session),
      pricedWith: Option.none(),
    },
    orders:
      session.ordersTotal > 0
        ? [
            {
              label: "Food and drinks",
              quantity: 1,
              unitPrice: session.ordersTotal,
              voided: false,
            },
          ]
        : [],
    discount: session.discount,
    until,
  });

/**
 * What the VenueObject sends on a Board WebSocket. Today it is always the
 * whole Board: on connect and after every Command that changes it (#22).
 * The tag leaves room for smaller messages later.
 */
export const BoardPush = Schema.TaggedStruct("Board", { board: Board });

export type BoardPush = typeof BoardPush.Type;

/** A Board push as the WebSocket carries it: JSON text. */
export const BoardPushJson = Schema.fromJsonString(BoardPush);

/**
 * The text a tablet sends to check that its WebSocket is alive. The
 * VenueObject answers `pong` without waking (the hibernation API's
 * auto-response), so the check costs no duration.
 */
export const boardPing = "ping";

/** The answer to `boardPing`. */
export const boardPong = "pong";

/**
 * Close codes on the Board WebSocket. The VenueObject closes a socket whose
 * User is no longer a Member who may see the Board, and every socket when
 * the Venue is deleted. A tablet that sees either stops reconnecting.
 */
export const boardClosed = {
  notAllowed: 4403,
  venueGone: 4404,
} as const;

/** Where a tablet opens the live Board's WebSocket, under the app's origin. */
export const boardLivePath = (venueId: VenueId) =>
  `/api/venues/${venueId}/board/live`;

/** A Session just started, at `startedAt` by the server clock. */
export const StartedSession = Schema.Struct({
  sessionId: SessionId,
  segmentId: SegmentId,
  tableId: TableId,
  startedAt: Timestamp,
});

export type StartedSession = typeof StartedSession.Type;

/**
 * A Session just moved: its Segment on `fromTableId` ended and the next began
 * on `tableId`, both at `movedAt` by the server clock.
 */
export const MovedSession = Schema.Struct({
  sessionId: SessionId,
  segmentId: SegmentId,
  fromTableId: TableId,
  tableId: TableId,
  movedAt: Timestamp,
});

export type MovedSession = typeof MovedSession.Type;

/** What a Member sends to move a Session: the Free Table it moves to. */
export const MoveSessionInput = Schema.Struct({ tableId: TableId });

/**
 * A Session just stopped, awaiting payment, with its table time priced per
 * the Venue settings: the Lines and their total.
 */
export const StoppedSession = Schema.Struct({
  sessionId: SessionId,
  tableId: TableId,
  tableName: TableName,
  startedAt: Timestamp,
  stoppedAt: Timestamp,
  minutes: Schema.Int,
  billedMinutes: Schema.Int,
  tableTime: Rupiah,
  lines: Schema.Array(TableTimeLineView),
});

export type StoppedSession = typeof StoppedSession.Type;

/**
 * One Segment's times: as Qulo recorded them, from the server clock, and
 * as they are in force, after any Override. The end is empty while the
 * Segment runs. A Segment's end before the last is the next one's start.
 */
export const SegmentTimes = Schema.Struct({
  segmentId: SegmentId,
  tableName: TableName,
  recordedStartedAt: Timestamp,
  recordedEndedAt: Schema.OptionFromNullOr(Timestamp),
  startedAt: Timestamp,
  endedAt: Schema.OptionFromNullOr(Timestamp),
});

export type SegmentTimes = typeof SegmentTimes.Type;

/**
 * One Override of a Session's times: when it was made, by the server clock,
 * who made it (`actorName` is empty for an account that was deleted), why,
 * and each time it changed.
 */
export const TimesOverride = Schema.Struct({
  overriddenAt: Timestamp,
  actorId: UserId,
  actorName: Schema.OptionFromNullOr(Schema.String),
  reason: OverrideReason,
  changes: Schema.Array(OverriddenTime),
});

export type TimesOverride = typeof TimesOverride.Type;

/**
 * A Session's times and their history: each Segment's recorded and
 * effective times, and every Override, oldest first. A stopped Session also
 * carries its table time, priced with the effective times.
 */
export const SessionTimes = Schema.Struct({
  sessionId: SessionId,
  running: Schema.Boolean,
  segments: Schema.Array(SegmentTimes),
  overrides: Schema.Array(TimesOverride),
  tableTime: Schema.OptionFromNullOr(
    Schema.Struct({
      minutes: Schema.Int,
      billedMinutes: Schema.Int,
      tableTime: Rupiah,
    })
  ),
});

export type SessionTimes = typeof SessionTimes.Type;

/**
 * What a Member sends to fix a Session's times: each time to change, by its
 * Segment and edge, and why. The reason is trimmed, and required.
 */
export const OverrideSessionTimesInput = Schema.Struct({
  changes: Schema.NonEmptyArray(SessionTimeChange),
  reason: OverrideReasonInput,
});

/**
 * What a Member sends to start a Session: an Open session, or a Package
 * session with one of the active Packages of the Table's Table type.
 */
export const StartSessionInput = Schema.Struct({
  tableId: TableId,
  packageId: Schema.OptionFromOptionalNullOr(PackageId, {
    onNoneEncoding: null,
  }),
});

/** For every Member: the Board, and starting, moving and stopping Sessions on it. */
export class BoardApiGroup extends HttpApiGroup.make("board")
  .add(
    // The Board. Any Member may see it.
    HttpApiEndpoint.get("board", "/:venueId/board", {
      params: { venueId: VenueId },
      success: Board,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Starts an Open or a Package session on a Free Table, by the server clock.
    HttpApiEndpoint.post("startSession", "/:venueId/sessions", {
      params: { venueId: VenueId },
      payload: StartSessionInput,
      success: StartedSession,
      error: [
        VenueNotFound,
        NotAllowed,
        TableNotFound,
        TableAlreadyPlaying,
        NoRateRules,
        PackageNotFound,
        PackageNotForTableType,
      ],
    })
  )
  .add(
    // Moves a running Session to a Free Table: one Segment ends, the next starts.
    HttpApiEndpoint.post("moveSession", "/:venueId/sessions/:sessionId/move", {
      params: { venueId: VenueId, sessionId: SessionId },
      payload: MoveSessionInput,
      success: MovedSession,
      error: [
        VenueNotFound,
        NotAllowed,
        SessionNotFound,
        SessionNotRunning,
        AlreadyOnTable,
        TableNotFound,
        TableAlreadyPlaying,
        NoRateRules,
        PackageStaysOnTableType,
      ],
    })
  )
  .add(
    // Stops a running Session and prices its table time.
    HttpApiEndpoint.post("stopSession", "/:venueId/sessions/:sessionId/stop", {
      params: { venueId: VenueId, sessionId: SessionId },
      success: StoppedSession,
      error: [VenueNotFound, NotAllowed, SessionNotFound, SessionNotRunning],
    })
  )
  .add(
    // A Session's recorded and effective times, and every Override of them.
    // Any Member may see them, as they may see the Board.
    HttpApiEndpoint.get("sessionTimes", "/:venueId/sessions/:sessionId/times", {
      params: { venueId: VenueId, sessionId: SessionId },
      success: SessionTimes,
      error: [VenueNotFound, NotAllowed, SessionNotFound],
    })
  )
  .add(
    // An Override of a running or unpaid Session's times, with a reason.
    HttpApiEndpoint.post(
      "overrideSessionTimes",
      "/:venueId/sessions/:sessionId/times",
      {
        params: { venueId: VenueId, sessionId: SessionId },
        payload: OverrideSessionTimesInput,
        success: SessionTimes,
        error: [
          VenueNotFound,
          NotAllowed,
          SessionNotFound,
          SessionTimesRefused,
        ],
      }
    )
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
