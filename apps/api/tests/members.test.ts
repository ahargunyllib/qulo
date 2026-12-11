import { VenueMembers } from "@qulo/api";
import {
  Membership,
  ownerRoleId,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

/** Every Venue setting at its suggested answer, as setup sends them. */
const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeMembers = Schema.decodeUnknownSync(VenueMembers);
const decodeMembership = Schema.decodeUnknownSync(Membership);

/**
 * Ana signs in and creates a Venue, so she is its Owner. Anyone else can sign
 * in later, and be made a Member with one of the Venue's Roles.
 */
const venueOfAna = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  const signIn = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = Option.fromNullishOr(
      /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(
        mail.sent.at(-1)?.text ?? ""
      )?.groups?.token
    ).pipe(Option.getOrThrow);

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

  const { venue } = decodeMembership(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  const roleId = (name: string) =>
    String(
      venueObject.sqlite
        .prepare("SELECT id FROM roles WHERE name = ?")
        .get(name)?.id
    );

  const userId = async (cookie: string) => {
    const response = await app.call("/api/auth/me", { cookie });

    return Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await response.json()
    ).user.id;
  };

  /** Signs the email in and makes them a Member with the Role. */
  const memberWith = async (email: string, roleName: string) => {
    const cookie = await signIn(email);
    const id = await userId(cookie);

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: id,
      roleName,
    });

    return { cookie, id };
  };

  const list = async (cookie: string) =>
    await app.call(`${base}/members`, { cookie });

  const changeRole = async (cookie: string, member: string, role: string) =>
    await app.call(`${base}/members/${member}/role`, {
      cookie,
      method: "PUT",
      body: { roleId: role },
    });

  const remove = async (cookie: string, member: string) =>
    await app.call(`${base}/members/${member}`, { cookie, method: "DELETE" });

  const leave = async (cookie: string) =>
    await app.call(`${base}/leave`, { cookie, method: "POST" });

  const handOver = async (cookie: string, to: string, keepRoleId: string) =>
    await app.call(`${base}/owner`, { cookie, body: { to, keepRoleId } });

  /** The Venue as the User sees it, through D1's copy. */
  const open = async (cookie: string) => await app.call(base, { cookie });

  /** The status the User gets for the Venue page. */
  const openStatus = async (cookie: string) => {
    const response = await open(cookie);

    return response.status;
  };

  /** The User's Membership of the Venue, through D1's copy. */
  const membershipOf = async (cookie: string) => {
    const response = await open(cookie);

    return decodeMembership(await response.json());
  };

  const events = (type: string) =>
    venueObject.sqlite
      .prepare(
        "SELECT id, actor_id, payload FROM events WHERE type = ? ORDER BY id"
      )
      .all(type)
      .map((row) => {
        const payload: unknown = JSON.parse(String(row.payload));

        return { id: String(row.id), actorId: String(row.actor_id), payload };
      });

  /** Who wrote each Event of the type, and its payload. */
  const logged = (type: string) =>
    events(type).map(({ actorId, payload }) => ({ actorId, payload }));

  /** Writes an Event's D1 rows again, as a late or repeated write would. */
  const replay = async (eventId: string) => {
    venueObject.sqlite
      .prepare("INSERT INTO d1_behind (event_id) VALUES (?)")
      .run(eventId);
    await venueObject.alarm();
  };

  /** D1's copy of the User's membership, removed or not. */
  const d1Membership = (id: string) => {
    const row = app.sqlite
      .prepare(
        "SELECT role_id, removed_at FROM memberships WHERE venue_id = ? AND user_id = ?"
      )
      .get(venue.id, id);

    return row === undefined
      ? undefined
      : { roleId: String(row.role_id), removed: row.removed_at !== null };
  };

  const d1Owner = () =>
    String(
      app.sqlite
        .prepare("SELECT owner_id FROM venues WHERE id = ?")
        .get(venue.id)?.owner_id
    );

  return {
    app,
    venue,
    venueObject,
    ana,
    anaId: await userId(ana),
    signIn,
    userId,
    roleId,
    memberWith,
    list,
    changeRole,
    remove,
    leave,
    handOver,
    open,
    openStatus,
    membershipOf,
    events,
    logged,
    replay,
    d1Membership,
    d1Owner,
  };
};

