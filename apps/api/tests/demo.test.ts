import { Board, Report } from "@qulo/api";
import {
  BusinessDay,
  daysBefore,
  demoHistory,
  demoHistoryDays,
  demoVenuesPerDay,
  Membership,
  VenueEvent,
} from "@qulo/domain";
import { DateTime, Effect, Layer, Redacted, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";

import type { App } from "./support/app.ts";
import { cookieFrom, makeApp } from "./support/app.ts";

const Created = Schema.Struct({ venueId: Schema.String });

const ErrorBody = Schema.Struct({ _tag: Schema.String });

const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeReport = Schema.decodeUnknownSync(Report);
const decodeMemberships = Schema.decodeUnknownSync(Schema.Array(Membership));
const decodeEvent = Schema.decodeUnknownSync(VenueEvent);
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const decodeVisitor = Schema.decodeUnknownSync(
  Schema.Struct({
    email: Schema.String,
    name: Schema.String,
    expires_at: Schema.String,
    session_ends: Schema.String,
  })
);

const decodeDemoRow = Schema.decodeUnknownSync(
  Schema.Struct({ demo: Schema.Number, expires_at: Schema.String })
);

const decodeReason = Schema.decodeUnknownSync(
  Schema.Struct({ reason: Schema.String })
);

const decodeMe = Schema.decodeUnknownSync(
  Schema.Struct({ demoEndsAt: Schema.NullOr(Schema.String) })
);

const decodeDemoEnd = Schema.decodeUnknownSync(
  Schema.Struct({ expires_at: Schema.String })
);

const decodeId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const today = BusinessDay.make("2026-12-12");

const decodeError = Schema.decodeUnknownSync(ErrorBody);

const tagOf = async (response: Response) => {
  const { _tag } = decodeError(await response.json());

  return _tag;
};

const tryDemo = async (
  app: App,
  body: { readonly turnstileToken?: string } = {},
  ip = "203.0.113.9"
) => await app.call("/api/demo", { body, ip });

/** Starts a demo and answers the new Venue's id and the visitor's cookie. */
const startDemo = async (app: App) => {
  const response = await tryDemo(app);

  expect(response.status).toBe(200);

  const { venueId } = Schema.decodeUnknownSync(Created)(await response.json());

  return { venueId, cookie: cookieFrom(response) };
};

const readBoard = async (app: App, venueId: string, cookie: string) => {
  const response = await app.call(`/api/venues/${venueId}/board`, { cookie });

  return decodeBoard(await response.json());
};

describe("Try the demo", () => {
  it("signs a visitor in as the Owner of a new Demo venue", async () => {
    const app = makeApp();
    const { venueId, cookie } = await startDemo(app);

    const me = await app.call("/api/auth/me", { cookie });

    const listed = await app.call("/api/venues", { cookie });
    const venues = decodeMemberships(await listed.json());

    expect({
      signedIn: /^qulo_auth=./u.test(cookie),
      me: me.status,
      venues: venues.map(({ venue, role }) => [venue.id, venue.name, role.id]),
    }).toStrictEqual({
      signedIn: true,
      me: 200,
      venues: [[venueId, "Qulo Demo Hall", "owner"]],
    });

    const visitor = decodeVisitor(
      app.sqlite
        .prepare(
          "SELECT u.email, u.name, u.expires_at, s.expires_at AS session_ends FROM users u JOIN auth_sessions s ON s.user_id = u.id"
        )
        .get()
    );

    // The auth session ends with the Demo venue, and using it never extends it.
    expect({
      demoEmail: /^demo-.+@demo\.invalid$/u.test(visitor.email),
      name: visitor.name,
      sessionEnds: visitor.session_ends,
    }).toStrictEqual({
      demoEmail: true,
      name: "Demo visitor",
      sessionEnds: visitor.expires_at,
    });

    const venue = decodeDemoRow(
      app.sqlite
        .prepare("SELECT demo, expires_at FROM venues WHERE id = ?")
        .get(venueId)
    );

    expect(venue).toStrictEqual({ demo: 1, expires_at: visitor.expires_at });
  });

  it("tells the web app when the demo ends", async () => {
    const app = makeApp();
    const { cookie } = await startDemo(app);
    const me = await app.call("/api/auth/me", { cookie });
    const { demoEndsAt } = decodeMe(await me.json());

    const visitor = decodeDemoEnd(
      app.sqlite.prepare("SELECT expires_at FROM users").get()
    );

    expect(demoEndsAt).toStrictEqual(visitor.expires_at);
  });

  it("opens on a Board that is already busy", async () => {
    const app = makeApp();
    const { venueId, cookie } = await startDemo(app);
    const board = await readBoard(app, venueId, cookie);

    const byName = new Map(
      board.tables.map((table) => [String(table.name), table])
    );

    const sessionOn = (name: string) =>
      byName
        .get(name)
        ?.session.pipe((session) =>
          session._tag === "Some" ? session.value : undefined
        );

    expect({
      playing: board.tables
        .filter((table) => table.status !== "free")
        .map((table) => String(table.name))
        .toSorted(),
      // The Package session on Table 3 is near its end.
      packageOnThree: sessionOn("3")?.package,
      // The Session on Table 2 moved to VIP 2 and has two Segments.
      segmentsOnVip: sessionOn("VIP 2")?.segments.length,
      awaitingPayment: board.awaitingPayment.map((entry) =>
        String(entry.tableName)
      ),
      reserved: byName.get("8")?.reservation._tag,
      packages: board.packages.map((entry) => String(entry.name)),
    }).toMatchObject({
      playing: ["1", "3", "5", "VIP 2"],
      packageOnThree: { _tag: "Some", value: { phase: "warning" } },
      segmentsOnVip: 2,
      awaitingPayment: ["6"],
      reserved: "Some",
      packages: ["2 hours"],
    });
  });

  // The Worker sends the VenueObject's encoded Board without decoding it, so
  // the Board's encoding must be its JSON.
  it("sends a busy Board as its JSON", async () => {
    const app = makeApp();
    const { venueId, cookie } = await startDemo(app);

    const response = await app.call(`/api/venues/${venueId}/board`, {
      cookie,
    });

    const body: unknown = await response.json();
    const board = decodeBoard(body);
    const json = Schema.encodeSync(Schema.toCodecJson(Board))(board);

    expect({
      body,
      encoded: Schema.encodeSync(Board)(board),
    }).toStrictEqual({ body: json, encoded: json });
  });

  it("can start a Session at once", async () => {
    const app = makeApp();
    const { venueId, cookie } = await startDemo(app);
    const board = await readBoard(app, venueId, cookie);
    const free = board.tables.find((table) => table.status === "free");

    const started = await app.call(`/api/venues/${venueId}/sessions`, {
      cookie,
      body: { tableId: free?.id, packageId: null },
    });

    expect(started.status).toBe(200);
  });

  it("writes the Venue's Events in order, with one correlation id", async () => {
    const app = makeApp();
    const { venueId } = await startDemo(app);

    const events = app
      .venueObject(venueId)
      .sqlite.prepare(
        "SELECT type, correlation_id, occurred_at, payload, id, venue_id, actor_id FROM events ORDER BY id"
      )
      .all()
      .map((row) =>
        decodeEvent({
          id: row.id,
          type: row.type,
          venueId: row.venue_id,
          actorId: row.actor_id,
          correlationId: row.correlation_id,
          occurredAt: row.occurred_at,
          payload: decodeJson(row.payload),
        })
      );

    const times = events.map((event) =>
      DateTime.toEpochMillis(event.occurredAt)
    );

    const types = events.map((event) => event.type);

    expect(types.slice(0, 2)).toStrictEqual([
      "VenueCreated.v2",
      "DemoVenueCreated.v1",
    ]);
    expect(new Set(events.map((event) => event.correlationId)).size).toBe(1);
    expect(times).toStrictEqual(times.toSorted((a, b) => a - b));
    expect(types).toStrictEqual(
      expect.arrayContaining([
        "SessionStarted.v1",
        "SessionMoved.v1",
        "SessionStopped.v1",
        "OrderAdded.v1",
        "TableReserved.v1",
        "PackageSaved.v1",
      ])
    );
  });

  it("has two weeks of history in the reports", async () => {
    const app = makeApp();
    const { venueId, cookie } = await startDemo(app);

    const todaysResponse = await app.call(`/api/venues/${venueId}/reports`, {
      cookie,
    });

    const todays = decodeReport(await todaysResponse.json());

    const day = todays.days[0]?.businessDay ?? today;

    const range = await app.call(
      `/api/venues/${venueId}/reports?from=${daysBefore(day, demoHistoryDays)}&to=${daysBefore(day, 1)}`,
      { cookie }
    );

    expect([todays.total.revenue.bills, range.status]).toStrictEqual([0, 200]);

    const report = decodeReport(await range.json());
    const { revenue } = report.total;

    expect({
      days: report.days.length,
      daysWithBills: report.days.filter((entry) => entry.revenue.bills > 0)
        .length,
      unnamedTables: report.tables.filter((table) => table.name._tag === "None")
        .length,
      itemsSold: report.items.length > 5,
      correctedBills: report.correctedBills.length,
      total: revenue.total,
    }).toStrictEqual({
      days: demoHistoryDays,
      daysWithBills: demoHistoryDays,
      unnamedTables: 0,
      itemsSold: true,
      correctedBills: 1,
      total: revenue.tableTime + revenue.foodAndDrinks,
    });
  });

  it("can't invite anyone", async () => {
    const app = makeApp();
    const { venueId, cookie } = await startDemo(app);

    const role = decodeId(
      app.sqlite.prepare("SELECT id FROM roles WHERE venue_id = ?").get(venueId)
    );

    const invited = await app.call(`/api/venues/${venueId}/invites`, {
      cookie,
      body: { email: "friend@example.com", roleId: role.id },
    });

    expect(invited.status).toBe(403);
    expect(decodeReason(await invited.json())).toStrictEqual({
      reason: "demo-venue",
    });
  });
});

describe("Limits on the demo", () => {
  it("refuses once the address asked too often", async () => {
    const app = makeApp({ perAddress: 1 });

    await startDemo(app);

    const again = await tryDemo(app);

    expect(again.status).toBe(429);
    await expect(tagOf(again)).resolves.toBe("TooManyDemoRequests");
  });

  it("refuses when Turnstile doesn't pass", async () => {
    const app = makeApp({
      turnstile: {
        siteKey: "0x-site-key",
        secretKey: Redacted.make("0x-secret-key"),
      },
      httpClient: Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ success: false })
            )
          )
        )
      ),
    });

    const refused = await tryDemo(app, { turnstileToken: "bad" });

    expect(refused.status).toBe(400);
    await expect(tagOf(refused)).resolves.toBe("HumanCheckFailed");
    expect(app.sqlite.prepare("SELECT id FROM users").all()).toStrictEqual([]);
  });

  it("refuses past the daily cap, until visitors expire", async () => {
    const app = makeApp();

    const insert = app.sqlite.prepare(
      "INSERT INTO users (id, email, created_at, expires_at) VALUES (?, ?, ?, ?)"
    );

    const later = new Date(Date.now() + 60_000).toISOString();

    for (let index = 0; index < demoVenuesPerDay; index += 1) {
      insert.run(
        `visitor-${index}`,
        `demo-${index}@demo.invalid`,
        new Date().toISOString(),
        later
      );
    }

    const refused = await tryDemo(app);

    expect(refused.status).toBe(503);
    await expect(tagOf(refused)).resolves.toBe("DemoUnavailable");

    app.sqlite
      .prepare("UPDATE users SET expires_at = ? WHERE id = 'visitor-0'")
      .run(new Date(Date.now() - 1000).toISOString());

    const allowed = await tryDemo(app);

    expect(allowed.status).toBe(200);
  });
});

