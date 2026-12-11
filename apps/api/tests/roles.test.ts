import type { Permission } from "@qulo/domain";
import {
  Membership,
  permissions,
  Role,
  RoleSummary,
  starterRoles,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

/** Every Venue setting at its suggested answer, as setup sends them. */
const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeRoles = Schema.decodeUnknownSync(Schema.Array(RoleSummary));
const decodeRole = Schema.decodeUnknownSync(Role);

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

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);
  const roles = `/api/venues/${venue.id}/roles`;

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

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(cookie),
      roleName,
    });

    return cookie;
  };

  const list = async (cookie: string) => await app.call(roles, { cookie });

  const make = async (
    cookie: string,
    body: { readonly name: string; readonly permissions: readonly string[] }
  ) => await app.call(roles, { cookie, body });

  const edit = async (
    cookie: string,
    id: string,
    body: { readonly name: string; readonly permissions: readonly string[] }
  ) => await app.call(`${roles}/${id}`, { cookie, body, method: "PUT" });

  const remove = async (cookie: string, id: string) =>
    await app.call(`${roles}/${id}`, { cookie, method: "DELETE" });

  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT id, payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => {
        const payload: unknown = JSON.parse(String(row.payload));

        return { id: String(row.id), payload };
      });

  /** D1's copy of the Role, or undefined when it has none. */
  const d1Role = (id: string) => {
    const row = app.sqlite
      .prepare(
        "SELECT name, permissions FROM roles WHERE venue_id = ? AND id = ?"
      )
      .get(venue.id, id);

    return row === undefined
      ? undefined
      : { name: String(row.name), permissions: String(row.permissions) };
  };

  /** A Role that holds `manage-roles` and a few Floor Permissions. */
  const rolesKeeper = async () => {
    await make(ana, {
      name: "Roles keeper",
      permissions: ["manage-roles", "start-sessions", "stop-sessions"],
    });

    return roleId("Roles keeper");
  };

  return {
    app,
    venue,
    venueObject,
    ana,
    signIn,
    roleId,
    memberWith,
    list,
    make,
    edit,
    remove,
    events,
    d1Role,
    rolesKeeper,
  };
};

const floorLead = {
  name: "  Floor lead ",
  permissions: ["stop-sessions", "start-sessions", "stop-sessions"],
};

describe("List Roles", () => {
  it("lists the Owner first, then every Role, with its holders", async () => {
    const { ana, list, memberWith } = await venueOfAna();

    await memberWith("budi@example.com", "Cashier");
    await memberWith("citra@example.com", "Cashier");

    const response = await list(ana);

    expect(response.status).toBe(200);
    expect(
      decodeRoles(await response.json()).map((role) => ({
        name: role.name,
        permissions: role.permissions.length,
        members: role.members,
        invites: role.invites,
      }))
    ).toStrictEqual([
      {
        name: "Owner",
        permissions: permissions.length,
        members: 1,
        invites: 0,
      },
      {
        name: "Admin",
        permissions: permissions.length,
        members: 0,
        invites: 0,
      },
      {
        name: "Cashier",
        permissions: 9,
        members: 2,
        invites: 0,
      },
    ]);
  });

  it("gives the Owner Role the id owner", async () => {
    const { ana, list } = await venueOfAna();
    const response = await list(ana);

    expect(decodeRoles(await response.json())[0]?.id).toBe("owner");
  });

  it("refuses a Member without manage-roles with 403", async () => {
    const { list, memberWith } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await list(budi);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "missing-permission",
      permission: "manage-roles",
    });
  });

  it("answers a User who isn't a Member with 404", async () => {
    const { list, signIn } = await venueOfAna();

    const response = await list(await signIn("dewi@example.com"));

    expect(response.status).toBe(404);
  });
});

