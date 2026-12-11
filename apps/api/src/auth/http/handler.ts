import {
  Api,
  CurrentUser,
  EmailSignInUnavailable,
  MagicLinkInvalid,
} from "@qulo/api";
import { Effect, Redacted } from "effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { AuthSessions } from "../auth-sessions.ts";
import { MagicLinks } from "../magic-links.ts";
import { clearAuthSessionCookie, setAuthSessionCookie } from "./cookies.ts";

export const layer = HttpApiBuilder.group(
  Api,
  "auth",
  Effect.fnUntraced(function* (handlers) {
    const magicLinks = yield* MagicLinks;
    const authSessions = yield* AuthSessions;

    return handlers.handleAll({
      sendMagicLink: Effect.fn("api.auth.sendMagicLink")(
        function* ({ payload }) {
          yield* magicLinks.send(payload.email);
        },
        (effect) =>
          effect.pipe(
            Effect.catchTag("MailNotSent", () => new EmailSignInUnavailable())
          )
      ),
      redeemMagicLink: Effect.fn("api.auth.redeemMagicLink")(
        function* ({ payload }) {
          const user = yield* magicLinks.redeem(Redacted.make(payload.token));
          yield* setAuthSessionCookie(yield* authSessions.start(user));
          yield* Effect.annotateLogsScoped({ user_id: user.id });
        },
        (effect) =>
          effect.pipe(
            Effect.catchTag(
              "MagicLinkRejected",
              (rejected) => new MagicLinkInvalid({ problem: rejected.problem })
            )
          )
      ),
      me: Effect.fn("api.auth.me")(function* () {
        const { user } = yield* CurrentUser;

        return { user };
      }),
      signOut: Effect.fn("api.auth.signOut")(function* () {
        const { authSession } = yield* CurrentUser;
        yield* authSessions.end(authSession);
        yield* clearAuthSessionCookie;
      }),
    });
  })
);