/** A Role that can manage Members, with a few Floor Permissions. */
const peopleKeeper = async (
  app: Awaited<ReturnType<typeof venueOfAna>>["app"],
  venueId: string,
  ana: string
) => {
  await app.call(`/api/venues/${venueId}/roles`, {
    cookie: ana,
    body: {
      name: "People keeper",
      permissions: ["manage-members", "start-sessions", "stop-sessions"],
    },
  });
};

describe("List Members", () => {
  it("lists the Owner first, then each Member, with their Role and when they joined", async () => {
    const { app, ana, anaId, list, memberWith, venueObject } =
      await venueOfAna();

    const citra = await memberWith("citra@example.com", "Admin");
    const budi = await memberWith("budi@example.com", "Cashier");

    const joined = venueObject.sqlite.prepare(
      "UPDATE members SET joined_at = ? WHERE user_id = ?"
    );

    joined.run("2026-12-01T10:00:00.000Z", budi.id);
    joined.run("2026-12-02T10:00:00.000Z", citra.id);
    app.sqlite
      .prepare("UPDATE users SET name = 'Citra Dewi' WHERE id = ?")
      .run(citra.id);

    const response = await list(ana);

    expect(response.status).toBe(200);

    const listed = decodeMembers(await response.json());

    expect(
      listed.members.map((member) => ({
        userId: member.userId,
        email: member.email,
        name: Option.getOrNull(member.name),
        role: member.role.name,
      }))
    ).toStrictEqual([
      { userId: anaId, email: "ana@example.com", name: null, role: "Owner" },
      {
        userId: budi.id,
        email: "budi@example.com",
        name: null,
        role: "Cashier",
      },
      {
        userId: citra.id,
        email: "citra@example.com",
        name: "Citra Dewi",
        role: "Admin",
      },
    ]);
    expect(
      listed.members
        .slice(1)
        .map((member) => DateTime.formatIso(member.joinedAt))
    ).toStrictEqual(["2026-12-01T10:00:00.000Z", "2026-12-02T10:00:00.000Z"]);
    expect(listed.members[0]?.role.id).toBe(ownerRoleId);
    expect(listed.roles.map((role) => role.name)).toStrictEqual([
      "Admin",
      "Cashier",
    ]);
  });

  it("refuses a Member without manage-members with 403", async () => {
    const { list, memberWith } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await list(budi.cookie);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "missing-permission",
      permission: "manage-members",
    });
  });

  it("answers a User who isn't a Member with 404", async () => {
    const { list, signIn } = await venueOfAna();

    const response = await list(await signIn("dewi@example.com"));

    expect(response.status).toBe(404);
  });
});

