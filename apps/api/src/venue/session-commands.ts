import type { TimesOverride } from "@qulo/api";
import {
  Board,
  MovedSession,
  SessionTimes,
  StartedSession,
  StoppedSession,
} from "@qulo/api";
import type { SessionKind, TableTypeId } from "@qulo/domain";
import {
  BillId,
  can,
  CorrelationId,
  lineView,
  moveSession as moveSessionAction,
  OverrideReason,
  overrideSessionTimes as overrideSessionTimesAction,
  overrideTimes,
  PackageId,
  pricingSettingKeys,
  priceTableTime,
  SegmentId,
  SessionId,
  SessionMoved,
  SessionStarted,
  SessionStopped,
  SessionTimeChange,
  SessionTimesOverridden,
  SessionTimesProblem,
  startSession as startSessionAction,
  stopSession as stopSessionAction,
  TableId,
  TableTypeName,
  UserId,
  VenueId,
  viewBoard,
} from "@qulo/domain";
import { DateTime, Effect, Option, Result, Schema, Struct } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import { currentBoard } from "./board-feed.ts";
import {
  appendEvents,
  CommandRefused,
  iso,
  loadSettings,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import { insertBill, loadBillOfSession } from "./order-rows.ts";
import { loadPackages } from "./package-rows.ts";
import { loadRatesOf } from "./rate-rows.ts";
import { clearReservation } from "./reservation-commands.ts";
import type { StoredOverride, StoredSession } from "./session-rows.ts";
import {
  insertSession,
  insertTimeOverrides,
  loadOverridesOf,
  loadSegmentsOf,
  loadSessionPrice,
  pricedSegments,
  loadSession,
  loadTableName,
  loadVersionsOf,
  moveSessionRow,
  repriceSessionRow,
  stopSessionRow,
  tableInPlay,
  timeOverridesOf,
} from "./session-rows.ts";
import { envelopeOf } from "./table-commands.ts";
import { loadTables, loadTableTypes } from "./table-rows.ts";

/**
 * The Session can't start or stop.
 *
 * - `table-not-found`: no active Table has this id.
 * - `table-in-play`: a Session is already running on the Table.
 * - `session-not-found`: the Venue has no Session with this id.
 * - `session-not-running`: the Session already stopped.
 * - `package-not-found`: the Venue has no active Package with this id. It may
 *   be archived.
 * - `same-table`: the Session already plays on the Table it would move to.
 */
export class SessionRejected extends Schema.TaggedError<SessionRejected>()(
  "SessionRejected",
  {
    problem: Schema.Literals([
      "table-not-found",
      "table-in-play",
      "session-not-found",
      "session-not-running",
      "package-not-found",
      "same-table",
    ]),
  }
) {}

/** The Package belongs to another Table type than the Table's. */
export class PackageForOtherTableType extends Schema.TaggedError<PackageForOtherTableType>()(
  "PackageForOtherTableType",
  { tableTypeName: TableTypeName }
) {}

/**
 * The Venue keeps a Package session on its Table type ("same Table type
 * only"), so it can't move to a Table of another. `tableTypeName` is the
 * Table type it must stay on.
 */
export class PackageMoveRefused extends Schema.TaggedError<PackageMoveRefused>()(
  "PackageMoveRefused",
  { tableTypeName: TableTypeName }
) {}

/** The Table's Table type has no Rate rules yet, so no Session can start there. */
export class NoRateRulesYet extends Schema.TaggedError<NoRateRulesYet>()(
  "NoRateRulesYet",
  { tableTypeName: TableTypeName }
) {}

/**
 * An Override of a Session's times was refused, so nothing changed. See
 * `SessionTimesProblem`. `segmentId` is the Segment it is about.
 */
export class TimesRefused extends Schema.TaggedError<TimesRefused>()(
  "TimesRefused",
  {
    problem: SessionTimesProblem,
    segmentId: Schema.OptionFromNullOr(SegmentId),
  }
) {}

/** Read the Board, for any Member. */
export class ReadBoard extends Schema.Class<ReadBoard>("ReadBoard")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/**
 * Start Session on a Free Table, from the server clock: an Open session, or a
 * Package session with one of the Table type's active Packages.
 */
export class StartSession extends Schema.Class<StartSession>("StartSession")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  tableId: TableId,
  packageId: Schema.OptionFromNullOr(PackageId),
}) {}