describe("Make a Role", () => {
  it("saves the Role with each Permission once, in the fixed order", async () => {
    const { ana, make } = await venueOfAna();

    const response = await make(ana, floorLead);

    expect(response.status).toBe(200);
    expect(decodeRole(await response.json())).toMatchObject({
      name: "Floor lead",
      permissions: ["start-sessions", "stop-sessions"],
    });
  });

  it("records RoleSaved.v1 and the D1 row", async () => {
    const { ana, make, events, d1Role, roleId } = await venueOfAna();

    await make(ana, floorLead);

    const id = roleId("Floor lead");

    expect(events("RoleSaved.v1").map((event) => event.payload)).toStrictEqual([
      {
        roleId: id,
        name: "Floor lead",
        permissions: ["start-sessions", "stop-sessions"],
        previous: null,
      },
    ]);
    expect(d1Role(id)).toStrictEqual({
      name: "Floor lead",
      permissions: '["start-sessions","stop-sessions"]',
    });
  });

  it.each([" cashier ", "ADMIN", "owner"])(
    "refuses the name %j, which is taken, with 409",
    async (name) => {
      const { ana, make, events } = await venueOfAna();

      const response = await make(ana, { name, permissions: [] });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        _tag: "RoleNameTaken",
      });
      expect(events("RoleSaved.v1")).toHaveLength(0);
    }
  );

  it.each([
    { name: "   ", permissions: [] },
    { name: "x".repeat(41), permissions: [] },
    { name: "Floor lead", permissions: ["fly"] },
  ])("refuses %j with 400", async (body) => {
    const { ana, make } = await venueOfAna();

    const response = await make(ana, body);

    expect(response.status).toBe(400);
  });

  it("refuses a Member who would grant a Permission they don't hold", async () => {
    const { make, memberWith, rolesKeeper } = await venueOfAna();

    await rolesKeeper();
    const budi = await memberWith("budi@example.com", "Roles keeper");

    const bigger = await make(budi, {
      name: "Floor lead",
      permissions: ["start-sessions", "correct-bills"],
    });

    expect(bigger.status).toBe(403);
    await expect(bigger.json()).resolves.toMatchObject({
      reason: "grants-more-than-held",
    });

    const held = await make(budi, {
      name: "Floor lead",
      permissions: ["start-sessions"],
    });

    expect(held.status).toBe(200);
  });

  it("refuses a Member without manage-roles", async () => {
    const { make, memberWith } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await make(budi, {
      name: "Floor lead",
      permissions: [],
    });

    expect(response.status).toBe(403);
  });
});

