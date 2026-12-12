import { D1Client } from "@effect/sql-d1";
import {
  BillOrders,
  BillView,
  MovedSession,
  StartedCounterSale,
  StartedSession,
  VenueTables,
} from "@qulo/api";
import {
  BusinessDay,
  EventId,
  MenuCategory,
  MenuItem,
  MenuItemId,
  MenuItemName,
  Membership,
  noRevenue,
  OrderId,
  SegmentId,
  suggestedVenueSettings,
  VenueEvent,
  VenueSettings,
} from "@qulo/domain";
import type {
  BillPaid,
  OverriddenTime,
  SessionTimesOverridden,
  VenueId,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { maxStatementsPerEvent } from "../src/events/handlers.ts";
import type { MessageBody } from "../src/events/message.ts";
import { maxEventsPerMessage } from "../src/events/message.ts";
import * as Mailer from "../src/mail/mailer.ts";
import * as Reports from "../src/reports/handler.ts";
import { readReport } from "../src/reports/read.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { delivery, makeConsumer } from "./support/consumer.ts";
import { makeDatabase } from "./support/sqlite-d1.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBill = Schema.decodeUnknownSync(BillView);
const decodeOrders = Schema.decodeUnknownSync(BillOrders);
const decodeMoved = Schema.decodeUnknownSync(MovedSession);
const decodeSale = Schema.decodeUnknownSync(StartedCounterSale);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const decodeEvent = Schema.decodeUnknownSync(VenueEvent);
const encodeEvent = Schema.encodeSync(VenueEvent);

/** A message's Events, each as the JSON it went out as. */
const decodeSent = Schema.decodeUnknownSync(
  Schema.Struct({ venueId: Schema.String, events: Schema.Array(Schema.Json) })
);

/** An Event's id and type, from its JSON. */
const headOf = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, type: Schema.String })
);

/** A request body as a tablet sends it. */
type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

const friday = BusinessDay.make("2026-12-11");
const saturday = BusinessDay.make("2026-12-12");

/**
 * A night at Rack & Roll, in Asia/Jakarta (UTC+7) with the 06:00 cutoff,
 * through the HTTP API as the tablets drive it. Regular Tables 1 to 4 cost
 * Rp30,000 an hour, rounded up to 15 minutes. Iced tea costs Rp8,000 and
 * Fries Rp15,000. Nothing is sent to the queue until the end, so every
 * Event waits in the log, as M2's and M3's did before the Handler existed.
 *
 * Friday's Business day, 2026-12-11:
 *
 * - A plays from 16:00 on Table 1, moves to Table 2 at 16:30 (fixed to
 *   16:20), and stops at 17:00, with two Iced teas: Rp30,000 of table time
 *   and Rp16,000, paid with Rp50,000 in cash and Rp4,000 kept as a Tip.
 * - B plays from 16:00 on Table 3 to 17:00, fixed to 16:15 to 16:55: 40
 *   minutes billed as 45, Rp22,500. Fries, and an Iced tea voided. 10% off
 *   takes Rp2,250 off table time and Rp1,500 off food and drinks: Rp33,750,
 *   of which Budi pays Rp20,000 by QRIS and owes Rp13,750.
 * - A Counter sale of two Iced teas, Rp16,000: Rp10,000 in cash and
 *   Rp6,000 written off.
 * - C plays on Table 4 and stops, but nobody pays it.
 * - E starts on Table 1 at 05:00 on Saturday, still Friday's Business day.
 *
 * Saturday's, 2026-12-12:
 *
 * - E stops at 06:30, after the cutoff: 90 minutes, Rp45,000, with a 10%
 *   service charge, 11% tax and the total rounded to Rp1,000: Rp55,000.
 * - At 10:00 Budi pays Rp5,000 by QRIS, and the rest, Rp8,750, is written
 *   off.
 * - A gets a refund of Rp4,000 in cash, which counts toward Saturday, the
 *   day of the Correction. Then the Venue counts Corrections toward the
 *   day the Bill closed: A's price fix of -Rp1,000, the Counter sale's
 *   extra Payment of Rp2,000 and B's QRIS Payment moved to cash count
 *   toward Friday.
 */
