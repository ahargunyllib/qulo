import type { ReportSums } from "@qulo/api";
import { PaidBills, Report } from "@qulo/api";
import { BusinessDay, noCorrections, noRevenue } from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { MessageBody } from "../src/events/message.ts";
import * as Receipts from "../src/receipts/handler.ts";
import * as Reports from "../src/reports/handler.ts";
import { delivery, makeConsumer } from "./support/consumer.ts";
import { friday, night, saturday } from "./support/night.ts";

const decodeReport = Schema.decodeUnknownSync(Report);
const decodePaidBills = Schema.decodeUnknownSync(PaidBills);
const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

const decodeError = Schema.decodeUnknownSync(
  Schema.Struct({
    _tag: Schema.String,
    reason: Schema.optionalKey(Schema.String),
    problem: Schema.optionalKey(Schema.String),
    permission: Schema.optionalKey(Schema.NullOr(Schema.String)),
  })
);

/** Friday's sums: three Bills, with the Corrections counted toward it. */
const fridaySums: ReportSums = {
  revenue: {
    ...noRevenue,
    bills: 3,
    tableTime: 30_000 + 20_250,
    foodAndDrinks: 16_000 + 13_500 + 16_000,
    discount: 3750,
    total: 46_000 + 33_750 + 16_000,
    tips: 4000,
    owedAtClose: 13_750,
    writtenOffAtClose: 6000,
  },
  corrections: {
    corrections: 3,
    refunds: 0,
    extraPayments: 2000,
    methodChanges: 20_000,
    priceFixes: -1000,
  },
  // A and B. C isn't paid, and E was paid on Saturday.
  sessions: 2,
  minutes: 20 + 40 + 40,
};

/** Saturday's sums: E's Bill, Budi's collection and Write-off, A's refund. */
const saturdaySums: ReportSums = {
  revenue: {
    ...noRevenue,
    bills: 1,
    tableTime: 45_000,
    serviceCharge: 4500,
    tax: 5445,
    rounding: 55,
    total: 55_000,
    collected: 5000,
    writtenOffLater: 8750,
  },
  corrections: { ...noCorrections, corrections: 1, refunds: 4000 },
  sessions: 1,
  minutes: 90,
};

/** Sorts strings, such as Bill ids, the same way every time. */
const byId = (left: string, right: string) => left.localeCompare(right);

/** The 422 a report of days that can't be read answers. */
const rangeInvalid = (problem: string) => ({
  status: 422,
  _tag: "ReportRangeInvalid",
  problem,
});

/** A Business day with nothing to report. */
const quiet = (day: string) => ({
  businessDay: BusinessDay.make(day),
  revenue: noRevenue,
  corrections: noCorrections,
  sessions: 0,
  minutes: 0,
});

/**
 * The night at Rack & Roll, with every Event it sent through the `reports`
 * and `receipts` Handlers into the app's own D1, as the queue consumer
 * does. Its VenueObject's clock stops on Saturday at 10:00, so today is
 * Saturday's Business day.
 */
const reportedNight = async () => {
  const world = await night();
  const venueObject = world.app.venueObject(world.venueId);

  const consumer = makeConsumer(world.app.database, (client) => [
    Reports.make(client),
    Receipts.make(client),
  ]);

  const receive = async (body: MessageBody) => {
    const received = await consumer.receive(delivery(body));

    expect(received.retries).toStrictEqual([]);
  };

  const receiveAll = async (bodies: readonly MessageBody[]) => {
    for (const body of bodies) {
      // oxlint-disable-next-line no-await-in-loop -- one message at a time
      await receive(body);
    }
  };

  await receiveAll(world.messages);

  let sent = venueObject.queue.sends.length;

  /** Sends what the alarm has and hands each new message to the consumer. */
  const deliverNewEvents = async () => {
    await venueObject.alarm();

    const sends = venueObject.queue.sends.slice(sent);

    sent = venueObject.queue.sends.length;

    await receiveAll(sends.flat().map((json) => decodeBody(json)));
  };

  /** The report the cookie's User asks for, as the response. */
  const ask = async (cookie: string, query = "") =>
    await world.app.call(`/api/venues/${world.venueId}/reports${query}`, {
      cookie,
    });

  /** The report the cookie's User asks for, decoded. */
  const read = async (cookie: string, query = "") => {
    const response = await ask(cookie, query);

    expect(response.status).toBe(200);

    return decodeReport(await response.json());
  };

  const receiptOf = (billId: string) =>
    Option.some(
      String(
        world.app.sqlite
          .prepare("SELECT token FROM receipts WHERE bill_id = ?")
          .get(billId)?.token
      )
    );

  return {
    ...world,
    receiveAll,
    deliverNewEvents,
    ask,
    read,
    receiptOf,
  };
};

