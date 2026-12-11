import type { DatabaseSync } from "node:sqlite";

import {
  CorrelationId,
  ownerRoleId,
  starterRoles,
  suggestedVenueSettings,
  UserId,
  VenueId,
  VenueName,
} from "@qulo/domain";
import { DateTime } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { CreateVenue } from "../src/venue/commands.ts";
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
    ).toStrictEqual([
      { key: "businessDayCutoff", value: "360" },
      { key: "timeZone", value: '"Asia/Jakarta"' },
    ]);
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

  it("writes VenueCreated.v1 with the full envelope, unsent", async () => {
    const { venue } = setUp();
    const before = DateTime.nowUnsafe();
    await venue.createVenue(command);

    const [event] = rows(venue.sqlite, "SELECT * FROM events");

    expect(event).toMatchObject({
      type: "VenueCreated.v1",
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
      settings: { timeZone: "Asia/Jakarta", businessDayCutoff: 360 },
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
    // One wake set before the transaction, one retry after the failure.
    expect(venue.alarms).toHaveLength(2);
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

    const [, first, second, third] = venue.alarms.map(DateTime.toEpochMillis);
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
