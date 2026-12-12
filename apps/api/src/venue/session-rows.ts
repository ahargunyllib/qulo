import type {
  OverriddenTime,
  RateRules,
  SessionKind as SessionKindType,
  SessionSegment,
  TimeOverride,
} from "@qulo/domain";
import {
  effectiveTimes,
  OverrideReason,
  PackageId,
  PackageName,
  PackageTerms,
  PricingSettings,
  rateRulesOf,
  RateRulesVersion,
  Rupiah,
  SegmentId,
  SessionId,
  TableId,
  TableName,
  TableTypeId,
  TimeEdge,
  Timestamp,
  UserId,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { StoredRules } from "./rate-rows.ts";

/** What a Package session keeps in the `package` column, as JSON (#60). */
const StoredPackage = Schema.fromJsonString(
  Schema.Struct({
    packageId: PackageId,
    packageName: PackageName,
    package: PackageTerms,
  })
);

const encodePackage = Schema.encodeSync(StoredPackage);

const encodePricingSettings = Schema.encodeSync(
  Schema.fromJsonString(PricingSettings)
);

const SessionRow = Schema.Struct({
  id: SessionId,
  kind: Schema.Literals(["open", "package"]),
  package: Schema.NullOr(StoredPackage),
  startedAt: Timestamp,
  stoppedAt: Schema.NullOr(Timestamp),
});

/** A Session as its row keeps it. */
export interface StoredSession {
  readonly id: SessionId;
  readonly kind: SessionKindType;
  readonly startedAt: DateTime.Utc;
  readonly stoppedAt: Option.Option<DateTime.Utc>;
}

const sessionOf = (row: typeof SessionRow.Type): StoredSession => ({
  id: row.id,
  kind:
    row.kind === "package" && row.package !== null
      ? { kind: "package", ...row.package }
      : { kind: "open" },
  startedAt: row.startedAt,
  stoppedAt: Option.fromNullishOr(row.stoppedAt),
});

const SegmentRow = Schema.Struct({
  id: SegmentId,
  sessionId: SessionId,
  position: Schema.Int,
  tableId: TableId,
  tableTypeId: TableTypeId,
  rateRulesVersion: RateRulesVersion,
  startedAt: Timestamp,
  endedAt: Schema.NullOr(Timestamp),
});

/**
 * A Segment as pricing and the Board use it, with the Rate rules version that
 * prices it. `startedAt` and `endedAt` are the effective times: the recorded
 * ones, unless an Override replaced them. The recorded ones stay beside them.
 */
export interface StoredSegment extends Omit<
  typeof SegmentRow.Type,
  "startedAt" | "endedAt"
> {
  readonly startedAt: DateTime.Utc;
  readonly endedAt: DateTime.Utc | null;
  readonly recordedStartedAt: DateTime.Utc;
  readonly recordedEndedAt: DateTime.Utc | null;
  /** Whether an Override replaced its start or its end. */
  readonly overridden: boolean;
}

const OverrideRow = Schema.Struct({
  eventId: Schema.String,
  sessionId: SessionId,
  segmentId: SegmentId,
  edge: TimeEdge,
  previousAt: Timestamp,
  at: Timestamp,
  reason: OverrideReason,
  overriddenBy: UserId,
  overriddenAt: Timestamp,
});

/** One time an Override replaced, as its row keeps it. */
export type StoredOverride = typeof OverrideRow.Type;

/**
 * The Overrides of these Sessions' times, oldest first, so the newest of
 * each time wins.
 */
export const loadOverridesOf = Effect.fn("VenueObject.loadOverridesOf")(
  function* (sessionIds: readonly SessionId[]) {
    const sql = yield* SqlClient.SqlClient;

    if (sessionIds.length === 0) {
      return [];
    }

    return yield* SqlSchema.findAll({
      Request: Schema.Array(SessionId),
      Result: OverrideRow,
      execute: (ids) => sql`
        SELECT event_id, session_id, segment_id, edge, previous_at, at, reason,
               overridden_by, overridden_at
        FROM session_time_overrides WHERE session_id IN ${sql.in(ids)}
        ORDER BY event_id`,
    })(sessionIds);
  }
);

/**
 * Segment rows, in order within each Session, with their effective times
 * from these Overrides.
 */
const withEffectiveTimes = (
  rows: readonly (typeof SegmentRow.Type)[],
  overrides: readonly StoredOverride[]
): readonly StoredSegment[] => {
  const sessionIds = [...new Set(rows.map((row) => row.sessionId))];

  return sessionIds.flatMap((sessionId) => {
    const own = rows.filter((row) => row.sessionId === sessionId);

    const times = effectiveTimes(
      own.map((row) => ({
        id: row.id,
        startedAt: row.startedAt,
        endedAt: Option.fromNullishOr(row.endedAt),
      })),
      overrides.filter((override) => override.sessionId === sessionId)
    );

    return own.map((row, index): StoredSegment => {
      const time = times[index];

      // effectiveTimes keeps one entry per Segment, so this is a bug.
      if (time === undefined) {
        throw new Error(`No effective times for Segment ${row.id}`);
      }

      return {
        ...row,
        startedAt: time.startedAt,
        endedAt: Option.getOrNull(time.endedAt),
        recordedStartedAt: row.startedAt,
        recordedEndedAt: row.endedAt,
        overridden: time.startOverridden || time.endOverridden,
      };
    });
  });
};

const VersionRow = Schema.Struct({
  tableTypeId: TableTypeId,
  version: RateRulesVersion,
  rules: StoredRules,
});

/** Where a Table type's Rate rules version is kept in a map. */
export const versionKey = (tableTypeId: TableTypeId, version: number) =>
  `${tableTypeId}@${version}`;

/**
 * Whether a Session's Segment is running on the Table. A Table with one is
 * Playing: no other Session can start there, and it can't be archived or
 * moved to another Table type.
 */
export const tableInPlay = Effect.fn("VenueObject.tableInPlay")(function* (
  tableId: TableId
) {
  const sql = yield* SqlClient.SqlClient;

  const found = yield* SqlSchema.findOneOption({
    Request: TableId,
    Result: Schema.Struct({ id: SegmentId }),
    execute: (id) => sql`
      SELECT id FROM segments WHERE table_id = ${id} AND ended_at IS NULL`,
  })(tableId);

  return Option.isSome(found);
});

/** One Session, running or stopped, if the Venue has it. */
export const loadSession = Effect.fn("VenueObject.loadSession")(function* (
  sessionId: SessionId
) {
  const sql = yield* SqlClient.SqlClient;

  const row = yield* SqlSchema.findOneOption({
    Request: SessionId,
    Result: SessionRow,
    execute: (id) => sql`
      SELECT id, kind, package, started_at, stopped_at FROM sessions
      WHERE id = ${id}`,
  })(sessionId);

  return Option.map(row, sessionOf);
});

/** Every running Session, by id. */
export const loadRunningSessions = Effect.fn("VenueObject.loadRunningSessions")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: SessionRow,
      execute: () => sql`
        SELECT id, kind, package, started_at, stopped_at FROM sessions
        WHERE id IN (SELECT session_id FROM segments WHERE ended_at IS NULL)`,
    })(undefined);

    return new Map(rows.map((row) => [row.id, sessionOf(row)]));
  }
);

