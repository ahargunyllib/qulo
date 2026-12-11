import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";

/**
 * One per Venue. It will handle every Command for its Venue, one at a time,
 * and keep the Venue's data in its own SQLite database (ADR 0002).
 * In M0 it only answers `ping`, so `/api/health` can prove the binding works.
 */
export class VenueObject extends Cloudflare.DurableObject<VenueObject>()(
  "VenueObject",
  Effect.succeed(
    Effect.succeed({
      ping: () => Effect.succeed("pong" as const),
    })
  )
) {}
