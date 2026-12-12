import type { AuthSession } from "@qulo/domain";
import { EmailInput, Timestamp, User } from "@qulo/domain";
import { Context, Schema } from "effect";
import { HttpStatus } from "effect/http";
import {
  HttpApiMiddleware,
  HttpApiSchema,
  HttpApiSecurity,
} from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

/** The signed-in User, provided to every endpoint behind `RequireAuth`. */
export class CurrentUser extends Context.Service<
  CurrentUser,
  { readonly user: User; readonly authSession: AuthSession }
>()("api/auth/CurrentUser") {}

export class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  "Unauthorized",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Unauthorized") }
) {}

/** The auth session's random token, in an `HttpOnly` cookie. */
export const authSessionCookie = HttpApiSecurity.apiKey({
  in: "cookie",
  key: "qulo_auth",
});

export class RequireAuth extends HttpApiMiddleware.Service<
  RequireAuth,
  { provides: CurrentUser; requires: never }
>()("api/auth/RequireAuth", {
  requiredForClient: true,
  security: { authSessionCookie },
  error: Unauthorized,
}) {}

/** Holds the signed Google sign-in state between the redirect and the callback. */
export const oauthStateCookie = HttpApiSecurity.apiKey({
  in: "cookie",
  key: "qulo_oauth_state",
});

/** Why a Google sign-in returned to the sign-in page. The web app explains each one. */
export const SignInErrorCode = Schema.Literals([
  "google_cancelled",
  "google_failed",
  "google_unavailable",
  "google_email_unverified",
]);

export type SignInErrorCode = typeof SignInErrorCode.Type;

/** Email sign-in can't send right now, for example because no email provider is set up. */
export class EmailSignInUnavailable extends Schema.TaggedError<EmailSignInUnavailable>()(
  "EmailSignInUnavailable",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("ServiceUnavailable") }
) {}

/** Too many sign-in emails were asked for, from this address or for this email. */
export class TooManySignInRequests extends Schema.TaggedError<TooManySignInRequests>()(
  "TooManySignInRequests",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("TooManyRequests") }
) {}

/** The Turnstile check didn't pass, so nothing was sent. */
export class HumanCheckFailed extends Schema.TaggedError<HumanCheckFailed>()(
  "HumanCheckFailed",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("BadRequest") }
) {}

/** Why a Magic link didn't sign anyone in. */
export const MagicLinkProblem = Schema.Literals(["expired", "used", "unknown"]);

export type MagicLinkProblem = typeof MagicLinkProblem.Type;

export class MagicLinkInvalid extends Schema.TaggedError<MagicLinkInvalid>()(
  "MagicLinkInvalid",
  { problem: MagicLinkProblem },
  { httpApiStatus: HttpStatus.fromLiteral("BadRequest") }
) {}

export class AuthApiGroup extends HttpApiGroup.make("auth")
  .add(
    // Answers the same whether or not the email has an account.
    HttpApiEndpoint.post("sendMagicLink", "/magic-link", {
      payload: Schema.Struct({
        email: EmailInput,
        /** From the Turnstile widget. Needed when the sign-in options give a site key. */
        turnstileToken: Schema.String.pipe(Schema.optional),
        /**
         * A path in the app to open after sign-in, such as an Invite link.
         * Anything but a path on Qulo's own origin opens the home page.
         */
        returnTo: Schema.String.pipe(Schema.optional),
      }),
      success: HttpApiSchema.NoContent,
      error: [EmailSignInUnavailable, TooManySignInRequests, HumanCheckFailed],
    })
  )
  .add(
    // What the sign-in page needs before it renders, such as the Turnstile site key.
    HttpApiEndpoint.get("signInOptions", "/sign-in-options", {
      success: Schema.Struct({
        turnstileSiteKey: Schema.OptionFromNullOr(Schema.String),
      }),
    })
  )
  .add(
    // A POST, not the link itself, so email scanners that open links don't use it up.
    HttpApiEndpoint.post("redeemMagicLink", "/magic-link/redeem", {
      payload: Schema.Struct({ token: Schema.NonEmptyString }),
      success: HttpApiSchema.NoContent,
      error: MagicLinkInvalid,
    })
  )
  .add(
    // Starts Google sign-in: redirects to Google with PKCE and a signed state.
    HttpApiEndpoint.get("signInWithGoogle", "/google", {
      query: Schema.Struct({
        returnTo: Schema.NonEmptyString.pipe(Schema.optionalKey),
      }),
      success: HttpApiSchema.Empty(HttpStatus.fromLiteral("Found")),
    })
  )
  .add(
    // Google returns here. Redirects into the app, or to the sign-in page with a `signInError`.
    HttpApiEndpoint.get("googleCallback", "/google/callback", {
      query: Schema.Struct({
        code: Schema.NonEmptyString.pipe(Schema.optionalKey),
        state: Schema.NonEmptyString.pipe(Schema.optionalKey),
        error: Schema.NonEmptyString.pipe(Schema.optionalKey),
      }),
      success: HttpApiSchema.Empty(HttpStatus.fromLiteral("Found")),
    })
  )
  .add(
    HttpApiEndpoint.get("me", "/me", {
      success: Schema.Struct({
        user: User,
        /**
         * When a Demo venue visitor's auth session ends, with the Demo
         * venue. Null for everyone else.
         */
        demoEndsAt: Schema.OptionFromNullOr(Timestamp),
      }),
    }).middleware(RequireAuth)
  )
  .add(
    HttpApiEndpoint.post("signOut", "/sign-out", {
      success: HttpApiSchema.NoContent,
    }).middleware(RequireAuth)
  )
  .prefix("/api/auth") {}