describe("Change a Member's Role", () => {
  it("gives the Member the Role, with MemberRoleChanged.v1 and the D1 row", async () => {
    const { ana, anaId, changeRole, d1Membership, logged, memberWith, roleId } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await changeRole(ana, budi.id, roleId("Admin"));

    expect(response.status).toBe(204);
    expect(logged("MemberRoleChanged.v1")).toStrictEqual([
      {
        actorId: anaId,
        payload: {
          userId: budi.id,
          roleId: roleId("Admin"),
          previousRoleId: roleId("Cashier"),
        },
      },
    ]);
    expect(d1Membership(budi.id)).toStrictEqual({
      roleId: roleId("Admin"),
      removed: false,
    });
  });

  it("applies the new Role from the Member's next request", async () => {
    const { app, venue, ana, changeRole, memberWith, roleId } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");
    const settings = `/api/venues/${venue.id}/settings`;

    const before = await app.call(settings, { cookie: budi.cookie });

    expect(before.status).toBe(403);

    await changeRole(ana, budi.id, roleId("Admin"));

    const after = await app.call(settings, { cookie: budi.cookie });

    expect(after.status).toBe(200);
  });

  it("writes nothing when the Member holds the Role already", async () => {
    const { ana, changeRole, events, memberWith, roleId } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await changeRole(ana, budi.id, roleId("Cashier"));

    expect(response.status).toBe(204);
    expect(events("MemberRoleChanged.v1")).toHaveLength(0);
  });

  it("refuses a Member who changes their own Role", async () => {
    const { changeRole, memberWith, roleId } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Admin");

    const response = await changeRole(budi.cookie, budi.id, roleId("Cashier"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "not-own-role",
    });
  });

  it("refuses a Member who gives a Role that holds more than theirs", async () => {
    const { app, venue, ana, changeRole, memberWith, roleId } =
      await venueOfAna();

    await peopleKeeper(app, venue.id, ana);
    const budi = await memberWith("budi@example.com", "People keeper");
    const citra = await memberWith("citra@example.com", "Cashier");

    const response = await changeRole(budi.cookie, citra.id, roleId("Admin"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "grants-more-than-held",
    });
  });

  it("keeps the Owner fixed", async () => {
    const { anaId, changeRole, events, memberWith, roleId } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Admin");

    const response = await changeRole(budi.cookie, anaId, roleId("Cashier"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "owner-is-fixed",
    });
    expect(events("MemberRoleChanged.v1")).toHaveLength(0);
  });

  it("never gives the Owner Role: that is a hand over", async () => {
    const { ana, changeRole, memberWith } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await changeRole(ana, budi.id, ownerRoleId);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      _tag: "RoleNotFound",
    });
  });

  it("answers a User who isn't a Member with 404", async () => {
    const { ana, changeRole, roleId, signIn, userId } = await venueOfAna();
    const dewi = await userId(await signIn("dewi@example.com"));

    const response = await changeRole(ana, dewi, roleId("Cashier"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      _tag: "MemberNotFound",
    });
  });

  it("refuses a Member without manage-members", async () => {
    const { changeRole, memberWith, roleId } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");
    const citra = await memberWith("citra@example.com", "Cashier");

    const response = await changeRole(budi.cookie, citra.id, roleId("Admin"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "missing-permission",
      permission: "manage-members",
    });
  });

  it("lets a held Role be deleted once its Members move to another Role", async () => {
    const { app, venue, ana, changeRole, memberWith, roleId } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");
    const cashier = `/api/venues/${venue.id}/roles/${roleId("Cashier")}`;

    const held = await app.call(cashier, { cookie: ana, method: "DELETE" });

    expect(held.status).toBe(409);

    await changeRole(ana, budi.id, roleId("Admin"));

    const deleted = await app.call(cashier, { cookie: ana, method: "DELETE" });

    expect(deleted.status).toBe(204);
  });
});

describe("Remove a Member", () => {
  it("removes the Member, with MemberRemoved.v1 and the D1 row", async () => {
    const { ana, anaId, remove, d1Membership, logged, memberWith, roleId } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await remove(ana, budi.id);

    expect(response.status).toBe(204);
    expect(logged("MemberRemoved.v1")).toStrictEqual([
      {
        actorId: anaId,
        payload: { userId: budi.id, roleId: roleId("Cashier") },
      },
    ]);
    expect(d1Membership(budi.id)).toStrictEqual({
      roleId: roleId("Cashier"),
      removed: true,
    });
  });

  it("takes the Venue away from the removed Member on their next request", async () => {
    const { app, ana, remove, openStatus, memberWith } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Admin");

    await expect(openStatus(budi.cookie)).resolves.toBe(200);

    await remove(ana, budi.id);

    await expect(openStatus(budi.cookie)).resolves.toBe(404);

    const venues = await app.call("/api/venues", { cookie: budi.cookie });

    await expect(venues.json()).resolves.toStrictEqual([]);
  });

  it("refuses the removed Member in the VenueObject even while D1 is behind", async () => {
    const { app, venue, ana, remove, openStatus, memberWith, venueObject } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Admin");

    app.d1Outage.batches = true;
    const response = await remove(ana, budi.id);
    app.d1Outage.batches = false;

    expect(response.status).toBe(204);
    // D1 still lists Budi, so the Worker lets him through to the VenueObject.
    await expect(openStatus(budi.cookie)).resolves.toBe(200);

    const settings = await app.call(`/api/venues/${venue.id}/settings`, {
      cookie: budi.cookie,
    });

    expect(settings.status).toBe(403);

    await venueObject.alarm();

    await expect(openStatus(budi.cookie)).resolves.toBe(404);
  });

  it.each(["an Admin", "the Owner themselves"])(
    "keeps the Owner fixed when %s removes them",
    async (who) => {
      const { ana, anaId, remove, memberWith } = await venueOfAna();
      const budi = await memberWith("budi@example.com", "Admin");

      const response = await remove(
        who === "an Admin" ? budi.cookie : ana,
        anaId
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        reason: "owner-is-fixed",
      });
    }
  );

  it("refuses a Member without manage-members", async () => {
    const { remove, memberWith } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");
    const citra = await memberWith("citra@example.com", "Cashier");

    const response = await remove(budi.cookie, citra.id);

    expect(response.status).toBe(403);
  });

  it("answers a User who isn't a Member with 404", async () => {
    const { ana, remove, signIn, userId } = await venueOfAna();
    const dewi = await userId(await signIn("dewi@example.com"));

    const response = await remove(ana, dewi);

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      _tag: "MemberNotFound",
    });
  });
});