/** The Segments of one Session, in order, with their effective times. */
export const loadSegmentsOf = Effect.fn("VenueObject.loadSegmentsOf")(
  function* (sessionId: SessionId) {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: SessionId,
      Result: SegmentRow,
      execute: (id) => sql`
        SELECT id, session_id, position, table_id, table_type_id,
               rate_rules_version, started_at, ended_at
        FROM segments WHERE session_id = ${id}
        ORDER BY position`,
    })(sessionId);

    return withEffectiveTimes(rows, yield* loadOverridesOf([sessionId]));
  }
);

/**
 * Every Segment of every running Session, ended ones too, so a Session that
 * moved is estimated whole. In order within each Session, with their
 * effective times.
 */
export const loadRunningSegments = Effect.fn("VenueObject.loadRunningSegments")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: SegmentRow,
      execute: () => sql`
      SELECT id, session_id, position, table_id, table_type_id,
             rate_rules_version, started_at, ended_at
      FROM segments
      WHERE session_id IN (SELECT session_id FROM segments WHERE ended_at IS NULL)
      ORDER BY session_id, position`,
    })(undefined);

    return withEffectiveTimes(
      rows,
      yield* loadOverridesOf([...new Set(rows.map((row) => row.sessionId))])
    );
  }
);

/**
 * The Rate rules versions that price these Segments, each read and decoded
 * once, by `versionKey`.
 */
