import {
  Package,
  PackageId,
  PackageName,
  PackagePhase,
  Rupiah,
  SegmentId,
  SessionId,
  TableId,
  TableName,
  TableStatus,
  TableTimeLineView,
  TableTypeId,
  TableTypeName,
  Timestamp,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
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
 * clock.
 */
export const RunningPackage = Schema.Struct({
  packageId: PackageId,
  packageName: PackageName,
  minutes: Schema.Int,
  runsOutAt: Timestamp,
  warnsAt: Schema.OptionFromNullOr(Timestamp),
  phase: PackagePhase,
});

export type RunningPackage = typeof RunningPackage.Type;

/**
 * The Session running on a Table. `estimate` is its table time so far, in
 * whole rupiah, priced by the pricing engine at the Board's `now`: for a
 * Package session, the Package's price and any overtime.
 */
export const RunningSession = Schema.Struct({
  sessionId: SessionId,
  kind: Schema.Literals(["open", "package"]),
  startedAt: Timestamp,
  minutes: Schema.Int,
  estimate: Rupiah,
  package: Schema.OptionFromNullOr(RunningPackage),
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
});

export type AwaitingPayment = typeof AwaitingPayment.Type;

/**
 * The Board: every active Table in the Venue's order with its Table status,
 * and the newest Sessions awaiting payment. `now` is the server clock when
 * the Board was read, so a tablet counts running time from it, not from its
 * own clock. Times show in the Venue's `timeZone`.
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
});

export type Board = typeof Board.Type;

/** A Session just started, at `startedAt` by the server clock. */
export const StartedSession = Schema.Struct({
  sessionId: SessionId,
  segmentId: SegmentId,
  tableId: TableId,
  startedAt: Timestamp,
});

export type StartedSession = typeof StartedSession.Type;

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
 * What a Member sends to start a Session: an Open session, or a Package
 * session with one of the active Packages of the Table's Table type.
 */
export const StartSessionInput = Schema.Struct({
  tableId: TableId,
  packageId: Schema.OptionFromOptionalNullOr(PackageId, {
    onNoneEncoding: null,
  }),
});

/** For every Member: the Board, and starting and stopping Sessions on it. */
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
    // Stops a running Session and prices its table time.
    HttpApiEndpoint.post("stopSession", "/:venueId/sessions/:sessionId/stop", {
      params: { venueId: VenueId, sessionId: SessionId },
      success: StoppedSession,
      error: [VenueNotFound, NotAllowed, SessionNotFound, SessionNotRunning],
    })
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