describe("Edit a Role", () => {
  it("saves the new name and Permissions, and records what they were", async () => {
    const { ana, edit, events, d1Role, roleId } = await venueOfAna();
    const id = roleId("Cashier");

    const response = await edit(ana, id, {
      name: "Kasir",
      permissions: ["start-sessions", "add-orders"],
    });

    expect(response.status).toBe(200);
    expect(events("RoleSaved.v1").map((event) => event.payload)).toStrictEqual([
      {
        roleId: id,
        name: "Kasir",
        permissions: ["start-sessions", "add-orders"],
        previous: {
          name: "Cashier",
          permissions: [
            "set-menu-availability",
            "reserve-tables",
            "start-sessions",
            "move-sessions",
            "stop-sessions",
            "add-orders",
            "void-orders",
            "record-payments",
            "view-today-report",
          ],
        },
      },
    ]);
    expect(d1Role(id)).toStrictEqual({
      name: "Kasir",
      permissions: '["start-sessions","add-orders"]',
    });
  });

  it("lets a Role change the case of its own name", async () => {
    const { ana, edit, roleId } = await venueOfAna();

    const response = await edit(ana, roleId("Cashier"), {
      name: "cashier",
      permissions: [],
    });

    expect(response.status).toBe(200);
  });

  it("refuses the name of another Role with 409", async () => {
    const { ana, edit, roleId } = await venueOfAna();

    const response = await edit(ana, roleId("Cashier"), {
      name: " admin",
      permissions: [],
    });

    expect(response.status).toBe(409);
  });

  it("writes nothing when nothing changed", async () => {
    const { ana, edit, events, roleId } = await venueOfAna();

    const response = await edit(ana, roleId("Admin"), {
      name: "Admin",
      permissions: [...permissions].toReversed(),
    });

    expect(response.status).toBe(200);
    expect(events("RoleSaved.v1")).toHaveLength(0);
  });

  it("keeps the Owner Role fixed", async () => {
    const { ana, edit } = await venueOfAna();

    const response = await edit(ana, "owner", {
      name: "Boss",
      permissions: [],
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "owner-role-is-fixed",
    });
  });

  it("refuses a Member who edits the Role they hold", async () => {
    const { edit, memberWith, rolesKeeper } = await venueOfAna();
    const id = await rolesKeeper();
    const budi = await memberWith("budi@example.com", "Roles keeper");

    const response = await edit(budi, id, {
      name: "Roles keeper",
      permissions: ["manage-roles"],
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "not-own-role",
    });
  });

  it("refuses a Member who edits a Role that holds more than they do", async () => {
    const cashier =
      starterRoles.find((role) => role.name === "Cashier")?.permissions ?? [];

    const { edit, memberWith, roleId, rolesKeeper } = await venueOfAna();

    await rolesKeeper();
    const budi = await memberWith("budi@example.com", "Roles keeper");

    // Cashier holds Permissions that Roles keeper doesn't, such as add-orders.
    const response = await edit(budi, roleId("Cashier"), {
      name: "Till",
      permissions: cashier,
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "grants-more-than-held",
    });
  });

  it("answers a Role that doesn't exist with 404", async () => {
    const { ana, edit } = await venueOfAna();

    const response = await edit(ana, "no-such-role", {
      name: "Floor lead",
      permissions: [],
    });

    expect(response.status).toBe(404);
  });

  it("takes a Permission away from its Members on their next request", async () => {
    const { app, venue, ana, edit, memberWith, roleId } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Admin");
    const settings = `/api/venues/${venue.id}/settings`;

    const allowed = await app.call(settings, { cookie: budi });

    expect(allowed.status).toBe(200);

    await edit(ana, roleId("Admin"), {
      name: "Admin",
      permissions: permissions.filter(
        (permission: Permission) => permission !== "manage-settings"
      ),
    });

    const refused = await app.call(settings, { cookie: budi });

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({
      reason: "missing-permission",
      permission: "manage-settings",
    });

    const venueResponse = await app.call(`/api/venues/${venue.id}`, {
      cookie: budi,
    });

    const membership = Schema.decodeUnknownSync(Membership)(
      await venueResponse.json()
    );

    expect(membership.permissions).not.toContain("manage-settings");
  });

  it("still saves when D1 is down, and the alarm writes the D1 row", async () => {
    const { app, ana, edit, d1Role, roleId, venueObject } = await venueOfAna();
    const id = roleId("Cashier");

    app.d1Outage.batches = true;
    const response = await edit(ana, id, { name: "Kasir", permissions: [] });
    app.d1Outage.batches = false;

    expect(response.status).toBe(200);
    expect(d1Role(id)).toMatchObject({ name: "Cashier" });

    await venueObject.alarm();

    expect(d1Role(id)).toStrictEqual({ name: "Kasir", permissions: "[]" });
  });

  it("never lets an older RoleSaved.v1 undo a newer one in D1", async () => {
    const { ana, edit, events, d1Role, roleId, venueObject } =
      await venueOfAna();

    const id = roleId("Cashier");

    await edit(ana, id, { name: "Kasir", permissions: [] });
    await edit(ana, id, { name: "Till", permissions: ["add-orders"] });

    const [older] = events("RoleSaved.v1");

    venueObject.sqlite
      .prepare("INSERT INTO d1_behind (event_id) VALUES (?)")
      .run(older?.id ?? "");
    await venueObject.alarm();

    expect(d1Role(id)).toStrictEqual({
      name: "Till",
      permissions: '["add-orders"]',
    });
  });
});

