import type { ReplayFailed } from "@qulo/api";
import {
  Api,
  CurrentUser,
  DeadLetterId,
  DeadLetterNotFound,
  DeadLetterReplayed,
  OperatorNotFound,
  RequireOperator,
} from "@qulo/api";
import { Config, Context, Effect, Layer, Option, Schema } from "effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { AuthSessions } from "../auth/auth-sessions.ts";
import * as FailedMessages from "../events/failed-messages.ts";
import type { MessageBody } from "../events/message.ts";
import * as WideEvent from "../wide-event.ts";

/**
 * The Users who may open the operator pages: Operators, who run Qulo itself
 * (ADR 0011). A platform check, so it never goes through `can()`.
 */
export class Operators extends Context.Service<
  Operators,
  { readonly has: (userId: string) => boolean }
>()("api/operator/Operators") {}

/** These User ids are Operators. None means nobody is. */
export const operators = (userIds: readonly string[]) =>
  Layer.succeed(Operators)({
    has: (userId) => userIds.includes(userId),
  });

/**
 * `OPERATOR_USER_IDS`: User ids, separated by commas, read when the Worker
 * deploys (see docs/engineering/releases.md). Unset or empty means nobody.
 */
export const config: Config.Config<readonly string[]> = Config.String(
  "OPERATOR_USER_IDS"
).pipe(
  Config.withDefault(""),
  Config.map((value) =>
    value
      .split(",")
      .map((id) => id.trim())
      .filter((id) => id !== "")
  )
);

/** Sends a dead letter's body to `qulo-events` again. */
export class EventReplays extends Context.Service<
  EventReplays,
  { readonly send: (body: MessageBody) => Effect.Effect<void, ReplayFailed> }
>()("api/operator/EventReplays") {}

const notFound = new OperatorNotFound();

/**
 * Lets a request through only with an Operator's auth session. Anything
 * else, signed out included, gets the same 404, so the pages stay hidden.
 */
const requireOperator = Layer.effect(
  RequireOperator,
  Effect.gen(function* () {
    const authSessions = yield* AuthSessions;
    const list = yield* Operators;

    return RequireOperator.of({
      authSessionCookie: Effect.fnUntraced(function* (
        httpEffect,
        { credential }
      ) {
        const found = yield* authSessions.verify(credential);

        if (Option.isNone(found) || !list.has(found.value.user.id)) {
          return yield* notFound;
        }

        yield* WideEvent.annotate({
          user_id: found.value.user.id,
          operator: true,
        });

        return yield* Effect.provideService(
          httpEffect,
          CurrentUser,
          CurrentUser.of(found.value)
        );
      }),
    });
  })
);

const isDeadLetterId = Schema.is(DeadLetterId);

const handlers = HttpApiBuilder.group(
  Api,
  "operator",
  Effect.fnUntraced(function* (group) {
    const failed = yield* FailedMessages.FailedMessages;
    const replays = yield* EventReplays;

    return group.handleAll({
      deadLetters: Effect.fn("api.operator.deadLetters")(function* () {
        return yield* failed.listDead().pipe(Effect.orDie);
      }),
      replay: Effect.fn("api.operator.replay")(function* ({ params }) {
        const { user } = yield* CurrentUser;

        if (!isDeadLetterId(params.id)) {
          return yield* new DeadLetterNotFound();
        }

        const { id } = params;

        yield* WideEvent.annotate({ dead_letter_id: id });

        // The mark first, so two presses never send the message twice.
        const started = yield* failed
          .startReplay(id, user.id)
          .pipe(Effect.orDie);

        if ("refused" in started) {
          return yield* started.refused === "replayed"
            ? new DeadLetterReplayed()
            : new DeadLetterNotFound();
        }

        yield* replays
          .send(started.body)
          .pipe(
            Effect.tapError(() =>
              failed
                .undoReplay(id)
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logError("Taking the replay mark off failed", cause)
                  )
                )
            )
          );

        yield* Effect.logInfo("Dead letter replayed");

        const letter = yield* failed.findDead(id).pipe(Effect.orDie);

        return yield* Option.match(letter, {
          onNone: () => Effect.fail(new DeadLetterNotFound()),
          onSome: Effect.succeed,
        });
      }, Effect.scoped),
    });
  })
);

/**
 * The operator endpoints and their 404 gate. Needs `Operators`,
 * `EventReplays`, `AuthSessions`, D1 and Digest.
 */
export const layer = handlers.pipe(
  Layer.provide(requireOperator),
  Layer.provide(FailedMessages.layer)
);