/**
 * Stop Session: by its id, not its Table's, so a Board read before someone
 * else stopped it and started another can't stop the wrong one.
 */
export class StopSession extends Schema.Class<StopSession>("StopSession")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  sessionId: SessionId,
}) {}

/**
 * Move Session: by its id, to a Free Table. It moves from whichever Table it
 * plays on when the Command runs.
 */
export class MoveSession extends Schema.Class<MoveSession>("MoveSession")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  sessionId: SessionId,
  tableId: TableId,
}) {}

/** Read a Session's times and their Overrides, for any Member. */
export class ReadSessionTimes extends Schema.Class<ReadSessionTimes>(
  "ReadSessionTimes"
)({
  venueId: VenueId,
  actorId: UserId,
  sessionId: SessionId,
}) {}

/**
 * Override Session Times: change a running or unpaid Session's start, a
 * move, or its stop, with a reason. The recorded times stay.
 */
export class OverrideSessionTimes extends Schema.Class<OverrideSessionTimes>(
  "OverrideSessionTimes"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  sessionId: SessionId,
  changes: Schema.NonEmptyArray(SessionTimeChange),
  reason: OverrideReason,
}) {}

/** Names the Command in the logs, resolves the actor and checks `can()`. */
const allowed = Effect.fn("VenueObject.sessionAllowed")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  action:
    | typeof viewBoard
    | typeof startSessionAction
    | typeof moveSessionAction
    | typeof stopSessionAction,
  annotations: Readonly<Record<string, string>>
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, action, yield* loadVenueFacts()));
});

/** The Venue's pricing settings, as they are now. */
export const loadPricingSettings = Effect.fn("VenueObject.loadPricingSettings")(
  function* () {
    return Struct.pick(yield* loadSettings(), pricingSettingKeys);
  }
);

/**
 * The Board: every active Table in order with its Table status, its
 * Reserved flag, and the running Session's time and estimate, priced at the server's `now` by the
 * pricing engine with the Venue's settings as they are now. A Package
 * session's Table is Time's up once its Package runs out. With the active
 * Packages, for the start picker. It comes from the VenueObject's memory,
 * built from SQLite only after a Command changed it.
 */
export const readBoard = Effect.fn("VenueObject.readBoard")(function* (
  request: ReadBoard
) {
  yield* allowed(request, viewBoard, {});

  return yield* currentBoard();
}, Effect.scoped);

/** The name of a Table type, for a refusal. */
const tableTypeNameOf = Effect.fn("VenueObject.tableTypeNameOf")(function* (
  tableTypeId: TableTypeId
) {
  const tableType = (yield* loadTableTypes()).find(
    (type) => type.id === tableTypeId
  );

  return tableType?.name ?? TableTypeName.make("This Table type");
});

/**
 * What a new Session is priced as: Open, or a Package session that copies the
 * terms of one of the Table type's active Packages now, so editing or
 * archiving the Package later never changes it.
 */
const sessionKindFor = Effect.fn("VenueObject.sessionKindFor")(function* (
  packageId: Option.Option<PackageId>,
  tableTypeId: TableTypeId
) {
  if (Option.isNone(packageId)) {
    return { kind: "open" } satisfies SessionKind;
  }

  const found = (yield* loadPackages()).find(
    (candidate) => candidate.id === packageId.value
  );

  if (found === undefined) {
    return yield* new SessionRejected({ problem: "package-not-found" });
  }

  if (found.terms.tableTypeId !== tableTypeId) {
    return yield* new PackageForOtherTableType({
      tableTypeName: yield* tableTypeNameOf(tableTypeId),
    });
  }

  return {
    kind: "package",
    packageId: found.id,
    packageName: found.name,
    package: found.terms,
  } satisfies SessionKind;
});

/**
 * Start Session. In one transaction: the Table must be active and Free, its
 * Table type must have Rate rules, and a Package must be active and of that
 * Table type. Writes the Session, with the Package's terms copied for a
 * Package session, its first Segment with the Rate rules version in force
 * now, and `SessionStarted.v1`. A Reserved Table's flag is cleared, with
 * `TableReservationCleared.v1`. The VenueObject handles Commands one at a
 * time, so of two starts on one Table the second finds it playing.
 */
