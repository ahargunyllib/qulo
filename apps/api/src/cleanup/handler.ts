import type { D1Client } from "@effect/sql-d1";
import type { VenueEvent } from "@qulo/domain";
import { DateTime, Effect } from "effect";

import type { Handler } from "../events/handler.ts";

const wants: ReadonlySet<VenueEvent["type"]> = new Set(["VenueDeleted.v1"]);

/**
 * The `cleanup` Handler (#104): erases a deleted Venue's D1 rows. The
 * VenueObject marked the Venue deleted in D1 when the Owner deleted it, so
 * it left every list at once. This deletes what a person could reach, the
 * Venue and its Memberships, Roles and Invites, and lists the Venue in
 * `venue_cleanups`. The cron sweep (`sweep.ts`) erases the rest, a few rows
 * at a time: Receipts, Read models, invite emails, dead letters and
 * `outboxes_behind`.
 *
 * Every statement is safe to repeat: a delete finds nothing the second
 * time, and the listing keeps its first row.
 */
export const make = (d1: D1Client.D1Client): Handler => ({
  name: "cleanup",
  wants,
  handle: (event) =>
    Effect.sync(() =>
      event.type === "VenueDeleted.v1"
        ? [
            d1`INSERT INTO venue_cleanups (venue_id, deleted_at)
               VALUES (${event.venueId}, ${DateTime.formatIso(event.occurredAt)})
               ON CONFLICT (venue_id) DO NOTHING`,
            d1`DELETE FROM invites WHERE venue_id = ${event.venueId}`,
            d1`DELETE FROM memberships WHERE venue_id = ${event.venueId}`,
            d1`DELETE FROM roles WHERE venue_id = ${event.venueId}`,
            d1`DELETE FROM venues WHERE id = ${event.venueId}`,
          ]
        : []
    ),
});
