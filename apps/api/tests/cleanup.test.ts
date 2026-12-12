import { BillView, StartedSession, VenueTables } from "@qulo/api";
import {
  Membership,
  MenuCategory,
  MenuItem,
  suggestedVenueSettings,
  VenueSettings,
} from "@qulo/domain";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  keepListedFor,
  rowsPerTable,
  sweepDeletedVenues,
  venuesPerSweep,
} from "../src/cleanup/sweep.ts";
import type { MessageBody } from "../src/events/message.ts";
import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { delivery, makeWorkerConsumer } from "./support/consumer.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** When the night's Session starts. */
const sessionStarts = DateTime.makeUnsafe("2026-12-11T12:00:00Z");

/**
 * When the night's Session stops. The VenueObject clock stays here, so a
 * Venue deleted in a test is deleted at this time too.
 */
const deletedAt = DateTime.add(sessionStarts, { hours: 1 });

/** When a sweep runs, unless a test says otherwise: an hour after the delete. */
const sweptAt = DateTime.add(deletedAt, { hours: 1 });

/** Every D1 table that holds rows of a Venue, and its Venue column. */
const venueTables = [
  ["venues", "id"],
  ["memberships", "venue_id"],
  ["roles", "venue_id"],
  ["invites", "venue_id"],
  ["invite_emails", "venue_id"],
  ["receipts", "venue_id"],
  ["receipt_history", "venue_id"],
  ["report_daily_revenue", "venue_id"],
  ["report_item_sales", "venue_id"],
  ["report_corrections", "venue_id"],
  ["report_segments", "venue_id"],
  ["report_time_overrides", "venue_id"],
  ["report_paid_sessions", "venue_id"],
  ["report_table_usage", "venue_id"],
  ["report_tables", "venue_id"],
  ["failed_messages", "venue_id"],
  ["outboxes_behind", "venue_id"],
] as const;

/**
 * Two Venues on one D1, each through the HTTP API: Ana owns Rack & Roll and
 * Budi owns Cue Club. Each plays a Session on Table 1 from 19:00 to 20:00
 * in Jakarta, pays it, and invites someone. Every Event reaches the
 * Worker's Handlers, so D1 holds Receipts, Read models and invite emails of
 * both. Rack & Roll also has a dead letter and is listed in
 * `outboxes_behind`.
 */
