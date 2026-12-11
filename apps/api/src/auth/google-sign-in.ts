import { SignInErrorCode } from "@qulo/api";
import type { User } from "@qulo/domain";
import { EmailInput, Timestamp, UserId } from "@qulo/domain";
import {
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
  Schema,
} from "effect";
import type { SecureRandom } from "effect/crypto";
import { Digest } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { makeSigner } from "./signer.ts";
import * as Store from "./store.ts";
import { randomId, randomToken } from "./tokens.ts";

const AUTHORIZATION_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"] as const;

/** The person has this long to choose an account at Google. */
const stateLifetime = Duration.minutes(10);

export const callbackPath = "/api/auth/google/callback";

/** Google sign-in stopped. `code` tells the web app what to say. */
export class GoogleSignInFailed extends Schema.TaggedError<GoogleSignInFailed>()(
  "GoogleSignInFailed",
  { code: SignInErrorCode }
) {}

const failed = (code: SignInErrorCode, why: string) =>
  Effect.logWarning(`Google sign-in failed: ${why}`).pipe(
    Effect.andThen(Effect.fail(new GoogleSignInFailed({ code })))
  );

/** What the browser keeps, signed, between the redirect and the callback. */
const State = Schema.fromJsonString(
  Schema.Struct({
    state: Schema.String,
    codeVerifier: Schema.String,
    nonce: Schema.String,
    returnTo: Schema.String,
    expiresAt: Timestamp,
  })
);

const TokenResponse = Schema.Struct({ id_token: Schema.String });

const IdTokenClaims = Schema.fromJsonString(
  Schema.Struct({
    iss: Schema.Literals(ISSUERS),
    aud: Schema.String,
    exp: Schema.Finite,
    sub: Schema.NonEmptyString,
    nonce: Schema.String,
    email: Schema.String,
    email_verified: Schema.Union([Schema.Boolean, Schema.String]),
    name: Schema.String.pipe(Schema.optionalKey),
  })
);

export class GoogleSignIn extends Context.Service<
  GoogleSignIn,
  {
    /** The Google URL to send the browser to, and the signed state for its cookie. */
    readonly start: (input: {
      readonly returnTo: string;
    }) => Effect.Effect<
      { readonly url: URL; readonly stateCookie: string },
      GoogleSignInFailed
    >;
    /** Checks Google's answer and returns its User, created if new. */
    readonly finish: (input: {
      readonly code: string | undefined;
      readonly state: string | undefined;
      readonly error: string | undefined;
      readonly stateCookie: Redacted.Redacted;
    }) => Effect.Effect<
      { readonly user: User; readonly returnTo: string },
      GoogleSignInFailed
    >;
  }
>()("api/auth/GoogleSignIn") {}

export interface GoogleClient {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted;
}

export interface GoogleSignInOptions {
  /** None until the Google OAuth client is set up. Sign-in then says it's unavailable. */
  readonly client: Option.Option<GoogleClient>;
  /** The web app's origin. The callback URL is built from it, never from a request. */
  readonly appUrl: URL;
}

const unavailable = GoogleSignIn.of({
  start: () => failed("google_unavailable", "no OAuth client is set up"),
  finish: () => failed("google_unavailable", "no OAuth client is set up"),
});

