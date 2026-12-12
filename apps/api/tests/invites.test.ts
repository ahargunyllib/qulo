import {
  Membership,
  starterRoles,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Effect, Layer, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import * as InviteSeal from "../src/venue/invite-seal.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { deliverOutbox, makeWorkerConsumer } from "./support/consumer.ts";
import { seedMember } from "./support/members.ts";

/**
 * A Mailer that keeps every message. With `inviteEmails: "not-set-up"`, it
 * refuses Invite emails as a Mailer with no provider does, and still sends
 * Magic links, so people can sign in.
 */
const testMailer = (inviteEmails: "sent" | "not-set-up" = "sent") => {
  const sent: Mailer.Message[] = [];

  const layer = Layer.succeed(
    Mailer.Mailer,
    Mailer.Mailer.of({
      configured: inviteEmails === "sent",
      send: (message) =>
        inviteEmails === "not-set-up" && message.subject.startsWith("Join ")
          ? Effect.fail(new Mailer.MailNotSent({ notConfigured: true }))
          : Effect.sync(() => {
              sent.push(message);
            }),
    })
  );

  return { sent, layer };
};

/** Every Venue setting at its suggested answer, as setup sends them. */
const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const tokenIn = (pattern: RegExp, text: string) =>
  Option.fromNullishOr(pattern.exec(text)?.groups?.token).pipe(
    Option.getOrThrow
  );

/** Each response's status and JSON body, for comparing several at once. */
const answers = async (responses: readonly Response[]) =>
  await Promise.all(
    responses.map(async (response) => {
      const body: unknown = await response.json();

      return { status: response.status, body };
    })
  );

const SentInviteBody = Schema.Struct({
  invite: Schema.Struct({
    id: Schema.String,
    email: Schema.String,
    role: Schema.Struct({ id: Schema.String, name: Schema.String }),
  }),
  link: Schema.String,
  email: Schema.String,
});

/**
 * Ana signs in and creates a Venue. Budi and Citra can sign in later. Every
 * email goes to `mail.sent`. Without `inviteTokenKey`, the Worker has no
 * `INVITE_TOKEN_KEY` to seal links with.
 */
const venueOfAna = async (
  options: {
    readonly inviteEmails?: "sent" | "not-set-up";
    readonly inviteTokenKey?: boolean;
  } = {}
) => {
  const mail = testMailer(options.inviteEmails);

  const app = makeApp({
    mailer: mail.layer,
    inviteSeal:
      options.inviteTokenKey === false
        ? InviteSeal.layer(Option.none())
        : undefined,
  });

  // The queue consumer with the Worker's Handlers, `email` among them.
  const consumer = makeWorkerConsumer(app.database, { mailer: mail.layer });

  const signIn = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = tokenIn(
      /sign-in\/link\?token=(?<token>[\w-]+)/u,
      mail.sent.at(-1)?.text ?? ""
    );

    const redeemed = await app.call("/api/auth/magic-link/redeem", {
      body: { token },
    });

    return cookieFrom(redeemed);
  };

  const ana = await signIn("ana@example.com");

  const created = await app.call("/api/venues", {
    cookie: ana,
    body: { name: "Rack & Roll", settings: suggested, tableTypes: [] },
  });

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);

  const roleId = (name: string) =>
    String(
      venueObject.sqlite
        .prepare("SELECT id FROM roles WHERE name = ?")
        .get(name)?.id
    );

  const invite = async (
    cookie: string,
    body: { readonly email: string; readonly roleId: string }
  ) => await app.call(`/api/venues/${venue.id}/invites`, { cookie, body });

  /** Ana invites the email as a Cashier, and gets the link and its token. */
  const inviteCashier = async (email: string) => {
    const response = await invite(ana, { email, roleId: roleId("Cashier") });

    const body = Schema.decodeUnknownSync(SentInviteBody)(
      await response.json()
    );

    return {
      ...body,
      token: tokenIn(/invite\?token=(?<token>[\w-]+)/u, body.link),
    };
  };

  const list = async (cookie: string) =>
    await app.call(`/api/venues/${venue.id}/invites`, { cookie });

  const revoke = async (cookie: string, inviteId: string) =>
    await app.call(`/api/venues/${venue.id}/invites/${inviteId}`, {
      cookie,
      method: "DELETE",
    });

  const preview = async (cookie: string, token: string) =>
    await app.call("/api/invites/preview", { cookie, body: { token } });

  const accept = async (cookie: string, token: string) =>
    await app.call("/api/invites/accept", { cookie, body: { token } });

  const userId = async (cookie: string) => {
    const response = await app.call("/api/auth/me", { cookie });

    return Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await response.json()
    ).user.id;
  };

  const eventTypes = () =>
    venueObject.sqlite
      .prepare("SELECT type FROM events ORDER BY id")
      .all()
      .map((row) => row.type);

  /** Sends the Venue's Events to the Handlers, as its alarm and the queue do. */
  const deliver = async () => await deliverOutbox(venueObject, consumer);

  /** The invite emails sent so far. Magic links are left out. */
  const inviteEmails = () =>
    mail.sent.filter((message) => message.subject.startsWith("Join "));

  return {
    app,
    mail,
    deliver,
    inviteEmails,
    venue,
    venueObject,
    ana,
    signIn,
    roleId,
    invite,
    inviteCashier,
    list,
    revoke,
    preview,
    accept,
    userId,
    eventTypes,
  };
};