const usage = (
  world: Awaited<ReturnType<typeof reportedNight>>,
  tableName: string,
  minutes: number,
  sessions: number
) => ({
  tableId: world.ids.tables[tableName],
  name: Option.some(tableName),
  minutes,
  sessions,
});

describe("The report pages", () => {
  it("shows today's Business day without days, by the Venue's time zone and cutoff", async () => {
    const world = await reportedNight();

    const report = await world.read(world.ana);

    expect(report).toMatchObject({
      today: saturday,
      from: saturday,
      to: saturday,
      days: [{ businessDay: saturday, ...saturdaySums }],
      total: saturdaySums,
      tables: [usage(world, "1", 90, 1)],
      items: [],
    });
  });

  it("splits revenue into table time and food and drinks, with what stands apart from sales", async () => {
    const world = await reportedNight();

    const report = await world.read(world.ana, `?from=${friday}`);

    expect(report.from).toBe(friday);
    expect(report.to).toBe(friday);
    expect(report.total).toStrictEqual(fridaySums);
    expect(report.days).toStrictEqual([{ businessDay: friday, ...fridaySums }]);
  });

  it("marks each corrected Bill, with a link to its Receipt", async () => {
    const world = await reportedNight();
    const { a, b, sale } = world.ids;

    const fridayReport = await world.read(world.ana, `?from=${friday}`);
    const saturdayReport = await world.read(world.ana, `?to=${saturday}`);

    expect(fridayReport.correctedBills).toStrictEqual([
      {
        billId: a.billId,
        billBusinessDay: friday,
        corrections: 1,
        total: 45_000,
        receiptToken: world.receiptOf(a.billId),
      },
      {
        billId: sale,
        billBusinessDay: friday,
        corrections: 1,
        total: 16_000,
        receiptToken: world.receiptOf(sale),
      },
      {
        billId: b.billId,
        billBusinessDay: friday,
        corrections: 1,
        total: 33_750,
        receiptToken: world.receiptOf(b.billId),
      },
    ]);

    // A's refund counted toward Saturday, the day it was made, as the
    // setting said then.
    expect(saturdayReport.correctedBills).toStrictEqual([
      {
        billId: a.billId,
        billBusinessDay: friday,
        corrections: 1,
        total: 46_000,
        receiptToken: world.receiptOf(a.billId),
      },
    ]);
  });

  it("says which Business day Corrections count toward, for each answer of the setting", async () => {
    const world = await reportedNight();
    const base = `/api/venues/${world.venueId}`;

    // The night ended with Corrections counting toward the Bill's day.
    const billDay = await world.read(world.ana);

    expect(billDay.correctionsCountToward).toBe("bill-day");

    await world.changeSettings({ correctionsCountToward: "correction-day" });

    const correctionDay = await world.read(world.ana);

    expect(correctionDay.correctionsCountToward).toBe("correction-day");

    // A new Correction of Friday's Bill now counts toward Saturday, the day
    // it is made.
    const corrected = await world.app.call(
      `${base}/bills/${world.ids.a.billId}/corrections`,
      {
        cookie: world.ana,
        body: {
          corrections: 2,
          reason: "Fixing the night",
          correction: { kind: "price-fix", amount: -500 },
        },
      }
    );

    expect(corrected.status).toBe(200);

    await world.deliverNewEvents();

    const saturdayReport = await world.read(world.ana);
    const fridayReport = await world.read(world.ana, `?from=${friday}`);

    expect(saturdayReport).toMatchObject({
      total: {
        corrections: {
          ...noCorrections,
          corrections: 2,
          refunds: 4000,
          priceFixes: -500,
        },
      },
      correctedBills: [
        { billId: world.ids.a.billId, corrections: 2, total: 44_500 },
      ],
    });

    // The Corrections made before keep the day the setting chose then.
    expect(fridayReport.total.corrections).toStrictEqual(
      fridaySums.corrections
    );
  });

  it("shows hours played and Sessions per Table, and best sellers by quantity and amount", async () => {
    const world = await reportedNight();

    const report = await world.read(world.ana, `?from=${friday}`);

    // A played 20 minutes on Table 1 and 40 on Table 2, after the fix of
    // its move. B played 40 on Table 3. C isn't paid, so Table 4 is idle.
    expect(report.tables).toStrictEqual([
      usage(world, "2", 40, 1),
      usage(world, "3", 40, 1),
      usage(world, "1", 20, 1),
    ]);

    // Two Iced teas on A and two on the Counter sale. B's was voided.
    expect(report.items).toStrictEqual([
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
  });

  it("adds a range up per day and in total, with zeros for a quiet day", async () => {
    const world = await reportedNight();

    const report = await world.read(
      world.ana,
      "?from=2026-12-10&to=2026-12-13"
    );

    expect(report.days).toStrictEqual([
      quiet("2026-12-10"),
      { businessDay: friday, ...fridaySums },
      { businessDay: saturday, ...saturdaySums },
      quiet("2026-12-13"),
    ]);

    expect(report.total).toStrictEqual({
      revenue: {
        ...noRevenue,
        bills: 4,
        tableTime: 50_250 + 45_000,
        foodAndDrinks: 45_500,
        discount: 3750,
        serviceCharge: 4500,
        tax: 5445,
        rounding: 55,
        total: 95_750 + 55_000,
        tips: 4000,
        owedAtClose: 13_750,
        writtenOffAtClose: 6000,
        collected: 5000,
        writtenOffLater: 8750,
      },
      corrections: {
        corrections: 4,
        refunds: 4000,
        extraPayments: 2000,
        methodChanges: 20_000,
        priceFixes: -1000,
      },
      // E counts once, on Saturday, though it started on Friday's day.
      sessions: 3,
      minutes: 190,
    });

    expect(report.tables).toStrictEqual([
      usage(world, "1", 110, 2),
      usage(world, "2", 40, 1),
      usage(world, "3", 40, 1),
    ]);

    // A is corrected on both days: the newest Correction gives its total.
    expect(report.correctedBills.map((bill) => bill.corrections)).toStrictEqual(
      [2, 1, 1]
    );
  });

  it("matches the paid Bills of the day and their Corrections", async () => {
    const world = await reportedNight();

    const paid = await world.app.call(
      `/api/venues/${world.venueId}/paid-bills?businessDay=${friday}`,
      { cookie: world.ana }
    );

    const { bills } = decodePaidBills(await paid.json());
    const report = await world.read(world.ana, `?from=${friday}`);

    expect(report.total.revenue.bills).toBe(bills.length);
    expect(report.total.revenue.total).toBe(
      bills.reduce((sum, bill) => sum + bill.total, 0)
    );

    // Every Correction here counts toward the day its Bill closed, so each
    // corrected Bill shows its corrected total.
    expect(
      report.correctedBills
        .map((bill) => `${bill.billId} ${bill.total}`)
        .toSorted(byId)
    ).toStrictEqual(
      bills
        .filter((bill) => bill.corrections > 0)
        .map((bill) => `${bill.billId} ${bill.correctedTotal}`)
        .toSorted(byId)
    );
  });

  it("changes nothing when a queue message comes again", async () => {
    const world = await reportedNight();

    const before = await world.read(
      world.ana,
      `?from=${friday}&to=${saturday}`
    );

    await world.receiveAll(world.messages);

    await expect(
      world.read(world.ana, `?from=${friday}&to=${saturday}`)
    ).resolves.toStrictEqual(before);
  });

  it("reads a range of up to 31 days", async () => {
    const world = await reportedNight();

    const month = await world.read(world.ana, "?from=2026-11-12&to=2026-12-12");

    expect(month.days).toHaveLength(31);
    expect(month.total.revenue.bills).toBe(4);
  });

  it("refuses a longer range, one that ends before it starts, and a day not on the calendar", async () => {
    const world = await reportedNight();

    const refused = async (query: string) => {
      const response = await world.ask(world.ana, query);

      return { status: response.status, ...decodeError(await response.json()) };
    };

    await expect(
      Promise.all([
        refused("?from=2026-11-11&to=2026-12-12"),
        refused(`?from=${saturday}&to=${friday}`),
        refused("?from=2026-02-30"),
      ])
    ).resolves.toStrictEqual([
      rangeInvalid("too-long"),
      rangeInvalid("ends-before-start"),
      rangeInvalid("not-a-day"),
    ]);

    const malformed = await world.ask(world.ana, "?from=friday");

    expect(malformed.status).toBe(400);
  });

  it("shows a Member with view-today-report today's alone", async () => {
    const world = await reportedNight();
    const cashier = await world.memberWith("cici@example.com", "Cashier");

    const today = await world.read(cashier);

    expect(today.total).toStrictEqual(saturdaySums);

    // Asking for today by name is still today's.
    await expect(
      world.read(cashier, `?from=${saturday}&to=${saturday}`)
    ).resolves.toStrictEqual(today);

    const refusals = await Promise.all(
      [
        `?from=${friday}`,
        `?from=${friday}&to=${saturday}`,
        "?from=2026-12-13",
      ].map(async (query) => {
        const response = await world.ask(cashier, query);

        return {
          status: response.status,
          ...decodeError(await response.json()),
        };
      })
    );

    const refusal = {
      status: 403,
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "view-all-reports",
    };

    expect(refusals).toStrictEqual([refusal, refusal, refusal]);
  });

  it("refuses a Member whose Role holds neither report Permission", async () => {
    const world = await reportedNight();
    const venueObject = world.app.venueObject(world.venueId);
    const cashier = await world.memberWith("cici@example.com", "Cashier");

    for (const database of [venueObject.sqlite, world.app.sqlite]) {
      database
        .prepare("UPDATE roles SET permissions = ? WHERE name = 'Cashier'")
        .run(JSON.stringify(["start-sessions"]));
    }

    const response = await world.ask(cashier);

    expect(response.status).toBe(403);
    expect(decodeError(await response.json())).toMatchObject({
      _tag: "NotAllowed",
      permission: "view-today-report",
    });
  });

  it("lets a Member with view-all-reports alone read today and any range", async () => {
    const world = await reportedNight();
    const venueObject = world.app.venueObject(world.venueId);
    const manager = await world.memberWith("mia@example.com", "Cashier");

    for (const database of [venueObject.sqlite, world.app.sqlite]) {
      database
        .prepare("UPDATE roles SET permissions = ? WHERE name = 'Cashier'")
        .run(JSON.stringify(["view-all-reports"]));
    }

    await expect(world.read(manager)).resolves.toMatchObject({
      total: saturdaySums,
    });
    await expect(world.read(manager, `?from=${friday}`)).resolves.toMatchObject(
      { total: fridaySums }
    );
  });

  it("checks the Permission again in the VenueObject, from its own Roles", async () => {
    const world = await reportedNight();
    const cashier = await world.memberWith("cici@example.com", "Cashier");

    // D1's copy says the Cashier may read any range; the VenueObject's says
    // only today.
    world.app.sqlite
      .prepare("UPDATE roles SET permissions = ? WHERE name = 'Cashier'")
      .run(JSON.stringify(["view-today-report", "view-all-reports"]));

    const response = await world.ask(cashier, `?from=${friday}`);

    expect(response.status).toBe(403);
  });

  it("answers 404 to a User who isn't a Member, and 401 without an auth session", async () => {
    const world = await reportedNight();
    const stranger = await world.signIn("sam@example.com");

    const asStranger = await world.ask(stranger);

    expect(asStranger.status).toBe(404);
    expect(decodeError(await asStranger.json())).toMatchObject({
      _tag: "VenueNotFound",
    });

    const signedOut = await world.app.call(
      `/api/venues/${world.venueId}/reports`
    );

    expect(signedOut.status).toBe(401);
  });

  it("reads only the Venue of the checked membership", async () => {
    const world = await reportedNight();

    // Another Venue's revenue on the same day, in the same tables.
    world.app.sqlite
      .prepare(
        `INSERT INTO report_daily_revenue
           SELECT 'another-venue', business_day, bills, table_time,
                  food_and_drinks, discount, service_charge, tax,
                  included_tax, rounding, total, tips, owed_at_close,
                  written_off_at_close, collected, written_off_later
           FROM report_daily_revenue`
      )
      .run();

    const report = await world.read(world.ana, `?from=${friday}`);

    expect(report.total).toStrictEqual(fridaySums);
  });
});
