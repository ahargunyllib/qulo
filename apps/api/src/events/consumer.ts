import * as Cloudflare from "@alchemy.run/cloudflare";
import { D1Client } from "@effect/sql-d1";
import type { VenueEvent } from "@qulo/domain";
import { Cause, DateTime, Effect, Exit, Schema, Stream } from "effect";
import type { Layer } from "effect";
import { SqlSchema } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { FailedMessages } from "./failed-messages.ts";
import type { Handler } from "./handler.ts";
import { Handlers } from "./handlers.ts";
import type { MessageBody } from "./message.ts";
import { EventMessage } from "./message.ts";

/** A message that fails this many times moves to the dead-letter queue (ADR 0003). */
const maxRetries = 5;

/**
 * Messages per consumer call. Each message costs at most one D1 read, one
 * D1 batch per Handler and one write for a failure, so 5 messages stay far
 * inside the 50 D1 queries a Free Worker invocation may make.
 */
const batchSize = 5;

/**
 * How long a failed message waits before its next try: 30 seconds, then
 * twice as long each time. Five tries span about 15 minutes.
 */
export const retryDelaySeconds = (attempts: number) =>
  Math.min(30 * 2 ** Math.max(attempts - 1, 0), 3600);

/** The part of a queue message the consumer uses. */
export interface QueueMessage {
  readonly body: MessageBody;
  /** The tries so far, this one included. Starts at 1. */
  readonly attempts: number;
  readonly retry: (options?: { readonly delaySeconds?: number }) => void;
}

/** The message couldn't be handled. It is tried again. */
export class MessageFailed extends Schema.TaggedError<MessageFailed>()(
  "MessageFailed",
  { message: Schema.String }
) {}

const decodeMessage = Schema.decodeUnknownEffect(EventMessage);

/** What one message came to, for its log line. */
interface Handled {
  readonly venueId: string;
  readonly events: number;
  /** The (Handler, Event) pairs handled now. */
  readonly handled: number;
  /** The pairs skipped because `handled_events` has them. */
  readonly skipped: number;
}

const keyOf = (handler: string, eventId: string) => `${handler} ${eventId}`;

const HandledRow = Schema.Struct({
  eventId: Schema.String,
  handler: Schema.String,
});

/**
 * Passes each Event of one message to every Handler that wants it, and
 * skips the pairs `handled_events` already has. Each Handler's writes for
 * the message go in one D1 batch with their `handled_events` rows. When a
 * Handler fails on an Event, the Events before it still commit, the other
 * Handlers still run, and the message fails so the queue tries it again:
 * the next try skips what committed.
 */
export const handleMessage = Effect.fn("Consumer.handleMessage")(function* (
  body: MessageBody
) {
  const message = yield* decodeMessage(body).pipe(
    Effect.mapError(
      (error) =>
        new MessageFailed({
          message: `The message doesn't decode: ${error.message}`,
        })
    )
  );

  const handlers = yield* Handlers;

  const wanted = handlers
    .map((handler) => ({
      handler,
      events: message.events.filter((event) => handler.wants.has(event.type)),
    }))
    .filter(({ events }) => events.length > 0);

  const pairs = wanted.reduce((sum, { events }) => sum + events.length, 0);

  const outcome = {
    venueId: message.venueId,
    events: message.events.length,
    handled: 0,
    skipped: 0,
  };

  // No Handler wants these Events: nothing to read or write.
  if (pairs === 0) {
    return outcome satisfies Handled;
  }

  const d1 = yield* D1Client.D1Client;

  // Every Handler's rows for these Events, in one read. The ids go in as
  // one JSON array, so a long message stays one bound value.
  const recorded = SqlSchema.findAll({
    Request: Schema.Array(Schema.String),
    Result: HandledRow,
    execute: (eventIds) =>
      d1`SELECT event_id, handler FROM handled_events
         WHERE event_id IN (SELECT value FROM json_each(${JSON.stringify(eventIds)}))`,
  });

  const seen = new Set(
    (yield* recorded(message.events.map((event) => event.id))).map((row) =>
      keyOf(row.handler, row.eventId)
    )
  );

  const failures: string[] = [];

  for (const { handler, events } of wanted) {
    const unseen = events.filter(
      (event) => !seen.has(keyOf(handler.name, event.id))
    );

    // A Handler with I/O per Event takes a few; the rest wait for a retry.
    const taken = unseen.slice(0, handler.maxEventsPerMessage);

    const result = yield* runHandler(handler, taken, (eventIds) =>
      recorded(eventIds).pipe(
        Effect.map(
          (rows) =>
            rows.filter((row) => row.handler === handler.name).length ===
            eventIds.length
        )
      )
    );

    outcome.skipped += events.length - unseen.length + result.raced;
    outcome.handled += result.handled;

    if (result.failure !== undefined) {
      failures.push(`${handler.name}: ${result.failure}`);
    } else if (taken.length < unseen.length) {
      failures.push(
        `${handler.name}: ${unseen.length - taken.length} Events wait for the next try`
      );
    }
  }

  if (failures.length > 0) {
    return yield* new MessageFailed({ message: failures.join("\n") });
  }

  return outcome satisfies Handled;
});

/** What running one Handler over a message's unseen Events came to. */
interface HandlerRun {
  readonly handled: number;
  /** Events another delivery recorded first, while this one ran. */
  readonly raced: number;
  readonly failure: string | undefined;
}

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);

  return error instanceof Error ? error.message : Cause.pretty(cause);
};