export const loadVersionsOf = Effect.fn("VenueObject.loadVersionsOf")(
  function* (segments: readonly StoredSegment[]) {
    const sql = yield* SqlClient.SqlClient;

    const wanted = [
      ...new Set(
        segments.map((segment) =>
          versionKey(segment.tableTypeId, segment.rateRulesVersion)
        )
      ),
    ];

    if (wanted.length === 0) {
      return new Map<string, RateRules>();
    }

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Array(Schema.String),
      Result: VersionRow,
      execute: (keys) => sql`
        SELECT table_type_id, version, rules FROM rate_rules
        WHERE table_type_id || '@' || version IN ${sql.in(keys)}`,
    })(wanted);

    return new Map(
      rows.map((row) => [
        versionKey(row.tableTypeId, row.version),
        rateRulesOf(row.rules),
      ])
    );
  }
);

/** The ids of the active Table types that have Rate rules. */
export const loadTableTypesWithRates = Effect.fn(
  "VenueObject.loadTableTypesWithRates"
)(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ id: TableTypeId }),
    execute: () => sql`
      SELECT t.id FROM table_types t
      WHERE t.archived_at IS NULL
        AND EXISTS (SELECT 1 FROM rate_rules r WHERE r.table_type_id = t.id)`,
  })(undefined);

  return new Set(rows.map((row) => row.id));
});

const AwaitingRow = Schema.Struct({
  sessionId: SessionId,
  tableName: TableName,
  firstSegmentId: SegmentId,
  lastSegmentId: SegmentId,
  startedAt: Timestamp,
  stoppedAt: Timestamp,
  minutes: Schema.Int,
  tableTime: Rupiah,
});

/**
 * The newest stopped Sessions awaiting payment, at most `limit`, newest first
 * by the recorded stop, each named by the Table of its last Segment. Their
 * start and stop are the effective ones, and the minutes and table time were
 * priced with them. A paid Session leaves the list. The read starts from
 * the index of unpaid Bills, so it never walks the paid Sessions.
 */
export const loadAwaitingPayment = Effect.fn("VenueObject.loadAwaitingPayment")(
  function* (limit: number) {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Int,
      Result: AwaitingRow,
      execute: (most) => sql`
        SELECT s.id AS session_id, t.name AS table_name,
               (SELECT id FROM segments WHERE session_id = s.id AND position = 0)
                 AS first_segment_id,
               g.id AS last_segment_id, s.started_at, s.stopped_at, s.minutes,
               s.table_time
        FROM bills b
        JOIN sessions s ON s.id = b.session_id
        JOIN segments g ON g.session_id = s.id
          AND g.position = (SELECT MAX(position) FROM segments WHERE session_id = s.id)
        JOIN tables t ON t.id = g.table_id
        WHERE b.session_id IS NOT NULL AND b.paid_at IS NULL
          AND s.stopped_at IS NOT NULL
        ORDER BY s.stopped_at DESC, s.id DESC
        LIMIT ${most}`,
    })(limit);

    const overrides = yield* loadOverridesOf(rows.map((row) => row.sessionId));

    /** The newest Override of one time, if any. Overrides are oldest first. */
    const latest = (segmentId: SegmentId, edge: TimeEdge) =>
      overrides.findLast(
        (override) => override.segmentId === segmentId && override.edge === edge
      )?.at;

    return rows.map((row) => ({
      sessionId: row.sessionId,
      tableName: row.tableName,
      startedAt: latest(row.firstSegmentId, "start") ?? row.startedAt,
      stoppedAt: latest(row.lastSegmentId, "end") ?? row.stoppedAt,
      minutes: row.minutes,
      tableTime: row.tableTime,
      timesOverridden: overrides.some(
        (override) => override.sessionId === row.sessionId
      ),
    }));
  }
);

