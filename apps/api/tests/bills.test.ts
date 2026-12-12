import {
  BillOrders,
  billEstimateAt,
  BillView,
  Board,
  StartedCounterSale,
  StartedSession,
  VenueTables,
} from "@qulo/api";
import type { BillLineView, Discount } from "@qulo/domain";
import {
  MenuCategory,
  MenuItem,
  Membership,
  Package,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBill = Schema.decodeUnknownSync(BillView);
const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeSale = Schema.decodeUnknownSync(StartedCounterSale);
const decodeTables = Schema.decodeUnknownSync(VenueTables);
const decodeCategory = Schema.decodeUnknownSync(MenuCategory);
const decodeItem = Schema.decodeUnknownSync(MenuItem);
const decodePackage = Schema.decodeUnknownSync(Package);
const decodeOrders = Schema.decodeUnknownSync(BillOrders);

const decodeTag = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

const tagOf = async (response: Response) =>
  decodeTag(await response.json())._tag;

/** 16:00 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1600 = "2026-12-11T09:00:00Z";

/** An instant on 11 December 2026, from `HH:MM` in UTC. */
const utc = (time: string) => `2026-12-11T${time}:00.000Z`;

/** The Coffee Order on a Bill. */
const coffeeOf = (bill: BillOrders) =>
  bill.orders.find((order) => order.name === "Coffee")?.orderId ?? "";

/** Each Line as `kind label amount`, and the Table it names, if any. */
const linesOf = (bill: BillView) =>
  bill.lines.map((line: BillLineView) =>
    line.kind === "table-time"
      ? `${line.kind} ${line.label} ${line.amount} on ${Option.getOrElse(line.tableName, () => "?")}`
      : `${line.kind} ${line.label} ${line.amount}`
  );

/**
 * Ana signs in and creates a Venue with the suggested settings, in
 * Asia/Jakarta: Regular Tables 1 to 4 at Rp30,000 an hour, and a VIP Table,
 * V1, at Rp60,000 an hour. The Menu has Drinks, with Iced tea at Rp8,000 and
 * Coffee at Rp12,000. The server clock is at 16:00.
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

    return cookieFrom(
      await app.call("/api/auth/magic-link/redeem", { body: { token } })
    );
  };

  const ana = await signIn("ana@example.com");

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

  venueObject.clock.set(at1600);

  const tables = async () => {
    const response = await app.call(`${base}/tables`, { cookie: ana });

    return decodeTables(await response.json());
  };

  const tableTypeId = async (name: string) => {
    const { tableTypes } = await tables();
    const found = tableTypes.find((type) => type.name === name);

    if (found === undefined) {
      throw new Error(`No Table type named ${name}`);
    }

    return found.id;
  };

  const tableId = async (name: string) => {
    const { tables: active } = await tables();
    const found = active.find((table) => table.name === name);

    if (found === undefined) {
      throw new Error(`No Table named ${name}`);
    }

    return found.id;
  };

  const addedVip = await app.call(`${base}/table-types`, {
    cookie: ana,
    body: { name: "VIP", hourlyRate: 60_000 },
  });

  expect(addedVip.status).toBe(200);

  const addedV1 = await app.call(`${base}/tables`, {
    cookie: ana,
    body: { name: "V1", tableTypeId: await tableTypeId("VIP") },
  });

  expect(addedV1.status).toBe(200);

  const addedCategory = await app.call(`${base}/menu-categories`, {
    cookie: ana,
    body: { name: "Drinks" },
  });

  const drinks = decodeCategory(await addedCategory.json());

  const newItem = async (name: string, price: number) => {
    const response = await app.call(`${base}/menu-items`, {
      cookie: ana,
      body: { name, menuCategoryId: drinks.id, price },
    });

    expect(response.status).toBe(200);

    return decodeItem(await response.json());
  };

  const tea = await newItem("Iced tea", 8000);
  const coffee = await newItem("Coffee", 12_000);

  /** Signs the email in and makes them a Member with the Role. */
  const memberWith = async (email: string, roleName: string) => {
    const cookie = await signIn(email);
    const me = await app.call("/api/auth/me", { cookie });

    const { user } = Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await me.json()
    );

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: user.id,
      roleName,
    });

    return cookie;
  };

  /** Gives a Role exactly these Permissions, in the VenueObject and in D1. */
  const grant = (roleName: string, held: readonly string[]) => {
    for (const database of [venueObject.sqlite, app.sqlite]) {
      database
        .prepare("UPDATE roles SET permissions = ? WHERE name = ?")
        .run(JSON.stringify(held), roleName);
    }
  };

  const changeSettings = async (changes: Partial<typeof suggested>) => {
    const changed = await app.call(`${base}/settings`, {
      cookie: ana,
      body: { ...suggested, ...changes },
      method: "PUT",
    });

    expect(changed.status).toBe(200);
  };

  const started = async (table: string, packageId: string | null = null) => {
    const response = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: await tableId(table), packageId },
    });

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  const moved = async (sessionId: string, table: string) => {
    const response = await app.call(`${base}/sessions/${sessionId}/move`, {
      cookie: ana,
      body: { tableId: await tableId(table) },
    });

    expect(response.status).toBe(200);
  };

  const stopped = async (sessionId: string) => {
    const response = await app.call(`${base}/sessions/${sessionId}/stop`, {
      cookie: ana,
      method: "POST",
    });

    expect(response.status).toBe(200);
  };

  /** Adds "1 hour for Rp25,000" to Regular. */
  const newPackage = async () => {
    const response = await app.call(`${base}/packages`, {
      cookie: ana,
      body: {
        tableTypeId: await tableTypeId("Regular"),
        name: "1 hour",
        minutes: 60,
        price: 25_000,
        hourlyRate: 25_000,
      },
    });

    expect(response.status).toBe(200);

    return decodePackage(await response.json());
  };

  /** Adds an Order to a Session's Bill, or to a Counter sale. */
  const ordered = async (
    on: { readonly sessionId: string } | { readonly billId: string },
    menuItemId: string,
    quantity = 1
  ) => {
    const response = await app.call(
      "sessionId" in on
        ? `${base}/sessions/${on.sessionId}/orders`
        : `${base}/counter-sales/${on.billId}/orders`,
      { cookie: ana, body: { menuItemId, quantity, note: null } }
    );

    expect(response.status).toBe(200);

    return decodeOrders(await response.json());
  };

  const voided = async (orderId: string) => {
    const response = await app.call(`${base}/orders/${orderId}/void`, {
      cookie: ana,
      body: { reason: "Spilled" },
    });

    expect(response.status).toBe(200);
  };

  const newSale = async () => {
    const response = await app.call(`${base}/counter-sales`, {
      cookie: ana,
      body: { label: "Bar, Budi" },
    });

    expect(response.status).toBe(200);

    return decodeSale(await response.json());
  };

  /** Reads a Bill as it comes. */
  const readBill = async (
    of: { readonly sessionId: string } | { readonly billId: string },
    cookie = ana
  ) =>
    await app.call(
      "sessionId" in of
        ? `${base}/sessions/${of.sessionId}/bill`
        : `${base}/counter-sales/${of.billId}/bill`,
      { cookie }
    );

  /** A Bill that must be read. */
  const bill = async (
    of: { readonly sessionId: string } | { readonly billId: string },
    cookie = ana
  ) => {
    const response = await readBill(of, cookie);

    expect(response.status).toBe(200);

    return decodeBill(await response.json());
  };

  const board = async () => {
    const response = await app.call(`${base}/board`, { cookie: ana });

    expect(response.status).toBe(200);

    return decodeBoard(await response.json());
  };

  /** Gives, changes or takes off a Bill's discount, as it comes. */
  const sendDiscount = async (
    billId: string,
    body: { readonly discount: unknown; readonly reason?: unknown },
    cookie = ana
  ) => await app.call(`${base}/bills/${billId}/discount`, { cookie, body });

  /** A discount that must go through: the Bill it answers. */
  const discounted = async (
    billId: string,
    discount: Discount | null,
    reason = "Regular customer"
  ) => {
    const response = await sendDiscount(billId, { discount, reason });

    expect(response.status).toBe(200);

    return decodeBill(await response.json());
  };

  return {
    app,
    ana,
    base,
    venueObject,
    signIn,
    memberWith,
    grant,
    changeSettings,
    started,
    moved,
    stopped,
    newPackage,
    ordered,
    voided,
    newSale,
    readBill,
    bill,
    board,
    sendDiscount,
    discounted,
    tea,
    coffee,
  };
};