describe("Invite a Member", () => {
  it("answers with the Invite and its link", async () => {
    const { inviteCashier } = await venueOfAna();

    const sent = await inviteCashier("  Budi@Example.com ");

    expect(sent.invite).toMatchObject({
      email: "budi@example.com",
      role: { name: "Cashier" },
    });
    expect(sent.email).toBe("sending");
    expect(sent.link).toMatch(/^https:\/\/qulo\.test\/invite\?token=[\w-]+$/u);
  });

  it("emails the link from the email Handler, with the Venue name escaped in HTML", async () => {
    const { deliver, inviteEmails, inviteCashier } = await venueOfAna();

    const sent = await inviteCashier("budi@example.com");

    // Nothing goes out until the Event reaches the email Handler.
    const before = inviteEmails().length;
    const deliveries = await deliver();

    expect({
      before,
      retries: deliveries.flatMap((delivered) => delivered.retries),
      emails: inviteEmails().map((message) => ({
        to: message.to,
        subject: message.subject,
        key: message.idempotencyKey?.startsWith("invite/"),
      })),
    }).toStrictEqual({
      before: 0,
      retries: [],
      emails: [
        {
          to: "budi@example.com",
          subject: "Join Rack & Roll on Qulo",
          key: true,
        },
      ],
    });
    expect(inviteEmails()[0]?.text).toContain(sent.link);
    expect(inviteEmails()[0]?.text).toContain(
      "ana@example.com invited you to join Rack & Roll on Qulo as Cashier."
    );
    expect(inviteEmails()[0]?.html).toContain("Rack &amp; Roll");
  });

  it("emails a link that lets the invitee join", async () => {
    const { deliver, inviteEmails, inviteCashier, signIn, accept } =
      await venueOfAna();

    await inviteCashier("budi@example.com");
    await deliver();

    const token = tokenIn(
      /invite\?token=(?<token>[\w-]+)/u,
      inviteEmails()[0]?.text ?? ""
    );

    const joined = await accept(await signIn("budi@example.com"), token);

    expect(joined.status).toBe(200);
  });

  it("records MemberInvited.v2 and the D1 row", async () => {
    const { app, venue, inviteCashier, eventTypes } = await venueOfAna();

    await inviteCashier("budi@example.com");

    expect(eventTypes()).toStrictEqual(["VenueCreated.v2", "MemberInvited.v2"]);
    expect(
      app.sqlite
        .prepare("SELECT venue_id, email FROM invites")
        .all()
        .map((row) => ({ ...row }))
    ).toStrictEqual([{ venue_id: venue.id, email: "budi@example.com" }]);
  });

  it("stores only a hash of the token, and the token sealed in the Event", async () => {
    const { app, venueObject, inviteCashier, deliver } = await venueOfAna();

    const { token } = await inviteCashier("budi@example.com");
    await deliver();

    const stored = [
      ...app.sqlite.prepare("SELECT * FROM invites").all(),
      ...app.sqlite.prepare("SELECT * FROM invite_emails").all(),
      ...app.sqlite.prepare("SELECT * FROM handled_events").all(),
      ...venueObject.sqlite.prepare("SELECT * FROM invites").all(),
      ...venueObject.sqlite.prepare("SELECT * FROM events").all(),
      ...venueObject.queue.sends.flat(),
    ];

    expect(JSON.stringify(stored)).not.toContain(token);
    expect(
      String(
        venueObject.sqlite
          .prepare(
            "SELECT payload ->> 'sealedToken' AS sealed FROM events WHERE type = 'MemberInvited.v2'"
          )
          .get()?.sealed
      )
    ).toMatch(/^[\w-]{60,}$/u);
    expect(
      venueObject.sqlite.prepare("SELECT token_hash FROM invites").get()
        ?.token_hash
    ).toMatch(/^[\da-f]{64}$/u);
  });

  it("expires the Invite after 7 days", async () => {
    const { venueObject, inviteCashier } = await venueOfAna();
    const before = Date.now();

    await inviteCashier("budi@example.com");

    const row = venueObject.sqlite
      .prepare("SELECT created_at, expires_at FROM invites")
      .get();

    const lifetime =
      Date.parse(String(row?.expires_at)) - Date.parse(String(row?.created_at));

    expect(lifetime).toBe(7 * 24 * 60 * 60 * 1000);
    expect(Date.parse(String(row?.created_at))).toBeGreaterThanOrEqual(before);
  });

  it("still gives the link when email isn't set up, and sends nothing", async () => {
    const { signIn, inviteCashier, accept, deliver, inviteEmails } =
      await venueOfAna({ inviteEmails: "not-set-up" });

    const sent = await inviteCashier("budi@example.com");
    const deliveries = await deliver();
    const budi = await signIn("budi@example.com");

    expect(sent.email).toBe("not-set-up");
    expect(deliveries.map((delivered) => delivered.retries)).toStrictEqual(
      deliveries.map(() => [])
    );
    expect(inviteEmails()).toStrictEqual([]);
    const joined = await accept(budi, sent.token);

    expect(joined.status).toBe(200);
  });

  it("seals nothing and sends nothing without INVITE_TOKEN_KEY, and still gives the link", async () => {
    const {
      venueObject,
      signIn,
      inviteCashier,
      accept,
      deliver,
      inviteEmails,
    } = await venueOfAna({ inviteTokenKey: false });

    const sent = await inviteCashier("budi@example.com");
    await deliver();

    expect(sent.email).toBe("not-set-up");
    expect(
      venueObject.sqlite
        .prepare(
          "SELECT payload ->> 'sealedToken' AS sealed FROM events WHERE type = 'MemberInvited.v2'"
        )
        .get()?.sealed
    ).toBeNull();
    expect(inviteEmails()).toStrictEqual([]);

    const joined = await accept(await signIn("budi@example.com"), sent.token);

    expect(joined.status).toBe(200);
  });

  it("stops emailing Invites after 20 in a UTC day, and still gives the link", async () => {
    const { app, venue, inviteCashier, deliver, inviteEmails } =
      await venueOfAna();

    const today = new Date().toISOString();

    const insert = app.sqlite.prepare(`
      INSERT INTO invite_emails (event_id, venue_id, claimed_at)
      VALUES (?, ?, ?)`);

    for (let index = 0; index < 20; index += 1) {
      insert.run(`old-${index}`, venue.id, today);
    }

    const sent = await inviteCashier("budi@example.com");
    await deliver();

    expect(sent.email).toBe("limited");
    expect(sent.link).toMatch(/invite\?token=/u);
    expect(inviteEmails()).toStrictEqual([]);
  });

  it("refuses an email that already has a pending Invite", async () => {
    const { ana, invite, inviteCashier, roleId } = await venueOfAna();
    await inviteCashier("budi@example.com");

    const again = await invite(ana, {
      email: "budi@example.com",
      roleId: roleId("Admin"),
    });

    expect(again.status).toBe(409);
    await expect(again.json()).resolves.toStrictEqual({
      _tag: "InviteConflict",
      reason: "already-invited",
    });
  });

  it("invites the email again once its Invite is revoked", async () => {
    const { ana, revoke, inviteCashier } = await venueOfAna();
    const first = await inviteCashier("budi@example.com");
    await revoke(ana, first.invite.id);

    const second = await inviteCashier("budi@example.com");

    expect(second.invite.id).not.toBe(first.invite.id);
  });

  it("refuses the email of a Member", async () => {
    const { ana, invite, roleId } = await venueOfAna();

    const response = await invite(ana, {
      email: "ana@example.com",
      roleId: roleId("Cashier"),
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toStrictEqual({
      _tag: "InviteConflict",
      reason: "already-a-member",
    });
  });

  it.each(["owner", "no-such-role"])(
    "refuses the Role %j, which the Venue doesn't offer",
    async (roleId) => {
      const { ana, invite } = await venueOfAna();

      const response = await invite(ana, { email: "budi@example.com", roleId });

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toStrictEqual({
        _tag: "RoleNotFound",
      });
    }
  );

  it("refuses an invalid email with 400", async () => {
    const { ana, invite, roleId } = await venueOfAna();

    const response = await invite(ana, {
      email: "not an email",
      roleId: roleId("Cashier"),
    });

    expect(response.status).toBe(400);
  });

  it("refuses a Demo venue through can()", async () => {
    const { app, venue, ana, invite, roleId } = await venueOfAna();
    app.sqlite.prepare("UPDATE venues SET demo = 1 WHERE id = ?").run(venue.id);

    const response = await invite(ana, {
      email: "budi@example.com",
      roleId: roleId("Cashier"),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "demo-venue",
      permission: null,
    });
  });

  it("refuses a Cashier, who can't invite", async () => {
    const { app, venue, venueObject, signIn, userId, invite, roleId } =
      await venueOfAna();

    const budi = await signIn("budi@example.com");
    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(budi),
      roleName: "Cashier",
    });

    const response = await invite(budi, {
      email: "citra@example.com",
      roleId: roleId("Cashier"),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "invite-members",
    });
  });

  it("lets an Admin invite", async () => {
    const { app, venue, venueObject, signIn, userId, invite, roleId } =
      await venueOfAna();

    const budi = await signIn("budi@example.com");
    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(budi),
      roleName: "Admin",
    });

    const response = await invite(budi, {
      email: "citra@example.com",
      roleId: roleId("Admin"),
    });

    expect(response.status).toBe(200);
  });

  it("refuses a Role with Permissions the inviter doesn't hold", async () => {
    const { app, venue, venueObject, signIn, userId, invite, list, roleId } =
      await venueOfAna();

    const budi = await signIn("budi@example.com");
    // The Venue lets its Cashiers invite, in its own tables and in D1.
    const withInvites = "json_insert(permissions, '$[#]', 'invite-members')";
    venueObject.sqlite.exec(
      `UPDATE roles SET permissions = ${withInvites} WHERE name = 'Cashier'`
    );
    app.sqlite.exec(
      `UPDATE roles SET permissions = ${withInvites} WHERE name = 'Cashier'`
    );
    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(budi),
      roleName: "Cashier",
    });

    const asAdmin = await invite(budi, {
      email: "citra@example.com",
      roleId: roleId("Admin"),
    });

    const asCashier = await invite(budi, {
      email: "citra@example.com",
      roleId: roleId("Cashier"),
    });

    const listed = await list(budi);

    expect(asAdmin.status).toBe(403);
    await expect(asAdmin.json()).resolves.toMatchObject({
      reason: "grants-more-than-held",
    });
    expect(asCashier.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject({
      roles: [{ name: "Cashier" }],
    });
  });

  it("still sends the Invite when D1 is down, and its link works once the alarm runs", async () => {
    const { app, venueObject, signIn, inviteCashier, preview } =
      await venueOfAna();

    const budi = await signIn("budi@example.com");

    app.d1Outage.batches = true;
    const sent = await inviteCashier("budi@example.com");
    app.d1Outage.batches = false;

    expect(sent.invite.email).toBe("budi@example.com");
    const beforeAlarm = await preview(budi, sent.token);

    await venueObject.alarm();

    const afterAlarm = await preview(budi, sent.token);

    expect(beforeAlarm.status).toBe(400);
    expect(afterAlarm.status).toBe(200);
  });
});