export const startSession = Effect.fn("VenueObject.startSession")(function* (
  command: StartSession
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  yield* allowed(command, startSessionAction, {
    correlation_id: command.correlationId,
    command: "StartSession",
    table_id: command.tableId,
    ...Option.match(command.packageId, {
      onNone: () => ({}),
      onSome: (packageId) => ({ package_id: packageId }),
    }),
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);
  const sessionId = SessionId.make(yield* random.uuidV7());
  const segmentId = SegmentId.make(yield* random.uuidV7());
  const billId = BillId.make(yield* random.uuidV7());

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const table = (yield* loadTables()).find(
        (candidate) => candidate.id === command.tableId
      );

      if (table === undefined) {
        return yield* new SessionRejected({ problem: "table-not-found" });
      }

      if (yield* tableInPlay(table.id)) {
        return yield* new SessionRejected({ problem: "table-in-play" });
      }

      const rates = yield* loadRatesOf(table.tableTypeId);

      if (Option.isNone(rates)) {
        return yield* new NoRateRulesYet({
          tableTypeName: yield* tableTypeNameOf(table.tableTypeId),
        });
      }

      const kind = yield* sessionKindFor(command.packageId, table.tableTypeId);

      yield* insertSession(
        {
          id: sessionId,
          kind,
          startedBy: command.actorId,
        },
        {
          id: segmentId,
          tableId: table.id,
          tableTypeId: table.tableTypeId,
          rateRulesVersion: rates.value.version,
        },
        iso(now)
      );
      // Every Session has exactly one Bill, from its start: its Orders go
      // there.
      yield* insertBill({ id: billId, sessionId, openedAt: iso(now) });

      yield* appendEvents([
        SessionStarted.make({
          ...envelope,
          payload: {
            sessionId,
            segmentId,
            tableId: table.id,
            tableTypeId: table.tableTypeId,
            rateRulesVersion: rates.value.version,
            session: kind,
          },
        }),
        // Starting clears the Table's Reserved flag, as its own Event.
        ...(yield* clearReservation({
          tableId: table.id,
          sessionId: Option.some(sessionId),
          command,
          now,
        })),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        session_id: sessionId,
      });
      yield* Effect.logInfo("Session started");

      return StartedSession.make({
        sessionId,
        segmentId,
        tableId: table.id,
        startedAt: now,
      });
    })
  );
}, Effect.scoped);

/**
 * Move Session. In one transaction: the Session must be running, the Table
 * must be another active, Free Table whose Table type has Rate rules, and a
 * Package session may change Table type only if the "move to another Table
 * type" Venue setting allows it. Ends the running Segment and starts the next
 * on the Table at the same server instant, with its Table type's Rate rules
 * version in force now, and writes `SessionMoved.v1`. The VenueObject
 * handles Commands one at a time, so of two moves to one Table the second
 * finds it playing.
 */
export const moveSession = Effect.fn("VenueObject.moveSession")(function* (
  command: MoveSession
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  yield* allowed(command, moveSessionAction, {
    correlation_id: command.correlationId,
    command: "MoveSession",
    session_id: command.sessionId,
    table_id: command.tableId,
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);
  const segmentId = SegmentId.make(yield* random.uuidV7());

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const session = yield* loadSession(command.sessionId);

      if (Option.isNone(session)) {
        return yield* new SessionRejected({ problem: "session-not-found" });
      }

      if (Option.isSome(session.value.stoppedAt)) {
        return yield* new SessionRejected({ problem: "session-not-running" });
      }

      const segments = yield* loadSegmentsOf(session.value.id);
      const running = segments.at(-1);

      // A running Session always has a running last Segment, so this is a bug.
      if (running === undefined || running.endedAt !== null) {
        return yield* Effect.die(
          new Error(`Session ${session.value.id} has no running Segment`)
        );
      }

      if (running.tableId === command.tableId) {
        return yield* new SessionRejected({ problem: "same-table" });
      }

      const table = (yield* loadTables()).find(
        (candidate) => candidate.id === command.tableId
      );

      if (table === undefined) {
        return yield* new SessionRejected({ problem: "table-not-found" });
      }

      if (yield* tableInPlay(table.id)) {
        return yield* new SessionRejected({ problem: "table-in-play" });
      }

      const settings = yield* loadSettings();

      if (
        session.value.kind.kind === "package" &&
        settings.packageOnMove === "same-type-only" &&
        table.tableTypeId !== running.tableTypeId
      ) {
        return yield* new PackageMoveRefused({
          tableTypeName: yield* tableTypeNameOf(running.tableTypeId),
        });
      }

      const rates = yield* loadRatesOf(table.tableTypeId);

      if (Option.isNone(rates)) {
        return yield* new NoRateRulesYet({
          tableTypeName: yield* tableTypeNameOf(table.tableTypeId),
        });
      }

      yield* moveSessionRow(
        running,
        {
          id: segmentId,
          tableId: table.id,
          tableTypeId: table.tableTypeId,
          rateRulesVersion: rates.value.version,
        },
        iso(now)
      );

      yield* appendEvents([
        SessionMoved.make({
          ...envelope,
          payload: {
            sessionId: session.value.id,
            endedSegmentId: running.id,
            fromTableId: running.tableId,
            segmentId,
            tableId: table.id,
            tableTypeId: table.tableTypeId,
            rateRulesVersion: rates.value.version,
          },
        }),
        // Moving onto a Table clears its Reserved flag, as its own Event.
        ...(yield* clearReservation({
          tableId: table.id,
          sessionId: Option.some(session.value.id),
          command,
          now,
        })),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        from_table_id: running.tableId,
      });
      yield* Effect.logInfo("Session moved");

      return MovedSession.make({
        sessionId: session.value.id,
        segmentId,
        fromTableId: running.tableId,
        tableId: table.id,
        movedAt: now,
      });
    })
  );
}, Effect.scoped);

