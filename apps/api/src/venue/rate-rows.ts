import type { Rupiah } from "@qulo/domain";
import {
  SavedSpecialDate,
  TableTypeId,
  TableTypeRates,
  Timestamp,
  TimeWindow,
  wholeWeekRateRules,
} from "@qulo/domain";
import type { DateTime } from "effect";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/** What a `rate_rules` row keeps in its `rules` column, as JSON. */
export const StoredRules = Schema.fromJsonString(
  Schema.Struct({
    weekly: Schema.Array(TimeWindow),
    specialDates: Schema.Array(SavedSpecialDate),
  })
);

const encodeRules = Schema.encodeSync(StoredRules);

const RatesRow = Schema.Struct({
  tableTypeId: TableTypeId,
  version: Schema.Int,
  rules: StoredRules,
  savedAt: Timestamp,
});

const ratesOf = (row: typeof RatesRow.Type) =>
  new TableTypeRates({
    tableTypeId: row.tableTypeId,
    version: row.version,
    savedAt: row.savedAt,
    weekly: row.rules.weekly,
    specialDates: row.rules.specialDates,
  });

/**
 * The current Rate rules of every active Table type that has them, in the
 * order of the Table types. A Table type without any is left out.
 */
export const loadRates = Effect.fn("VenueObject.loadRates")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: RatesRow,
    execute: () => sql`
      SELECT r.table_type_id, r.version, r.rules, r.saved_at
      FROM rate_rules r
      JOIN table_types t ON t.id = r.table_type_id
      WHERE t.archived_at IS NULL
        AND r.version = (
          SELECT MAX(version) FROM rate_rules
          WHERE table_type_id = r.table_type_id
        )
      ORDER BY t.created_at, t.id`,
  })(undefined);

  return rows.map(ratesOf);
});

/** The current Rate rules of one Table type, if it has any. */
export const loadRatesOf = Effect.fn("VenueObject.loadRatesOf")(function* (
  tableTypeId: TableTypeId
) {
  const sql = yield* SqlClient.SqlClient;

  const row = yield* SqlSchema.findOneOption({
    Request: TableTypeId,
    Result: RatesRow,
    execute: (id) => sql`
      SELECT table_type_id, version, rules, saved_at FROM rate_rules
      WHERE table_type_id = ${id}
      ORDER BY version DESC
      LIMIT 1`,
  })(tableTypeId);

  return Option.map(row, ratesOf);
});

/**
 * Adds a version of a Table type's Rate rules. Older versions stay as they
 * are. Call it inside the Command's transaction.
 */
export const insertRates = Effect.fn("VenueObject.insertRates")(function* (
  rates: TableTypeRates,
  savedAt: string
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO rate_rules ${sql.insert({
    tableTypeId: rates.tableTypeId,
    version: rates.version,
    rules: encodeRules({
      weekly: rates.weekly,
      specialDates: rates.specialDates,
    }),
    savedAt,
  })}`;
});

/**
 * The first Rate rules of a new Table type: one hourly rate for the whole
 * week, as setup and a new Table type set it.
 */
export const firstRates = (
  tableTypeId: TableTypeId,
  hourlyRate: Rupiah,
  savedAt: DateTime.Utc
) =>
  new TableTypeRates({
    tableTypeId,
    version: 1,
    savedAt,
    weekly: wholeWeekRateRules(hourlyRate).weekly,
    specialDates: [],
  });
