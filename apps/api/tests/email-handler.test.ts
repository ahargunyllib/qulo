import {
  Email,
  Membership,
  suggestedVenueSettings,
  VenueSettings,
} from "@qulo/domain";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import { maxInvitesPerMessage } from "../src/email/handler.ts";
import type { MessageBody } from "../src/events/message.ts";
import * as Mailer from "../src/mail/mailer.ts";
import * as InviteSeal from "../src/venue/invite-seal.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { delivery, makeWorkerConsumer } from "./support/consumer.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const SentInvite = Schema.Struct({
  invite: Schema.Struct({ id: Schema.String }),
  link: Schema.String,
  email: Schema.String,
});

const tokenIn = (pattern: RegExp, text: string) =>
  Option.fromNullishOr(pattern.exec(text)?.groups?.token).pipe(
    Option.getOrThrow
  );

/**
 * Resend as the `email` Handler sees it: every request it got, and the
 * emails people got. A repeat of an idempotency key it already took sends
 * nothing, as Resend does for 24 hours. While `down`, it refuses.
 */
/** Only the invite emails: sign-in sends Magic links too. */
const invitesIn = (messages: readonly Mailer.Message[]) =>
  messages.filter((message) => message.subject.startsWith("Join "));

const fakeResend = () => {
  const requests: Mailer.Message[] = [];
  const delivered: Mailer.Message[] = [];
  const keys = new Set<string>();
  const state = { down: false };

  const layer = Layer.succeed(
    Mailer.Mailer,
    Mailer.Mailer.of({
      configured: true,
      send: (message) =>
        state.down
          ? Effect.fail(new Mailer.MailNotSent({ notConfigured: false }))
          : Effect.sync(() => {
              requests.push(message);

              if (message.idempotencyKey !== undefined) {
                if (keys.has(message.idempotencyKey)) {
                  return;
                }

                keys.add(message.idempotencyKey);
              }

              delivered.push(message);
            }),
    })
  );

  return {
    state,
    layer,
    /** The invite emails Resend was asked to send. */
    requests: () => invitesIn(requests),
    /** The invite emails people got. */
    delivered: () => invitesIn(delivered),
    /** The last Magic link email, to sign in with. */
    lastText: () => delivered.at(-1)?.text ?? "",
  };
};

/**
 * Ana owns Rack & Roll. The queue consumer runs the Worker's Handlers over
 * the same D1, with `handlerSeal` to open links: the Worker's key unless a
 * test gives another. Nothing reaches it until a test hands it a message.
 */
const rackAndRoll = async (
  options: { readonly handlerSeal?: Layer.Layer<InviteSeal.InviteSeal> } = {}
) => {
  const resend = fakeResend();
  const app = makeApp({ mailer: resend.layer });

  const consumer = makeWorkerConsumer(app.database, {
    mailer: resend.layer,
    inviteSeal: options.handlerSeal,
  });

  const signIn = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = tokenIn(
      /sign-in\/link\?token=(?<token>[\w-]+)/u,
      resend.lastText()
    );

    return cookieFrom(
      await app.call("/api/auth/magic-link/redeem", { body: { token } })
    );
  };

  const ana = await signIn("ana@example.com");

  const created = await app.call("/api/venues", {
    cookie: ana,
    body: { name: "Rack & Roll", settings: suggested, tableTypes: [] },
  });

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  const cashier = String(
    venueObject.sqlite
      .prepare("SELECT id FROM roles WHERE name = 'Cashier'")
      .get()?.id
  );

  /** Ana invites the email as a Cashier. */
  const invite = async (email: string) => {
    const response = await app.call(`${base}/invites`, {
      cookie: ana,
      body: { email, roleId: cashier },
    });

    expect(response.status).toBe(200);

    return Schema.decodeUnknownSync(SentInvite)(await response.json());
  };

  /** Every message the alarms send now, as the queue carries them. */
  const outbox = async () => {
    const before = venueObject.queue.sends.flat().length;

    while (
      !venueObject.erased() &&
      Number(
        venueObject.sqlite
          .prepare(
            "SELECT COUNT(*) AS unsent FROM events WHERE sent_at IS NULL"
          )
          .get()?.unsent
      ) > 0
    ) {
      // oxlint-disable-next-line no-await-in-loop -- one alarm after another
      await venueObject.alarm();
    }

    return venueObject.queue.sends
      .flat()
      .slice(before)
      .map((json): MessageBody => decodeBody(json));
  };

  /** One delivery of each message, as its `attempts`-th try. */
  const receive = async (bodies: readonly MessageBody[], attempts = 1) => {
    const retries: (number | undefined)[] = [];

    for (const body of bodies) {
      // oxlint-disable-next-line no-await-in-loop -- one message at a time
      const received = await consumer.receive(delivery(body, attempts));
      retries.push(...received.retries);
    }

    return retries;
  };

  const claims = () =>
    app.sqlite
      .prepare("SELECT event_id, venue_id FROM invite_emails")
      .all()
      .map((row) => ({ ...row }));

  return {
    app,
    resend,
    venue,
    venueObject,
    base,
    ana,
    invite,
    outbox,
    receive,
    claims,
  };
};

