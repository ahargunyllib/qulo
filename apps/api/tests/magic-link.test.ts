import { Api } from "@qulo/api";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Etag, FetchHttpClient, HttpPlatform, HttpRouter } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { afterEach, describe, expect, it } from "vite-plus/test";

import * as Auth from "../src/auth/auth.ts";
import * as Mailer from "../src/mail/mailer.ts";
import { makeDatabase } from "./support/sqlite-d1.ts";

const appUrl = new URL("https://qulo.test");

const SystemStub = HttpApiBuilder.group(Api, "system", (handlers) =>
  handlers.handle("health", () => Effect.die("not used in these tests"))
);

/** The Worker's HTTP app with a fake Mailer and an in-memory D1. */
const makeApp = (mailer: Layer.Layer<Mailer.Mailer>) => {
  const database = makeDatabase();

  const app = HttpApiBuilder.layer(Api).pipe(
    Layer.provide(SystemStub),
    Layer.provide(Auth.layer({ magicLinks: { appUrl } })),
    Layer.provide(mailer),
    Layer.provide([
      HttpPlatform.layer,
      Etag.layer,
      FetchHttpClient.layer,
      SecureRandom.layerWebCrypto,
      Digest.layerWebCrypto,
    ]),
    Layer.provide([FileSystem.layerNoop({}), Path.layer]),
    Layer.provide(database.layer)
  );

  const { handler, dispose } = HttpRouter.toWebHandler(app, {
    disableLogger: true,
  });

  disposers.push(dispose);

  const call = async (
    path: string,
    init: { readonly body?: unknown; readonly cookie?: string } = {}
  ) => {
    const headers = new Headers({ "content-type": "application/json" });

    if (init.cookie !== undefined) {
      headers.set("cookie", init.cookie);
    }

    const url = new URL(path, appUrl);

    const request =
      init.body === undefined
        ? new Request(url, { headers })
        : new Request(url, {
            method: "POST",
            headers,
            body: JSON.stringify(init.body),
          });

    return await handler(request);
  };

  return { call, sqlite: database.sqlite };
};

const disposers: (() => Promise<void>)[] = [];

/** The token in the link of the last email sent. */
const tokenFrom = (sent: readonly Mailer.Message[]) => {
  const match =
    /https:\/\/qulo\.test\/sign-in\/link\?token=(?<token>[\w-]+)/u.exec(
      sent.at(-1)?.text ?? ""
    );

  return Option.fromNullishOr(match?.groups?.token).pipe(Option.getOrThrow);
};

