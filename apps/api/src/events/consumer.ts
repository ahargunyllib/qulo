import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { EventMessage } from "./message.ts";

/** A message that fails this many times moves to the dead-letter queue (ADR 0003). */
const maxRetries = 5;

const decodeMessage = Schema.decodeUnknownEffect(EventMessage);

/**
 * Receives batches from `qulo-events` and, from #101, passes each Event to
 * the Handlers that want it. For now it decodes each message and logs what
 * it holds. A message that doesn't decode fails, so it is retried and then
 * goes to the dead-letter queue.
 */
export const consume = (
  events: Cloudflare.Queues.Queue,
  deadEvents: Cloudflare.Queues.Queue
) =>
  Cloudflare.Queues.consumeQueueMessages(
    events,
    { maxRetries, deadLetterQueue: deadEvents },
    (stream) =>
      Stream.runForEach(stream, (message) =>
        decodeMessage(message.body).pipe(
          Effect.flatMap((decoded) =>
            Effect.logInfo("event message received").pipe(
              Effect.annotateLogs({
                venue_id: decoded.venueId,
                events: decoded.events.length,
                first_event_id: decoded.events[0].id,
              })
            )
          ),
          Effect.annotateLogs({
            messageId: message.id,
            attempts: message.attempts,
          })
        )
      )
  );
