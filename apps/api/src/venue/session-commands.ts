import type { BoardTable, RunningPackage } from "@qulo/api";
import { Board, StartedSession, StoppedSession } from "@qulo/api";
import type {
  SessionKind,
  SessionSegment,
  VenueSettings,
  TableTypeId,
} from "@qulo/domain";
import {
  can,
  CorrelationId,
  lineView,
  packageClockOf,
  PackageId,
  packagePhaseAt,
  pricingSettingKeys,
  priceTableTime,
  runningTableStatus,
  SegmentId,
  SessionId,
  SessionStarted,
  SessionStopped,
  startSession as startSessionAction,
  stopSession as stopSessionAction,
  TableId,
  TableTypeName,
  UserId,
  VenueId,
  viewBoard,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema, Struct } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import { actorOf } from "./actors.ts";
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
import { loadPackages } from "./package-rows.ts";
import { loadRatesOf } from "./rate-rows.ts";
import { clearReservation, loadReservations } from "./reservation-commands.ts";
import type { StoredSegment } from "./session-rows.ts";
import {
  insertSession,
  loadAwaitingPayment,
  loadRunningSegments,
  loadRunningSessions,
  loadSegmentsOf,
  loadSession,
  loadTableName,
  loadTableTypesWithRates,
  loadVersionsOf,
  stopSessionRow,
  tableInPlay,
  versionKey,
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
    ]),
  }
) {}

/** The Package belongs to another Table type than the Table's. */
export class PackageForOtherTableType extends Schema.TaggedError<PackageForOtherTableType>()(
  "PackageForOtherTableType",
  { tableTypeName: TableTypeName }
) {}

/** The Table's Table type has no Rate rules yet, so no Session can start there. */
export class NoRateRulesYet extends Schema.TaggedError<NoRateRulesYet>()(
  "NoRateRulesYet",
  { tableTypeName: TableTypeName }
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
 * How many Sessions awaiting payment the Board lists. One more is read, to
 * tell whether there are more. Until checkout (M3) pays them, they only grow,
 * so the list stays a small, fixed read.
 */
export const awaitingPaymentShown = 10;

/** Names the Command in the logs, resolves the actor and checks `can()`. */
const allowed = Effect.fn("VenueObject.sessionAllowed")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  action:
    | typeof viewBoard
    | typeof startSessionAction
    | typeof stopSessionAction,
  annotations: Readonly<Record<string, string>>
) {
  yield* Effect.annotateLogsScoped({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, action, yield* loadVenueFacts()));
});

/** The Venue's pricing settings, as they are now. */
const loadPricingSettings = Effect.fn("VenueObject.loadPricingSettings")(
  function* () {
    return Struct.pick(yield* loadSettings(), pricingSettingKeys);
  }
);

/** Segments as pricing reads them, each with its Rate rules version. */
const pricedSegments = (
  segments: readonly StoredSegment[],
  versions: ReadonlyMap<string, SessionSegment["rateRules"]>
): readonly SessionSegment[] =>
  segments.map((segment) => {
    const rateRules = versions.get(
      versionKey(segment.tableTypeId, segment.rateRulesVersion)
    );

    // The foreign key keeps every Segment's version, so this is a bug.
    if (rateRules === undefined) {
      throw new Error(`No Rate rules version for Segment ${segment.id}`);
    }

    return {
      tableTypeId: segment.tableTypeId,
      startedAt: segment.startedAt,
      endedAt: Option.fromNullishOr(segment.endedAt),
      rateRules,
    };
  });

/**
/**
 * A running Package session's Package as the Board shows it: when it runs
 * out and warns, by the Venue's settings now, and its phase at `now`. None
 * for an Open session.
 */
const runningPackageOf = (
  kind: SessionKind,
  segments: readonly SessionSegment[],
  settings: Pick<VenueSettings, "packageOnMove" | "packageWarningMinutes">,
  now: DateTime.Utc
): Option.Option<RunningPackage> => {
  if (kind.kind === "open") {
    return Option.none();
  }

  return Option.map(
    packageClockOf(segments, kind.package, settings),
    (clock) => ({
      packageId: kind.packageId,
      packageName: kind.packageName,
      minutes: kind.package.minutes,
      runsOutAt: clock.runsOutAt,
      warnsAt: clock.warnsAt,
      phase: packagePhaseAt(clock, now),
    })
  );
};

/**
 * The Board: every active Table in order with its Table status, its
 * Reserved flag, and the running Session's time and estimate, priced at the
 * server's `now` by the pricing engine with the Venue's settings as they are
 * now. A Package session's Table is Time's up once its Package runs out.
 * With the active Packages, for the start picker. Read in one transaction,
 * so a Command can't land halfway through.
 */