/**
 * Stop Session. In one transaction: ends the running Segment at the server's
 * `now`, prices the table time with the pricing engine, each Segment by its
 * Rate rules version and the Venue's pricing settings as they are now, and
 * records the price and `SessionStopped.v1`. The Session is then awaiting
 * payment, and its Table is Free.
 */
export const stopSession = Effect.fn("VenueObject.stopSession")(function* (
  command: StopSession
) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(command, stopSessionAction, {
    correlation_id: command.correlationId,
    command: "StopSession",
    session_id: command.sessionId,
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const session = yield* loadSession(command.sessionId);

      if (Option.isNone(session)) {
        return yield* new SessionRejected({ problem: "session-not-found" });
      }

      if (Option.isSome(session.value.stoppedAt)) {
        return yield* new SessionRejected({ problem: "session-not-running" });
      }

      const segments = yield* loadSegmentsOf(session.value.id);
      const last = segments.at(-1);

      // A Session always starts with a Segment, so this is a bug.
      if (last === undefined) {
        return yield* Effect.die(
          new Error(`Session ${session.value.id} has no Segment`)
        );
      }

      const settings = yield* loadPricingSettings();
      const versions = yield* loadVersionsOf(segments);

      const priced = priceTableTime({
        settings,
        kind: session.value.kind,
        segments: pricedSegments(segments, versions),
        until: now,
      });

      yield* stopSessionRow({
        sessionId: session.value.id,
        stoppedAt: iso(now),
        stoppedBy: command.actorId,
        settings,
        minutes: priced.minutes,
        billedMinutes: priced.billedMinutes,
        tableTime: priced.amount,
      });

      yield* appendEvents([
        SessionStopped.make({
          ...envelope,
          payload: {
            sessionId: session.value.id,
            segmentId: last.id,
            tableId: last.tableId,
            minutes: priced.minutes,
            billedMinutes: priced.billedMinutes,
            tableTime: priced.amount,
            settings,
          },
        }),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        table_time: String(priced.amount),
      });
      yield* Effect.logInfo("Session stopped");

      // A table time Line prices one Segment, by its place in time order:
      // Segments follow each other, so that is their position.
      const names = yield* Effect.forEach(segments, (segment) =>
        loadTableName(segment.tableId)
      );

      return StoppedSession.make({
        sessionId: session.value.id,
        tableId: last.tableId,
        tableName: names.at(-1) ?? (yield* loadTableName(last.tableId)),
        // The effective start, after any Override.
        startedAt: segments[0]?.startedAt ?? session.value.startedAt,
        stoppedAt: now,
        minutes: priced.minutes,
        billedMinutes: priced.billedMinutes,
        tableTime: priced.amount,
        lines: priced.lines.map((line) =>
          line.kind === "table-time"
            ? {
                ...lineView(line),
                tableName: Option.fromNullishOr(names[line.segment]),
              }
            : lineView(line)
        ),
      });
    })
  );
}, Effect.scoped);

/**
 * Whether the Session's Bill is paid. Only a Correction changes a paid Bill
 * (ADR 0009), so an Override of its times is refused then. Checkout (#84)
 * records a Bill paid. Until then no Bill is paid.
 */
