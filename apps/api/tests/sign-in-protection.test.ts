import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import type { App } from "./support/app.ts";
import { makeApp } from "./support/app.ts";

const turnstile = {
  siteKey: "0x-site-key",
  secretKey: Redacted.make("0x-secret-key"),
};

/** A fake of Cloudflare's siteverify endpoint. */
const makeSiteverify = (
  answer: { readonly status?: number; readonly success?: boolean } = {}
) => {
  const requests: URLSearchParams[] = [];

  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      if (request.body._tag === "Uint8Array") {
        requests.push(
          new URLSearchParams(new TextDecoder().decode(request.body.body))
        );
      }

      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            { success: answer.success ?? true },
            { status: answer.status ?? 200 }
          )
        )
      );
    })
  );

  return { requests, layer };
};

const send = async (
  app: App,
  body: { readonly email: string; readonly turnstileToken?: string },
  ip = "203.0.113.7"
) => await app.call("/api/auth/magic-link", { body, ip });

const ErrorBody = Schema.Struct({ _tag: Schema.String });

const tagOf = async (response: Response) =>
  Schema.decodeUnknownSync(ErrorBody)(await response.json())._tag;

describe("Turnstile on send magic link", () => {
  it("sends once Cloudflare accepts the token", async () => {
    const mail = Mailer.memory();
    const siteverify = makeSiteverify();

    const app = makeApp({
      mailer: mail.layer,
      turnstile,
      httpClient: siteverify.layer,
    });

    const sent = await send(app, {
      email: "ana@example.com",
      turnstileToken: "token-1",
    });

    expect([sent.status, mail.sent.length]).toStrictEqual([204, 1]);
    expect(Object.fromEntries(siteverify.requests[0] ?? [])).toStrictEqual({
      secret: "0x-secret-key",
      response: "token-1",
      remoteip: "203.0.113.7",
    });
  });

  it("sends nothing without a token", async () => {
    const mail = Mailer.memory();

    const app = makeApp({
      mailer: mail.layer,
      turnstile,
      httpClient: makeSiteverify().layer,
    });

    const sent = await send(app, { email: "ana@example.com" });

    expect(sent.status).toBe(400);
    await expect(tagOf(sent)).resolves.toBe("HumanCheckFailed");
    expect(mail.sent).toHaveLength(0);
  });

  it("sends nothing when Cloudflare refuses the token", async () => {
    const mail = Mailer.memory();

    const app = makeApp({
      mailer: mail.layer,
      turnstile,
      httpClient: makeSiteverify({ success: false }).layer,
    });

    const sent = await send(app, {
      email: "ana@example.com",
      turnstileToken: "token-1",
    });

    expect([sent.status, mail.sent.length]).toStrictEqual([400, 0]);
  });

  it("sends nothing when Cloudflare can't be reached", async () => {
    const mail = Mailer.memory();

    const app = makeApp({
      mailer: mail.layer,
      turnstile,
      httpClient: makeSiteverify({ status: 500 }).layer,
    });

    const sent = await send(app, {
      email: "ana@example.com",
      turnstileToken: "token-1",
    });

    expect([sent.status, mail.sent.length]).toStrictEqual([400, 0]);
  });

  it("gives the web app the site key", async () => {
    const on = makeApp({ turnstile, httpClient: makeSiteverify().layer });
    const off = makeApp();
    const onOptions = await on.call("/api/auth/sign-in-options");
    const offOptions = await off.call("/api/auth/sign-in-options");

    await expect(
      Promise.all([onOptions.json(), offOptions.json()])
    ).resolves.toStrictEqual([
      { turnstileSiteKey: "0x-site-key" },
      { turnstileSiteKey: null },
    ]);
  });
});

describe("Limits on send magic link", () => {
  it("limits one address, but not the next", async () => {
    const mail = Mailer.memory();
    const app = makeApp({ mailer: mail.layer, perAddress: 2 });
    await send(app, { email: "a@example.com" });
    await send(app, { email: "b@example.com" });
    const third = await send(app, { email: "c@example.com" });

    const otherAddress = await send(
      app,
      { email: "c@example.com" },
      "198.51.100.1"
    );

    expect([third.status, otherAddress.status]).toStrictEqual([429, 204]);
    expect(mail.sent).toHaveLength(3);
  });

  it("sends one email 3 links an hour, then says to wait", async () => {
    const mail = Mailer.memory();
    const app = makeApp({ mailer: mail.layer });
    const statuses = [];

    for (const ip of ["10.0.0.1", "10.0.0.2", "10.0.0.3", "10.0.0.4"]) {
      // oxlint-disable-next-line no-await-in-loop -- each send must see the last one's row
      const sent = await send(app, { email: "ana@example.com" }, ip);
      statuses.push(sent.status);
    }

    expect(statuses).toStrictEqual([204, 204, 204, 429]);
    expect(mail.sent).toHaveLength(3);
  });

  it("counts only the last hour for one email", async () => {
    const app = makeApp();
    await send(app, { email: "ana@example.com" });
    await send(app, { email: "ana@example.com" });
    await send(app, { email: "ana@example.com" });
    app.sqlite.exec(
      "UPDATE magic_links SET created_at = '2000-01-01T00:00:00.000Z'"
    );
    const later = await send(app, { email: "ana@example.com" });

    expect(later.status).toBe(204);
  });

  it("says email sign-in is unavailable after 80 links in a day", async () => {
    const mail = Mailer.memory();
    const app = makeApp({ mailer: mail.layer });
    const now = new Date().toISOString();

    const insert = app.sqlite.prepare(
      "INSERT INTO magic_links (token_hash, email, expires_at, created_at) VALUES (?, ?, ?, ?)"
    );

    for (let index = 0; index < 80; index += 1) {
      insert.run(`hash-${index}`, `p${index}@example.com`, now, now);
    }

    const sent = await send(app, { email: "ana@example.com" });

    expect(sent.status).toBe(503);
    await expect(tagOf(sent)).resolves.toBe("EmailSignInUnavailable");
    expect(mail.sent).toHaveLength(0);
  });
});