describe(demoHistory, () => {
  const tables = [
    { id: "t1", name: "1", tableType: "Regular" },
    { id: "t2", name: "2", tableType: "Regular" },
    { id: "v1", name: "VIP 1", tableType: "VIP" },
  ];

  const items = [
    { id: "i1", name: "Es teh manis", price: 8000 },
    { id: "i2", name: "Nasi goreng", price: 25_000 },
  ];

  const history = demoHistory({
    today,
    tables,
    items,
    seed: "venue-1",
  });

  it("covers the 14 Business days before today, oldest first", () => {
    expect(history.revenue.map((day) => day.businessDay)).toStrictEqual(
      Array.from({ length: 14 }, (_, index) => daysBefore(today, 14 - index))
    );
  });

  it("adds each day up from its Sessions and food and drinks", () => {
    for (const day of history.revenue) {
      const sold = history.itemSales
        .filter((sale) => sale.businessDay === day.businessDay)
        .reduce((sum, sale) => sum + sale.amount, 0);

      expect(day.foodAndDrinks + day.discount).toBe(sold);
      expect(day.total).toBe(day.tableTime + day.foodAndDrinks);
      expect(day.bills).toBeGreaterThanOrEqual(
        history.tableUsage.filter(
          (usage) => usage.businessDay === day.businessDay
        ).length
      );
    }
  });

  it("is the same for the same seed", () => {
    expect(
      demoHistory({
        today,
        tables,
        items,
        seed: "venue-1",
      })
    ).toStrictEqual(history);
  });

  it("stays small enough for D1 and the cleanup sweep", () => {
    const rows =
      history.revenue.length +
      history.itemSales.length +
      history.tableUsage.length +
      history.corrections.length;

    expect(rows).toBeLessThan(400);
  });
});