describe("The email Handler", () => {
  it("emails each Invite once when its Event comes twice", async () => {
    const world = await rackAndRoll();
    const sent = await world.invite("budi@example.com");
    const messages = await world.outbox();

    const retries = [
      ...(await world.receive(messages)),
      ...(await world.receive(messages)),
    ];

    expect({
      retries,
      requests: world.resend.requests().length,
      claims: world.claims().length,
    }).toStrictEqual({ retries: [], requests: 1, claims: 1 });
    expect(world.resend.delivered()).toMatchObject([
      { to: "budi@example.com", subject: "Join Rack & Roll on Qulo" },
    ]);
    expect(world.resend.delivered()[0]?.text).toContain(sent.link);
  });

  it("emails once when its Event comes twice past handled_events", async () => {
    const world = await rackAndRoll();
    await world.invite("budi@example.com");
    const messages = await world.outbox();

    await world.receive(messages);

    // As if another delivery ran the Handler before this one recorded it.
    world.app.sqlite
      .prepare("DELETE FROM handled_events WHERE handler = 'email'")
      .run();

    await expect(world.receive(messages, 2)).resolves.toStrictEqual([]);
    expect({
      requests: world.resend.requests().length,
      delivered: world.resend.delivered().length,
      claims: world.claims().length,
    }).toStrictEqual({ requests: 2, delivered: 1, claims: 1 });
  });

  it("sends once when a try stops after the send, before its batch commits", async () => {
    const world = await rackAndRoll();
    await world.invite("budi@example.com");
    const messages = await world.outbox();

    // The claim and the send work, then the batch with the Event's
    // `handled_events` row fails, so the queue tries again.
    world.app.d1Outage.batches = true;

    await expect(world.receive(messages)).resolves.toStrictEqual([30]);

    world.app.d1Outage.batches = false;

    await expect(world.receive(messages, 2)).resolves.toStrictEqual([]);

    // The retry asked again with the same key, and Resend sent it once.
    const [first, second] = world.resend.requests();

    expect(world.resend.requests()).toHaveLength(2);
    expect(second?.idempotencyKey).toBe(first?.idempotencyKey);
    expect(world.resend.delivered()).toHaveLength(1);
  });

  it("tries again when Resend refuses, and sends once", async () => {
    const world = await rackAndRoll();
    await world.invite("budi@example.com");
    const messages = await world.outbox();

    world.resend.state.down = true;

    await expect(world.receive(messages)).resolves.toStrictEqual([30]);
    // The claim stays, so the next try sends with the same key.
    expect(world.claims()).toHaveLength(1);

    world.resend.state.down = false;

    await expect(world.receive(messages, 2)).resolves.toStrictEqual([]);
    expect(world.resend.delivered()).toHaveLength(1);
  });

  it("sends nothing for a try long after its claim, as Resend may have forgotten the key", async () => {
    const world = await rackAndRoll();
    await world.invite("budi@example.com");
    const messages = await world.outbox();

    world.resend.state.down = true;
    await world.receive(messages);
    world.resend.state.down = false;

    // A dead letter replayed a day later.
    world.app.sqlite
      .prepare("UPDATE invite_emails SET claimed_at = ?")
      .run(new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());

    await expect(world.receive(messages, 2)).resolves.toStrictEqual([]);
    expect(world.resend.requests()).toStrictEqual([]);
  });

  it("sends nothing for an Invite revoked before its email goes", async () => {
    const world = await rackAndRoll();
    const sent = await world.invite("budi@example.com");

    await world.app.call(`${world.base}/invites/${sent.invite.id}`, {
      cookie: world.ana,
      method: "DELETE",
    });

    await expect(world.receive(await world.outbox())).resolves.toStrictEqual(
      []
    );
    expect(world.resend.requests()).toStrictEqual([]);
    expect(world.claims()).toStrictEqual([]);
  });

  it("sends nothing for an expired Invite", async () => {
    const world = await rackAndRoll();
    await world.invite("budi@example.com");

    const messages = await world.outbox();

    // The message as it would be if it came after the Invite expired.
    const expired = messages.map((body) =>
      decodeBody(
        JSON.stringify(body).replaceAll(
          /"expiresAt":"[^"]+"/gu,
          '"expiresAt":"2026-01-01T00:00:00.000Z"'
        )
      )
    );

    await expect(world.receive(expired)).resolves.toStrictEqual([]);
    expect(world.resend.requests()).toStrictEqual([]);
  });

  it("sends nothing for a Demo venue", async () => {
    const world = await rackAndRoll();
    await world.invite("budi@example.com");

    // Demo venues can't invite (`can()`); the Handler checks again.
    world.app.sqlite
      .prepare("UPDATE venues SET demo = 1 WHERE id = ?")
      .run(world.venue.id);

    await expect(world.receive(await world.outbox())).resolves.toStrictEqual(
      []
    );
    expect(world.resend.requests()).toStrictEqual([]);
  });

  it("sends nothing once the Venue is deleted", async () => {
    const world = await rackAndRoll();
    await world.invite("budi@example.com");

    await world.app.call(world.base, {
      cookie: world.ana,
      method: "DELETE",
      body: { name: "Rack & Roll" },
    });

    await expect(world.receive(await world.outbox())).resolves.toStrictEqual(
      []
    );
    expect(world.resend.requests()).toStrictEqual([]);
  });

  it("sends nothing when the link doesn't open with its key, and claims nothing", async () => {
    const world = await rackAndRoll({
      handlerSeal: InviteSeal.layer(
        Option.some(Redacted.make("another key, set after the Invite"))
      ),
    });

    await world.invite("budi@example.com");

    await expect(world.receive(await world.outbox())).resolves.toStrictEqual(
      []
    );
    expect({
      requests: world.resend.requests(),
      claims: world.claims(),
    }).toStrictEqual({ requests: [], claims: [] });
  });

  it("names the Venue for an inviter whose account is gone", async () => {
    const world = await rackAndRoll();
    await world.invite("budi@example.com");

    world.app.sqlite
      .prepare("UPDATE users SET deleted_at = ?")
      .run(new Date().toISOString());

    await world.receive(await world.outbox());

    expect(world.resend.delivered()[0]?.text).toContain(
      "A Member of Rack & Roll invited you to join Rack & Roll on Qulo as Cashier."
    );
  });

  it(`takes ${maxInvitesPerMessage} Invites from one message, and the rest on its next try`, async () => {
    const world = await rackAndRoll();

    // Three Invites within one alarm's 10 seconds share one message.
    await world.invite("budi@example.com");
    await world.invite("cici@example.com");
    await world.invite("dodi@example.com");

    const messages = await world.outbox();

    expect(messages).toHaveLength(1);
    await expect(world.receive(messages)).resolves.toStrictEqual([30]);
    expect(world.resend.delivered().map((message) => message.to)).toStrictEqual(
      ["budi@example.com", "cici@example.com"]
    );

    await expect(world.receive(messages, 2)).resolves.toStrictEqual([]);
    expect(world.resend.delivered().map((message) => message.to)).toStrictEqual(
      ["budi@example.com", "cici@example.com", "dodi@example.com"]
    );
  });

  it("stops at 20 invite emails a UTC day, for every Venue together", async () => {
    const world = await rackAndRoll();
    const today = new Date().toISOString();

    const claim = world.app.sqlite.prepare(
      "INSERT INTO invite_emails (event_id, venue_id, claimed_at) VALUES (?, 'another-venue', ?)"
    );

    for (let index = 0; index < 19; index += 1) {
      claim.run(`earlier-${index}`, today);
    }

    const budi = await world.invite("budi@example.com");
    const cici = await world.invite("cici@example.com");

    await expect(world.receive(await world.outbox())).resolves.toStrictEqual(
      []
    );
    expect({
      answers: [budi.email, cici.email],
      sent: world.resend.delivered().map((message) => message.to),
    }).toStrictEqual({
      answers: ["sending", "sending"],
      sent: ["budi@example.com"],
    });
  });
});

describe("Resend", () => {
  it("sends the idempotency key as the Idempotency-Key header", async () => {
    const headers: (string | undefined)[] = [];

    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        headers.push(request.headers["idempotency-key"]);

        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ id: "email-1" }))
        );
      })
    );

    const message: Mailer.Message = {
      to: Email.make("budi@example.com"),
      subject: "Join Rack & Roll on Qulo",
      text: "text",
      html: "<p>html</p>",
    };

    const send = (sent: Mailer.Message) =>
      Effect.gen(function* () {
        const mailer = yield* Mailer.Mailer;

        yield* mailer.send(sent);
      }).pipe(
        Effect.provide(
          Mailer.resend({
            resendApiKey: Option.some(Redacted.make("re_test")),
            from: "Qulo <sign-in@qulo.test>",
          }).pipe(Layer.provide(http))
        )
      );

    await Effect.runPromise(
      send({ ...message, idempotencyKey: "invite/event-1" })
    );
    await Effect.runPromise(send(message));

    expect(headers).toStrictEqual(["invite/event-1", undefined]);
  });
});