const makeWith = (client: GoogleClient, appUrl: URL) =>
  Effect.gen(function* () {
    const store = yield* Store.Store;
    const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

    const services = yield* Effect.context<
      SecureRandom.SecureRandom | Digest.Digest
    >();

    // The state cookie is signed with a key only this Worker and Google know,
    // so there is no separate secret to set up.
    const signer = yield* makeSigner(
      Redacted.make(`qulo-oauth-state:${Redacted.value(client.clientSecret)}`)
    );

    const redirectUri = new URL(callbackPath, appUrl).toString();

    const random = Effect.map(randomToken, Redacted.value);

    const challengeOf = Effect.fnUntraced(function* (verifier: string) {
      const digest = yield* Digest.Digest;

      const hash = yield* digest.digest(
        Digest.sha256,
        new TextEncoder().encode(verifier)
      );

      return Base64Url.encode(hash);
    });

    const readState = Effect.fnUntraced(function* (cookie: Redacted.Redacted) {
      const body = yield* signer.unsign(Redacted.value(cookie));

      const json = Option.flatMap(body, (value) =>
        Result.getSuccess(Base64Url.decodeString(value))
      );

      if (Option.isNone(json)) {
        return yield* failed(
          "google_failed",
          "the state cookie is missing or forged"
        );
      }

      const state = yield* Schema.decodeEffect(State)(json.value).pipe(
        Effect.orDie
      );

      if (
        DateTime.isGreaterThanOrEqualTo(yield* DateTime.now, state.expiresAt)
      ) {
        return yield* failed("google_failed", "the state cookie expired");
      }

      return state;
    });

    const exchangeCode = (code: string, codeVerifier: string) =>
      http
        .execute(
          HttpClientRequest.post(TOKEN_ENDPOINT).pipe(
            HttpClientRequest.acceptJson,
            HttpClientRequest.bodyUrlParams({
              grant_type: "authorization_code",
              code,
              code_verifier: codeVerifier,
              client_id: client.clientId,
              client_secret: Redacted.value(client.clientSecret),
              redirect_uri: redirectUri,
            })
          )
        )
        .pipe(
          Effect.flatMap(HttpClientResponse.schemaBodyJson(TokenResponse)),
          Effect.tapCause((cause) =>
            Effect.logWarning(
              "Google sign-in failed: the code exchange failed",
              cause
            )
          ),
          Effect.mapError(
            () => new GoogleSignInFailed({ code: "google_failed" })
          )
        );

    // The ID token comes straight from Google's token endpoint over TLS, so
    // its signature needs no check (OpenID Connect Core 3.1.3.7).
    const readIdToken = Effect.fnUntraced(function* (
      idToken: string,
      nonce: string
    ) {
      const payload = Result.getSuccess(
        Base64Url.decodeString(idToken.split(".")[1] ?? "")
      );

      const claims = yield* Option.match(payload, {
        onNone: () => failed("google_failed", "the ID token isn't a JWT"),
        onSome: (json) =>
          Schema.decodeEffect(IdTokenClaims)(json).pipe(
            Effect.catch(() =>
              failed("google_failed", "the ID token has unexpected claims")
            )
          ),
      });

      const now = DateTime.toEpochMillis(yield* DateTime.now);

      if (
        claims.aud !== client.clientId ||
        claims.nonce !== nonce ||
        now >= claims.exp * 1000
      ) {
        return yield* failed(
          "google_failed",
          "the ID token's audience, nonce or expiry is wrong"
        );
      }

      if (claims.email_verified !== true && claims.email_verified !== "true") {
        return yield* failed(
          "google_email_unverified",
          "the Google account's email isn't verified"
        );
      }

      const email = yield* Schema.decodeEffect(EmailInput)(claims.email).pipe(
        Effect.catch(() =>
          failed("google_failed", "Google sent an email Qulo can't use")
        )
      );

      return {
        subject: claims.sub,
        email,
        name: Option.fromNullishOr(claims.name),
      };
    });

    return GoogleSignIn.of({
      start: Effect.fn("GoogleSignIn.start")(function* ({ returnTo }) {
        const state = yield* random;
        const nonce = yield* random;
        const codeVerifier = yield* random;

        const url = new URL(AUTHORIZATION_ENDPOINT);
        url.search = new URLSearchParams({
          client_id: client.clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: "openid email profile",
          state,
          nonce,
          code_challenge: yield* challengeOf(codeVerifier),
          code_challenge_method: "S256",
          prompt: "select_account",
        }).toString();

        const json = yield* Schema.encodeEffect(State)({
          state,
          codeVerifier,
          nonce,
          returnTo,
          expiresAt: DateTime.addDuration(yield* DateTime.now, stateLifetime),
        }).pipe(Effect.orDie);

        return { url, stateCookie: yield* signer.sign(Base64Url.encode(json)) };
      }, Effect.provideContext(services)),

      finish: Effect.fn("GoogleSignIn.finish")(function* (input) {
        if (input.error !== undefined) {
          return yield* failed(
            "google_cancelled",
            `Google said ${input.error}`
          );
        }

        const saved = yield* readState(input.stateCookie);

        if (input.state !== saved.state || input.code === undefined) {
          return yield* failed(
            "google_failed",
            "the state doesn't match, or there is no code"
          );
        }

        const { id_token } = yield* exchangeCode(
          input.code,
          saved.codeVerifier
        );

        const identity = yield* readIdToken(id_token, saved.nonce);

        const user = yield* store.userForGoogle({
          id: UserId.make(yield* randomId),
          now: yield* DateTime.now,
          ...identity,
        });

        return { user, returnTo: saved.returnTo };
      }, Effect.provideContext(services)),
    });
  });

export const make = (options: GoogleSignInOptions) =>
  Option.match(options.client, {
    onNone: () => Effect.succeed(unavailable),
    onSome: (client) => makeWith(client, options.appUrl),
  });

export const layer = (options: GoogleSignInOptions) =>
  Layer.effect(GoogleSignIn, make(options));

/** Both values come from the Google Cloud OAuth client. Empty means not set up yet. */
export const config: Config.Config<Option.Option<GoogleClient>> = Config.all({
  clientId: Config.String("GOOGLE_CLIENT_ID").pipe(Config.withDefault("")),
  clientSecret: Config.String("GOOGLE_CLIENT_SECRET").pipe(
    Config.withDefault("")
  ),
}).pipe(
  Config.map(({ clientId, clientSecret }) =>
    clientId === "" || clientSecret === ""
      ? Option.none()
      : Option.some({ clientId, clientSecret: Redacted.make(clientSecret) })
  )
);