describe("Leave a Venue", () => {
  it("removes the Member on their own, with no Permission", async () => {
    const { leave, openStatus, logged, memberWith, roleId } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await leave(budi.cookie);

    expect(response.status).toBe(204);
    expect(logged("MemberRemoved.v1")).toStrictEqual([
      {
        actorId: budi.id,
        payload: { userId: budi.id, roleId: roleId("Cashier") },
      },
    ]);
    await expect(openStatus(budi.cookie)).resolves.toBe(404);
  });

  it("keeps the Owner: they hand over the Owner Role first", async () => {
    const { ana, leave, openStatus, events } = await venueOfAna();

    const response = await leave(ana);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "owner-is-fixed",
    });
    expect(events("MemberRemoved.v1")).toHaveLength(0);
    await expect(openStatus(ana)).resolves.toBe(200);
  });

  it("answers a User who isn't a Member with 404", async () => {
    const { leave, signIn } = await venueOfAna();

    const response = await leave(await signIn("dewi@example.com"));

    expect(response.status).toBe(404);
  });
});

describe("Hand over the Owner Role", () => {
  it("makes the Member the Owner, with OwnerHandedOver.v1", async () => {
    const { ana, anaId, handOver, logged, memberWith, roleId } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await handOver(ana, budi.id, roleId("Admin"));

    expect(response.status).toBe(204);
    expect(logged("OwnerHandedOver.v1")).toStrictEqual([
      {
        actorId: anaId,
        payload: {
          from: anaId,
          fromRoleId: roleId("Admin"),
          to: budi.id,
          toPreviousRoleId: roleId("Cashier"),
        },
      },
    ]);
  });

  it("gives the new Owner every Permission, and the Owner before the Role they picked", async () => {
    const {
      ana,
      anaId,
      handOver,
      membershipOf,
      memberWith,
      roleId,
      d1Membership,
      d1Owner,
    } = await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    await handOver(ana, budi.id, roleId("Admin"));

    const budiNow = await membershipOf(budi.cookie);
    const anaNow = await membershipOf(ana);

    expect(budiNow.role.id).toBe(ownerRoleId);
    expect(anaNow.role.name).toBe("Admin");
    expect(d1Owner()).toBe(budi.id);
    expect(d1Membership(anaId)).toMatchObject({ roleId: roleId("Admin") });
  });

  it("lets the Owner before create a Venue, and not the new Owner", async () => {
    const { app, ana, handOver, memberWith, roleId } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");

    await handOver(ana, budi.id, roleId("Admin"));

    const anaCreates = await app.call("/api/venues", {
      cookie: ana,
      body: { name: "Cue Corner", settings: suggested, tableTypes: [] },
    });

    const budiCreates = await app.call("/api/venues", {
      cookie: budi.cookie,
      body: { name: "Break Point", settings: suggested, tableTypes: [] },
    });

    expect(anaCreates.status).toBe(200);
    expect(budiCreates.status).toBe(409);
  });

  it("lets only the Owner hand over", async () => {
    const { handOver, memberWith, roleId } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Admin");
    const citra = await memberWith("citra@example.com", "Cashier");

    const response = await handOver(budi.cookie, citra.id, roleId("Admin"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "owner-only",
    });
  });

  it("refuses a Member who already owns another Venue", async () => {
    const { app, ana, handOver, memberWith, roleId, events } =
      await venueOfAna();

    const citra = await memberWith("citra@example.com", "Cashier");

    await app.call("/api/venues", {
      cookie: citra.cookie,
      body: { name: "Citra's Cues", settings: suggested, tableTypes: [] },
    });

    const response = await handOver(ana, citra.id, roleId("Admin"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "owns-a-venue",
    });
    expect(events("OwnerHandedOver.v1")).toHaveLength(0);
  });

  it("answers a User who isn't a Member with 404", async () => {
    const { ana, handOver, roleId, signIn, userId } = await venueOfAna();
    const dewi = await userId(await signIn("dewi@example.com"));

    const response = await handOver(ana, dewi, roleId("Admin"));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      _tag: "MemberNotFound",
    });
  });

  it("refuses to hand over to the Owner themselves", async () => {
    const { ana, anaId, handOver, roleId } = await venueOfAna();

    const response = await handOver(ana, anaId, roleId("Admin"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "already-owner",
    });
  });

  it.each(["no-such-role", "owner"])(
    "answers a Role to keep of %j with 404",
    async (keep) => {
      const { ana, handOver, memberWith, events } = await venueOfAna();
      const budi = await memberWith("budi@example.com", "Cashier");

      const response = await handOver(ana, budi.id, keep);

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        _tag: "RoleNotFound",
      });
      expect(events("OwnerHandedOver.v1")).toHaveLength(0);
    }
  );
});

