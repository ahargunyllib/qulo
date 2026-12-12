import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { VenueSettings } from "@qulo/domain";
import {
  CorrelationId,
  ownerRoleId,
  starterRoles,
  suggestedVenueSettings,
  UserId,
  VenueId,
  VenueName,
  VenueSettings as VenueSettingsSchema,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  ChangeSettings,
  CreateVenue,
  ReadSettings,
} from "../src/venue/commands.ts";
import { seedMember } from "./support/members.ts";
import { makeDatabase } from "./support/sqlite-d1.ts";
import { makeVenueObject } from "./support/venue-object.ts";

const ana = UserId.make("user-ana");
const venueId = VenueId.make("venue-1");

const command = new CreateVenue({
  venueId,
  actorId: ana,
  correlationId: CorrelationId.make("correlation-1"),
  ownsAVenue: false,
  name: VenueName.make("Rack & Roll"),
  settings: suggestedVenueSettings,
  tableTypes: [],
});

/** A D1 with Ana's User in it, and her VenueObject for venue-1. */
const setUp = () => {
  const d1 = makeDatabase();
  d1.sqlite
    .prepare(
      "INSERT INTO users (id, email, created_at) VALUES (?, ?, '2026-12-11T00:00:00Z')"
    )
    .run(ana, "ana@example.com");

  return { d1, venue: makeVenueObject(d1) };
};

const encodeSettings = Schema.encodeSync(VenueSettingsSchema);

/** Settings as the `settings` table holds them, one row each, by key. */
const settingRows = (settings: VenueSettings) =>
  Object.entries(encodeSettings(settings))
    .map(([key, value]) => ({ key, value: JSON.stringify(value) }))
    .toSorted((a, b) => a.key.localeCompare(b.key));

/** Rows as plain objects: node:sqlite gives objects with no prototype. */
const rows = (db: DatabaseSync, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));

const d1Rows = (d1: ReturnType<typeof makeDatabase>) => ({
  venues: rows(d1.sqlite, "SELECT id, name, owner_id FROM venues"),
  roles: rows(
    d1.sqlite,
    "SELECT venue_id, name, permissions FROM roles ORDER BY name"
  ),
  memberships: rows(
    d1.sqlite,
    "SELECT venue_id, user_id, role_id FROM memberships"
  ),
});

