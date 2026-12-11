import type {
  RateRules,
  SessionKind as SessionKindType,
  SessionSegment,
} from "@qulo/domain";
import {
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
  Timestamp,
} from "@qulo/domain";
import type { DateTime } from "effect";
import { Effect, Option, Schema } from "effect";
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

/** A Segment as its row keeps it, with the Rate rules version that prices it. */
export type StoredSegment = typeof SegmentRow.Type;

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

/** The Segments of one Session, in order. */
export const loadSegmentsOf = Effect.fn("VenueObject.loadSegmentsOf")(
  function* (sessionId: SessionId) {
    const sql = yield* SqlClient.SqlClient;

    return yield* SqlSchema.findAll({
      Request: SessionId,
      Result: SegmentRow,
      execute: (id) => sql`
        SELECT id, session_id, position, table_id, table_type_id,
               rate_rules_version, started_at, ended_at
        FROM segments WHERE session_id = ${id}
        ORDER BY position`,
    })(sessionId);
  }
);

/**
 * Every Segment of every running Session, ended ones too, so a Session that
 * moved is estimated whole. In order within each Session.
 */
export const loadRunningSegments = Effect.fn("VenueObject.loadRunningSegments")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    return yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: SegmentRow,
      execute: () => sql`
      SELECT id, session_id, position, table_id, table_type_id,
             rate_rules_version, started_at, ended_at
      FROM segments
      WHERE session_id IN (SELECT session_id FROM segments WHERE ended_at IS NULL)
      ORDER BY session_id, position`,
    })(undefined);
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
  startedAt: Timestamp,
  stoppedAt: Timestamp,
  minutes: Schema.Int,
  tableTime: Rupiah,
});

/**
 * The newest stopped Sessions awaiting payment, at most `limit`, newest first,
 * each named by the Table of its last Segment. Until checkout (M3) no
 * Session is paid, so every stopped Session awaits payment.
 */
export const loadAwaitingPayment = Effect.fn("VenueObject.loadAwaitingPayment")(
  function* (limit: number) {
    const sql = yield* SqlClient.SqlClient;

    return yield* SqlSchema.findAll({
      Request: Schema.Int,
      Result: AwaitingRow,
      execute: (most) => sql`
        SELECT s.id AS session_id, t.name AS table_name, s.started_at,
               s.stopped_at, s.minutes, s.table_time
        FROM sessions s
        JOIN segments g ON g.session_id = s.id
          AND g.position = (SELECT MAX(position) FROM segments WHERE session_id = s.id)
        JOIN tables t ON t.id = g.table_id
        WHERE s.stopped_at IS NOT NULL
        ORDER BY s.stopped_at DESC, s.id DESC
        LIMIT ${most}`,
    })(limit);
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
  segment: Omit<StoredSegment, "sessionId" | "position" | "endedAt">,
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
