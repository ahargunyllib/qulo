import {
  Membership,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { authCookie, client, makeGoogle, signIn } from "./support/google.ts";
import { seedMember } from "./support/members.ts";

/** Every Venue setting at its suggested answer, as setup sends them. */
const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeMembership = Schema.decodeUnknownSync(Membership);
const decodeMe = Schema.decodeUnknownSync(Schema.Struct({ user: User }));
const decodeList = Schema.decodeUnknownSync(Schema.Array(Membership));

/**
 * An app where people sign in by Magic link or with the Google fake, create
 * Venues, and join them.
 */
const world = () => {
  const mail = Mailer.memory();

  const google = makeGoogle({
    claims: { sub: "google-dewi", email: "dewi@example.com", name: "Dewi" },
  });

  const app = makeApp({
    mailer: mail.layer,
    google: client,
    httpClient: google.layer,
  });

  /** Asks for a Magic link and returns its token, without using it. */
  const magicLink = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    return Option.fromNullishOr(
      /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(
        mail.sent.at(-1)?.text ?? ""
      )?.groups?.token
    ).pipe(Option.getOrThrow);
  };

  const redeem = async (token: string) =>
    await app.call("/api/auth/magic-link/redeem", { body: { token } });

  /** Signs the email in by Magic link and returns the auth session cookie. */
  const signInByEmail = async (email: string) =>
    cookieFrom(await redeem(await magicLink(email)));

  const signInWithGoogle = async () => authCookie(await signIn(app, google));

  /** The status `/api/auth/me` answers: 200 while the cookie signs someone in. */
  const meStatus = async (cookie: string) => {
    const response = await app.call("/api/auth/me", { cookie });

    return response.status;
  };

  const userOf = async (cookie: string) => {
    const response = await app.call("/api/auth/me", { cookie });

    return decodeMe(await response.json()).user;
  };

  const venuesOf = async (cookie: string) => {
    const response = await app.call("/api/venues", { cookie });

    return decodeList(await response.json());
  };

  /** The User creates a Venue and becomes its Owner. */
  const createVenue = async (cookie: string, name: string) => {
    const created = await app.call("/api/venues", {
      cookie,
      body: { name, settings: suggested, tableTypes: [] },
    });

    return decodeMembership(await created.json()).venue.id;
  };

  /** The id of the Venue's Cashier Role. */
  const cashierOf = (venueId: string) =>
    String(
      app
        .venueObject(venueId)
        .sqlite.prepare("SELECT id FROM roles WHERE name = 'Cashier'")
        .get()?.id
    );

  /** Makes the User a Cashier of the Venue, as an accepted Invite does. */
  const join = (venueId: string, userId: string) => {
    seedMember({
      venueObject: app.venueObject(venueId).sqlite,
      d1: app.sqlite,
      venueId,
      userId,
      roleName: "Cashier",
    });
  };

  /** Deletes the account, typing `email`. The status, body and cookie. */
  const deleteAccount = async (cookie: string, email: string) => {
    const response = await app.call("/api/account", {
      cookie,
      method: "DELETE",
      body: { email },
    });

    const text = await response.text();
    const body: unknown = text === "" ? undefined : JSON.parse(text);

    return {
      status: response.status,
      body,
      setCookie: response.headers.get("set-cookie"),
    };
  };

  const redeemStatus = async (token: string) => {
    const response = await redeem(token);

    return response.status;
  };

  /** Who wrote each Event of the type in the Venue, and its payload. */
  const logged = (venueId: string, type: string) =>
    app
      .venueObject(venueId)
      .sqlite.prepare(
        "SELECT actor_id, payload FROM events WHERE type = ? ORDER BY id"
      )
      .all(type)
      .map((row) => {
        const payload: unknown = JSON.parse(String(row.payload));

        return { actorId: String(row.actor_id), payload };
      });

  /** Whether the VenueObject still holds the User as a Member. */
  const memberOf = (venueId: string, userId: string) =>
    app
      .venueObject(venueId)
      .sqlite.prepare("SELECT 1 FROM members WHERE user_id = ?")
      .get(userId) !== undefined;

  /** D1's copy of the User's membership: absent, active or removed. */
  const d1Membership = (venueId: string, userId: string) => {
    const row = app.sqlite
      .prepare(
        "SELECT removed_at FROM memberships WHERE venue_id = ? AND user_id = ?"
      )
      .get(venueId, userId);

    if (row === undefined) {
      return "absent";
    }

    return row.removed_at === null ? "active" : "removed";
  };

  const userRow = (userId: string) => {
    const row = app.sqlite
      .prepare(
        "SELECT email, name, google_subject, deleted_at FROM users WHERE id = ?"
      )
      .get(userId);

    return row === undefined
      ? undefined
      : {
          email: String(row.email),
          name: row.name,
          googleSubject: row.google_subject,
          deleted: row.deleted_at !== null,
        };
  };

  const count = (query: string, ...params: string[]) =>
    Number(app.sqlite.prepare(query).get(...params)?.count);

  /** The User in one Venue: in its VenueObject, in D1, and Events of leaving. */
  const inVenue = (venueId: string, userId: string) => ({
    member: memberOf(venueId, userId),
    d1: d1Membership(venueId, userId),
    removedEvents: logged(venueId, "MemberRemoved.v1").length,
  });

  return {
    app,
    magicLink,
    redeem,
    signInByEmail,
    signInWithGoogle,
    meStatus,
    redeemStatus,
    userOf,
    venuesOf,
    createVenue,
    join,
    cashierOf,
    deleteAccount,
    logged,
    memberOf,
    d1Membership,
    userRow,
    count,
    inVenue,
  };
};