/**
 * Table 1 from 16:00, moved to V1 at 16:50 and stopped at 17:35, with two
 * Iced teas and a voided Coffee. 95 minutes round up to 105 at the stop,
 * so V1 bills 55 minutes.
 */
const movedAndStopped = async () => {
  const venue = await venueOfAna();
  const session = await venue.started("1");

  await venue.ordered(session, venue.tea.id, 2);
  const withCoffee = await venue.ordered(session, venue.coffee.id);
  await venue.voided(coffeeOf(withCoffee));

  venue.venueObject.clock.advance(50);
  await venue.moved(session.sessionId, "V1");
  venue.venueObject.clock.advance(45);
  await venue.stopped(session.sessionId);

  return { ...venue, session };
};

describe("the Bill of a stopped Session", () => {
  it("has a Line per Segment, each Order, then service charge, tax and rounding", async () => {
    const { session, changeSettings, bill } = await movedAndStopped();

    await changeSettings({
      serviceCharge: 1000,
      tax: 1100,
      totalRounding: 1000,
    });

    const shown = await bill(session);

    expect(linesOf(shown)).toStrictEqual([
      "table-time Table time 25000 on 1",
      "table-time Table time 55000 on V1",
      "order Iced tea 16000",
      "service-charge Service charge 10% 9600",
      "tax Tax 11% 11616",
      "total-rounding Rounding -216",
    ]);
    expect(shown).toMatchObject({
      sessionId: Option.some(session.sessionId),
      estimate: false,
      tableTime: 80_000,
      orders: 16_000,
      total: 117_000,
    });
    expect(DateTime.formatIso(shown.pricedAt)).toBe(utc("10:35"));
  });

  it("keeps the table time priced at the stop when the pricing settings change", async () => {
    const { session, changeSettings, bill } = await movedAndStopped();

    // Priced again with these, 95 minutes would bill 120, and the Minimum
    // charge would top it up.
    await changeSettings({
      roundingStep: 60,
      minimumCharge: 200_000,
      serviceCharge: 500,
      serviceChargeAppliesTo: "orders",
    });

    const shown = await bill(session);

    expect(linesOf(shown)).toStrictEqual([
      "table-time Table time 25000 on 1",
      "table-time Table time 55000 on V1",
      "order Iced tea 16000",
      "service-charge Service charge 5% 800",
    ]);
    expect(shown.total).toBe(96_800);
  });

  it("follows the settings in force for tax included in prices", async () => {
    const { session, changeSettings, bill } = await movedAndStopped();

    await changeSettings({ tax: 1100, pricesIncludeTax: true });

    const shown = await bill(session);

    expect(linesOf(shown).slice(3)).toStrictEqual([
      "tax Tax 11% (included) 9514",
    ]);
    expect(shown.total).toBe(96_000);
  });

  it("follows an Override of its times", async () => {
    const { app, base, ana, venueObject, started, stopped, bill } =
      await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(60);
    await stopped(session.sessionId);

    const before = await bill(session);

    expect(before.tableTime).toBe(30_000);

    const fixed = await app.call(
      `${base}/sessions/${session.sessionId}/times`,
      {
        cookie: ana,
        body: {
          changes: [
            { segmentId: session.segmentId, edge: "end", at: utc("09:30") },
          ],
          reason: "Forgot to stop",
        },
      }
    );

    expect(fixed.status).toBe(200);
    expect(linesOf(await bill(session))).toStrictEqual([
      "table-time Table time 15000 on 1",
    ]);
  });

  it("names no Table twice for a Session that never moved", async () => {
    const { started, stopped, venueObject, bill } = await venueOfAna();
    const session = await started("2");

    venueObject.clock.advance(77);
    await stopped(session.sessionId);

    const shown = await bill(session);

    expect(linesOf(shown)).toStrictEqual(["table-time Table time 45000 on 2"]);
    expect(shown.lines[0]).toMatchObject({ minutes: 77, billedMinutes: 90 });
  });
});