const night = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  await app.call("/api/auth/magic-link", {
    body: { email: "ana@example.com" },
  });

  const token = Option.fromNullishOr(
    /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(mail.sent.at(-1)?.text ?? "")
      ?.groups?.token
  ).pipe(Option.getOrThrow);

  const ana = cookieFrom(
    await app.call("/api/auth/magic-link/redeem", { body: { token } })
  );

  const created = await app.call("/api/venues", {
    cookie: ana,
    body: {
      name: "Rack & Roll",
      settings: suggested,
      tableTypes: [
        { name: "Regular", tables: ["1", "2", "3", "4"], hourlyRate: 30_000 },
      ],
    },
  });

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  /** What Ana's call answers, as JSON: a POST when it has a body. */
  const call = async (path: string, body?: Json) => {
    const response = await app.call(
      path,
      body === undefined ? { cookie: ana } : { cookie: ana, body }
    );

    expect(response.status).toBe(200);

    const json: unknown = await response.json();

    return json;
  };

  const changeSettings = async (changes: Partial<typeof suggested>) => {
    const response = await app.call(`${base}/settings`, {
      cookie: ana,
      body: { ...suggested, ...changes },
      method: "PUT",
    });

    expect(response.status).toBe(200);
  };

  venueObject.clock.set("2026-12-11T09:00:00Z");

  const drinks = Schema.decodeUnknownSync(MenuCategory)(
    await call(`${base}/menu-categories`, { name: "Drinks" })
  );

  const menuItem = async (name: string, price: number) =>
    Schema.decodeUnknownSync(MenuItem)(
      await call(`${base}/menu-items`, {
        name,
        menuCategoryId: drinks.id,
        price,
      })
    );

  const tea = await menuItem("Iced tea", 8000);
  const fries = await menuItem("Fries", 15_000);

  const { tables } = decodeTables(await call(`${base}/tables`));

  const tableId = (name: string) =>
    tables.find((table) => table.name === name)?.id ?? "";

  const start = async (table: string) =>
    decodeStarted(
      await call(`${base}/sessions`, {
        tableId: tableId(table),
        packageId: null,
      })
    );

  const order = async (path: string, menuItemId: string, quantity: number) =>
    decodeOrders(
      await call(`${path}/orders`, { menuItemId, quantity, note: null })
    );

  const pay = async (billId: string, body: Json) =>
    decodeBill(await call(`${base}/bills/${billId}/pay`, body));

  const correct = async (
    billId: string,
    corrections: number,
    correction: Json
  ) => {
    await call(`${base}/bills/${billId}/corrections`, {
      corrections,
      reason: "Fixing the night",
      correction,
    });
  };

  // Friday, 16:00.
  const a = await start("1");
  const b = await start("3");
  const c = await start("4");

  await order(`${base}/sessions/${a.sessionId}`, tea.id, 2);
  await order(`${base}/sessions/${b.sessionId}`, fries.id, 1);

  const voided = await order(`${base}/sessions/${b.sessionId}`, tea.id, 1);
  const voidedTea = voided.orders.at(-1)?.orderId ?? "";

  await call(`${base}/orders/${voidedTea}/void`, { reason: "Wrong table" });

  // 16:30: A moves to Table 2.
  venueObject.clock.set("2026-12-11T09:30:00Z");

  const moved = decodeMoved(
    await call(`${base}/sessions/${a.sessionId}/move`, {
      tableId: tableId("2"),
    })
  );

  // 17:00: everyone stops.
  venueObject.clock.set("2026-12-11T10:00:00Z");

  const stop = async (sessionId: string) => {
    const stopped = await app.call(`${base}/sessions/${sessionId}/stop`, {
      cookie: ana,
      method: "POST",
    });

    expect(stopped.status).toBe(200);
  };

  await stop(a.sessionId);
  await stop(b.sessionId);
  await stop(c.sessionId);

  await call(`${base}/sessions/${a.sessionId}/times`, {
    changes: [
      { segmentId: moved.segmentId, edge: "start", at: "2026-12-11T09:20:00Z" },
    ],
    reason: "They moved earlier",
  });

  await call(`${base}/sessions/${b.sessionId}/times`, {
    changes: [
      { segmentId: b.segmentId, edge: "start", at: "2026-12-11T09:15:00Z" },
      { segmentId: b.segmentId, edge: "end", at: "2026-12-11T09:55:00Z" },
    ],
    reason: "Started late, left early",
  });

  const billOf = async (sessionId: string) =>
    decodeBill(await call(`${base}/sessions/${sessionId}/bill`));

  const billA = await billOf(a.sessionId);

  const unpaidB = await billOf(b.sessionId);

  await call(`${base}/bills/${unpaidB.billId}/discount`, {
    discount: { percent: 1000 },
    reason: "Regulars",
  });

  const billB = await billOf(b.sessionId);

  expect([billA.total, billB.total]).toStrictEqual([46_000, 33_750]);

  await pay(billA.billId, {
    total: 46_000,
    payments: [{ method: "Cash", amount: 50_000 }],
    tip: 4000,
    shortfall: null,
  });

  const paidB = await pay(billB.billId, {
    total: 33_750,
    payments: [{ method: "QRIS", amount: 20_000 }],
    tip: 0,
    shortfall: { kind: "balance-owed", customerName: "Budi", note: null },
  });

  const sale = decodeSale(
    await call(`${base}/counter-sales`, { label: "Bar" })
  );

  await order(`${base}/counter-sales/${sale.billId}`, tea.id, 2);

  await pay(sale.billId, {
    total: 16_000,
    payments: [{ method: "Cash", amount: 10_000 }],
    tip: 0,
    shortfall: { kind: "write-off", reason: "Short on cash" },
  });

  // Saturday 05:00, still Friday's Business day: E starts on Table 1.
  venueObject.clock.set("2026-12-11T22:00:00Z");
  const e = await start("1");

  venueObject.clock.set("2026-12-11T23:29:00Z");
  await changeSettings({ serviceCharge: 1000, tax: 1100, totalRounding: 1000 });

  // 06:30, Saturday's Business day: E stops and pays.
  venueObject.clock.set("2026-12-11T23:30:00Z");
  await stop(e.sessionId);

  const billE = await billOf(e.sessionId);

  expect(billE.total).toBe(55_000);

  await pay(billE.billId, {
    total: 55_000,
    payments: [{ method: "Cash", amount: 55_000 }],
    tip: 0,
    shortfall: null,
  });

  // Saturday 10:00.
  venueObject.clock.set("2026-12-12T03:00:00Z");

  const owed = Option.getOrThrow(
    Option.flatMap(paidB.paid, (paid) =>
      Option.map(paid.balanceOwed, (balance) => balance.balanceOwedId)
    )
  );

  await call(`${base}/balances-owed/${owed}/collect`, {
    left: 13_750,
    method: "QRIS",
    amount: 5000,
  });

  await call(`${base}/balances-owed/${owed}/write-off`, {
    left: 8750,
    reason: "Moved away",
  });

  await correct(billA.billId, 0, {
    kind: "refund",
    method: "Cash",
    amount: 4000,
  });

  await changeSettings({ correctionsCountToward: "bill-day" });

  await correct(billA.billId, 1, { kind: "price-fix", amount: -1000 });

  await correct(sale.billId, 0, {
    kind: "extra-payment",
    method: "Cash",
    amount: 2000,
  });

  const qrisPayment = Option.getOrThrow(
    Option.flatMap(paidB.paid, (paid) =>
      Option.fromUndefinedOr(paid.payments[0]?.paymentId)
    )
  );

  await correct(billB.billId, 0, {
    kind: "payment-method",
    paymentId: qrisPayment,
    method: "Cash",
  });

  // The alarm sends the whole log, 200 Events an alarm.
  const unsent = () =>
    Number(
      venueObject.sqlite
        .prepare("SELECT COUNT(*) AS unsent FROM events WHERE sent_at IS NULL")
        .get()?.unsent
    );

  while (unsent() > 0) {
    // oxlint-disable-next-line no-await-in-loop -- one alarm after another
    await venueObject.alarm();
  }

  const messages: MessageBody[] = venueObject.queue.sends
    .flat()
    .map((json) => decodeBody(json));

  return {
    venueId: venue.id,
    messages,
    ids: {
      tables: Object.fromEntries(tables.map((table) => [table.name, table.id])),
      tea: tea.id,
      fries: fries.id,
      a: { sessionId: a.sessionId, billId: billA.billId },
      b: { sessionId: b.sessionId, billId: billB.billId },
      sale: sale.billId,
      e: { sessionId: e.sessionId, billId: billE.billId },
    },
  };
};

