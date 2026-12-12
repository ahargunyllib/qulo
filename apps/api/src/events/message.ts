import { VenueEvent, VenueId } from "@qulo/domain";
import { Schema } from "effect";

/**
 * One queue message: some of one Venue's Events, in the order of its log
 * (ADR 0003). Each Event is in the form `VenueEvent` encodes to, so the
 * consumer decodes it with the same schema. A message is delivered at least
 * once, so a Handler may see an Event again in a later message.
 */
export const EventMessage = Schema.Struct({
  venueId: VenueId,
  events: Schema.NonEmptyArray(VenueEvent),
});

/**
 * A message's body as the queue carries it, before the consumer decodes it:
 * JSON, sent with the `json` content type. A message that failed keeps it
 * this way in D1, to replay as it came.
 */
export type MessageBody = Schema.Json;

/**
 * The most a message holds, in bytes of its JSON: just under the 64 KB that
 * Queues count as one operation. An Event larger than this goes alone, up to
 * the queue's limit of 128 KB.
 */
export const maxMessageBytes = 64_000;

/**
 * The most Events a message holds. The consumer handles a whole message in
 * one invocation, five messages a call, inside the Free plan's 10 ms of
 * CPU: decoding it and building each Handler's D1 batch costs about 0.5 ms
 * per 50 Events in Node, and a batch holds at most `maxEventsPerMessage`
 * times `maxStatementsPerEvent` plus one statements (see `handlers.ts`).
 * An alarm covers 10 seconds of Commands, which rarely write this many, so
 * only a backlog or a big setup sends more messages for it.
 */
export const maxEventsPerMessage = 50;

/** An Event as the alarm sends it: its envelope, its `type` and its payload. */
interface OutgoingEvent {
  readonly id: string;
}

/** A message ready to send, with the size of its JSON. */
export interface PackedMessage<Event extends OutgoingEvent> {
  readonly body: {
    readonly venueId: string;
    readonly events: readonly Event[];
  };
  readonly bytes: number;
}

const encoder = new TextEncoder();

/** The size of some JSON in bytes, as the queue counts it. */
const bytesOf = (json: string) => encoder.encode(json).length;

/**
 * Packs Events into as few messages as fit, each up to `maxBytes` and
 * `maxEvents` Events, keeping their order across the messages. Each Event
 * goes whole into one message.
 */
export const packMessages = <Event extends OutgoingEvent>(
  venueId: string,
  events: readonly Event[],
  maxBytes: number = maxMessageBytes,
  maxEvents: number = maxEventsPerMessage
): readonly PackedMessage<Event>[] => {
  const empty = bytesOf(JSON.stringify({ venueId, events: [] }));
  const messages: PackedMessage<Event>[] = [];

  let current: Event[] = [];
  let bytes = empty;

  for (const event of events) {
    const size = bytesOf(JSON.stringify(event));

    // Every Event after the first adds a comma.
    if (
      current.length > 0 &&
      (bytes + 1 + size > maxBytes || current.length >= maxEvents)
    ) {
      messages.push({ body: { venueId, events: current }, bytes });
      current = [];
      bytes = empty;
    }

    bytes += current.length > 0 ? 1 + size : size;
    current.push(event);
  }

  if (current.length > 0) {
    messages.push({ body: { venueId, events: current }, bytes });
  }

  return messages;
};