describe("D1's copy of Members", () => {
  it("never lets an older MemberRoleChanged.v1 bring back a removed Member", async () => {
    const {
      ana,
      changeRole,
      remove,
      openStatus,
      events,
      replay,
      memberWith,
      roleId,
    } = await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    await changeRole(ana, budi.id, roleId("Admin"));
    await remove(ana, budi.id);

    const [changed] = events("MemberRoleChanged.v1");

    await replay(changed?.id ?? "");

    await expect(openStatus(budi.cookie)).resolves.toBe(404);
  });

  it("never lets an older MemberRemoved.v1 undo a later rejoin", async () => {
    const {
      app,
      venue,
      ana,
      remove,
      openStatus,
      events,
      replay,
      memberWith,
      roleId,
      d1Membership,
    } = await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    await remove(ana, budi.id);

    const invited = await app.call(`/api/venues/${venue.id}/invites`, {
      cookie: ana,
      body: { email: "budi@example.com", roleId: roleId("Admin") },
    });

    const { link } = Schema.decodeUnknownSync(
      Schema.Struct({ link: Schema.String })
    )(await invited.json());

    const token = new URL(link).searchParams.get("token") ?? "";

    const joined = await app.call("/api/invites/accept", {
      cookie: budi.cookie,
      body: { token },
    });

    expect(joined.status).toBe(200);

    const [removed] = events("MemberRemoved.v1");

    await replay(removed?.id ?? "");

    await expect(openStatus(budi.cookie)).resolves.toBe(200);
    expect(d1Membership(budi.id)).toStrictEqual({
      roleId: roleId("Admin"),
      removed: false,
    });
  });

  it("never lets an older OwnerHandedOver.v1 undo a later one", async () => {
    const {
      ana,
      anaId,
      handOver,
      events,
      replay,
      memberWith,
      roleId,
      d1Membership,
      d1Owner,
    } = await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    await handOver(ana, budi.id, roleId("Admin"));
    await handOver(budi.cookie, anaId, roleId("Cashier"));

    const [first] = events("OwnerHandedOver.v1");

    await replay(first?.id ?? "");

    expect(d1Owner()).toBe(anaId);
    expect(d1Membership(anaId)).toMatchObject({ roleId: ownerRoleId });
    expect(d1Membership(budi.id)).toMatchObject({ roleId: roleId("Cashier") });
  });

  it("writes the rows from the alarm when D1 was down", async () => {
    const {
      app,
      ana,
      anaId,
      handOver,
      venueObject,
      memberWith,
      roleId,
      d1Owner,
    } = await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    app.d1Outage.batches = true;
    const response = await handOver(ana, budi.id, roleId("Admin"));
    app.d1Outage.batches = false;

    expect(response.status).toBe(204);
    expect(d1Owner()).toBe(anaId);

    await venueObject.alarm();

    expect(d1Owner()).toBe(budi.id);
  });
});

describe("Members need a signed-in User", () => {
  it("answers 401 without an auth session", async () => {
    const { list, leave } = await venueOfAna();

    const listed = await list("");
    const left = await leave("");

    expect(listed.status).toBe(401);
    expect(left.status).toBe(401);
  });
});