const billPaidOf = Effect.fn("VenueObject.billPaidOf")(function* (
  sessionId: SessionId
) {
  return Option.exists(
    yield* loadBillOfSession(sessionId),
    (bill) => bill.paid
  );
});

/**
 * The Overrides of one Session, one entry per Override, oldest first. Each
 * Override has one row per time it changed, under its Event's id. The
 * actor's name is left empty: only the Worker can read it, from D1.
 */
const overridesFrom = (rows: readonly StoredOverride[]): TimesOverride[] => {
  const byEvent = new Map<string, StoredOverride[]>();

  for (const row of rows) {
    byEvent.set(row.eventId, [...(byEvent.get(row.eventId) ?? []), row]);
  }

  return [...byEvent.values()].flatMap((changes) => {
    const [first] = changes;

    return first === undefined
      ? []
      : [
          {
            overriddenAt: first.overriddenAt,
            actorId: first.overriddenBy,
            actorName: Option.none(),
            reason: first.reason,
            changes: changes.map((change) => ({
              segmentId: change.segmentId,
              edge: change.edge,
              previous: change.previousAt,
              at: change.at,
            })),
          },
        ];
  });
};

/**
 * A Session's times: each Segment's recorded and effective times, every
 * Override of them, and a stopped Session's table time.
 */
const sessionTimesOf = Effect.fn("VenueObject.sessionTimesOf")(function* (
  session: StoredSession
) {
  const segments = yield* Effect.forEach(
    yield* loadSegmentsOf(session.id),
    (segment) =>
      Effect.map(loadTableName(segment.tableId), (tableName) => ({
        ...segment,
        tableName,
      }))
  );

  return SessionTimes.make({
    sessionId: session.id,
    running: Option.isNone(session.stoppedAt),
    segments: segments.map((segment) => ({
      segmentId: segment.id,
      tableName: segment.tableName,
      recordedStartedAt: segment.recordedStartedAt,
      recordedEndedAt: Option.fromNullishOr(segment.recordedEndedAt),
      startedAt: segment.startedAt,
      endedAt: Option.fromNullishOr(segment.endedAt),
    })),
    overrides: overridesFrom(yield* loadOverridesOf([session.id])),
    tableTime: yield* loadSessionPrice(session.id),
  });
});

/** A Session by its id, or `session-not-found`. */
const requireSession = Effect.fn("VenueObject.requireSession")(function* (
  sessionId: SessionId
) {
  const session = yield* loadSession(sessionId);

  if (Option.isNone(session)) {
    return yield* new SessionRejected({ problem: "session-not-found" });
  }

  return session.value;
});

/**
 * Read a Session's times: each Segment's recorded and effective times, and
 * every Override with who made it and why. Any Member who may see the
 * Board may see them.
 */
export const readSessionTimes = Effect.fn("VenueObject.readSessionTimes")(
  function* (request: ReadSessionTimes) {
    yield* allowed(request, viewBoard, { session_id: request.sessionId });

    return yield* sessionTimesOf(yield* requireSession(request.sessionId));
  },
  Effect.scoped
);

/**
 * Override Session Times. In one transaction: the Session must exist and
 * its Bill must not be paid, checked by `can()` with the Permission. The
 * changes must keep the times in order (`overrideTimes`). Each changed time
 * is a row in `session_time_overrides`, and the recorded times stay. A
 * stopped Session is priced again with the effective times: each Segment by
 * the Rate rules version in force when it first started, and the Venue's
 * pricing settings as they are now. Writes
 * `SessionTimesOverridden.v1`, which changes the Board.
 */