describe("the Bill of a running Session", () => {
  it("is an estimate up to now, the same as the Board's", async () => {
    const { started, ordered, changeSettings, venueObject, bill, board, tea } =
      await venueOfAna();

    const session = await started("1");

    await ordered(session, tea.id);
    await changeSettings({ tax: 1100 });
    venueObject.clock.advance(40);

    const shown = await bill(session);

    expect(linesOf(shown)).toStrictEqual([
      "table-time Table time 22500 on 1",
      "order Iced tea 8000",
      "tax Tax 11% 3355",
    ]);
    expect(shown).toMatchObject({ estimate: true, total: 33_855 });

    const read = await board();
    const running = Option.getOrThrow(read.tables[0]?.session ?? Option.none());

    expect(running.estimate).toBe(shown.tableTime);
    expect(billEstimateAt(read, running, read.now).total).toBe(shown.total);
  });

  it("shows a Package session's Package and its overtime", async () => {
    const { started, newPackage, venueObject, bill } = await venueOfAna();
    const oneHour = await newPackage();
    const session = await started("1", oneHour.id);

    venueObject.clock.advance(75);

    expect(linesOf(await bill(session))).toStrictEqual([
      "package Package 25000",
      "table-time Overtime 7500 on 1",
    ]);
  });
});

