import { CorrelationId, VenueId } from "@qulo/domain";
import { Context, DateTime, Effect, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";

import type { DemoVenueExpiry } from "../venue/delete-venue.ts";
import { ExpireDemoVenue } from "../venue/delete-venue.ts";

/**
 * The expired Demo venues one cron run deletes at most, the longest expired
 * first. Each is one call to a VenueObject, and the daily cap allows at most
 * 40 Demo venues a day, so 96 runs a day keep up with room to spare.
 */
export const demoVenuesPerRun = 5;

/** Asks a Demo venue's VenueObject to delete it if its expiry passed. */
export class DemoVenues extends Context.Service<
  DemoVenues,
  {
    readonly expire: (
      command: ExpireDemoVenue
    ) => Effect.Effect<DemoVenueExpiry>;
  }
>()("api/demo/DemoVenues") {}

/**
 * Cron's demo expiry. Deletes the Demo venues D1 lists as expired, each
 * through its VenueObject, which writes `VenueDeleted.v1` so the `cleanup`
 * Handler and the sweep erase their rows. Then it deletes the expired
 * visitors who own no Venue still standing, which ends their auth sessions
 * and memberships. A run that fails partway leaves the rest for the next
 * one, and a second run finds nothing more to do.
 */
export const expireDemoVenues = Effect.fn("Cron.expireDemoVenues")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const demoVenues = yield* DemoVenues;
    const random = yield* SecureRandom.SecureRandom;
    const now = DateTime.formatIso(yield* DateTime.now);

    const expired = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ id: VenueId }),
      execute: () => sql`
        SELECT id FROM venues
        WHERE demo = 1 AND deleted_at IS NULL AND expires_at <= ${now}
        ORDER BY expires_at LIMIT ${demoVenuesPerRun}`,
    })(undefined);

    const outcomes = yield* Effect.forEach(
      expired,
      ({ id }) =>
        random.uuidV7().pipe(
          Effect.flatMap((correlationId) =>
            demoVenues.expire(
              new ExpireDemoVenue({
                venueId: id,
                correlationId: CorrelationId.make(correlationId),
              })
            )
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Expiring a Demo venue failed", cause).pipe(
              Effect.annotateLogs({ venue_id: id }),
              Effect.as("failed" as const)
            )
          )
        ),
      { concurrency: 5 }
    );

    // A visitor still in a standing Venue waits for the next run, so the
    // Venue's Owner never disappears before the Venue does.
    const visitors = yield* sql`
      DELETE FROM users
      WHERE expires_at IS NOT NULL AND expires_at <= ${now}
        AND NOT EXISTS (
          SELECT 1 FROM memberships m JOIN venues v ON v.id = m.venue_id
          WHERE m.user_id = users.id AND v.deleted_at IS NULL)
      RETURNING 1 AS gone`;

    if (expired.length > 0 || visitors.length > 0) {
      yield* Effect.logInfo("Cron expired Demo venues").pipe(
        Effect.annotateLogs({
          deleted: outcomes.filter((outcome) => outcome === "deleted").length,
          failed: outcomes.filter((outcome) => outcome === "failed").length,
          visitors: visitors.length,
        })
      );
    }
  }
);
