import type { User } from "@qulo/domain";
import { AuthSession, AuthSessionId } from "@qulo/domain";
import { Context, DateTime, Duration, Effect, Layer, Option } from "effect";
import type { Redacted } from "effect";
import type { Digest, SecureRandom } from "effect/crypto";

import * as Store from "./store.ts";
import { hashToken, randomId, randomToken } from "./tokens.ts";

/** How long an auth session lasts without use. */
const lifetime = Duration.days(30);

/** Using an auth session with less than this left extends it to a full lifetime. */
const extendBelow = Duration.days(15);

export class AuthSessions extends Context.Service<
  AuthSessions,
  {
    /** Signs the User in on this browser. The token goes in the cookie. */
    readonly start: (user: User) => Effect.Effect<{
      readonly token: Redacted.Redacted;
      readonly authSession: AuthSession;
    }>;
    /** The User behind a cookie's token, if the auth session is still valid. */
    readonly verify: (
      token: Redacted.Redacted
    ) => Effect.Effect<
      Option.Option<{ readonly user: User; readonly authSession: AuthSession }>
    >;
    readonly end: (authSession: AuthSession) => Effect.Effect<void>;
  }
>()("api/auth/AuthSessions") {}

export const make = Effect.gen(function* () {
  const store = yield* Store.Store;

  const services = yield* Effect.context<
    SecureRandom.SecureRandom | Digest.Digest
  >();

  return AuthSessions.of({
    start: Effect.fn("AuthSessions.start")(function* (user) {
      const now = yield* DateTime.now;
      const token = yield* randomToken;

      const authSession = new AuthSession({
        id: AuthSessionId.make(yield* randomId),
        userId: user.id,
        expiresAt: DateTime.addDuration(now, lifetime),
        createdAt: now,
      });

      yield* store.insertAuthSession({
        authSession,
        tokenHash: yield* hashToken(token),
      });

      return { token, authSession };
    }, Effect.provideContext(services)),

    verify: Effect.fn("AuthSessions.verify")(function* (token) {
      const found = yield* store.findAuthSession({
        tokenHash: yield* hashToken(token),
      });

      if (Option.isNone(found)) {
        return Option.none();
      }

      const { user, authSession } = found.value;
      const now = yield* DateTime.now;

      if (DateTime.isGreaterThanOrEqualTo(now, authSession.expiresAt)) {
        yield* store.deleteAuthSession({ authSession });

        return Option.none();
      }

      if (
        Duration.isLessThan(
          DateTime.distance(now, authSession.expiresAt),
          extendBelow
        )
      ) {
        const extended = new AuthSession({
          id: authSession.id,
          userId: authSession.userId,
          createdAt: authSession.createdAt,
          expiresAt: DateTime.addDuration(now, lifetime),
        });

        yield* store.extendAuthSession({ authSession: extended });

        return Option.some({ user, authSession: extended });
      }

      return Option.some({ user, authSession });
    }, Effect.provideContext(services)),

    end: (authSession) => store.deleteAuthSession({ authSession }),
  });
});

export const layer = Layer.effect(AuthSessions, make);