describe("the Bill of a Counter sale", () => {
  it("has its Orders, service charge and tax, and never a Minimum charge", async () => {
    const { newSale, ordered, voided, changeSettings, bill, tea, coffee } =
      await venueOfAna();

    const sale = await newSale();

    await ordered(sale, tea.id, 2);
    const withCoffee = await ordered(sale, coffee.id);
    await voided(coffeeOf(withCoffee));
    await changeSettings({
      minimumCharge: 50_000,
      minimumChargeAppliesTo: "all-sessions",
      serviceCharge: 1000,
    });

    const shown = await bill(sale);

    expect(linesOf(shown)).toStrictEqual([
      "order Iced tea 16000",
      "service-charge Service charge 10% 1600",
    ]);
    expect(shown).toMatchObject({
      billId: sale.billId,
      sessionId: Option.none(),
      estimate: false,
      tableTime: 0,
      orders: 16_000,
      total: 17_600,
    });
  });

  it("is empty until it has an Order", async () => {
    const { newSale, bill } = await venueOfAna();

    await expect(bill(await newSale())).resolves.toMatchObject({
      lines: [],
      total: 0,
    });
  });

  it("is gone once cancelled", async () => {
    const { app, base, ana, newSale, readBill } = await venueOfAna();
    const sale = await newSale();

    await app.call(`${base}/counter-sales/${sale.billId}/cancel`, {
      cookie: ana,
      method: "POST",
    });

    const response = await readBill(sale);

    expect(response.status).toBe(404);
    await expect(tagOf(response)).resolves.toBe("CounterSaleNotFound");
  });
});