/** Ana and Cici each own a Venue, and Budi is a Cashier in both. */
const budiInTwoVenues = async () => {
  const w = world();
  const ana = await w.signInByEmail("ana@example.com");
  const cici = await w.signInByEmail("cici@example.com");
  const budi = await w.signInByEmail("budi@example.com");
  const { id: budiId } = await w.userOf(budi);
  const rackAndRoll = await w.createVenue(ana, "Rack & Roll");
  const cueClub = await w.createVenue(cici, "Cue Club");

  w.join(rackAndRoll, budiId);
  w.join(cueClub, budiId);

  return { ...w, ana, budi, budiId, venues: [rackAndRoll, cueClub] };
};

describe("Delete an account", () => {
  it("erases a User with no Venues and signs them out", async () => {
    const w = world();
    const budi = await w.signInByEmail("budi@example.com");
    const { id } = await w.userOf(budi);

    // The email matches without case or spaces, as sign-in compares it.
    const deleted = await w.deleteAccount(budi, "  Budi@Example.com ");

    expect(deleted.status).toBe(204);
    expect(deleted.setCookie).toMatch(/^qulo_auth=;.*Max-Age=0/u);
    await expect(w.meStatus(budi)).resolves.toBe(401);
    expect(w.userRow(id)).toStrictEqual({
      email: `deleted:${id}`,
      name: null,
      googleSubject: null,
      deleted: true,
    });
    expect({
      authSessions: w.count(
        "SELECT count(*) AS count FROM auth_sessions WHERE user_id = ?",
        id
      ),
      magicLinks: w.count(
        "SELECT count(*) AS count FROM magic_links WHERE email = ?",
        "budi@example.com"
      ),
    }).toStrictEqual({ authSessions: 0, magicLinks: 0 });
  });

  it("keeps today's count of sign-in emails, and stops unused Magic links", async () => {
    const w = world();
    const budi = await w.signInByEmail("budi@example.com");
    const unused = await w.magicLink("budi@example.com");
    const today = "SELECT count(*) AS count FROM magic_links";

    expect(w.count(today)).toBe(2);

    await w.deleteAccount(budi, "budi@example.com");

    expect(w.count(today)).toBe(2);
    await expect(w.redeemStatus(unused)).resolves.toBe(400);
  });

  it("leaves every Venue, as MemberRemoved.v1 with the User as actor", async () => {
    const w = await budiInTwoVenues();

    const deleted = await w.deleteAccount(w.budi, "budi@example.com");

    expect(deleted.status).toBe(204);
    expect(
      w.venues.map((venueId) => ({
        ...w.inVenue(venueId, w.budiId),
        actors: w
          .logged(venueId, "MemberRemoved.v1")
          .map((event) => [event.actorId, event.payload]),
      }))
    ).toStrictEqual(
      w.venues.map((venueId) => ({
        member: false,
        d1: "removed",
        removedEvents: 1,
        actors: [
          [w.budiId, { userId: w.budiId, roleId: w.cashierOf(venueId) }],
        ],
      }))
    );
  });

  it("keeps a removed membership's marker, so a late Event writes no Member back", async () => {
    const w = await budiInTwoVenues();
    const [venueId = ""] = w.venues;

    await w.deleteAccount(w.budi, "budi@example.com");

    // The alarm writes MemberRemoved.v1's D1 rows again, after the User is gone.
    const object = w.app.venueObject(venueId);

    const removed = object.sqlite
      .prepare("SELECT id FROM events WHERE type = 'MemberRemoved.v1'")
      .get();

    object.sqlite
      .prepare("INSERT INTO d1_behind (event_id) VALUES (?)")
      .run(String(removed?.id));
    await object.alarm();

    expect(w.d1Membership(venueId, w.budiId)).toBe("removed");
    expect(
      object.sqlite.prepare("SELECT count(*) AS count FROM d1_behind").get()
        ?.count
    ).toBe(0);
  });

  it("refuses an Owner, who hands over or deletes the Venue first", async () => {
    const w = await budiInTwoVenues();

    const refused = await w.deleteAccount(w.ana, "ana@example.com");

    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({
      _tag: "NotAllowed",
      reason: "owns-a-venue",
    });
    await expect(w.meStatus(w.ana)).resolves.toBe(200);
    await expect(w.venuesOf(w.ana)).resolves.toHaveLength(1);
  });

  it("deletes nothing when the typed email isn't the User's", async () => {
    const w = await budiInTwoVenues();

    const refused = await w.deleteAccount(w.budi, "ana@example.com");

    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({ _tag: "AccountEmailMismatch" });
    await expect(w.meStatus(w.budi)).resolves.toBe(200);
    await expect(w.venuesOf(w.budi)).resolves.toHaveLength(2);
    expect(w.logged(w.venues[0] ?? "", "MemberRemoved.v1")).toHaveLength(0);
  });

  it("ends every auth session, not only this browser's", async () => {
    const w = world();
    const phone = await w.signInByEmail("budi@example.com");
    const laptop = await w.signInByEmail("budi@example.com");

    await w.deleteAccount(phone, "budi@example.com");

    await expect(w.meStatus(laptop)).resolves.toBe(401);
  });

  it("lets the email sign up again by Magic link, as a new User with no Venues", async () => {
    const w = await budiInTwoVenues();

    await w.deleteAccount(w.budi, "budi@example.com");

    const again = await w.signInByEmail("budi@example.com");
    const user = await w.userOf(again);

    expect(user.id).not.toBe(w.budiId);
    expect(user.email).toBe("budi@example.com");
    await expect(w.venuesOf(again)).resolves.toHaveLength(0);
  });

  it("lets the Google account sign up again, as a new User with no Venues", async () => {
    const w = world();
    const ana = await w.signInByEmail("ana@example.com");
    const venueId = await w.createVenue(ana, "Rack & Roll");
    const dewi = await w.signInWithGoogle();
    const before = await w.userOf(dewi);

    w.join(venueId, before.id);
    await w.deleteAccount(dewi, "dewi@example.com");

    expect(w.userRow(before.id)).toMatchObject({
      deleted: true,
      googleSubject: null,
    });

    const again = await w.signInWithGoogle();
    const after = await w.userOf(again);

    expect(after.id).not.toBe(before.id);
    expect([after.email, Option.getOrNull(after.name)]).toStrictEqual([
      "dewi@example.com",
      "Dewi",
    ]);
    await expect(w.venuesOf(again)).resolves.toHaveLength(0);
  });

  it("deletes nothing when a Venue can't be left", async () => {
    const w = await budiInTwoVenues();
    const [reached = "", unreachable = ""] = w.venues;

    w.app.unreachable.add(unreachable);

    const failed = await w.deleteAccount(w.budi, "budi@example.com");

    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({
      _tag: "AccountNotDeleted",
      remaining: 1,
    });
    // The account is whole: still signed in, and a Member where it couldn't leave.
    await expect(w.meStatus(w.budi)).resolves.toBe(200);
    expect(w.userRow(w.budiId)?.deleted).toBeFalsy();
    expect([
      w.inVenue(reached, w.budiId),
      w.inVenue(unreachable, w.budiId),
    ]).toStrictEqual([
      { member: false, d1: "removed", removedEvents: 1 },
      { member: true, d1: "active", removedEvents: 0 },
    ]);
  });

  it("finishes on a retry, leaving each Venue once", async () => {
    const w = await budiInTwoVenues();
    const [reached = "", unreachable = ""] = w.venues;

    w.app.unreachable.add(unreachable);
    await w.deleteAccount(w.budi, "budi@example.com");
    w.app.unreachable.delete(unreachable);

    const retried = await w.deleteAccount(w.budi, "budi@example.com");

    expect(retried.status).toBe(204);
    expect([
      w.inVenue(reached, w.budiId),
      w.inVenue(unreachable, w.budiId),
    ]).toStrictEqual([
      { member: false, d1: "removed", removedEvents: 1 },
      { member: false, d1: "removed", removedEvents: 1 },
    ]);
    expect(w.userRow(w.budiId)?.deleted).toBeTruthy();
  });

  it("counts a Venue that D1 still lists but the User already left as left", async () => {
    const w = await budiInTwoVenues();
    const [venueId = ""] = w.venues;

    // The VenueObject removed Budi, but D1 didn't hear of it yet.
    w.app
      .venueObject(venueId)
      .sqlite.prepare("DELETE FROM members WHERE user_id = ?")
      .run(w.budiId);

    const deleted = await w.deleteAccount(w.budi, "budi@example.com");

    expect(deleted.status).toBe(204);
  });

  it("needs a signed-in User", async () => {
    const w = world();

    const refused = await w.deleteAccount("", "budi@example.com");

    expect(refused.status).toBe(401);
  });
});