/** The name of a Table, archived or not. */
export const loadTableName = Effect.fn("VenueObject.loadTableName")(function* (
  tableId: TableId
) {
  const sql = yield* SqlClient.SqlClient;

  const row = yield* SqlSchema.findOne({
    Request: TableId,
    Result: Schema.Struct({ name: TableName }),
    execute: (id) => sql`SELECT name FROM tables WHERE id = ${id}`,
  })(tableId);

  return row.name;
});

/**
 * Adds a Session and its first Segment. Call it inside the Command's
 * transaction.
 */
export const insertSession = Effect.fn("VenueObject.insertSession")(function* (
  session: {
    readonly id: SessionId;
    readonly kind: SessionKindType;
    readonly startedBy: string;
  },
  segment: Pick<
    StoredSegment,
    "id" | "tableId" | "tableTypeId" | "rateRulesVersion"
  >,
  startedAt: string
) {
  const sql = yield* SqlClient.SqlClient;
  const { kind } = session;

  yield* sql`INSERT INTO sessions ${sql.insert({
    id: session.id,
    kind: kind.kind,
    package:
      kind.kind === "package"
        ? encodePackage({
            packageId: kind.packageId,
            packageName: kind.packageName,
            package: kind.package,
          })
        : null,
    startedAt,
    startedBy: session.startedBy,
  })}`;

  yield* sql`INSERT INTO segments ${sql.insert({
    id: segment.id,
    sessionId: session.id,
    position: 0,
    tableId: segment.tableId,
    tableTypeId: segment.tableTypeId,
    rateRulesVersion: segment.rateRulesVersion,
    startedAt,
  })}`;
});

/**
 * Stops a Session: ends its running Segment and records the price. Call it
 * inside the Command's transaction.
 */
export const stopSessionRow = Effect.fn("VenueObject.stopSessionRow")(
  function* (stop: {
    readonly sessionId: SessionId;
    readonly stoppedAt: string;
    readonly stoppedBy: string;
    readonly settings: PricingSettings;
    readonly minutes: number;
    readonly billedMinutes: number;
    readonly tableTime: number;
  }) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`UPDATE segments SET ended_at = ${stop.stoppedAt}
               WHERE session_id = ${stop.sessionId} AND ended_at IS NULL`;

    yield* sql`UPDATE sessions SET ${sql.update({
      stoppedAt: stop.stoppedAt,
      stoppedBy: stop.stoppedBy,
      pricingSettings: encodePricingSettings(stop.settings),
      minutes: stop.minutes,
      billedMinutes: stop.billedMinutes,
      tableTime: stop.tableTime,
    })} WHERE id = ${stop.sessionId}`;
  }
);