describe("reading a Bill", () => {
  it("is open to any Member, even one whose Role holds no Permission", async () => {
    const { memberWith, grant, started, bill } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", []);

    const session = await started("1");

    const shown = await bill(session, budi);

    expect(shown.estimate).toBeTruthy();
  });

  it("refuses a User who isn't a Member with a 404", async () => {
    const { signIn, started, readBill } = await venueOfAna();
    const session = await started("1");
    const eko = await signIn("eko@example.com");

    const response = await readBill(session, eko);

    expect(response.status).toBe(404);
    await expect(tagOf(response)).resolves.toBe("VenueNotFound");
  });

  it("finds no Session or Counter sale by the other's id", async () => {
    const { started, ordered, newSale, readBill, tea } = await venueOfAna();
    const session = await started("1");
    const { billId } = await ordered(session, tea.id);
    const sale = await newSale();

    const asSession = await readBill({ sessionId: sale.billId });
    const asSale = await readBill({ billId });
    const unknown = await readBill({ sessionId: "no-such-session" });

    expect([asSession.status, asSale.status, unknown.status]).toStrictEqual([
      404, 404, 404,
    ]);
    expect([
      await tagOf(asSession),
      await tagOf(asSale),
      await tagOf(unknown),
    ]).toStrictEqual([
      "SessionNotFound",
      "CounterSaleNotFound",
      "SessionNotFound",
    ]);
  });
});

/** The discount Events a Venue wrote, oldest first, as stored. */
const discountEventsOf = (venueObject: {
  readonly sqlite: {
    readonly prepare: (query: string) => { readonly all: () => unknown[] };
  };
}) =>
  Schema.decodeUnknownSync(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        actor_id: Schema.String,
        occurred_at: Schema.String,
        payload: Schema.fromJsonString(Schema.Unknown),
      })
    )
  )(
    venueObject.sqlite
      .prepare(
        "SELECT type, actor_id, occurred_at, payload FROM events WHERE type LIKE 'Discount%' ORDER BY id"
      )
      .all()
  );