const twoVenues = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });
  const consumer = makeWorkerConsumer(app.database, { mailer: mail.layer });

  /** Every message the alarms send now, handed to the consumer once. */
  const deliver = async (venueId: string) => {
    const venueObject = app.venueObject(venueId);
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

    const messages = venueObject.queue.sends
      .flat()
      .slice(before)
      .map((json): MessageBody => decodeBody(json));

    for (const body of messages) {
      // oxlint-disable-next-line no-await-in-loop -- one message at a time
      const received = await consumer.receive(delivery(body));

      expect(received.retries).toStrictEqual([]);
    }

    return messages;
  };

  const owner = async (email: string, name: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = Option.getOrThrow(
      Option.fromNullishOr(
        /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(
          mail.sent.at(-1)?.text ?? ""
        )?.groups?.token
      )
    );

    const cookie = cookieFrom(
      await app.call("/api/auth/magic-link/redeem", { body: { token } })
    );

    const created = await app.call("/api/venues", {
      cookie,
      body: {
        name,
        settings: suggested,
        tableTypes: [{ name: "Regular", tables: ["1"], hourlyRate: 30_000 }],
      },
    });

    const { venue } = Schema.decodeUnknownSync(Membership)(
      await created.json()
    );

    const venueObject = app.venueObject(venue.id);
    const base = `/api/venues/${venue.id}`;

    const call = async (path: string, body?: Schema.Json) => {
      const response = await app.call(
        path,
        body === undefined ? { cookie } : { cookie, body }
      );

      expect(response.status).toBe(200);

      const json: unknown = await response.json();

      return json;
    };

    const { tables } = Schema.decodeUnknownSync(VenueTables)(
      await call(`${base}/tables`)
    );

    venueObject.clock.set(sessionStarts);

    const session = Schema.decodeUnknownSync(StartedSession)(
      await call(`${base}/sessions`, {
        tableId: tables[0]?.id ?? "",
        packageId: null,
      })
    );

    const drinks = Schema.decodeUnknownSync(MenuCategory)(
      await call(`${base}/menu-categories`, { name: "Drinks" })
    );

    const tea = Schema.decodeUnknownSync(MenuItem)(
      await call(`${base}/menu-items`, {
        name: "Iced tea",
        menuCategoryId: drinks.id,
        price: 8000,
      })
    );

    await call(`${base}/sessions/${session.sessionId}/orders`, {
      menuItemId: tea.id,
      quantity: 1,
      note: null,
    });

    venueObject.clock.set(deletedAt);

    await call(`${base}/sessions/${session.sessionId}/stop`, {});

    const bill = Schema.decodeUnknownSync(BillView)(
      await call(`${base}/sessions/${session.sessionId}/bill`)
    );

    await call(`${base}/bills/${bill.billId}/pay`, {
      total: 38_000,
      payments: [{ method: "Cash", amount: 38_000 }],
      tip: 0,
      shortfall: null,
    });

    await call(`${base}/bills/${bill.billId}/corrections`, {
      corrections: 0,
      reason: "Spilled tea",
      correction: { kind: "refund", method: "Cash", amount: 2000 },
    });

    const cashier = String(
      venueObject.sqlite
        .prepare("SELECT id FROM roles WHERE name = 'Cashier'")
        .get()?.id
    );

    await call(`${base}/invites`, {
      email: `cashier-of-${venue.id}@example.com`,
      roleId: cashier,
    });

    const messages = await deliver(venue.id);

    return { venueId: venue.id, venueObject, base, cookie, messages };
  };

  const ana = await owner("ana@example.com", "Rack & Roll");
  const budi = await owner("budi@example.com", "Cue Club");

  // A message of Rack & Roll that failed every try, and an old outbox.
  const [first] = ana.messages;

  if (first !== undefined) {
    await consumer.receiveDead(delivery(first));
  }

  app.sqlite
    .prepare("INSERT INTO outboxes_behind (venue_id, since) VALUES (?, ?)")
    .run(ana.venueId, "2026-12-11T12:00:00.000Z");

  /** How many rows each table holds for the Venue. */
  const rowsOf = (venueId: string) =>
    Object.fromEntries(
      venueTables.map(([table, column]) => [
        table,
        Number(
          app.sqlite
            .prepare(
              `SELECT COUNT(*) AS count FROM ${table} WHERE ${column} = ?`
            )
            .get(venueId)?.count
        ),
      ])
    );

  const listed = () =>
    app.sqlite
      .prepare("SELECT venue_id FROM venue_cleanups ORDER BY venue_id")
      .all()
      .map((row) => String(row.venue_id));

  /**
   * One cron run of the sweep at `at`. The sweep reads its own clock, so a
   * test sets it, and the result never depends on the real time.
   */
  const sweep = async (at: DateTime.Utc = sweptAt) => {
    await Effect.runPromise(
      TestClock.setTime(DateTime.toEpochMillis(at)).pipe(
        Effect.andThen(sweepDeletedVenues()),
        Effect.provide(Layer.merge(app.database.layer, TestClock.layer()))
      )
    );
  };

  const deleteVenue = async (venue: typeof ana, name: string) => {
    const response = await app.call(venue.base, {
      cookie: venue.cookie,
      method: "DELETE",
      body: { name },
    });

    expect(response.status).toBe(204);
  };

  return {
    app,
    consumer,
    ana,
    budi,
    deliver,
    rowsOf,
    listed,
    sweep,
    deleteVenue,
  };
};

/** No row of the Venue in any table. */
const none = Object.fromEntries(venueTables.map(([table]) => [table, 0]));

