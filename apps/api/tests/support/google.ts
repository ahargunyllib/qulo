import { Effect, Layer, Redacted } from "effect";
import { Base64Url } from "effect/encoding";
import { HttpClient, HttpClientResponse } from "effect/http";

import type { App } from "./app.ts";
import { appUrl, cookieFrom } from "./app.ts";

/** A fake of Google sign-in for the app's tests: its client and its token endpoint. */
export const client = {
  clientId: "qulo-test.apps.googleusercontent.com",
  clientSecret: Redacted.make("test-secret"),
};

interface Claims {
  readonly iss: string;
  readonly aud: string;
  readonly exp: number;
  readonly sub: string;
  readonly nonce: string;
  readonly email: string;
  readonly email_verified: boolean;
  readonly name: string;
}

const unsignedJwt = (claims: Claims) =>
  [
    Base64Url.encode(JSON.stringify({ alg: "none" })),
    Base64Url.encode(JSON.stringify(claims)),
    "",
  ].join(".");

/** A fake of Google's token endpoint. Its ID token uses the nonce of the last sign-in. */
export const makeGoogle = (
  options: { readonly claims?: Partial<Claims>; readonly status?: number } = {}
) => {
  const tokenRequests: URLSearchParams[] = [];
  const google = { nonce: "", tokenRequests };

  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.body._tag === "Uint8Array") {
        google.tokenRequests.push(
          new URLSearchParams(new TextDecoder().decode(request.body.body))
        );
      }

      const idToken = unsignedJwt({
        iss: "https://accounts.google.com",
        aud: client.clientId,
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: "google-ana",
        nonce: google.nonce,
        email: "Ana@Example.com",
        email_verified: true,
        name: "Ana",
        ...options.claims,
      });

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            { id_token: idToken },
            { status: options.status ?? 200 }
          )
        )
      );
    })
  );

  return { google, layer };
};

export const start = async (app: App, returnTo?: string) => {
  const path = new URL("/api/auth/google", appUrl);

  if (returnTo !== undefined) {
    path.searchParams.set("returnTo", returnTo);
  }

  const started = await app.call(path);

  return {
    started,
    google: new URL(started.headers.get("location") ?? "/", appUrl),
    cookie: cookieFrom(started),
  };
};

export const returnFromGoogle = async (
  app: App,
  params: Record<string, string>,
  cookie: string
) => {
  const url = new URL("/api/auth/google/callback", appUrl);
  url.search = new URLSearchParams(params).toString();

  return await app.call(url, { cookie });
};

/** The whole round trip: our redirect, Google's consent, then our callback. */
export const signIn = async (
  app: App,
  fake: ReturnType<typeof makeGoogle>,
  returnTo?: string
) => {
  const { google, cookie } = await start(app, returnTo);
  fake.google.nonce = google.searchParams.get("nonce") ?? "";

  return await returnFromGoogle(
    app,
    { code: "google-code", state: google.searchParams.get("state") ?? "" },
    cookie
  );
};

export const authCookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("qulo_auth="))
    ?.split(";")[0] ?? "";