/**
 * Runs a Handler over Events in message order, then commits the writes of
 * every Event it handled with their `handled_events` rows in one D1 batch.
 * If it fails on an Event, the ones before it still commit. If the batch
 * fails because another delivery of the same message recorded the Events
 * first, they count as seen.
 */
const runHandler = Effect.fnUntraced(function* (
  handler: Handler,
  events: readonly VenueEvent[],
  allRecorded: (eventIds: readonly string[]) => Effect.Effect<boolean, unknown>
) {
  const d1 = yield* D1Client.D1Client;
  const handledAt = DateTime.formatIso(yield* DateTime.now);

  const statements = [];
  const done: string[] = [];
  let failure: string | undefined;

  for (const event of events) {
    const exit = yield* Effect.exit(handler.handle(event));

    if (Exit.isFailure(exit)) {
      failure = `${event.type} ${event.id}: ${describe(exit.cause)}`;
      break;
    }

    // The row first: if another delivery wrote it meanwhile, the batch
    // fails before any of the Handler's writes.
    statements.push(
      d1`INSERT INTO handled_events (event_id, handler, handled_at)
         VALUES (${event.id}, ${handler.name}, ${handledAt})`,
      ...exit.value
    );
    done.push(event.id);
  }

  if (done.length === 0) {
    return { handled: 0, raced: 0, failure } satisfies HandlerRun;
  }

  const committed = yield* Effect.exit(d1.batch(statements));

  if (Exit.isSuccess(committed)) {
    return { handled: done.length, raced: 0, failure } satisfies HandlerRun;
  }

  // Another delivery of the same Events may have committed first.
  const raced = yield* allRecorded(done).pipe(
    Effect.orElseSucceed(() => false)
  );

  return raced
    ? ({ handled: 0, raced: done.length, failure } satisfies HandlerRun)
    : ({
        handled: 0,
        raced: 0,
        failure:
          failure ?? `Writing to D1 failed: ${describe(committed.cause)}`,
      } satisfies HandlerRun);
});

/**
 * One message from `qulo-events`. When it works after earlier failed tries,
 * D1 forgets those tries. When it fails, D1 records the try and its error,
 * and the message is tried again later; after the last try the queue moves
 * it to `qulo-events-dlq`. It never fails itself, so one bad message never
 * makes the queue try the others in its batch again.
 */
export const receive = (message: QueueMessage) =>
  Effect.gen(function* () {
    const failed = yield* FailedMessages;

    const exit = yield* Effect.exit(handleMessage(message.body));

    yield* WideEvent.annotate({ attempts: message.attempts });

    if (Exit.isSuccess(exit)) {
      const { venueId, ...counts } = exit.value;

      yield* Effect.logInfo("Event message handled").pipe(
        Effect.annotateLogs({ venue_id: venueId, outcome: "ok", ...counts })
      );

      if (message.attempts > 1) {
        yield* failed
          .forget(message.body)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Forgetting the failed tries failed", cause)
            )
          );
      }

      return;
    }

    const error = describe(exit.cause);

    yield* Effect.logError("Event message failed", exit.cause).pipe(
      Effect.annotateLogs({ outcome: "retry" })
    );

    yield* failed
      .recordFailure({ body: message.body, attempts: message.attempts, error })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logError("Recording the failed try failed", cause)
        )
      );

    message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  }).pipe(Effect.scoped);

/**
 * One message from `qulo-events-dlq`: it failed every try. Cloudflare never
 * drains a dead-letter queue, so it is stored in D1 for the operator page.
 * If D1 can't take it, the dead-letter queue tries again later.
 */
export const receiveDead = (message: QueueMessage) =>
  Effect.gen(function* () {
    const failed = yield* FailedMessages;

    yield* failed.storeDead(message.body).pipe(
      Effect.tap(() => Effect.logWarning("A dead letter was stored")),
      Effect.catchCause((cause) =>
        Effect.logError("Storing a dead letter failed", cause).pipe(
          Effect.andThen(
            Effect.sync(() => {
              message.retry({ delaySeconds: 3600 });
            })
          )
        )
      )
    );
  });

/**
 * Consumes `qulo-events` and `qulo-events-dlq`. `layer` gives the Handlers,
 * D1 and the `failed_messages` record.
 */
export const consume = (
  events: Cloudflare.Queues.Queue,
  deadEvents: Cloudflare.Queues.Queue,
  layer: Layer.Layer<Handlers | FailedMessages | D1Client.D1Client>
) =>
  Effect.all([
    // Sent with the `json` content type, so each body is JSON.
    Cloudflare.Queues.consumeQueueMessages<MessageBody>(
      events,
      { batchSize, maxRetries, deadLetterQueue: deadEvents },
      (stream) =>
        Stream.runForEach(stream, (message) =>
          WideEvent.job("queue", { queue: "qulo-events" }, receive(message))
        ).pipe(Effect.provide(layer))
    ),
    // A dead letter that D1 can't store is tried for about 5 hours, then
    // dropped: the queue keeps it for 24 hours at most anyway.
    Cloudflare.Queues.consumeQueueMessages<MessageBody>(
      deadEvents,
      { maxRetries: 5 },
      (stream) =>
        Stream.runForEach(stream, (message) =>
          WideEvent.job(
            "queue",
            { queue: "qulo-events-dlq" },
            receiveDead(message)
          )
        ).pipe(Effect.provide(layer))
    ),
  ]);