describe("Create Venue", () => {
  it("writes the Venue, its settings, the starter Roles and the Owner", async () => {
    const { venue } = setUp();
    const created = await venue.createVenue(command);

    expect(created.name).toBe("Rack & Roll");
    expect(
      rows(venue.sqlite, "SELECT id, name, owner_id FROM venue")
    ).toStrictEqual([
      { id: "venue-1", name: "Rack & Roll", owner_id: "user-ana" },
    ]);
    expect(
      rows(venue.sqlite, "SELECT key, value FROM settings ORDER BY key")
    ).toStrictEqual(settingRows(suggestedVenueSettings));
    expect(
      rows(venue.sqlite, "SELECT user_id, role_id FROM members")
    ).toStrictEqual([{ user_id: "user-ana", role_id: ownerRoleId }]);
    expect(
      rows(venue.sqlite, "SELECT name, permissions FROM roles ORDER BY name")
    ).toStrictEqual(
      starterRoles.map((role) => ({
        name: role.name,
        permissions: JSON.stringify(role.permissions),
      }))
    );
  });

  it("writes VenueCreated.v2 with the full envelope, unsent", async () => {
    const { venue } = setUp();
    const before = DateTime.nowUnsafe();
    await venue.createVenue(command);

    const [event] = rows(venue.sqlite, "SELECT * FROM events");

    expect(event).toMatchObject({
      type: "VenueCreated.v2",
      venue_id: "venue-1",
      actor_id: "user-ana",
      correlation_id: "correlation-1",
      sent_at: null,
    });
    expect(String(event?.id)).toMatch(
      /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u
    );
    expect(Date.parse(String(event?.occurred_at))).toBeGreaterThanOrEqual(
      DateTime.toEpochMillis(before)
    );
    expect(String(event?.occurred_at)).toMatch(/Z$/u);
    expect(JSON.parse(String(event?.payload))).toMatchObject({
      name: "Rack & Roll",
      ownerId: "user-ana",
      settings: encodeSettings(suggestedVenueSettings),
      roles: [{ name: "Admin" }, { name: "Cashier" }],
    });
  });

  it("writes nothing when any part of the transaction fails", async () => {
    const { venue } = setUp();
    venue.sqlite.exec(`
      CREATE TRIGGER refuse_events BEFORE INSERT ON events
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    await expect(venue.createVenue(command)).rejects.toThrow(
      "Failed to execute statement"
    );

    for (const table of [
      "venue",
      "settings",
      "roles",
      "members",
      "events",
      "d1_behind",
    ]) {
      expect(rows(venue.sqlite, `SELECT * FROM ${table}`)).toStrictEqual([]);
    }
  });

  it("writes the D1 rows right after the transaction", async () => {
    const { d1, venue } = setUp();
    await venue.createVenue(command);

    expect(d1Rows(d1)).toStrictEqual({
      venues: [{ id: "venue-1", name: "Rack & Roll", owner_id: "user-ana" }],
      roles: starterRoles.map((role) => ({
        venue_id: "venue-1",
        name: role.name,
        permissions: JSON.stringify(role.permissions),
      })),
      memberships: [
        { venue_id: "venue-1", user_id: "user-ana", role_id: ownerRoleId },
      ],
    });
    expect(rows(venue.sqlite, "SELECT * FROM d1_behind")).toStrictEqual([]);
  });

  it("stands when D1 fails, and marks its D1 rows as behind", async () => {
    const { d1, venue } = setUp();
    d1.outage.batches = true;

    const created = await venue.createVenue(command);

    expect(created.id).toBe("venue-1");
    expect(rows(venue.sqlite, "SELECT id FROM venue")).toHaveLength(1);
    expect(d1Rows(d1).venues).toStrictEqual([]);
    expect(rows(venue.sqlite, "SELECT attempts FROM d1_behind")).toStrictEqual([
      { attempts: 1 },
    ]);
    // One wake set before the transaction, one to send the Events, and one
    // retry after the failure.
    expect(venue.alarms).toHaveLength(3);
  });

  it("writes the D1 rows from the alarm once D1 is back", async () => {
    const { d1, venue } = setUp();
    d1.outage.batches = true;
    await venue.createVenue(command);

    d1.outage.batches = false;
    await venue.alarm();

    expect(d1Rows(d1).venues).toHaveLength(1);
    expect(d1Rows(d1).memberships).toHaveLength(1);
    expect(rows(venue.sqlite, "SELECT * FROM d1_behind")).toStrictEqual([]);
  });

  it("waits longer after each failed retry", async () => {
    const { d1, venue } = setUp();
    d1.outage.batches = true;
    await venue.createVenue(command);
    await venue.alarm();
    await venue.alarm();

    // The retries after the failure in Create Venue and in each alarm.
    const [first, second, third] = venue.alarms
      .slice(-3)
      .map(DateTime.toEpochMillis);

    const now = Date.now();

    expect((first ?? 0) - now).toBeLessThan((second ?? 0) - now);
    expect((second ?? 0) - now).toBeLessThan((third ?? 0) - now);
    expect(rows(venue.sqlite, "SELECT attempts FROM d1_behind")).toStrictEqual([
      { attempts: 3 },
    ]);
  });

  it("gives the same D1 rows when the alarm writes them again", async () => {
    const { d1, venue } = setUp();
    await venue.createVenue(command);
    const once = d1Rows(d1);

    // Mark the Event behind again, as if the delete after the D1 write was lost.
    venue.sqlite.exec("INSERT INTO d1_behind (event_id) SELECT id FROM events");
    await venue.alarm();
    await venue.alarm();

    expect(d1Rows(d1)).toStrictEqual(once);
  });

  it("does nothing on an alarm with no D1 rows behind", async () => {
    const { d1, venue } = setUp();
    await venue.alarm();

    expect(d1Rows(d1).venues).toStrictEqual([]);
    expect(venue.alarms).toStrictEqual([]);
  });
});

const budi = UserId.make("user-budi");

/** A Venue created by Ana, with Budi as a Member of the named Role. */
const withMember = async (roleName: string) => {
  const { d1, venue } = setUp();
  d1.sqlite
    .prepare(
      "INSERT INTO users (id, email, created_at) VALUES (?, ?, '2026-12-11T00:00:00Z')"
    )
    .run(budi, "budi@example.com");
  await venue.createVenue(command);
  seedMember({
    venueObject: venue.sqlite,
    d1: d1.sqlite,
    venueId,
    userId: budi,
    roleName,
  });

  return { d1, venue };
};

const withTax: VenueSettings = {
  ...suggestedVenueSettings,
  tax: 1100,
  pricesIncludeTax: true,
  receiptFooter: Option.some("Thank you!"),
};

const change = (actorId: UserId, settings: VenueSettings = withTax) =>
  new ChangeSettings({
    venueId,
    actorId,
    correlationId: CorrelationId.make("correlation-2"),
    settings,
  });

const refusedForSettings = {
  _tag: "CommandRefused",
  reason: "missing-permission",
  permission: "manage-settings",
};

describe("Change Venue settings", () => {
  it("writes the changed settings and VenueSettingsChanged.v1 together", async () => {
    const { venue } = setUp();
    await venue.createVenue(command);

    const outcome = await venue.changeSettings(change(ana));

    expect(outcome).toStrictEqual({
      _tag: "Settings",
      settings: encodeSettings(withTax),
    });
    expect(
      rows(venue.sqlite, "SELECT key, value FROM settings ORDER BY key")
    ).toStrictEqual(settingRows(withTax));

    const changed = rows(
      venue.sqlite,
      "SELECT * FROM events WHERE type = 'VenueSettingsChanged.v1'"
    );

    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      venue_id: "venue-1",
      actor_id: "user-ana",
      correlation_id: "correlation-2",
      sent_at: null,
    });
    expect(JSON.parse(String(changed[0]?.payload))).toStrictEqual({
      changed: {
        tax: 1100,
        pricesIncludeTax: true,
        receiptFooter: "Thank you!",
      },
      previous: { tax: 0, pricesIncludeTax: false, receiptFooter: null },
    });
  });

  it("leaves no D1 rows behind, because settings have none", async () => {
    const { venue } = setUp();
    await venue.createVenue(command);

    await venue.changeSettings(change(ana));

    expect(rows(venue.sqlite, "SELECT * FROM d1_behind")).toStrictEqual([]);
  });

  it("writes nothing when any part of the transaction fails", async () => {
    const { venue } = setUp();
    await venue.createVenue(command);
    venue.sqlite.exec(`
      CREATE TRIGGER refuse_events BEFORE INSERT ON events
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    await expect(venue.changeSettings(change(ana))).rejects.toThrow(
      "Failed to execute statement"
    );

    expect(
      rows(venue.sqlite, "SELECT key, value FROM settings ORDER BY key")
    ).toStrictEqual(settingRows(suggestedVenueSettings));
    expect(rows(venue.sqlite, "SELECT type FROM events")).toStrictEqual([
      { type: "VenueCreated.v2" },
    ]);
  });

  it("writes no Event when nothing changed", async () => {
    const { venue } = setUp();
    await venue.createVenue(command);

    const outcome = await venue.changeSettings(
      change(ana, suggestedVenueSettings)
    );

    expect(outcome).toMatchObject({ _tag: "Settings" });
    expect(rows(venue.sqlite, "SELECT type FROM events")).toStrictEqual([
      { type: "VenueCreated.v2" },
    ]);
  });

  it("lets an Admin change them", async () => {
    const { venue } = await withMember("Admin");

    const outcome = await venue.changeSettings(change(budi));

    expect(outcome).toMatchObject({ _tag: "Settings" });
    expect(
      rows(
        venue.sqlite,
        "SELECT actor_id FROM events WHERE type = 'VenueSettingsChanged.v1'"
      )
    ).toStrictEqual([{ actor_id: "user-budi" }]);
  });

  it("refuses a Cashier through can(), and writes nothing", async () => {
    const { venue } = await withMember("Cashier");

    const outcome = await venue.changeSettings(change(budi));

    expect(outcome).toStrictEqual(refusedForSettings);
    expect(
      rows(venue.sqlite, "SELECT key, value FROM settings ORDER BY key")
    ).toStrictEqual(settingRows(suggestedVenueSettings));
    expect(rows(venue.sqlite, "SELECT type FROM events")).toHaveLength(1);
  });

  it("refuses a User who isn't a Member of the Venue", async () => {
    const { venue } = setUp();
    await venue.createVenue(command);

    const outcome = await venue.changeSettings(change(budi));

    expect(outcome).toStrictEqual(refusedForSettings);
  });

  it("reads the actor's Permissions from its own Roles, not from D1", async () => {
    const { venue } = await withMember("Cashier");
    // The Venue gives its Cashier Role the Permission. D1 still has the old copy.
    venue.sqlite.exec(`
      UPDATE roles SET permissions = json_insert(permissions, '$[#]', 'manage-settings')
      WHERE name = 'Cashier'`);

    const outcome = await venue.changeSettings(change(budi));

    expect(outcome).toMatchObject({ _tag: "Settings" });
  });

  it("refuses a Member whose Role is gone", async () => {
    const { venue } = await withMember("Admin");
    venue.sqlite.exec("DELETE FROM roles WHERE name = 'Admin'");

    const outcome = await venue.changeSettings(change(budi));

    expect(outcome).toStrictEqual(refusedForSettings);
  });
});

const read = (actorId: UserId) => new ReadSettings({ venueId, actorId });

describe("Read Venue settings", () => {
  it("gives the Owner every setting", async () => {
    const { venue } = setUp();
    await venue.createVenue(command);

    await expect(venue.getSettings(read(ana))).resolves.toStrictEqual({
      _tag: "Settings",
      settings: encodeSettings(suggestedVenueSettings),
    });
  });

  it("gives an Admin every setting", async () => {
    const { venue } = await withMember("Admin");

    await expect(venue.getSettings(read(budi))).resolves.toMatchObject({
      _tag: "Settings",
    });
  });

  it("refuses a Cashier", async () => {
    const { venue } = await withMember("Cashier");

    await expect(venue.getSettings(read(budi))).resolves.toStrictEqual(
      refusedForSettings
    );
  });
});

describe("the migration to every Venue setting", () => {
  const migrations = path.join(import.meta.dirname, "../venue-migrations");
  const files = readdirSync(migrations).toSorted();

  const apply = (db: DatabaseSync, file: string) => {
    db.exec(readFileSync(path.join(migrations, file), "utf-8"));
  };

  it("gives a Venue created before it the suggested answer of every new setting", () => {
    const db = new DatabaseSync(":memory:");
    const [first = "", ...rest] = files;
    apply(db, first);
    db.exec(`
      INSERT INTO venue (id, name, owner_id, created_at)
        VALUES ('venue-1', 'Rack & Roll', 'user-ana', '2026-12-11T00:00:00Z');
      INSERT INTO settings (key, value) VALUES
        ('timeZone', '"Asia/Makassar"'), ('businessDayCutoff', '300');`);

    for (const file of rest) {
      apply(db, file);
    }

    expect(
      rows(db, "SELECT key, value FROM settings ORDER BY key")
    ).toStrictEqual(
      settingRows({
        ...suggestedVenueSettings,
        timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Makassar"),
        businessDayCutoff: Schema.decodeSync(
          VenueSettingsSchema.fields.businessDayCutoff
        )(300),
      })
    );
  });

  it("gives an object with no Venue yet no settings", () => {
    const db = new DatabaseSync(":memory:");

    for (const file of files) {
      apply(db, file);
    }

    expect(rows(db, "SELECT * FROM settings")).toStrictEqual([]);
  });
});
