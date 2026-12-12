import { VenueId } from "@qulo/domain";
import { Context, DateTime, Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/**
 * When cron looks for Venues with old unsent Events: every 15 minutes. A
 * run with nothing listed costs one D1 query.
 */
export const resendSchedule = "*/15 * * * *";

/** The Venues one cron run wakes at most, the least recently woken first. */
export const venuesPerRun = 20;

/** Wakes a Venue's VenueObject to send the Events it still holds. */
export class VenueOutboxes extends Context.Service<
  VenueOutboxes,
  { readonly resend: (venueId: VenueId) => Effect.Effect<void> }
>()("api/events/VenueOutboxes") {}

/**
 * Cron's resend. Wakes the Venues D1 lists in `outboxes_behind`, never every
 * Venue: each object sends what it holds from its alarm, and takes itself
 * off the list once its outbox is empty. A Venue that doesn't answer stays
 * listed for the next run.
 */
export const resendMissed = Effect.fn("Cron.resendMissed")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const outboxes = yield* VenueOutboxes;

  const listed = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ venueId: VenueId }),
    // SQLite puts null first, so a Venue cron never woke comes first.
    execute: () => sql`
      SELECT venue_id FROM outboxes_behind
      ORDER BY woken_at, since LIMIT ${venuesPerRun}`,
  })(undefined);

  if (listed.length === 0) {
    return;
  }

  const venueIds = listed.map((row) => row.venueId);
  const now = DateTime.formatIso(yield* DateTime.now);

  yield* sql`UPDATE outboxes_behind SET woken_at = ${now}
             WHERE venue_id IN ${sql.in(venueIds)}`;

  yield* Effect.forEach(
    venueIds,
    (venueId) =>
      outboxes
        .resend(venueId)
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Waking a Venue's outbox failed", cause).pipe(
              Effect.annotateLogs({ venue_id: venueId })
            )
          )
        ),
    { concurrency: 5, discard: true }
  );

  yield* Effect.logInfo("Cron woke Venues with unsent Events").pipe(
    Effect.annotateLogs({ venues: venueIds.length })
  );
});
