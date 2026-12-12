import { D1Client } from "@effect/sql-d1";
import type { DeadLetters, DeadLetterId } from "@qulo/api";
import { DeadLetter } from "@qulo/api";
import type { UserId } from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { Digest } from "effect/crypto";
import { Hex } from "effect/encoding";
import type { SqlError } from "effect/sql";
import { SqlSchema } from "effect/sql";

import type { MessageBody } from "./message.ts";

/** The dead letters the operator page lists at most, newest first. */
export const deadLettersPerPage = 50;

/** What a failed message says about itself, read without trusting it. */
const Summary = Schema.Struct({
  venueId: Schema.String,
  events: Schema.Array(
    Schema.Struct({ id: Schema.String, type: Schema.String })
  ),
});

const summarize = (body: MessageBody) =>
  Option.match(Schema.decodeUnknownOption(Summary)(body), {
    onNone: () => ({
      venueId: null,
      events: 0,
      eventTypes: "[]",
      firstEventId: null,
      lastEventId: null,
    }),
    onSome: ({ venueId, events }) => ({
      venueId,
      events: events.length,
      eventTypes: JSON.stringify([...new Set(events.map(({ type }) => type))]),
      firstEventId: events.at(0)?.id ?? null,
      lastEventId: events.at(-1)?.id ?? null,
    }),
  });

/** A `failed_messages` row as the page reads it. */
const DeadLetterRow = Schema.Struct({
  ...DeadLetter.fields,
  eventTypes: Schema.fromJsonString(Schema.Array(Schema.String)),
});

const deadLetterColumns = `id, venue_id, events, event_types, first_event_id,
  last_event_id, attempts, error, first_failed_at, last_failed_at, dead_at,
  replayed_at, replayed_by`;

/** Why a replay can't start. */
export type ReplayRefused = "not-found" | "replayed";

/**
 * D1's record of the queue messages that failed (`failed_messages`): each
 * failed try, the ones that failed every try (dead letters), and replays.
 * Every write is one statement, safe to repeat.
 */