type Night = Awaited<ReturnType<typeof night>>;

/** A D1 with the read models, and the queue consumer with the reports Handler. */
const readModels = () => {
  const d1 = makeDatabase();
  const consumer = makeConsumer(d1, (client) => [Reports.make(client)]);

  const receive = async (body: MessageBody) => {
    const received = await consumer.receive(delivery(body));

    expect(received.retries).toStrictEqual([]);
  };

  /** Each message in turn, as one consumer gets them. */
  const receiveAll = async (bodies: readonly MessageBody[]) => {
    for (const body of bodies) {
      // oxlint-disable-next-line no-await-in-loop -- one message at a time
      await receive(body);
    }
  };

  const report = async (venueId: VenueId, from: BusinessDay, to = from) =>
    await Effect.runPromise(
      readReport(venueId, { from, to }).pipe(Effect.provide(d1.layer))
    );

  /** Every read model row, sorted, to compare two runs. */
  const rows = () =>
    Object.fromEntries(
      [
        "report_daily_revenue",
        "report_item_sales",
        "report_corrections",
        "report_segments",
        "report_time_overrides",
        "report_paid_sessions",
        "report_table_usage",
        "report_tables",
      ].map((table) => [
        table,
        d1.sqlite
          .prepare(`SELECT * FROM ${table}`)
          .all()
          .map((row) => JSON.stringify(row))
          .toSorted(),
      ])
    );

  return { d1, receive, receiveAll, report, rows };
};

