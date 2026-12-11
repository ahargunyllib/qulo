import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** A message that fails this many times moves to the dead-letter queue (ADR 0003). */
const maxRetries = 5;

/**
 * Receives batches from `qulo-events` and, from M4, passes each Event to the
 * Handlers that want it. Nothing produces Events yet, so for now it only logs.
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
        Effect.logInfo("event message received").pipe(
          Effect.annotateLogs({
            messageId: message.id,
            attempts: message.attempts,
          })
        )
      )
  );