describe("a discount on a Bill", () => {
  it("takes a percentage off a stopped Session's Bill, then service charge and tax", async () => {
    const { session, changeSettings, bill, discounted } =
      await movedAndStopped();

    await changeSettings({ serviceCharge: 1000, tax: 1100 });

    const { billId } = await bill(session);
    const given = await discounted(billId, { percent: 1000 }, " Regular ");

    // Rp96,000 less 10% is Rp86,400: Rp8,000 off table time and Rp1,600
    // off food and drinks (P9). Service charge and tax follow (P11).
    expect(linesOf(given)).toStrictEqual([
      "table-time Table time 25000 on 1",
      "table-time Table time 55000 on V1",
      "order Iced tea 16000",
      "discount Discount 10% -9600",
      "service-charge Service charge 10% 8640",
      "tax Tax 11% 10454",
    ]);
    expect(given.lines.find((line) => line.kind === "discount")).toMatchObject({
      onTableTime: 8000,
      onOrders: 1600,
    });
    expect(given).toMatchObject({
      tableTime: 80_000,
      orders: 16_000,
      total: 105_494,
    });

    const kept = Option.getOrThrow(given.discount);

    expect({
      discount: kept.discount,
      reason: kept.reason,
      givenAt: DateTime.formatIso(kept.givenAt),
    }).toStrictEqual({
      discount: { percent: 1000 },
      reason: "Regular",
      givenAt: utc("10:35"),
    });
    await expect(bill(session)).resolves.toStrictEqual(given);
  });

  it("stops an amount at the subtotal on a Counter sale", async () => {
    const { newSale, ordered, bill, discounted, tea } = await venueOfAna();
    const sale = await newSale();

    await ordered(sale, tea.id);

    const given = await discounted(sale.billId, { amount: 10_000 });

    expect(linesOf(given)).toStrictEqual([
      "order Iced tea 8000",
      "discount Discount -8000",
    ]);
    expect(given.total).toBe(0);
    expect(Option.map(given.discount, (kept) => kept.discount)).toStrictEqual(
      Option.some({ amount: 10_000 })
    );

    // More Orders fill the amount up to what was given.
    await ordered(sale, tea.id);

    expect(linesOf(await bill(sale))).toStrictEqual([
      "order Iced tea 8000",
      "order Iced tea 8000",
      "discount Discount -10000",
    ]);
  });

  it("changes and comes off, with an Event for each that says who, when, before, after and why", async () => {
    const { started, ordered, discounted, venueObject, tea } =
      await venueOfAna();

    const session = await started("1");
    const { billId } = await ordered(session, tea.id);

    await discounted(billId, { percent: 1250 }, "Regular customer");
    venueObject.clock.advance(5);
    await discounted(billId, { amount: 2000 }, "Only the drinks");
    venueObject.clock.advance(5);

    const removed = await discounted(billId, null, "Given by mistake");

    expect(removed.discount).toStrictEqual(Option.none());
    expect(removed.lines.some((line) => line.kind === "discount")).toBeFalsy();

    const events = discountEventsOf(venueObject);
    const [actor] = new Set(events.map((event) => event.actor_id));

    expect(actor).toMatch(/.+/u);
    expect(events).toStrictEqual([
      {
        type: "DiscountApplied.v1",
        actor_id: actor,
        occurred_at: utc("09:00"),
        payload: {
          billId,
          sessionId: session.sessionId,
          discount: { percent: 1250 },
          previous: null,
          reason: "Regular customer",
        },
      },
      {
        type: "DiscountApplied.v1",
        actor_id: actor,
        occurred_at: utc("09:05"),
        payload: {
          billId,
          sessionId: session.sessionId,
          discount: { amount: 2000 },
          previous: { percent: 1250 },
          reason: "Only the drinks",
        },
      },
      {
        type: "DiscountRemoved.v1",
        actor_id: actor,
        occurred_at: utc("09:10"),
        payload: {
          billId,
          sessionId: session.sessionId,
          previous: { amount: 2000 },
          reason: "Given by mistake",
        },
      },
    ]);
  });

  it("refuses the discount the Bill already has, or taking off none, and writes nothing", async () => {
    const { newSale, sendDiscount, discounted, venueObject } =
      await venueOfAna();

    const sale = await newSale();

    const none = await sendDiscount(sale.billId, {
      discount: null,
      reason: "Nothing to take off",
    });

    await discounted(sale.billId, { percent: 1000 });

    const again = await sendDiscount(sale.billId, {
      discount: { percent: 1000 },
      reason: "Again",
    });

    expect([none.status, again.status]).toStrictEqual([409, 409]);
    expect([await tagOf(none), await tagOf(again)]).toStrictEqual([
      "DiscountUnchanged",
      "DiscountUnchanged",
    ]);
    expect(discountEventsOf(venueObject)).toHaveLength(1);
  });

  it.each([
    { why: "0%", discount: { percent: 0 }, line: "discount Discount 0% 0" },
    {
      why: "100% with two decimals",
      discount: { percent: 10_000 },
      line: "discount Discount 100% -8000",
    },
    {
      why: "12.34%",
      discount: { percent: 1234 },
      line: "discount Discount 12.34% -987",
    },
    { why: "Rp0", discount: { amount: 0 }, line: "discount Discount 0" },
  ])("takes $why", async ({ discount, line }) => {
    const { newSale, ordered, discounted, tea } = await venueOfAna();
    const sale = await newSale();

    await ordered(sale, tea.id);

    expect(linesOf(await discounted(sale.billId, discount))).toStrictEqual([
      "order Iced tea 8000",
      line,
    ]);
  });

  it.each([
    { why: "more than 100%", body: { discount: { percent: 10_001 } } },
    { why: "three decimals", body: { discount: { percent: 1234.5 } } },
    { why: "a negative amount", body: { discount: { amount: -1 } } },
    { why: "part of a rupiah", body: { discount: { amount: 0.5 } } },
    {
      why: "no reason",
      body: { discount: { percent: 1000 }, reason: undefined },
    },
    {
      why: "a blank reason",
      body: { discount: { percent: 1000 }, reason: "   " },
    },
    {
      why: "a 201-character reason",
      body: { discount: { percent: 1000 }, reason: "x".repeat(201) },
    },
    {
      why: "taking it off with no reason",
      body: { discount: null, reason: undefined },
    },
  ])("refuses $why with a 400", async ({ body }) => {
    const { newSale, sendDiscount } = await venueOfAna();
    const sale = await newSale();

    const response = await sendDiscount(sale.billId, {
      reason: "Regular customer",
      ...body,
    });

    expect(response.status).toBe(400);
  });

  it("holds a reason of 200 characters", async () => {
    const { newSale, discounted } = await venueOfAna();
    const sale = await newSale();

    const given = await discounted(
      sale.billId,
      { percent: 1000 },
      "x".repeat(200)
    );

    expect(Option.map(given.discount, (kept) => kept.reason)).toStrictEqual(
      Option.some("x".repeat(200))
    );
  });

  it("needs apply-discounts, which a Cashier starts without", async () => {
    const { memberWith, grant, newSale, sendDiscount } = await venueOfAna();
    const budi = await memberWith("budi@example.com", "Cashier");
    const sale = await newSale();
    const body = { discount: { percent: 1000 }, reason: "Regular" };

    const refused = await sendDiscount(sale.billId, body, budi);

    grant("Cashier", ["apply-discounts"]);

    const allowed = await sendDiscount(sale.billId, body, budi);

    expect([refused.status, allowed.status]).toStrictEqual([403, 200]);
    await expect(refused.json()).resolves.toMatchObject({
      _tag: "NotAllowed",
      reason: "missing-permission",
    });
  });

  it("is refused once the Bill is paid, even for the Owner", async () => {
    const { started, stopped, ordered, sendDiscount, venueObject, tea } =
      await venueOfAna();

    const session = await started("1");
    const { billId } = await ordered(session, tea.id);

    await stopped(session.sessionId);
    // Checkout (#84) sets it.
    venueObject.sqlite
      .prepare("UPDATE bills SET paid_at = ? WHERE id = ?")
      .run(utc("09:30"), billId);

    const response = await sendDiscount(billId, {
      discount: { percent: 1000 },
      reason: "Too late",
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      _tag: "NotAllowed",
      reason: "bill-paid",
    });
    expect(discountEventsOf(venueObject)).toStrictEqual([]);
  });

  it("finds no unknown Bill or cancelled Counter sale", async () => {
    const { app, base, ana, newSale, sendDiscount } = await venueOfAna();
    const sale = await newSale();

    await app.call(`${base}/counter-sales/${sale.billId}/cancel`, {
      cookie: ana,
      method: "POST",
    });

    const body = { discount: { percent: 1000 }, reason: "Regular" };
    const cancelled = await sendDiscount(sale.billId, body);
    const unknown = await sendDiscount("no-such-bill", body);

    expect([cancelled.status, unknown.status]).toStrictEqual([404, 404]);
    expect([await tagOf(cancelled), await tagOf(unknown)]).toStrictEqual([
      "BillNotFound",
      "BillNotFound",
    ]);
  });

  it("refuses a User who isn't a Member with a 404", async () => {
    const { signIn, newSale, sendDiscount } = await venueOfAna();
    const sale = await newSale();
    const eko = await signIn("eko@example.com");

    const response = await sendDiscount(
      sale.billId,
      { discount: { percent: 1000 }, reason: "Regular" },
      eko
    );

    expect(response.status).toBe(404);
    await expect(tagOf(response)).resolves.toBe("VenueNotFound");
  });

  it("comes off a Playing Table's Bill so far on the Board", async () => {
    const {
      started,
      ordered,
      changeSettings,
      discounted,
      venueObject,
      bill,
      board,
      tea,
    } = await venueOfAna();

    const session = await started("1");
    const { billId } = await ordered(session, tea.id);

    await changeSettings({ serviceCharge: 1000 });
    await discounted(billId, { amount: 5000 });
    venueObject.clock.advance(40);

    const shown = await bill(session);

    expect(linesOf(shown)).toStrictEqual([
      "table-time Table time 22500 on 1",
      "order Iced tea 8000",
      "discount Discount -5000",
      "service-charge Service charge 10% 2550",
    ]);

    const read = await board();
    const running = Option.getOrThrow(read.tables[0]?.session ?? Option.none());

    expect(running.discount).toStrictEqual(Option.some({ amount: 5000 }));
    expect(billEstimateAt(read, running, read.now).total).toBe(shown.total);
    expect(shown.total).toBe(28_050);
  });
});
