import { D1Client } from "@effect/sql-d1";
import { VenueId } from "@qulo/domain";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Schema,
} from "effect";
import type { SqlError } from "effect/sql";
import { SqlClient, SqlSchema } from "effect/sql";

import type { PackedMessage } from "../events/message.ts";
import { packMessages } from "../events/message.ts";
import * as WideEvent from "../wide-event.ts";
import {
  catchUpD1,
  EventRow,
  iso,
  nothingUnsent,
  retryDelay,
  VenueAlarm,
  VenueStorage,
} from "./commands.ts";

/** An unsent Event as the alarm reads it: its row, with the payload parsed. */
type UnsentEvent = typeof EventRow.Type;

/** The queue refused a send, so none of its messages count as sent. */
export class EventQueueFailed extends Schema.TaggedError<EventQueueFailed>()(
  "EventQueueFailed",
  { message: Schema.String }
) {}

/** The queue the alarm sends Events to: `qulo-events` (ADR 0003). */
export class EventQueue extends Context.Service<
  EventQueue,
  {
    /** Sends the messages in one call. A failure means none counts as sent. */
    readonly send: (
      messages: readonly PackedMessage<UnsentEvent>["body"][]
    ) => Effect.Effect<void, EventQueueFailed>;
  }
>()("api/venue/EventQueue") {}

/**
 * D1's list of Venues whose outbox may hold old unsent Events. Cron wakes
 * only these, never every Venue. Both writes are safe to repeat.
 */
export class OutboxesBehind extends Context.Service<
  OutboxesBehind,
  {
    /** Lists the Venue, with its oldest unsent Event's time, if it isn't listed. */
    readonly list: (
      venueId: string,
      since: string
    ) => Effect.Effect<void, SqlError.SqlError>;
    /** Takes the Venue off the list. */
    readonly unlist: (
      venueId: string
    ) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("api/venue/OutboxesBehind") {}

/** `OutboxesBehind` over D1, as the VenueObject reaches it. */
export const outboxesBehindLayer = Layer.effect(
  OutboxesBehind,
  Effect.gen(function* () {
    const d1 = yield* D1Client.D1Client;

    return OutboxesBehind.of({
      list: (venueId, since) =>
        d1
          .batch([
            d1`INSERT INTO outboxes_behind (venue_id, since)
               VALUES (${venueId}, ${since})
               ON CONFLICT (venue_id) DO NOTHING`,
          ])
          .pipe(Effect.asVoid),
      unlist: (venueId) =>
        d1
          .batch([d1`DELETE FROM outboxes_behind WHERE venue_id = ${venueId}`])
          .pipe(Effect.asVoid),
    });
  })
);

/**
 * The unsent Events one alarm reads at most. Packing a few hundred small
 * Events takes about a millisecond, so one alarm stays far inside the 10 ms
 * of CPU it gets. A longer outbox, such as the Events written before the
 * alarm sent any, is split over several alarms.
 */
export const eventsPerAlarm = 200;

/**
 * The messages one alarm sends at most: one `sendBatch` call, which takes up
 * to 256 KB.
 */
export const messagesPerAlarm = 4;

/** How long the alarm waits after a send that broke in an unexpected way. */
const afterDefect = Duration.hours(1);

/** The outbox's own row: failed sends in a row, and whether D1 lists it. */
const OutboxState = Schema.Struct({
  attempts: Schema.Number,
  listed: Schema.Number,
});

const loadOutbox = Effect.fn("VenueObject.loadOutbox")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const state = yield* SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: OutboxState,
    execute: () => sql`SELECT attempts, listed FROM outbox`,
  })(undefined);

  return Option.getOrElse(state, () => ({ attempts: 0, listed: 0 }));
});

/** The Venue's id, from its `venue` row, if the object holds one. */
const venueIdOf = Effect.fn("VenueObject.venueIdOf")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const venue = yield* SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Schema.Struct({ id: Schema.String }),
    execute: () => sql`SELECT id FROM venue`,
  })(undefined);

  return Option.map(venue, (row) => row.id);
});

/**
 * Takes the Venue off D1's list once its outbox is empty. If D1 fails, it
 * stays listed, so cron wakes it once more and tries again.
 */
const unlist = Effect.fn("VenueObject.unlistOutbox")(function* (
  venueId: string
) {
  const sql = yield* SqlClient.SqlClient;
  const behind = yield* OutboxesBehind;

  yield* behind.unlist(venueId).pipe(
    Effect.matchEffect({
      onSuccess: () => sql`UPDATE outbox SET listed = 0`,
      onFailure: (error) =>
        Effect.logWarning("Unlisting the outbox in D1 failed", { error }),
    })
  );
});