describe("Pending Invites", () => {
  it("lists them newest first with the Roles the Member may invite with", async () => {
    const { ana, list, inviteCashier } = await venueOfAna();
    await inviteCashier("budi@example.com");
    await inviteCashier("citra@example.com");

    const listed = await list(ana);

    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toMatchObject({
      invites: [
        { email: "citra@example.com", role: { name: "Cashier" } },
        { email: "budi@example.com", role: { name: "Cashier" } },
      ],
      roles: starterRoles.map((role) => ({ name: role.name })),
    });
  });

  it("leaves out accepted, revoked and expired Invites", async () => {
    const { ana, venueObject, signIn, list, revoke, accept, inviteCashier } =
      await venueOfAna();

    const budi = await inviteCashier("budi@example.com");
    const citra = await inviteCashier("citra@example.com");
    await inviteCashier("dewi@example.com");
    await accept(await signIn("budi@example.com"), budi.token);
    await revoke(ana, citra.invite.id);
    venueObject.sqlite.exec(
      "UPDATE invites SET expires_at = '2026-01-01T00:00:00.000Z' WHERE email = 'dewi@example.com'"
    );

    const listed = await list(ana);

    await expect(listed.json()).resolves.toMatchObject({ invites: [] });
  });

  it("refuses a Cashier with 403", async () => {
    const { app, venue, venueObject, signIn, userId, list } =
      await venueOfAna();

    const budi = await signIn("budi@example.com");
    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(budi),
      roleName: "Cashier",
    });

    const listed = await list(budi);

    expect(listed.status).toBe(403);
    await expect(listed.json()).resolves.toMatchObject({
      permission: "invite-members",
    });
  });

  it("answers a User who isn't a Member with 404", async () => {
    const { signIn, list } = await venueOfAna();

    const listed = await list(await signIn("citra@example.com"));

    expect(listed.status).toBe(404);
  });
});