/** Segments as pricing reads them, each with its Rate rules version. */
export const pricedSegments = (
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
 * Records an Override's changed times, one row each, under its Event. Call
 * it inside the Command's transaction. The recorded times never change.
 */
export const insertTimeOverrides = Effect.fn("VenueObject.insertTimeOverrides")(
  function* (override: {
    readonly eventId: string;
    readonly sessionId: SessionId;
    readonly changes: readonly OverriddenTime[];
    readonly reason: string;
    readonly overriddenBy: string;
    readonly overriddenAt: string;
  }) {
    const sql = yield* SqlClient.SqlClient;

    yield* Effect.forEach(
      override.changes,
      (change) =>
        sql`INSERT INTO session_time_overrides ${sql.insert({
          eventId: override.eventId,
          sessionId: override.sessionId,
          segmentId: change.segmentId,
          edge: change.edge,
          previousAt: DateTime.formatIso(change.previous),
          at: DateTime.formatIso(change.at),
          reason: override.reason,
          overriddenBy: override.overriddenBy,
          overriddenAt: override.overriddenAt,
        })}`,
      { discard: true }
    );
  }
);

/**
 * A stopped Session's table time priced again, after an Override of its
 * times: the pricing settings it was priced with, the minutes and the table
 * time. Its recorded stop stays. Call it inside the Command's transaction.
 */
export const repriceSessionRow = Effect.fn("VenueObject.repriceSessionRow")(
  function* (price: {
    readonly sessionId: SessionId;
    readonly settings: PricingSettings;
    readonly minutes: number;
    readonly billedMinutes: number;
    readonly tableTime: number;
  }) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`UPDATE sessions SET ${sql.update({
      pricingSettings: encodePricingSettings(price.settings),
      minutes: price.minutes,
      billedMinutes: price.billedMinutes,
      tableTime: price.tableTime,
    })} WHERE id = ${price.sessionId}`;
  }
);

/** The table time a stopped Session was last priced at. */
export const loadSessionPrice = Effect.fn("VenueObject.loadSessionPrice")(
  function* (sessionId: SessionId) {
    const sql = yield* SqlClient.SqlClient;

    return yield* SqlSchema.findOneOption({
      Request: SessionId,
      Result: Schema.Struct({
        minutes: Schema.Int,
        billedMinutes: Schema.Int,
        tableTime: Rupiah,
      }),
      execute: (id) => sql`
        SELECT minutes, billed_minutes, table_time FROM sessions
        WHERE id = ${id} AND stopped_at IS NOT NULL`,
    })(sessionId);
  }
);

/**
 * What a stopped Session's table time was last priced with, at the stop or
 * at an Override of its times: the pricing settings then, and the table time
 * they gave. None while the Session runs.
 */
export const loadTableTimePricing = Effect.fn(
  "VenueObject.loadTableTimePricing"
)(function* (sessionId: SessionId) {
  const sql = yield* SqlClient.SqlClient;

  return yield* SqlSchema.findOneOption({
    Request: SessionId,
    Result: Schema.Struct({
      pricingSettings: Schema.fromJsonString(PricingSettings),
      tableTime: Rupiah,
    }),
    execute: (id) => sql`
      SELECT pricing_settings, table_time FROM sessions
      WHERE id = ${id} AND stopped_at IS NOT NULL`,
  })(sessionId);
});

/** The newest Override of each time, as `effectiveTimes` reads them. */
export const timeOverridesOf = (
  overrides: readonly StoredOverride[]
): readonly TimeOverride[] =>
  overrides.map((override) => ({
    segmentId: override.segmentId,
    edge: override.edge,
    at: override.at,
  }));

/**
 * Moves a running Session: ends its running Segment at `movedAt` and adds the
 * next one on another Table at the same instant. Call it inside the Command's
 * transaction.
 */
export const moveSessionRow = Effect.fn("VenueObject.moveSessionRow")(
  function* (
    ended: Pick<StoredSegment, "id" | "sessionId" | "position">,
    next: Pick<
      StoredSegment,
      "id" | "tableId" | "tableTypeId" | "rateRulesVersion"
    >,
    movedAt: string
  ) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`UPDATE segments SET ended_at = ${movedAt}
               WHERE id = ${ended.id} AND ended_at IS NULL`;

    yield* sql`INSERT INTO segments ${sql.insert({
      id: next.id,
      sessionId: ended.sessionId,
      position: ended.position + 1,
      tableId: next.tableId,
      tableTypeId: next.tableTypeId,
      rateRulesVersion: next.rateRulesVersion,
      startedAt: movedAt,
    })}`;
  }
);