/** Every Event of the night, each alone in a message, in log order. */
const eachEventOf = (world: Night) =>
  world.messages.flatMap((body) => {
    const sent = decodeSent(body);

    return sent.events.map((event) => ({
      ...headOf(event),
      body: { venueId: sent.venueId, events: [event] } satisfies MessageBody,
    }));
  });

/** The same items in a fixed scrambled order, from a small seeded generator. */
const scrambled = <A>(items: readonly A[], seed: number): A[] => {
  let state = seed;

  // Park and Miller's generator: every step stays a safe integer.
  const next = () => {
    state = (state * 48_271) % 2_147_483_647;

    return state;
  };

  return items
    .map((item) => ({ item, key: next() }))
    .toSorted((left, right) => left.key - right.key)
    .map(({ item }) => item);
};

/** A time an Override changed, on a Segment of its own. */
const changeOf = (index: number): OverriddenTime => ({
  segmentId: SegmentId.make(`segment-${index}`),
  edge: "start",
  previous: DateTime.makeUnsafe("2026-12-11T09:00:00Z"),
  at: DateTime.makeUnsafe("2026-12-11T09:05:00Z"),
});

describe("The reports Handler", () => {
  it("builds Friday's revenue from the Events already in the log", async () => {
    const world = await night();
    const models = readModels();

    await models.receiveAll(world.messages);

    const report = await models.report(world.venueId, friday);

    expect(report.revenue).toStrictEqual({
      ...noRevenue,
      bills: 3,
      tableTime: 30_000 + 20_250,
      foodAndDrinks: 16_000 + 13_500 + 16_000,
      discount: 3750,
      total: 46_000 + 33_750 + 16_000,
      tips: 4000,
      owedAtClose: 13_750,
      writtenOffAtClose: 6000,
    });
  });

  it("counts a Bill on the Business day it closed, with collections and Write-offs on theirs", async () => {
    const world = await night();
    const models = readModels();

    await models.receiveAll(world.messages);

    const report = await models.report(world.venueId, saturday);

    expect(report.revenue).toStrictEqual({
      ...noRevenue,
      bills: 1,
      tableTime: 45_000,
      serviceCharge: 4500,
      tax: 5445,
      rounding: 55,
      total: 55_000,
      collected: 5000,
      writtenOffLater: 8750,
    });
  });

  it("counts each Correction toward the Business day its Event carries, and marks the corrected Bills", async () => {
    const world = await night();
    const models = readModels();

    await models.receiveAll(world.messages);

    const { a, b, sale } = world.ids;

    const fridayReport = await models.report(world.venueId, friday);
    const saturdayReport = await models.report(world.venueId, saturday);

    // Counted toward the day of the Correction, as the setting said then.
    expect(saturdayReport.corrections).toStrictEqual({
      totals: {
        corrections: 1,
        refunds: 4000,
        extraPayments: 0,
        methodChanges: 0,
        priceFixes: 0,
      },
      bills: [
        {
          billId: a.billId,
          billBusinessDay: friday,
          corrections: 1,
          total: 46_000,
        },
      ],
    });

    // Counted toward the day each Bill closed, as the setting said then.
    expect(fridayReport.corrections).toStrictEqual({
      totals: {
        corrections: 3,
        refunds: 0,
        extraPayments: 2000,
        methodChanges: 20_000,
        priceFixes: -1000,
      },
      bills: [
        {
          billId: a.billId,
          billBusinessDay: friday,
          corrections: 1,
          total: 45_000,
        },
        {
          billId: sale,
          billBusinessDay: friday,
          corrections: 1,
          total: 16_000,
        },
        {
          billId: b.billId,
          billBusinessDay: friday,
          corrections: 1,
          total: 33_750,
        },
      ],
    });
  });

  it("works out table usage per Table from paid Sessions, with their effective times", async () => {
    const world = await night();
    const models = readModels();

    await models.receiveAll(world.messages);

    const { tables } = world.ids;

    const usage = (tableName: string, minutes: number, sessions: number) => ({
      tableId: tables[tableName],
      name: Option.some(tableName),
      minutes,
      sessions,
    });

    // A played 20 minutes on Table 1 and 40 on Table 2, after the fix of
    // its move. B played 40 on Table 3. C isn't paid, so Table 4 is idle.
    const usageOf = async (from: BusinessDay, to = from) => {
      const report = await models.report(world.venueId, from, to);

      return { tables: report.tables, sessions: report.sessions };
    };

    await expect(usageOf(friday)).resolves.toStrictEqual({
      tables: [usage("2", 40, 1), usage("3", 40, 1), usage("1", 20, 1)],
      sessions: 2,
    });

    // E started on Friday's Business day and was paid on Saturday's.
    await expect(usageOf(saturday)).resolves.toStrictEqual({
      tables: [usage("1", 90, 1)],
      sessions: 1,
    });

    await expect(usageOf(friday, saturday)).resolves.toStrictEqual({
      tables: [usage("1", 110, 2), usage("2", 40, 1), usage("3", 40, 1)],
      sessions: 3,
    });
  });

  it("sums item sales per Menu item, leaving voided Orders out", async () => {
    const world = await night();
    const models = readModels();

    await models.receiveAll(world.messages);

    const fridayReport = await models.report(world.venueId, friday);
    const saturdayReport = await models.report(world.venueId, saturday);

    // Two Iced teas on A and two on the Counter sale. B's was voided.
    expect(fridayReport.items).toStrictEqual([
      {
        menuItemId: world.ids.tea,
        name: "Iced tea",
        quantity: 4,
        amount: 32_000,
      },
      {
        menuItemId: world.ids.fries,
        name: "Fries",
        quantity: 1,
        amount: 15_000,
      },
    ]);
    expect(saturdayReport.items).toStrictEqual([]);
  });

  it("builds the same read models from every Event twice, out of order across Bills", async () => {
    const world = await night();
    const inOrder = readModels();

    await inOrder.receiveAll(world.messages);

    const events = eachEventOf(world);
    const repeated = readModels();

    await repeated.receiveAll(
      [...scrambled(events, 7), ...scrambled(events, 1234)].map(
        (event) => event.body
      )
    );

    expect(repeated.rows()).toStrictEqual(inOrder.rows());

    // A repeat was skipped by `handled_events`, not added again.
    const both = await repeated.report(world.venueId, friday, saturday);

    expect(both.revenue.bills).toBe(4);
  });

  it("builds the same read models from BillPaid.v1, which Bills paid before Receipts wrote", async () => {
    const world = await night();
    const current = readModels();

    await current.receiveAll(world.messages);

    // Each `BillPaid.v2` as the version before it: no Receipt, same fields.
    const older = world.messages.map((body) => {
      const sent = decodeSent(body);

      return {
        venueId: sent.venueId,
        events: sent.events.map((json) => {
          const event = decodeEvent(json);

          if (event.type !== "BillPaid.v2") {
            return json;
          }

          const { receipt: _receipt, ...payload } = event.payload;

          return encodeEvent({ ...event, type: "BillPaid.v1", payload });
        }),
      } satisfies MessageBody;
    });

    expect(JSON.stringify(older)).toContain('"BillPaid.v1"');

    const before = readModels();

    await before.receiveAll(older);

    expect(before.rows()).toStrictEqual(current.rows());
  });

  it("waits for every part of a Session before it counts its table usage", async () => {
    const world = await night();
    const models = readModels();
    const events = eachEventOf(world);

    const movedA = events.find(
      (event) =>
        event.type === "SessionMoved.v1" &&
        JSON.stringify(event.body).includes(world.ids.a.sessionId)
    );

    if (movedA === undefined) {
      throw new Error("A never moved");
    }

    await models.receiveAll(
      events.filter((found) => found !== movedA).map((event) => event.body)
    );

    const without = await models.report(world.venueId, friday);

    expect(without.tables.map((table) => table.minutes)).toStrictEqual([40]);

    await models.receive(movedA.body);

    const complete = await models.report(world.venueId, friday);

    expect(complete.tables.map((table) => table.minutes)).toStrictEqual([
      40, 40, 20,
    ]);
  });

  it("wants only the Events it builds from", async () => {
    const world = await night();
    const models = readModels();

    await models.receiveAll(world.messages);

    const wanted = new Set(
      models.d1.sqlite
        .prepare(
          "SELECT event_id FROM handled_events WHERE handler = 'reports'"
        )
        .all()
        .map((row) => String(row.event_id))
    );

    const types = new Set(
      eachEventOf(world)
        .filter((event) => wanted.has(event.id))
        .map((event) => event.type)
    );

    expect([...types].toSorted()).toStrictEqual([
      "BalanceOwedCollected.v1",
      "BalanceOwedWrittenOff.v1",
      "BillCorrected.v1",
      "BillPaid.v2",
      "SessionMoved.v1",
      "SessionStarted.v1",
      "SessionStopped.v1",
      "SessionTimesOverridden.v1",
      "TableSaved.v1",
    ]);
  });

  it("names a Table by its newest name, whatever order the Events came in", async () => {
    const world = await night();
    const models = readModels();

    const saved = eachEventOf(world).find(
      (event) =>
        event.type === "TableSaved.v1" &&
        JSON.stringify(event.body).includes('"name":"1"')
    );

    if (saved === undefined) {
      throw new Error("Table 1 was never saved");
    }

    // A rename of Table 1 after setup, by an Event with a later id, comes
    // before the setup Event.
    const renamed = decodeBody(
      JSON.stringify(saved.body)
        .replace('"name":"1"', '"name":"VIP 1"')
        .replace(saved.id, "ffffffff-ffff-7fff-bfff-ffffffffffff")
    );

    await models.receive(renamed);

    await models.receiveAll(world.messages);

    const report = await models.report(world.venueId, friday);

    expect(report.tables.map((table) => table.name)).toStrictEqual([
      Option.some("2"),
      Option.some("3"),
      Option.some("VIP 1"),
    ]);
  });

  it("answers a few statements for any Event, so the worst message stays a small D1 batch", async () => {
    const world = await night();
    const d1 = makeDatabase();

    const handler = Reports.make(
      await Effect.runPromise(
        Effect.provide(
          Effect.map(D1Client.D1Client, (client) => client),
          d1.layer
        )
      )
    );

    const events = eachEventOf(world).map(({ body }) =>
      decodeEvent(body.events[0])
    );

    const paid = events.find(
      (event): event is BillPaid =>
        event.type === "BillPaid.v2" && Option.isSome(event.payload.sessionId)
    );

    const overridden = events.find(
      (event): event is SessionTimesOverridden =>
        event.type === "SessionTimesOverridden.v1"
    );

    if (paid === undefined || overridden === undefined) {
      throw new Error("The night has no paid Session or Override");
    }

    // A Session's Bill with 200 different Menu items, and an Override that
    // changes 100 times: a list in a payload still adds no statement.
    const crowdedBill: BillPaid = {
      ...paid,
      payload: {
        ...paid.payload,
        orders: Array.from({ length: 200 }, (_, index) => ({
          orderId: OrderId.make(`order-${index}`),
          menuItemId: MenuItemId.make(`item-${index}`),
          name: MenuItemName.make(`Item ${index}`),
          unitPrice: 1000,
          quantity: 1,
        })),
      },
    };

    const manyChanges: SessionTimesOverridden = {
      ...overridden,
      payload: {
        ...overridden.payload,
        changes: [
          changeOf(0),
          ...Array.from({ length: 99 }, (_, index) => changeOf(index + 1)),
        ],
      },
    };

    const statementsOf = async (event: VenueEvent) => {
      const statements = await Effect.runPromise(handler.handle(event));

      return statements.length;
    };

    const counts = await Promise.all(
      [...events, crowdedBill, manyChanges].map(statementsOf)
    );

    expect(Math.max(...counts)).toBe(maxStatementsPerEvent);

    // The worst message: as many of the costliest Event as a message holds,
    // each with its own id. Its batch has each Event's statements and its
    // `handled_events` row.
    const worst = Array.from({ length: maxEventsPerMessage }, (_, index) => ({
      ...crowdedBill,
      id: EventId.make(
        `${crowdedBill.id.slice(0, 24)}${index.toString(16).padStart(12, "0")}`
      ),
    }));

    const perEvent = await Promise.all(worst.map(statementsOf));
    const batch = perEvent.reduce((sum, count) => sum + count + 1, 0);

    expect(batch).toBeLessThanOrEqual(300);

    const models = readModels();

    await models.receive({
      venueId: world.venueId,
      events: worst.map((event) => encodeEvent(event)),
    });

    const report = await models.report(world.venueId, paid.payload.businessDay);

    expect(report.revenue.bills).toBe(maxEventsPerMessage);
  });
});