describe("Revoke an Invite", () => {
  it("revokes a pending Invite, and its link stops working", async () => {
    const { ana, signIn, revoke, preview, accept, inviteCashier, eventTypes } =
      await venueOfAna();

    const sent = await inviteCashier("budi@example.com");
    const budi = await signIn("budi@example.com");

    const revoked = await revoke(ana, sent.invite.id);

    expect(revoked.status).toBe(204);
    expect(eventTypes()).toContain("InviteRevoked.v1");

    const invalid = {
      status: 400,
      body: { _tag: "InviteInvalid", problem: "revoked" },
    };

    await expect(
      answers([await preview(budi, sent.token), await accept(budi, sent.token)])
    ).resolves.toStrictEqual([invalid, invalid]);
  });

  it("refuses an Invite that is already revoked, or doesn't exist", async () => {
    const { ana, revoke, inviteCashier } = await venueOfAna();
    const sent = await inviteCashier("budi@example.com");
    await revoke(ana, sent.invite.id);

    const again = await revoke(ana, sent.invite.id);
    const unknown = await revoke(ana, "no-such-invite");

    await expect(again.json()).resolves.toMatchObject({ problem: "revoked" });
    await expect(unknown.json()).resolves.toMatchObject({ problem: "unknown" });
  });

  it("refuses a Cashier", async () => {
    const { app, venue, venueObject, signIn, userId, revoke, inviteCashier } =
      await venueOfAna();

    const sent = await inviteCashier("citra@example.com");
    const budi = await signIn("budi@example.com");
    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(budi),
      roleName: "Cashier",
    });

    const revoked = await revoke(budi, sent.invite.id);

    expect(revoked.status).toBe(403);
  });
});

