import { CurrentUser, RequireAuth, Unauthorized } from "@qulo/api";
import { Effect, Layer, Option } from "effect";

import * as WideEvent from "../../wide-event.ts";
import { AuthSessions } from "../auth-sessions.ts";

export const layer = Layer.effect(
  RequireAuth,
  Effect.gen(function* () {
    const authSessions = yield* AuthSessions;

    return RequireAuth.of({
      authSessionCookie: Effect.fnUntraced(function* (
        httpEffect,
        { credential }
      ) {
        const found = yield* authSessions.verify(credential);

        if (Option.isNone(found)) {
          return yield* new Unauthorized();
        }

        yield* WideEvent.annotate({ user_id: found.value.user.id });

        return yield* Effect.provideService(
          httpEffect,
          CurrentUser,
          CurrentUser.of(found.value)
        );
      }),
    });
  })
);