describe("Delete a Role", () => {
  it("deletes a Role nobody holds, with RoleDeleted.v1 and its D1 row", async () => {
    const { ana, remove, events, d1Role, list, roleId } = await venueOfAna();
    const id = roleId("Cashier");

    const response = await remove(ana, id);

    expect(response.status).toBe(204);
    expect(
      events("RoleDeleted.v1").map((event) => event.payload)
    ).toStrictEqual([{ roleId: id, name: "Cashier" }]);
    expect(d1Role(id)).toBeUndefined();
    const listed = await list(ana);

    expect(
      decodeRoles(await listed.json()).map((role) => role.name)
    ).toStrictEqual(["Owner", "Admin"]);
  });

  it("keeps the Owner Role fixed", async () => {
    const { ana, remove } = await venueOfAna();

    const response = await remove(ana, "owner");

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "owner-role-is-fixed",
    });
  });

  it("refuses a Role a Member holds, and says how many", async () => {
    const { ana, remove, events, memberWith, roleId } = await venueOfAna();

    await memberWith("budi@example.com", "Cashier");

    const response = await remove(ana, roleId("Cashier"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toStrictEqual({
      _tag: "RoleInUse",
      members: 1,
      invites: 0,
    });
    expect(events("RoleDeleted.v1")).toHaveLength(0);
  });

  it("refuses a Role a pending Invite holds", async () => {
    const { app, venue, ana, remove, roleId } = await venueOfAna();

    await app.call(`/api/venues/${venue.id}/invites`, {
      cookie: ana,
      body: { email: "budi@example.com", roleId: roleId("Cashier") },
    });

    const response = await remove(ana, roleId("Cashier"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toStrictEqual({
      _tag: "RoleInUse",
      members: 0,
      invites: 1,
    });
  });

  it("deletes a Role that only an expired Invite holds", async () => {
    const { app, venue, venueObject, ana, remove, roleId } = await venueOfAna();

    await app.call(`/api/venues/${venue.id}/invites`, {
      cookie: ana,
      body: { email: "budi@example.com", roleId: roleId("Cashier") },
    });

    const past = "2026-01-01T00:00:00.000Z";

    venueObject.sqlite.prepare("UPDATE invites SET expires_at = ?").run(past);
    app.sqlite.prepare("UPDATE invites SET expires_at = ?").run(past);

    const response = await remove(ana, roleId("Cashier"));

    expect(response.status).toBe(204);
  });

  it("checks the holders again in the VenueObject, not only in D1", async () => {
    const { ana, remove, roleId, venueObject } = await venueOfAna();

    // A Member D1 doesn't know about yet.
    venueObject.sqlite
      .prepare(
        "INSERT INTO members (user_id, role_id, joined_at) VALUES ('user-budi', ?, '2026-12-12T00:00:00Z')"
      )
      .run(roleId("Cashier"));

    const response = await remove(ana, roleId("Cashier"));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      members: 1,
      invites: 0,
    });
  });

  it("refuses a Member without manage-roles, without saying who holds it", async () => {
    const { remove, memberWith, roleId } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");

    const response = await remove(budi, roleId("Admin"));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      reason: "missing-permission",
    });
  });

  it("answers a Role that doesn't exist with 404", async () => {
    const { ana, remove } = await venueOfAna();

    const response = await remove(ana, "no-such-role");

    expect(response.status).toBe(404);
  });
});

describe("Roles need a signed-in User", () => {
  it("answers 401 without an auth session", async () => {
    const { list, make } = await venueOfAna();

    const listed = await list("");
    const made = await make("", { name: "Floor lead", permissions: [] });

    expect(listed.status).toBe(401);
    expect(made.status).toBe(401);
  });
});