export class FailedMessages extends Context.Service<
  FailedMessages,
  {
    /** Records a failed try: the tries so far and the error. */
    readonly recordFailure: (input: {
      readonly body: MessageBody;
      readonly attempts: number;
      readonly error: string;
    }) => Effect.Effect<void, SqlError.SqlError>;
    /** Forgets the failed tries of a message that worked on a later try. */
    readonly forget: (
      body: MessageBody
    ) => Effect.Effect<void, SqlError.SqlError>;
    /** Marks the message dead: it failed every try and reached the dead-letter queue. */
    readonly storeDead: (
      body: MessageBody
    ) => Effect.Effect<void, SqlError.SqlError>;
    /** The dead letters, newest first. */
    readonly listDead: () => Effect.Effect<
      DeadLetters,
      SqlError.SqlError | Schema.SchemaError
    >;
    readonly findDead: (
      id: DeadLetterId
    ) => Effect.Effect<
      Option.Option<DeadLetter>,
      SqlError.SqlError | Schema.SchemaError
    >;
    /**
     * Marks a dead letter replayed by `by`, if it isn't already, and answers
     * its body to send. Only one replay of a letter can hold the mark.
     */
    readonly startReplay: (
      id: DeadLetterId,
      by: UserId
    ) => Effect.Effect<
      { readonly body: MessageBody } | { readonly refused: ReplayRefused },
      SqlError.SqlError | Schema.SchemaError
    >;
    /** Takes the mark off again, when the queue didn't take the message. */
    readonly undoReplay: (
      id: DeadLetterId
    ) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("api/events/FailedMessages") {}

export const layer = Layer.effect(
  FailedMessages,
  Effect.gen(function* () {
    const d1 = yield* D1Client.D1Client;
    const digest = yield* Digest.Digest;

    const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

    /** The body's JSON and its key: the SHA-256 of that JSON, as hex. */
    const keyed = Effect.fnUntraced(function* (body: MessageBody) {
      const json = JSON.stringify(body);

      const bytes = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(json))
        .pipe(Effect.orDie);

      return { id: Hex.encode(bytes), json };
    });

    const findAll = SqlSchema.findAll({
      Request: Schema.Number,
      Result: DeadLetterRow,
      execute: (limit) =>
        d1`SELECT ${d1.literal(deadLetterColumns)} FROM failed_messages
           WHERE dead_at IS NOT NULL
           ORDER BY dead_at DESC, id
           LIMIT ${limit}`,
    });

    const findOne = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: DeadLetterRow,
      execute: (id) =>
        d1`SELECT ${d1.literal(deadLetterColumns)} FROM failed_messages
           WHERE id = ${id} AND dead_at IS NOT NULL`,
    });

    const claimed = SqlSchema.findOneOption({
      Request: Schema.Struct({
        id: Schema.String,
        at: Schema.String,
        by: Schema.String,
      }),
      Result: Schema.Struct({ body: Schema.fromJsonString(Schema.Json) }),
      execute: ({ id, at, by }) =>
        d1`UPDATE failed_messages SET replayed_at = ${at}, replayed_by = ${by}
           WHERE id = ${id} AND dead_at IS NOT NULL AND replayed_at IS NULL
           RETURNING body`,
    });

    return FailedMessages.of({
      recordFailure: Effect.fn("FailedMessages.recordFailure")(function* ({
        body,
        attempts,
        error,
      }) {
        const { id, json } = yield* keyed(body);
        const summary = summarize(body);
        const at = yield* now;

        // The first try keeps its time. A replayed message that fails again
        // starts its tries over, so the page shows them once it is dead again.
        yield* d1`
          INSERT INTO failed_messages
            (id, body, venue_id, events, event_types, first_event_id,
             last_event_id, attempts, error, first_failed_at, last_failed_at)
          VALUES (${id}, ${json}, ${summary.venueId}, ${summary.events},
                  ${summary.eventTypes}, ${summary.firstEventId},
                  ${summary.lastEventId}, ${attempts}, ${error}, ${at}, ${at})
          ON CONFLICT (id) DO UPDATE SET
            attempts = excluded.attempts,
            error = excluded.error,
            last_failed_at = excluded.last_failed_at`;
      }),
      forget: Effect.fn("FailedMessages.forget")(function* (body) {
        const { id } = yield* keyed(body);

        // A dead letter stays for the page, replayed or not.
        yield* d1`DELETE FROM failed_messages
                  WHERE id = ${id} AND dead_at IS NULL`;
      }),
      storeDead: Effect.fn("FailedMessages.storeDead")(function* (body) {
        const { id, json } = yield* keyed(body);
        const summary = summarize(body);
        const at = yield* now;

        // Keeps the tries and error the consumer recorded. With none, such
        // as when D1 was down for every try, they stay null.
        yield* d1`
          INSERT INTO failed_messages
            (id, body, venue_id, events, event_types, first_event_id,
             last_event_id, first_failed_at, last_failed_at, dead_at)
          VALUES (${id}, ${json}, ${summary.venueId}, ${summary.events},
                  ${summary.eventTypes}, ${summary.firstEventId},
                  ${summary.lastEventId}, ${at}, ${at}, ${at})
          ON CONFLICT (id) DO UPDATE SET
            dead_at = excluded.dead_at,
            replayed_at = NULL,
            replayed_by = NULL`;
      }),
      listDead: Effect.fn("FailedMessages.listDead")(function* () {
        const rows = yield* findAll(deadLettersPerPage + 1);

        return {
          letters: rows.slice(0, deadLettersPerPage),
          more: rows.length > deadLettersPerPage,
        };
      }),
      findDead: (id) => findOne(id),
      startReplay: Effect.fn("FailedMessages.startReplay")(function* (id, by) {
        const row = yield* claimed({ id, at: yield* now, by });

        if (Option.isSome(row)) {
          return { body: row.value.body };
        }

        const letter = yield* findOne(id);

        return {
          refused: Option.isSome(letter) ? "replayed" : "not-found",
        } as const;
      }),
      undoReplay: Effect.fn("FailedMessages.undoReplay")(function* (id) {
        yield* d1`UPDATE failed_messages
                  SET replayed_at = NULL, replayed_by = NULL
                  WHERE id = ${id}`;
      }),
    });
  })
);
