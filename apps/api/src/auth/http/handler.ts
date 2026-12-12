import {
  Api,
  CurrentUser,
  EmailSignInUnavailable,
  HumanCheckFailed,
  MagicLinkInvalid,
  oauthStateCookie,
  TooManySignInRequests,
} from "@qulo/api";
import type { SignInErrorCode } from "@qulo/api";
import { Effect, Option, Redacted } from "effect";
import { HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { Guard } from "../../abuse/guard.ts";
import { Turnstile } from "../../abuse/turnstile.ts";
import * as WideEvent from "../../wide-event.ts";
import { AuthSessions, isExtendable } from "../auth-sessions.ts";
import { GoogleSignIn } from "../google-sign-in.ts";
import { MagicLinks } from "../magic-links.ts";
import {
  clearAuthSessionCookie,
  clearOAuthStateCookie,
  setAuthSessionCookie,
  setOAuthStateCookie,
} from "./cookies.ts";
import { errorPath, returnToPath } from "./redirects.ts";

const redirectWithError = (failure: { readonly code: SignInErrorCode }) =>
  Effect.succeed(HttpServerResponse.redirect(errorPath(failure.code)));

export const layer = HttpApiBuilder.group(
  Api,
  "auth",
  Effect.fnUntraced(function* (handlers) {
    const magicLinks = yield* MagicLinks;
    const authSessions = yield* AuthSessions;
    const googleSignIn = yield* GoogleSignIn;
    const turnstile = yield* Turnstile;
    const guard = yield* Guard;

    return handlers.handleAll({
      sendMagicLink: Effect.fn("api.auth.sendMagicLink")(
        function* ({ payload, request }) {
          yield* guard.check({
            action: "send-magic-link",
            turnstileToken: payload.turnstileToken,
            headers: request.headers,
          });
          yield* magicLinks.send(payload.email, returnToPath(payload.returnTo));
        },
        // Every answer is the same whether or not the email has an account.
        (effect) =>
          effect.pipe(
            Effect.catchTags({
              MailNotSent: () => new EmailSignInUnavailable(),
              MagicLinkLimited: (limited) =>
                limited.reason === "daily"
                  ? new EmailSignInUnavailable()
                  : new TooManySignInRequests(),
              RequestLimited: () => new TooManySignInRequests(),
              HumanCheckRejected: () => new HumanCheckFailed(),
            })
          )
      ),
      signInOptions: () =>
        Effect.succeed({ turnstileSiteKey: turnstile.siteKey }),
      redeemMagicLink: Effect.fn("api.auth.redeemMagicLink")(
        function* ({ payload }) {
          const user = yield* magicLinks.redeem(Redacted.make(payload.token));
          yield* setAuthSessionCookie(yield* authSessions.start(user));
          yield* WideEvent.annotate({ user_id: user.id });
        },
        (effect) =>
          effect.pipe(
            Effect.catchTag(
              "MagicLinkRejected",
              (rejected) => new MagicLinkInvalid({ problem: rejected.problem })
            )
          )
      ),
      signInWithGoogle: Effect.fn("api.auth.signInWithGoogle")(
        function* ({ query }) {
          const { url, stateCookie } = yield* googleSignIn.start({
            returnTo: returnToPath(query.returnTo),
          });

          yield* setOAuthStateCookie(stateCookie);

          return HttpServerResponse.redirect(url);
        },
        (effect) =>
          effect.pipe(Effect.catchTag("GoogleSignInFailed", redirectWithError))
      ),
      googleCallback: Effect.fn("api.auth.googleCallback")(
        function* ({ query }) {
          const stateCookie =
            yield* HttpApiBuilder.securityDecode(oauthStateCookie);

          yield* clearOAuthStateCookie;

          const { user, returnTo } = yield* googleSignIn.finish({
            code: query.code,
            state: query.state,
            error: query.error,
            stateCookie,
          });

          yield* setAuthSessionCookie(yield* authSessions.start(user));
          yield* WideEvent.annotate({ user_id: user.id });

          return HttpServerResponse.redirect(returnTo);
        },
        (effect) =>
          effect.pipe(Effect.catchTag("GoogleSignInFailed", redirectWithError))
      ),
      me: Effect.fn("api.auth.me")(function* () {
        const { user, authSession } = yield* CurrentUser;

        // Only a Demo venue's visitor has an auth session that never extends.
        return {
          user,
          demoEndsAt: isExtendable(authSession)
            ? Option.none()
            : Option.some(authSession.expiresAt),
        };
      }),
      signOut: Effect.fn("api.auth.signOut")(function* () {
        const { authSession } = yield* CurrentUser;
        yield* authSessions.end(authSession);
        yield* clearAuthSessionCookie;
      }),
    });
  })
);