export const readBoard = Effect.fn("VenueObject.readBoard")(function* (
  request: ReadBoard
) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(request, viewBoard, {});

  const now = yield* DateTime.now;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const settings = yield* loadSettings();
      const pricing = Struct.pick(settings, pricingSettingKeys);
      const tableTypes = yield* loadTableTypes();
      const withRates = yield* loadTableTypesWithRates();
      const tables = yield* loadTables();
      const sessions = yield* loadRunningSessions();
      const segments = yield* loadRunningSegments();
      const versions = yield* loadVersionsOf(segments);
      const awaiting = yield* loadAwaitingPayment(awaitingPaymentShown + 1);
      const packages = yield* loadPackages();
      const reservations = yield* loadReservations();

      const running = new Map(
        segments.flatMap((segment) =>
          segment.endedAt === null ? [[segment.tableId, segment] as const] : []
        )
      );

      const boardTable = (table: (typeof tables)[number]): BoardTable => {
        const segment = running.get(table.id);
        const reservation = Option.fromNullishOr(reservations.get(table.id));

        const session =
          segment === undefined ? undefined : sessions.get(segment.sessionId);

        if (segment === undefined || session === undefined) {
          return {
            id: table.id,
            name: table.name,
            tableTypeId: table.tableTypeId,
            status: "free",
            session: Option.none(),
            reservation,
          };
        }

        const played = pricedSegments(
          segments.filter((one) => one.sessionId === session.id),
          versions
        );

        const estimate = priceTableTime({
          settings: pricing,
          kind: session.kind,
          segments: played,
          until: now,
        });

        const packageNow = runningPackageOf(
          session.kind,
          played,
          settings,
          now
        );

        return {
          id: table.id,
          name: table.name,
          tableTypeId: table.tableTypeId,
          status: runningTableStatus(
            Option.map(packageNow, (found) => found.phase)
          ),
          session: Option.some({
            sessionId: session.id,
            kind: session.kind.kind,
            startedAt: session.startedAt,
            minutes: estimate.minutes,
            estimate: estimate.amount,
            package: packageNow,
          }),
          reservation,
        };
      };

      return Board.make({
        now,
        timeZone: settings.timeZone,
        tableTypes: tableTypes.map((type) => ({
          id: type.id,
          name: type.name,
          hasRateRules: withRates.has(type.id),
        })),
        tables: tables.map(boardTable),
        packages,
        awaitingPayment: awaiting.slice(0, awaitingPaymentShown),
        moreAwaitingPayment: awaiting.length > awaitingPaymentShown,
      });
    })
  );
}, Effect.scoped);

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
    const tableType = (yield* loadTableTypes()).find(
      (type) => type.id === tableTypeId
    );

    return yield* new PackageForOtherTableType({
      tableTypeName: tableType?.name ?? TableTypeName.make("This Table type"),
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
        const tableType = (yield* loadTableTypes()).find(
          (type) => type.id === table.tableTypeId
        );

        return yield* new NoRateRulesYet({
          tableTypeName:
            tableType?.name ?? TableTypeName.make("This Table type"),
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
          startedAt: now,
        },
        iso(now)
      );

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

      yield* Effect.annotateLogsScoped({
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

      yield* Effect.annotateLogsScoped({
        event_id: envelope.id,
        table_time: String(priced.amount),
      });
      yield* Effect.logInfo("Session stopped");

      return StoppedSession.make({
        sessionId: session.value.id,
        tableId: last.tableId,
        tableName: yield* loadTableName(last.tableId),
        startedAt: session.value.startedAt,
        stoppedAt: now,
        minutes: priced.minutes,
        billedMinutes: priced.billedMinutes,
        tableTime: priced.amount,
        lines: priced.lines.map(lineView),
      });
    })
  );
}, Effect.scoped);

/** Any refusal a Session call can answer with, besides its value. */
type Refusal =
  | CommandRefused
  | VenueGone
  | SessionRejected
  | NoRateRulesYet
  | PackageForOtherTableType;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof SessionRejected ||
  failure instanceof NoRateRulesYet ||
  failure instanceof PackageForOtherTableType;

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
  ]);

  const encode = Schema.encodeEffect(schema);
  const decode = Schema.decodeEffect(schema);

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
  };
};

export const BoardOutcome = outcomeOf(Board);

export const StartedSessionOutcome = outcomeOf(StartedSession);

export const StoppedSessionOutcome = outcomeOf(StoppedSession);