/** After a failed send: count it, retry later, and list the Venue in D1. */
const sendFailed = Effect.fn("VenueObject.sendFailed")(function* (
  refused: EventQueueFailed,
  oldest: UnsentEvent,
  state: typeof OutboxState.Type
) {
  const sql = yield* SqlClient.SqlClient;
  const alarm = yield* VenueAlarm;
  const behind = yield* OutboxesBehind;
  const attempts = state.attempts + 1;
  const now = yield* DateTime.now;

  yield* sql`UPDATE outbox SET attempts = ${attempts}`;
  yield* alarm.wakeAt(DateTime.addDuration(now, retryDelay(attempts)));

  // Listed, cron wakes the Venue even if this alarm is lost.
  if (state.listed === 0) {
    yield* behind.list(oldest.venueId, oldest.occurredAt).pipe(
      Effect.matchEffect({
        onSuccess: () => sql`UPDATE outbox SET listed = 1`,
        onFailure: (failure) =>
          Effect.logWarning("Listing the outbox in D1 failed", {
            error: failure,
          }),
      })
    );
  }

  yield* Effect.logWarning("The queue refused the Events; the alarm retries", {
    error: refused,
    attempts,
  });
});

/**
 * Sends unsent Events to the queue, oldest first: up to `eventsPerAlarm`,
 * packed into up to `messagesPerAlarm` messages of up to 64 KB, in one call.
 * Once the queue accepts them, marks them sent. If more are left, it sets the
 * alarm for now, so the next alarm sends them with its own CPU. A failed send
 * marks nothing and retries with backoff. An Event may reach the queue twice,
 * if the object stops between the send and the mark, so every Handler skips
 * an Event it has seen (ADR 0003).
 */
export const sendEvents = Effect.fn("VenueObject.sendEvents")(function* () {
  const storage = yield* VenueStorage;

  if (yield* storage.erased) {
    return;
  }

  const sql = yield* SqlClient.SqlClient;
  const queue = yield* EventQueue;
  const alarm = yield* VenueAlarm;

  const unsent = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: EventRow,
    execute: () => sql`
      SELECT id, type, venue_id, actor_id, correlation_id, occurred_at, payload
      FROM events WHERE sent_at IS NULL
      ORDER BY id LIMIT ${eventsPerAlarm}`,
  })(undefined);

  const state = yield* loadOutbox();
  const [oldest] = unsent;

  if (oldest === undefined) {
    if (state.listed === 1) {
      const venueId = yield* venueIdOf();

      yield* Option.match(venueId, {
        onNone: () => Effect.void,
        onSome: unlist,
      });
    }

    return;
  }

  const packed = packMessages(oldest.venueId, unsent);
  const sending = packed.slice(0, messagesPerAlarm);

  const ids = sending.flatMap((message) =>
    message.body.events.map((event) => event.id)
  );

  yield* WideEvent.annotate({
    venue_id: oldest.venueId,
    events: ids.length,
    messages: sending.length,
    bytes: sending.reduce((total, message) => total + message.bytes, 0),
  });

  const sent = yield* queue
    .send(sending.map((message) => message.body))
    .pipe(Effect.result);

  if (sent._tag === "Failure") {
    yield* sendFailed(sent.failure, oldest, state);

    return;
  }

  const now = yield* DateTime.now;

  // One bound value whatever the count: a Durable Object's SQL takes at most
  // 100 per statement.
  yield* sql`UPDATE events SET sent_at = ${iso(now)}
             WHERE id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

  if (state.attempts > 0) {
    yield* sql`UPDATE outbox SET attempts = 0`;
  }

  if (sending.length < packed.length || unsent.length === eventsPerAlarm) {
    yield* alarm.wakeAt(now);
  } else if (state.listed === 1) {
    yield* unlist(oldest.venueId);
  }

  yield* Effect.logInfo("Events sent");
}, Effect.scoped);

/**
 * What the VenueObject's alarm runs: send the Events on, then catch D1 up,
 * which erases a deleted Venue once the queue has its last Event and D1 has
 * no rows left. A send that breaks in an unexpected way is logged and tried
 * again in an hour, so it never stops D1 from catching up.
 */
export const runAlarm = Effect.fn("VenueObject.runAlarm")(function* () {
  const alarm = yield* VenueAlarm;

  yield* sendEvents().pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;

        yield* alarm.wakeAt(DateTime.addDuration(now, afterDefect));
        yield* Effect.logError("Sending Events failed", cause);
      })
    )
  );

  yield* catchUpD1();
});

/** Cron's wake for a Venue that D1 lists with old unsent Events. */
export class ResendEvents extends Schema.Class<ResendEvents>("ResendEvents")({
  venueId: VenueId,
}) {}

/**
 * Cron's wake. With Events unsent, the object marks itself listed and sets
 * the alarm for now, which sends them and unlists it once none is left. With
 * none, as after its Venue was erased, it unlists itself at once.
 */
export const resendEvents = Effect.fn("VenueObject.resendEvents")(function* (
  request: ResendEvents
) {
  const storage = yield* VenueStorage;
  const erased = yield* storage.erased;

  yield* WideEvent.annotate({ venue_id: request.venueId });

  if (!erased && !(yield* nothingUnsent())) {
    const sql = yield* SqlClient.SqlClient;
    const alarm = yield* VenueAlarm;

    yield* sql`UPDATE outbox SET listed = 1`;
    yield* alarm.wakeAt(yield* DateTime.now);
    yield* Effect.logInfo("Cron woke the outbox");

    return;
  }

  if (erased) {
    const behind = yield* OutboxesBehind;

    yield* behind
      .unlist(request.venueId)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Unlisting the outbox in D1 failed", { error })
        )
      );

    return;
  }

  yield* unlist(request.venueId);
}, Effect.scoped);
