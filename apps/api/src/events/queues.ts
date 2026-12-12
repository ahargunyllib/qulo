import * as Cloudflare from "@alchemy.run/cloudflare";

/** Every Venue's Events, sent in batches by each VenueObject's alarm (ADR 0003). */
export const Events = Cloudflare.Queues.Queue("Events", {
  name: "qulo-events",
});

/** Messages that failed every retry. Kept for a person to inspect and replay. */
export const DeadEvents = Cloudflare.Queues.Queue("DeadEvents", {
  name: "qulo-events-dlq",
});