describe("Deleting a Venue's D1 rows", () => {
  it("has rows of each kind to erase", async () => {
    const world = await twoVenues();

    // Every table the cleanup erases has a row of Rack & Roll, except an
    // Override of times, which the night had none of.
    expect(world.rowsOf(world.ana.venueId)).toStrictEqual({
      ...Object.fromEntries(venueTables.map(([table]) => [table, 1])),
      roles: 2,
      report_time_overrides: 0,
    });
  });

  it("erases the Venue, its Members, Roles and Invites through the cleanup Handler", async () => {
    const world = await twoVenues();
    const before = world.rowsOf(world.ana.venueId);

    await world.deleteVenue(world.ana, "Rack & Roll");

    // Until the Event arrives, D1 only marks the Venue deleted.
    expect(world.rowsOf(world.ana.venueId)).toStrictEqual(before);

    await world.deliver(world.ana.venueId);

    expect(world.rowsOf(world.ana.venueId)).toMatchObject({
      venues: 0,
      memberships: 0,
      roles: 0,
      invites: 0,
    });
    expect(world.listed()).toStrictEqual([world.ana.venueId]);
  });

  it("erases every other row from the sweep, and leaves the other Venue alone", async () => {
    const world = await twoVenues();
    const cueClub = world.rowsOf(world.budi.venueId);

    await world.deleteVenue(world.ana, "Rack & Roll");
    await world.deliver(world.ana.venueId);
    await world.sweep();

    expect(world.rowsOf(world.ana.venueId)).toStrictEqual(none);
    expect(world.rowsOf(world.budi.venueId)).toStrictEqual(cueClub);
    // Empty, but listed for a day in case a late Event writes a row.
    expect(world.listed()).toStrictEqual([world.ana.venueId]);
  });

  it("gives the same rows when VenueDeleted.v1 comes twice, even past handled_events", async () => {
    const world = await twoVenues();

    await world.deleteVenue(world.ana, "Rack & Roll");

    const [deleted] = await world.deliver(world.ana.venueId);

    const once = {
      ana: world.rowsOf(world.ana.venueId),
      listed: world.listed(),
    };

    if (deleted === undefined) {
      throw new Error("The alarm sent no message");
    }

    // A second delivery skips it, and one whose handled_events row is gone
    // runs the cleanup Handler again.
    await world.consumer.receive(delivery(deleted, 2));
    world.app.sqlite
      .prepare("DELETE FROM handled_events WHERE handler = 'cleanup'")
      .run();
    const again = await world.consumer.receive(delivery(deleted, 3));

    expect(again.retries).toStrictEqual([]);
    expect({
      ana: world.rowsOf(world.ana.venueId),
      listed: world.listed(),
    }).toStrictEqual(once);
  });

  it(`erases a long history ${rowsPerTable} rows a table at a time`, async () => {
    const world = await twoVenues();

    await world.deleteVenue(world.ana, "Rack & Roll");
    await world.deliver(world.ana.venueId);

    // 45 more Receipts and history entries, as a long history leaves:
    // 46 of each with the night's.
    const receipt = world.app.sqlite.prepare(
      "INSERT INTO receipts (token, venue_id, bill_id, paid_at, snapshot) VALUES (?, ?, ?, '2026-12-11T13:00:00.000Z', '{}')"
    );

    const entry = world.app.sqlite.prepare(
      "INSERT INTO receipt_history (venue_id, bill_id, event_id, entry) VALUES (?, ?, ?, '{}')"
    );

    for (let index = 0; index < 45; index += 1) {
      receipt.run(`token-${index}`, world.ana.venueId, `bill-${index}`);
      entry.run(world.ana.venueId, `bill-${index}`, `event-${index}`);
    }

    const left = () => {
      const rows = world.rowsOf(world.ana.venueId);

      return [rows.receipts, rows.receipt_history];
    };

    await world.sweep();

    expect(left()).toStrictEqual([46 - rowsPerTable, 46 - rowsPerTable]);

    await world.sweep();
    await world.sweep();

    expect(left()).toStrictEqual([0, 0]);
  });

  it("keeps the Venue listed for a day, so a late Event's rows go too, then lets it go", async () => {
    const world = await twoVenues();
    const late = world.ana.messages;

    await world.deleteVenue(world.ana, "Rack & Roll");
    await world.deliver(world.ana.venueId);
    await world.sweep();

    // A message that failed before the delete arrives after it, past
    // handled_events, and the Handlers write their rows again.
    world.app.sqlite
      .prepare("DELETE FROM handled_events WHERE handler != 'cleanup'")
      .run();

    for (const body of late) {
      // oxlint-disable-next-line no-await-in-loop -- one message at a time
      await world.consumer.receive(delivery(body, 2));
    }

    expect(world.rowsOf(world.ana.venueId).receipts).toBe(1);

    await world.sweep();

    expect(world.rowsOf(world.ana.venueId)).toStrictEqual(none);
    expect(world.listed()).toStrictEqual([world.ana.venueId]);

    // A day later, a sweep that finds nothing takes it off the list.
    await world.sweep(
      DateTime.add(DateTime.addDuration(deletedAt, keepListedFor), {
        minutes: 1,
      })
    );

    expect(world.listed()).toStrictEqual([]);
  });

  it(`sweeps ${venuesPerSweep} Venues a run, the least recently swept first`, async () => {
    const world = await twoVenues();

    // Three Venues deleted long ago, oldest first. A has 25 Receipts left,
    // B none and C one.
    const list = world.app.sqlite.prepare(
      "INSERT INTO venue_cleanups (venue_id, deleted_at) VALUES (?, ?)"
    );

    const receipt = world.app.sqlite.prepare(
      "INSERT INTO receipts (token, venue_id, bill_id, paid_at, snapshot) VALUES (?, ?, ?, '2026-12-01T00:00:00.000Z', '{}')"
    );

    list.run("venue-a", "2026-12-01T00:00:00.000Z");
    list.run("venue-b", "2026-12-02T00:00:00.000Z");
    list.run("venue-c", "2026-12-03T00:00:00.000Z");

    for (let index = 0; index < 25; index += 1) {
      receipt.run(`token-a-${index}`, "venue-a", `bill-${index}`);
    }

    receipt.run("token-c", "venue-c", "bill-c");

    // A and B: B is empty, so it leaves the list. A keeps 5.
    await world.sweep();

    expect({
      listed: world.listed(),
      a: world.rowsOf("venue-a").receipts,
      c: world.rowsOf("venue-c").receipts,
    }).toStrictEqual({ listed: ["venue-a", "venue-c"], a: 5, c: 1 });

    // C, never swept, then A.
    await world.sweep();

    expect(world.listed()).toStrictEqual([]);
  });

  it("reads one row and writes nothing when no Venue is listed", async () => {
    const world = await twoVenues();
    const before = world.rowsOf(world.ana.venueId);

    await world.sweep();

    expect(world.rowsOf(world.ana.venueId)).toStrictEqual(before);
    expect(world.listed()).toStrictEqual([]);
  });
});