export const overrideSessionTimes = Effect.fn(
  "VenueObject.overrideSessionTimes"
)(function* (command: OverrideSessionTimes) {
  const sql = yield* SqlClient.SqlClient;

  yield* WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "OverrideSessionTimes",
    session_id: command.sessionId,
  });

  const actor = yield* actorOf(command.actorId);
  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const session = yield* requireSession(command.sessionId);

      yield* refuseUnless(
        can(
          actor,
          overrideSessionTimesAction(yield* billPaidOf(session.id)),
          yield* loadVenueFacts()
        )
      );

      const segments = yield* loadSegmentsOf(session.id);

      const outcome = overrideTimes({
        segments: segments.map((segment) => ({
          id: segment.id,
          startedAt: segment.recordedStartedAt,
          endedAt: Option.fromNullishOr(segment.recordedEndedAt),
        })),
        overrides: timeOverridesOf(yield* loadOverridesOf([session.id])),
        changes: command.changes,
        now,
      });

      if (Result.isFailure(outcome)) {
        return yield* new TimesRefused(outcome.failure);
      }

      const { changes } = outcome.success;

      yield* insertTimeOverrides({
        eventId: envelope.id,
        sessionId: session.id,
        changes,
        reason: command.reason,
        overriddenBy: command.actorId,
        overriddenAt: iso(now),
      });

      const repriced = yield* Option.match(session.stoppedAt, {
        onNone: () => Effect.succeedNone,
        onSome: () =>
          Effect.gen(function* () {
            const effective = yield* loadSegmentsOf(session.id);
            const settings = yield* loadPricingSettings();

            const priced = priceTableTime({
              settings,
              kind: session.kind,
              segments: pricedSegments(
                effective,
                yield* loadVersionsOf(effective)
              ),
              until: now,
            });

            const price = {
              minutes: priced.minutes,
              billedMinutes: priced.billedMinutes,
              tableTime: priced.amount,
              settings,
            };

            yield* repriceSessionRow({ sessionId: session.id, ...price });

            return Option.some(price);
          }),
      });

      const [first, ...rest] = changes;

      // overrideTimes refuses an Override that changes nothing, so this is a bug.
      if (first === undefined) {
        return yield* Effect.die(new Error("An Override changed no time"));
      }

      yield* appendEvents([
        SessionTimesOverridden.make({
          ...envelope,
          payload: {
            sessionId: session.id,
            reason: command.reason,
            changes: [first, ...rest],
            repriced,
          },
        }),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        changes: String(changes.length),
      });
      yield* Effect.logInfo("Session times overridden");

      return yield* sessionTimesOf(session);
    })
  );
}, Effect.scoped);

/** Any refusal a Session call can answer with, besides its value. */
type Refusal =
  | CommandRefused
  | VenueGone
  | SessionRejected
  | NoRateRulesYet
  | PackageForOtherTableType
  | PackageMoveRefused
  | TimesRefused;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof SessionRejected ||
  failure instanceof NoRateRulesYet ||
  failure instanceof PackageForOtherTableType ||
  failure instanceof PackageMoveRefused ||
  failure instanceof TimesRefused;

/**
 * What a Session call answers across the VenueObject's RPC boundary: its
 * value, or why it was refused. `to` runs inside the VenueObject, where any
 * other failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    SessionRejected,
    NoRateRulesYet,
    PackageForOtherTableType,
    PackageMoveRefused,
    TimesRefused,
  ]);

  const encode = Schema.encodeEffect(schema);
  const decode = Schema.decodeEffect(schema);

  const refusalOf = (encoded: typeof schema.Encoded) =>
    decode(encoded).pipe(
      Effect.orDie,
      Effect.flatMap((decoded) =>
        decoded._tag === "Done"
          ? Effect.die(new Error("A Done outcome is not a refusal"))
          : Effect.fail(decoded)
      )
    );

  return {
    to: <E, R>(effect: Effect.Effect<A, Refusal | E, R>) =>
      requireVenue().pipe(
        Effect.andThen(effect),
        Effect.map((done) => ({ _tag: "Done" as const, value: done })),
        Effect.catchIf(
          (failure): failure is Refusal => isRefusal(failure),
          Effect.succeed
        ),
        Effect.flatMap(encode),
        Effect.orDie
      ),
    from: (encoded: typeof schema.Encoded) =>
      decode(encoded).pipe(
        Effect.orDie,
        Effect.flatMap((decoded) =>
          decoded._tag === "Done"
            ? Effect.succeed(decoded.value)
            : Effect.fail(decoded)
        )
      ),
    /**
     * The value as the VenueObject encoded it, for a read the Worker only
     * passes on. It skips decoding the value and encoding it again.
     */
    fromEncoded: (encoded: typeof schema.Encoded) =>
      encoded._tag === "Done"
        ? Effect.succeed(encoded.value)
        : refusalOf(encoded),
  };
};

export const BoardOutcome = outcomeOf(Board);

export const StartedSessionOutcome = outcomeOf(StartedSession);

export const MovedSessionOutcome = outcomeOf(MovedSession);

export const StoppedSessionOutcome = outcomeOf(StoppedSession);

export const SessionTimesOutcome = outcomeOf(SessionTimes);