const cookieFrom = (response: Response) =>
  (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

const signIn = async (
  app: ReturnType<typeof makeApp>,
  sent: readonly Mailer.Message[],
  email: string
) => {
  await app.call("/api/auth/magic-link", { body: { email } });

  const redeemed = await app.call("/api/auth/magic-link/redeem", {
    body: { token: tokenFrom(sent) },
  });

  return { redeemed, cookie: cookieFrom(redeemed) };
};

describe("Magic link sign-in", () => {
  afterEach(async () => {
    await Promise.all(
      disposers.splice(0).map(async (dispose) => {
        await dispose();
      })
    );
  });

  it("emails a link to the address as typed, trimmed and lowercased", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);

    const sent = await app.call("/api/auth/magic-link", {
      body: { email: "  Ana@Example.COM " },
    });

    expect(sent.status).toBe(204);
    expect(mail.sent.map((message) => message.to)).toStrictEqual([
      "ana@example.com",
    ]);
  });

  it("signs in with a secure, HttpOnly cookie", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);
    const { redeemed } = await signIn(app, mail.sent, "ana@example.com");
    const setCookie = redeemed.headers.get("set-cookie") ?? "";

    expect(redeemed.status).toBe(204);
    expect(setCookie).toMatch(
      /^qulo_auth=[\w-]+; Max-Age=\d+; Path=\/; HttpOnly; Secure; SameSite=Lax/u
    );
  });

  it("returns the signed-in User", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);
    const { cookie } = await signIn(app, mail.sent, "ana@example.com");
    const me = await app.call("/api/auth/me", { cookie });

    expect(me.status).toBe(200);
    await expect(me.json()).resolves.toMatchObject({
      user: { email: "ana@example.com", name: null },
    });
  });

  it("refuses a link that was already used", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);
    await signIn(app, mail.sent, "ana@example.com");

    const again = await app.call("/api/auth/magic-link/redeem", {
      body: { token: tokenFrom(mail.sent) },
    });

    expect(again.status).toBe(400);
    await expect(again.json()).resolves.toMatchObject({ problem: "used" });
  });

  it("stores only hashes of tokens", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);
    const { cookie } = await signIn(app, mail.sent, "ana@example.com");
    const token = tokenFrom(mail.sent);
    const sessionToken = cookie.split("=")[1] ?? "";

    const dump = JSON.stringify([
      app.sqlite.prepare("SELECT * FROM magic_links").all(),
      app.sqlite.prepare("SELECT * FROM auth_sessions").all(),
    ]);

    expect(dump).not.toContain(token);
    expect(dump).not.toContain(sessionToken);
  });

  it("reaches the same User from a second Magic link", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);
    await signIn(app, mail.sent, "ana@example.com");
    await signIn(app, mail.sent, "ANA@example.com");

    expect(app.sqlite.prepare("SELECT id FROM users").all()).toHaveLength(1);
    expect(
      app.sqlite.prepare("SELECT id FROM auth_sessions").all()
    ).toHaveLength(2);
  });

  it("refuses an expired link", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);
    await app.call("/api/auth/magic-link", {
      body: { email: "ana@example.com" },
    });
    app.sqlite.exec(
      "UPDATE magic_links SET expires_at = '2000-01-01T00:00:00.000Z'"
    );

    const redeemed = await app.call("/api/auth/magic-link/redeem", {
      body: { token: tokenFrom(mail.sent) },
    });

    expect(redeemed.status).toBe(400);
    await expect(redeemed.json()).resolves.toMatchObject({
      problem: "expired",
    });
  });

  it("refuses an unknown link", async () => {
    const app = makeApp(Mailer.memory().layer);

    const redeemed = await app.call("/api/auth/magic-link/redeem", {
      body: { token: "not-a-real-token" },
    });

    expect(redeemed.status).toBe(400);
    await expect(redeemed.json()).resolves.toMatchObject({
      problem: "unknown",
    });
  });

  it("rejects an address that isn't an email", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);

    const sent = await app.call("/api/auth/magic-link", {
      body: { email: "not an email" },
    });

    expect(sent.status).toBe(400);
    expect(mail.sent).toHaveLength(0);
  });

  it("says email sign-in is unavailable when no provider is set up", async () => {
    const app = makeApp(
      Mailer.resend({
        resendApiKey: Option.none(),
        from: "Qulo <sign-in@qulo.test>",
      }).pipe(Layer.provide(FetchHttpClient.layer))
    );

    const sent = await app.call("/api/auth/magic-link", {
      body: { email: "ana@example.com" },
    });

    expect(sent.status).toBe(503);
    await expect(sent.json()).resolves.toMatchObject({
      _tag: "EmailSignInUnavailable",
    });
  });

  it("ends the auth session on sign-out", async () => {
    const mail = Mailer.memory();
    const app = makeApp(mail.layer);
    const { cookie } = await signIn(app, mail.sent, "ana@example.com");

    const signedOut = await app.call("/api/auth/sign-out", {
      body: {},
      cookie,
    });

    expect(signedOut.status).toBe(204);
    expect(signedOut.headers.get("set-cookie")).toMatch(/Max-Age=0/u);

    const me = await app.call("/api/auth/me", { cookie });
    expect(me.status).toBe(401);
  });

  it("refuses a request without an auth session", async () => {
    const app = makeApp(Mailer.memory().layer);
    const noCookie = await app.call("/api/auth/me");

    const forged = await app.call("/api/auth/me", {
      cookie: "qulo_auth=forged",
    });

    expect([noCookie.status, forged.status]).toStrictEqual([401, 401]);
  });
});
