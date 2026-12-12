import { D1Client } from "@effect/sql-d1";
import {
  EventId,
  MenuItemId,
  MenuItemName,
  noRevenue,
  OrderId,
  reportDays,
  SegmentId,
  VenueEvent,
} from "@qulo/domain";
import type {
  BillPaid,
  BusinessDay,
  OverriddenTime,
  SessionTimesOverridden,
  VenueId,
} from "@qulo/domain";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { maxStatementsPerEvent } from "../src/events/handler.ts";
import type { MessageBody } from "../src/events/message.ts";
import { maxEventsPerMessage } from "../src/events/message.ts";
import * as Reports from "../src/reports/handler.ts";
import { readReport } from "../src/reports/read.ts";
import { delivery, makeConsumer } from "./support/consumer.ts";
import type { Night } from "./support/night.ts";
import { friday, night, saturday } from "./support/night.ts";
import { makeDatabase } from "./support/sqlite-d1.ts";

const decodeEvent = Schema.decodeUnknownSync(VenueEvent);
const encodeEvent = Schema.encodeSync(VenueEvent);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** A message's Events, each as the JSON it went out as. */
const decodeSent = Schema.decodeUnknownSync(
  Schema.Struct({ venueId: Schema.String, events: Schema.Array(Schema.Json) })
);

/** An Event's id and type, from its JSON. */
const headOf = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, type: Schema.String })
);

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

  /** The range's totals, with what it says over the whole range. */
  const report = async (venueId: VenueId, from: BusinessDay, to = from) => {
    const read = await Effect.runPromise(
      readReport(venueId, Result.getOrThrow(reportDays({ from, to }))).pipe(
        Effect.provide(d1.layer)
      )
    );

    return {
      revenue: read.total.revenue,
      corrections: {
        totals: read.total.corrections,
        bills: read.correctedBills,
      },
      tables: read.tables,
      sessions: read.total.sessions,
      items: read.items,
    };
  };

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
          receiptToken: Option.none(),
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
          receiptToken: Option.none(),
        },
        {
          billId: sale,
          billBusinessDay: friday,
          corrections: 1,
          total: 16_000,
          receiptToken: Option.none(),
        },
        {
          billId: b.billId,
          billBusinessDay: friday,
          corrections: 1,
          total: 33_750,
          receiptToken: Option.none(),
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
