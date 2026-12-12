import { D1Client } from "@effect/sql-d1";
import { VenueId } from "@qulo/domain";
import { DateTime, Duration, Effect, Schema } from "effect";
import { SqlSchema } from "effect/sql";

/** The deleted Venues one cron run sweeps at most, the least recently swept first. */
export const venuesPerSweep = 2;

/**
 * The rows one sweep deletes at most from each table, for one Venue. With
 * 17 tables and 2 Venues, a run deletes at most 680 rows. Only a Venue with
 * a long history fills every table, so a run usually deletes far fewer.
 */
export const rowsPerTable = 20;

/**
 * How long a deleted Venue stays listed once it is empty. A message that
 * failed before the delete can still arrive later and write a Receipt or a
 * Read model of the Venue: its tries span about 15 minutes, and the queue
 * keeps a message for 24 hours, so the sweep looks again for a day.
 */
export const keepListedFor = Duration.hours(24);

/**
 * Every table with rows of a Venue, and the columns that find one row of
 * it. Each statement deletes at most `rowsPerTable` rows through the key,
 * and returns one row per row it deleted.
 */
const tables = [
  { table: "receipts", key: "token" },
  { table: "receipt_history", key: "bill_id, event_id" },
  { table: "report_daily_revenue", key: "business_day" },
  { table: "report_item_sales", key: "business_day, menu_item_id" },
  { table: "report_corrections", key: "correction_id" },
  { table: "report_segments", key: "segment_id" },
  { table: "report_time_overrides", key: "segment_id, edge, event_id" },
  { table: "report_paid_sessions", key: "session_id" },
  { table: "report_table_usage", key: "session_id, table_id" },
  { table: "report_tables", key: "table_id" },
  { table: "invite_emails", key: "event_id" },
  { table: "failed_messages", key: "id" },
  { table: "outboxes_behind", key: "venue_id" },
  // The `cleanup` Handler deleted these. A late write could bring one back.
  { table: "invites", key: "id" },
  { table: "memberships", key: "user_id" },
  { table: "roles", key: "id" },
] as const;

/** Each table's statement, as SQL text with the Venue's id bound twice. */
const deletes = tables.map(
  ({ table, key }) =>
    `DELETE FROM ${table}
     WHERE venue_id = ? AND (${key}) IN (
       SELECT ${key} FROM ${table} WHERE venue_id = ? LIMIT ${rowsPerTable})
     RETURNING 1 AS gone`
);

const Listed = Schema.Struct({ venueId: VenueId, deletedAt: Schema.String });

/**
 * Cron's cleanup sweep (#104). Erases the D1 rows of the Venues the
 * `cleanup` Handler listed in `venue_cleanups`, a few at a time: each run
 * takes `venuesPerSweep` Venues and deletes at most `rowsPerTable` rows of
 * each table for each, in one D1 batch. A Venue leaves the list once a
 * sweep finds nothing left and it was deleted `keepListedFor` ago. A run
 * with nothing listed is one D1 read.
 */
export const sweepDeletedVenues = Effect.fn("Cron.sweepDeletedVenues")(
  function* () {
    const d1 = yield* D1Client.D1Client;

    const listed = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: Listed,
      // SQLite puts null first, so a Venue never swept comes first.
      execute: () => d1`
        SELECT venue_id, deleted_at FROM venue_cleanups
        ORDER BY swept_at, deleted_at LIMIT ${venuesPerSweep}`,
    })(undefined);

    if (listed.length === 0) {
      return;
    }

    const now = yield* DateTime.now;

    const listedUntil = DateTime.formatIso(
      DateTime.subtractDuration(now, keepListedFor)
    );

    let deleted = 0;
    let finished = 0;

    for (const { venueId, deletedAt } of listed) {
      const results = yield* d1.batch([
        ...deletes.map((statement) =>
          d1.unsafe<{ readonly gone: number }>(statement, [venueId, venueId])
        ),
        d1.unsafe<{ readonly gone: number }>(
          "DELETE FROM venues WHERE id = ? RETURNING 1 AS gone",
          [venueId]
        ),
        d1`UPDATE venue_cleanups SET swept_at = ${DateTime.formatIso(now)}
           WHERE venue_id = ${venueId}`,
      ]);

      const counts = results.slice(0, -1).map((rows) => rows.length);
      deleted += counts.reduce((sum, count) => sum + count, 0);

      // Every table gave fewer rows than it may, so none is left.
      const empty = counts.every((count) => count < rowsPerTable);

      if (empty && deletedAt <= listedUntil) {
        yield* d1`DELETE FROM venue_cleanups WHERE venue_id = ${venueId}`;
        finished += 1;
      }
    }

    yield* Effect.logInfo("Cron swept deleted Venues").pipe(
      Effect.annotateLogs({ venues: listed.length, deleted, finished })
    );
  }
);
