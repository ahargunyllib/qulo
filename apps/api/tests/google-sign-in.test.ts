import { Effect, Layer, Redacted } from "effect";
import { Base64Url } from "effect/encoding";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import type { App } from "./support/app.ts";
import { appUrl, cookieFrom, makeApp } from "./support/app.ts";

const client = {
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
const makeGoogle = (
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

const start = async (app: App, returnTo?: string) => {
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

const returnFromGoogle = async (
  app: App,
  params: Record<string, string>,
  cookie: string
) => {
  const url = new URL("/api/auth/google/callback", appUrl);
  url.search = new URLSearchParams(params).toString();

  return await app.call(url, { cookie });
};

/** The whole round trip: our redirect, Google's consent, then our callback. */
const signIn = async (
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

const authCookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith("qulo_auth="))
    ?.split(";")[0] ?? "";

/** SQLite rows have no prototype. Copy them so they compare as plain objects. */
const plain = (rows: readonly object[]) => rows.map((row) => ({ ...row }));

const location = (response: Response) => response.headers.get("location");

describe("Google sign-in", () => {
  it("sends the browser to Google with PKCE, a nonce and a state", async () => {
    const app = makeApp({ google: client, httpClient: makeGoogle().layer });
    const { started, google } = await start(app);

    expect(started.status).toBe(302);
    expect(`${google.origin}${google.pathname}`).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth"
    );
    expect(Object.fromEntries(google.searchParams)).toMatchObject({
      client_id: client.clientId,
      redirect_uri: "https://qulo.test/api/auth/google/callback",
      response_type: "code",
      scope: "openid email profile",
      code_challenge_method: "S256",
    });
  });

  it("makes a fresh state, nonce and code challenge each time", async () => {
    const app = makeApp({ google: client, httpClient: makeGoogle().layer });
    const first = await start(app);
    const second = await start(app);

    const values = ["state", "nonce", "code_challenge"].flatMap((name) => [
      first.google.searchParams.get(name) ?? "",
      second.google.searchParams.get(name) ?? "",
    ]);

    expect(new Set(values).size).toBe(6);
    expect(values.every((value) => /^[\w-]{43}$/u.test(value))).toBeTruthy();
  });

  it("keeps the state in a short-lived cookie only its endpoints see", async () => {
    const app = makeApp({ google: client, httpClient: makeGoogle().layer });
    const { started } = await start(app);

    expect(started.headers.get("set-cookie")).toMatch(
      /^qulo_oauth_state=[\w.-]+; Max-Age=600; Path=\/api\/auth\/google; HttpOnly; Secure; SameSite=Lax/u
    );
  });

  it("signs in a new User and goes back to where they started", async () => {
    const fake = makeGoogle();
    const app = makeApp({ google: client, httpClient: fake.layer });
    const signedIn = await signIn(app, fake, "/tables?floor=2");

    expect([signedIn.status, location(signedIn)]).toStrictEqual([
      302,
      "/tables?floor=2",
    ]);

    const me = await app.call("/api/auth/me", {
      cookie: authCookie(signedIn),
    });

    await expect(me.json()).resolves.toMatchObject({
      user: { email: "ana@example.com", name: "Ana" },
    });
  });

  it("sends the code verifier that matches the challenge", async () => {
    const fake = makeGoogle();
    const app = makeApp({ google: client, httpClient: fake.layer });
    const { google, cookie } = await start(app);
    fake.google.nonce = google.searchParams.get("nonce") ?? "";
    await returnFromGoogle(
      app,
      { code: "google-code", state: google.searchParams.get("state") ?? "" },
      cookie
    );

    const verifier = fake.google.tokenRequests[0]?.get("code_verifier") ?? "";

    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(verifier)
    );

    expect(Base64Url.encode(new Uint8Array(hash))).toBe(
      google.searchParams.get("code_challenge")
    );
  });

  it("joins the User who signed in with a Magic link to the same email", async () => {
    const fake = makeGoogle();
    const app = makeApp({ google: client, httpClient: fake.layer });
    app.sqlite.exec(
      "INSERT INTO users (id, email, created_at) VALUES ('ana', 'ana@example.com', '2026-01-01T00:00:00.000Z')"
    );
    await signIn(app, fake);

    expect(
      plain(
        app.sqlite.prepare("SELECT id, name, google_subject FROM users").all()
      )
    ).toStrictEqual([{ id: "ana", name: "Ana", google_subject: "google-ana" }]);
  });

  it("finds the User by Google account after the account's email changes", async () => {
    const first = makeGoogle();
    const app = makeApp({ google: client, httpClient: first.layer });
    await signIn(app, first);
    app.sqlite.exec("UPDATE users SET email = 'ana@old.example.com'");
    await signIn(app, first);

    expect(
      plain(app.sqlite.prepare("SELECT email FROM users").all())
    ).toStrictEqual([{ email: "ana@old.example.com" }]);
  });

  it("never redirects to another site", async () => {
    const fake = makeGoogle();
    const app = makeApp({ google: client, httpClient: fake.layer });
    const toOtherSite = await signIn(app, fake, "//evil.example");
    const absolute = await signIn(app, fake, "https://evil.example/");

    expect([location(toOtherSite), location(absolute)]).toStrictEqual([
      "/",
      "/",
    ]);
  });

  it("says Google sign-in was cancelled when the person declines", async () => {
    const app = makeApp({ google: client, httpClient: makeGoogle().layer });
    const { google, cookie } = await start(app);

    const declined = await returnFromGoogle(
      app,
      {
        error: "access_denied",
        state: google.searchParams.get("state") ?? "",
      },
      cookie
    );

    expect(location(declined)).toBe("/?signInError=google_cancelled");
  });

  it("refuses a state that doesn't match the cookie", async () => {
    const app = makeApp({ google: client, httpClient: makeGoogle().layer });
    const { cookie } = await start(app);

    const mismatched = await returnFromGoogle(
      app,
      { code: "google-code", state: "someone-elses-state" },
      cookie
    );

    expect(location(mismatched)).toBe("/?signInError=google_failed");
    expect(authCookie(mismatched)).toBe("");
  });

  it("refuses a forged state cookie", async () => {
    const app = makeApp({ google: client, httpClient: makeGoogle().layer });
    const { google, cookie } = await start(app);
    const [name, value = ""] = cookie.split("=");
    const forged = `${name}=${value.slice(0, -2)}AA`;

    const refused = await returnFromGoogle(
      app,
      { code: "google-code", state: google.searchParams.get("state") ?? "" },
      forged
    );

    expect(location(refused)).toBe("/?signInError=google_failed");
  });

  it("refuses an ID token minted for another sign-in", async () => {
    const fake = makeGoogle({ claims: { nonce: "another-nonce" } });
    const app = makeApp({ google: client, httpClient: fake.layer });
    const refused = await signIn(app, fake);

    expect(location(refused)).toBe("/?signInError=google_failed");
  });

  it("refuses an ID token for another app", async () => {
    const fake = makeGoogle({ claims: { aud: "another-app" } });
    const app = makeApp({ google: client, httpClient: fake.layer });
    const refused = await signIn(app, fake);

    expect(location(refused)).toBe("/?signInError=google_failed");
  });

  it("refuses a Google account whose email isn't verified", async () => {
    const fake = makeGoogle({ claims: { email_verified: false } });
    const app = makeApp({ google: client, httpClient: fake.layer });
    const refused = await signIn(app, fake);

    expect(location(refused)).toBe("/?signInError=google_email_unverified");
    expect(app.sqlite.prepare("SELECT id FROM users").all()).toHaveLength(0);
  });

  it("says sign-in failed when Google refuses the code", async () => {
    const fake = makeGoogle({ status: 400 });
    const app = makeApp({ google: client, httpClient: fake.layer });
    const refused = await signIn(app, fake);

    expect(location(refused)).toBe("/?signInError=google_failed");
  });

  it("says Google sign-in is unavailable until it is set up", async () => {
    const app = makeApp();
    const { started } = await start(app);

    expect([started.status, location(started)]).toStrictEqual([
      302,
      "/?signInError=google_unavailable",
    ]);
  });
});