describe("Accept an Invite", () => {
  it("shows the Invite to the invited User before they join", async () => {
    const { venue, signIn, preview, inviteCashier } = await venueOfAna();
    const sent = await inviteCashier("budi@example.com");

    const shown = await preview(await signIn("budi@example.com"), sent.token);

    expect(shown.status).toBe(200);
    await expect(shown.json()).resolves.toMatchObject({
      venueId: venue.id,
      venueName: "Rack & Roll",
      email: "budi@example.com",
      role: { name: "Cashier" },
      refusal: null,
    });
  });

  it("makes the invited User a Member with the Invite's Role", async () => {
    const { app, venue, signIn, accept, inviteCashier, eventTypes } =
      await venueOfAna();

    const sent = await inviteCashier("budi@example.com");
    const budi = await signIn("budi@example.com");

    const joined = await accept(budi, sent.token);

    expect(joined.status).toBe(200);
    await expect(joined.json()).resolves.toMatchObject({
      venue: { id: venue.id, name: "Rack & Roll" },
      role: { name: "Cashier" },
      permissions: starterRoles.find((role) => role.name === "Cashier")
        ?.permissions,
    });
    expect(eventTypes()).toStrictEqual([
      "VenueCreated.v2",
      "MemberInvited.v2",
      "MemberJoined.v1",
    ]);

    const listed = await app.call("/api/venues", { cookie: budi });
    await expect(listed.json()).resolves.toMatchObject([
      { venue: { id: venue.id }, role: { name: "Cashier" } },
    ]);
  });

  it("refuses another email, and keeps the Invite pending", async () => {
    const { ana, signIn, list, preview, accept, inviteCashier } =
      await venueOfAna();

    const sent = await inviteCashier("budi@example.com");
    const citra = await signIn("citra@example.com");

    const shown = await preview(citra, sent.token);
    const joined = await accept(citra, sent.token);

    await expect(shown.json()).resolves.toMatchObject({
      email: "budi@example.com",
      refusal: "wrong-email",
    });
    expect(joined.status).toBe(403);
    await expect(joined.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "wrong-email",
      permission: null,
    });
    const listed = await list(ana);

    await expect(listed.json()).resolves.toMatchObject({
      invites: [{ email: "budi@example.com" }],
    });
  });

  it("refuses an expired Invite", async () => {
    const { venueObject, signIn, preview, accept, inviteCashier } =
      await venueOfAna();

    const sent = await inviteCashier("budi@example.com");
    const budi = await signIn("budi@example.com");
    venueObject.sqlite.exec(
      "UPDATE invites SET expires_at = '2026-01-01T00:00:00.000Z'"
    );

    const invalid = {
      status: 400,
      body: { _tag: "InviteInvalid", problem: "expired" },
    };

    await expect(
      answers([await preview(budi, sent.token), await accept(budi, sent.token)])
    ).resolves.toStrictEqual([invalid, invalid]);
  });

  it("refuses an Invite that was already accepted", async () => {
    const { signIn, accept, inviteCashier } = await venueOfAna();
    const sent = await inviteCashier("budi@example.com");
    const budi = await signIn("budi@example.com");
    await accept(budi, sent.token);

    const again = await accept(budi, sent.token);

    expect(again.status).toBe(400);
    await expect(again.json()).resolves.toMatchObject({ problem: "accepted" });
  });

  it("refuses a User who is already a Member", async () => {
    const {
      app,
      venue,
      venueObject,
      signIn,
      userId,
      preview,
      accept,
      inviteCashier,
    } = await venueOfAna();

    const sent = await inviteCashier("budi@example.com");
    const budi = await signIn("budi@example.com");
    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(budi),
      roleName: "Admin",
    });

    const shown = await preview(budi, sent.token);
    const joined = await accept(budi, sent.token);

    await expect(shown.json()).resolves.toMatchObject({
      refusal: "already-member",
    });
    expect(joined.status).toBe(403);
    await expect(joined.json()).resolves.toMatchObject({
      reason: "already-member",
    });
  });

  it("refuses a link that matches no Invite", async () => {
    const { signIn, preview, accept } = await venueOfAna();
    const budi = await signIn("budi@example.com");

    const unknown = {
      status: 400,
      body: { _tag: "InviteInvalid", problem: "unknown" },
    };

    await expect(
      answers([
        await preview(budi, "no-such-token"),
        await accept(budi, "no-such-token"),
      ])
    ).resolves.toStrictEqual([unknown, unknown]);
  });

  it("keeps a Cashier who joined through an Invite out of settings", async () => {
    const { app, venue, signIn, accept, inviteCashier } = await venueOfAna();
    const sent = await inviteCashier("budi@example.com");
    const budi = await signIn("budi@example.com");
    await accept(budi, sent.token);

    const settings = await app.call(`/api/venues/${venue.id}/settings`, {
      cookie: budi,
    });

    expect(settings.status).toBe(403);
    await expect(settings.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "manage-settings",
    });
  });
});

describe("Invites need a signed-in User", () => {
  it.each([
    ["/api/venues/venue-1/invites", "GET", undefined],
    [
      "/api/venues/venue-1/invites",
      "POST",
      { email: "budi@example.com", roleId: "role" },
    ],
    ["/api/venues/venue-1/invites/invite-1", "DELETE", undefined],
    ["/api/invites/preview", "POST", { token: "token" }],
    ["/api/invites/accept", "POST", { token: "token" }],
  ] as const)("%s %s answers 401", async (path, method, body) => {
    const app = makeApp();

    const response = await app.call(path, { method, body });

    expect(response.status).toBe(401);
  });
});
