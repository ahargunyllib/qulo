/// <reference types="node" />
import { Effect, Layer, Schema } from "effect";

import { EventMessage } from "../../src/events/message.ts";
import { EventQueue, EventQueueFailed } from "../../src/venue/outbox.ts";

const decodeMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(EventMessage)
);

/**
 * The `qulo-events` queue in memory. It keeps each send it accepted, as the
 * JSON the queue would carry. While `outage.sends` is true, it refuses
 * every send, as when the queue can't be reached.
 */
export const makeEventQueue = () => {
  const sends: string[][] = [];
  const outage = { sends: false };

  return {
    /** Each send it accepted: its messages, as JSON. */
    sends,
    outage,
    /** Every message it accepted, in order, decoded as the consumer does. */
    messages: () => sends.flat().map((json) => decodeMessage(json)),
    /** The size in bytes of every message it accepted, in order. */
    sizes: () => sends.flat().map((json) => Buffer.byteLength(json)),
    layer: Layer.succeed(EventQueue)({
      send: (messages) =>
        outage.sends
          ? Effect.fail(
              new EventQueueFailed({ message: "The queue is unreachable" })
            )
          : Effect.sync(() => {
              sends.push(messages.map((message) => JSON.stringify(message)));
            }),
    }),
  };
};

export type EventQueueStandIn = ReturnType<typeof makeEventQueue>;
