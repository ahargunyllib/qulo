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

  /** Changes an Order's price or quantity, as it comes. */
  const sendOrderOverride = async (
    orderId: string,
    body: {
      readonly unitPrice?: unknown;
      readonly quantity?: unknown;
      readonly reason?: unknown;
    },
    cookie = ana
  ) => await app.call(`${base}/orders/${orderId}/override`, { cookie, body });

  /** An Override of an Order that must go through: the Bill it answers. */
  const orderOverridden = async (
    orderId: string,
    change: { readonly unitPrice: number; readonly quantity: number },
    reason = "Happy hour"
  ) => {
    const response = await sendOrderOverride(orderId, { ...change, reason });

    expect(response.status).toBe(200);

    return decodeBill(await response.json());
  };

  /** Changes a Line's amount, as it comes. */
  const sendLineOverride = async (
    billId: string,
    body: {
      readonly line?: unknown;
      readonly amount?: unknown;
      readonly reason?: unknown;
    },
    cookie = ana
  ) => await app.call(`${base}/bills/${billId}/lines`, { cookie, body });

  /** An Override of a Line that must go through: the Bill it answers. */
  const lineOverridden = async (
    billId: string,
    line: { readonly kind: string; readonly segmentId?: string },
    amount: number,
    reason = "The light was out"
  ) => {
    const response = await sendLineOverride(billId, { line, amount, reason });

    expect(response.status).toBe(200);

    return decodeBill(await response.json());
  };

  /** Fixes a Session's times, which prices a stopped one again. */
  const timesFixed = async (sessionId: string, changes: readonly unknown[]) => {
    const response = await app.call(`${base}/sessions/${sessionId}/times`, {
      cookie: ana,
      body: { changes, reason: "Forgot to stop" },
    });

    expect(response.status).toBe(200);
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
    sendOrderOverride,
    orderOverridden,
    sendLineOverride,
    lineOverridden,
    timesFixed,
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

/** The Events of a kind a Venue wrote, oldest first, as stored. */
const eventsLike = (
  venueObject: {
    readonly sqlite: {
      readonly prepare: (query: string) => {
        readonly all: (...params: string[]) => unknown[];
      };
    };
  },
  types: readonly string[]
) =>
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
        `SELECT type, actor_id, occurred_at, payload FROM events
         WHERE type IN (SELECT value FROM json_each(?)) ORDER BY id`
      )
      .all(JSON.stringify(types))
  );

/** The discount Events a Venue wrote, oldest first, as stored. */
const discountEventsOf = (venueObject: Parameters<typeof eventsLike>[0]) =>
  eventsLike(venueObject, ["DiscountApplied.v1", "DiscountRemoved.v1"]);

/** The Override Events of Lines and Orders a Venue wrote, oldest first. */
const overrideEventsOf = (venueObject: Parameters<typeof eventsLike>[0]) =>
  eventsLike(venueObject, ["OrderOverridden.v1", "LineOverridden.v1"]);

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

/**
 * The Line views that can have this kind. Table time, the Package and the
 * Minimum charge share one view, so `Extract` alone would find none.
 */
type LineOfKind<Kind extends BillLineView["kind"]> =
  BillLineView extends infer Line
    ? Line extends { readonly kind: infer Kinds }
      ? Kind extends Kinds
        ? Line
        : never
      : never
    : never;

/** The Bill's Line of this kind, which must be there. */
const lineOf = <Kind extends BillLineView["kind"]>(
  shown: BillView,
  kind: Kind
): LineOfKind<Kind> => {
  const found = shown.lines.find(
    (line): line is LineOfKind<Kind> => line.kind === kind
  );

  if (found === undefined) {
    throw new Error(`The Bill has no ${kind} Line`);
  }

  return found;
};

/** Each table time Line's Segment, in time order. */
const segmentsOf = (shown: BillView) =>
  shown.lines.flatMap((line) =>
    line.kind === "table-time" ? Option.toArray(line.segmentId) : []
  );

describe("an Override of an Order", () => {
  it("changes its price and quantity, and keeps the copied ones", async () => {
    const { app, base, ana, started, ordered, orderOverridden, board, tea } =
      await venueOfAna();

    const session = await started("1");
    const { orders } = await ordered(session, tea.id, 2);
    const orderId = orders[0]?.orderId ?? "";

    const changed = await orderOverridden(orderId, {
      unitPrice: 6000,
      quantity: 3,
    });

    expect(lineOf(changed, "order")).toStrictEqual({
      kind: "order",
      orderId,
      label: "Iced tea",
      amount: 18_000,
      quantity: 3,
      unitPrice: 6000,
      recorded: Option.some({ unitPrice: 8000, quantity: 2 }),
    });
    expect(changed.orders).toBe(18_000);

    const response = await app.call(
      `${base}/sessions/${session.sessionId}/orders`,
      { cookie: ana }
    );

    const listed = decodeOrders(await response.json());

    expect(listed).toMatchObject({
      orders: [
        {
          unitPrice: 6000,
          quantity: 3,
          amount: 18_000,
          recorded: Option.some({ unitPrice: 8000, quantity: 2 }),
        },
      ],
      total: 18_000,
    });

    const shown = await board();

    const running = Option.getOrThrow(
      shown.tables[0]?.session ?? Option.none()
    );

    expect(running.ordersTotal).toBe(18_000);
  });

  it("says who, when, before, after and why", async () => {
    const { started, ordered, orderOverridden, venueObject, tea } =
      await venueOfAna();

    const session = await started("1");
    const { billId, orders } = await ordered(session, tea.id, 2);
    const orderId = orders[0]?.orderId ?? "";

    venueObject.clock.advance(5);

    const changed = await orderOverridden(
      orderId,
      { unitPrice: 6000, quantity: 3 },
      " Happy hour "
    );

    const [made] = changed.overrides;

    expect(made).toMatchObject({
      kind: "order",
      orderId,
      name: "Iced tea",
      recorded: { unitPrice: 8000, quantity: 2 },
      previous: { unitPrice: 8000, quantity: 2 },
      unitPrice: 6000,
      quantity: 3,
      reason: "Happy hour",
      actorName: Option.some("ana@example.com"),
    });
    expect(DateTime.formatIso(made?.overriddenAt ?? DateTime.nowUnsafe())).toBe(
      utc("09:05")
    );

    const events = overrideEventsOf(venueObject);

    expect(events).toStrictEqual([
      {
        type: "OrderOverridden.v1",
        actor_id: made?.actorId,
        occurred_at: utc("09:05"),
        payload: {
          orderId,
          billId,
          sessionId: session.sessionId,
          menuItemId: tea.id,
          name: "Iced tea",
          recorded: { unitPrice: 8000, quantity: 2 },
          previous: { unitPrice: 8000, quantity: 2 },
          unitPrice: 6000,
          quantity: 3,
          reason: "Happy hour",
        },
      },
    ]);
  });

  it("is no longer marked once an Override puts the copied price back", async () => {
    const { started, ordered, orderOverridden, venueObject, tea } =
      await venueOfAna();

    const session = await started("1");
    const { orders } = await ordered(session, tea.id, 2);
    const orderId = orders[0]?.orderId ?? "";

    await orderOverridden(
      orderId,
      { unitPrice: 0, quantity: 2 },
      "On the house"
    );

    const back = await orderOverridden(
      orderId,
      { unitPrice: 8000, quantity: 2 },
      "Given by mistake"
    );

    expect(lineOf(back, "order")).toMatchObject({
      amount: 16_000,
      recorded: Option.none(),
    });
    expect(back.overrides.map((made) => made.reason)).toStrictEqual([
      "On the house",
      "Given by mistake",
    ]);
    expect(overrideEventsOf(venueObject)[1]?.payload).toMatchObject({
      recorded: { unitPrice: 8000, quantity: 2 },
      previous: { unitPrice: 0, quantity: 2 },
      unitPrice: 8000,
      quantity: 2,
    });
  });

  it("changes a Counter sale's Order, and its food and drinks on the Board", async () => {
    const { newSale, ordered, orderOverridden, changeSettings, board, coffee } =
      await venueOfAna();

    await changeSettings({ serviceCharge: 1000 });

    const sale = await newSale();
    const { orders } = await ordered(sale, coffee.id);

    const changed = await orderOverridden(orders[0]?.orderId ?? "", {
      unitPrice: 10_000,
      quantity: 1,
    });

    expect(linesOf(changed)).toStrictEqual([
      "order Coffee 10000",
      "service-charge Service charge 10% 1000",
    ]);
    expect(changed.total).toBe(11_000);

    const shown = await board();

    expect(shown.counterSales[0]?.ordersTotal).toBe(10_000);
  });

  it("voids at the price in force", async () => {
    const { started, ordered, orderOverridden, voided, venueObject, tea } =
      await venueOfAna();

    const session = await started("1");
    const { orders } = await ordered(session, tea.id, 2);
    const orderId = orders[0]?.orderId ?? "";

    await orderOverridden(orderId, { unitPrice: 6000, quantity: 3 });
    await voided(orderId);

    expect(
      eventsLike(venueObject, ["OrderVoided.v1"])[0]?.payload
    ).toMatchObject({ unitPrice: 6000, quantity: 3 });
  });

  it("refuses a voided Order, the price in force, or an unknown Order, and writes nothing", async () => {
    const {
      started,
      ordered,
      voided,
      sendOrderOverride,
      venueObject,
      tea,
      coffee,
    } = await venueOfAna();

    const session = await started("1");
    await ordered(session, tea.id, 2);
    const withCoffee = await ordered(session, coffee.id);
    const teaId = withCoffee.orders[0]?.orderId ?? "";
    const coffeeId = coffeeOf(withCoffee);

    await voided(coffeeId);

    const body = { unitPrice: 1000, quantity: 1, reason: "Happy hour" };
    const isVoided = await sendOrderOverride(coffeeId, body);

    const same = await sendOrderOverride(teaId, {
      ...body,
      unitPrice: 8000,
      quantity: 2,
    });

    const unknown = await sendOrderOverride("no-such-order", body);

    expect([isVoided.status, same.status, unknown.status]).toStrictEqual([
      409, 409, 404,
    ]);
    expect([
      await tagOf(isVoided),
      await tagOf(same),
      await tagOf(unknown),
    ]).toStrictEqual([
      "OrderAlreadyVoided",
      "OverrideUnchanged",
      "OrderNotFound",
    ]);
    expect(overrideEventsOf(venueObject)).toStrictEqual([]);
  });

  it.each([
    { why: "a quantity of 0", body: { quantity: 0 } },
    { why: "a negative price", body: { unitPrice: -1 } },
    { why: "no reason", body: { reason: undefined } },
    { why: "a 201-character reason", body: { reason: "x".repeat(201) } },
  ])("refuses $why with a 400", async ({ body }) => {
    const { started, ordered, sendOrderOverride, tea } = await venueOfAna();
    const session = await started("1");
    const { orders } = await ordered(session, tea.id);

    const response = await sendOrderOverride(orders[0]?.orderId ?? "", {
      unitPrice: 6000,
      quantity: 1,
      reason: "Happy hour",
      ...body,
    });

    expect(response.status).toBe(400);
  });

  it("needs override-orders, which a Cashier starts without", async () => {
    const { memberWith, grant, started, ordered, sendOrderOverride, tea } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");
    const session = await started("1");
    const { orders } = await ordered(session, tea.id);
    const orderId = orders[0]?.orderId ?? "";
    const body = { unitPrice: 6000, quantity: 1, reason: "Happy hour" };

    const refused = await sendOrderOverride(orderId, body, budi);

    grant("Cashier", ["override-orders"]);

    const allowed = await sendOrderOverride(orderId, body, budi);

    expect([refused.status, allowed.status]).toStrictEqual([403, 200]);
    await expect(refused.json()).resolves.toMatchObject({
      _tag: "NotAllowed",
      reason: "missing-permission",
    });
  });

  it("refuses a User who isn't a Member with a 404", async () => {
    const { signIn, started, ordered, sendOrderOverride, tea } =
      await venueOfAna();

    const session = await started("1");
    const { orders } = await ordered(session, tea.id);
    const eko = await signIn("eko@example.com");

    const response = await sendOrderOverride(
      orders[0]?.orderId ?? "",
      { unitPrice: 6000, quantity: 1, reason: "Happy hour" },
      eko
    );

    expect(response.status).toBe(404);
    await expect(tagOf(response)).resolves.toBe("VenueNotFound");
  });
});

describe("an Override of a Line", () => {
  it("changes a table time Line of a stopped Session, and works out service charge, tax and rounding again", async () => {
    const { session, changeSettings, bill, lineOverridden, venueObject } =
      await movedAndStopped();

    await changeSettings({
      serviceCharge: 1000,
      tax: 1100,
      totalRounding: 1000,
    });

    const before = await bill(session);
    const [, onV1 = ""] = segmentsOf(before);
    const line = { kind: "table-time", segmentId: onV1 };

    venueObject.clock.advance(5);

    const changed = await lineOverridden(
      before.billId,
      line,
      40_000,
      "The light over V1 was out"
    );

    // Rp81,000 is Rp8,100 of service charge, and Rp89,100 is Rp9,801 of
    // tax: Rp98,901 rounds to Rp99,000.
    expect(linesOf(changed)).toStrictEqual([
      "table-time Table time 25000 on 1",
      "table-time Table time 40000 on V1",
      "order Iced tea 16000",
      "service-charge Service charge 10% 8100",
      "tax Tax 11% 9801",
      "total-rounding Rounding 99",
    ]);
    expect(
      changed.lines.map((one) =>
        "recordedAmount" in one ? Option.getOrNull(one.recordedAmount) : null
      )
    ).toStrictEqual([null, 55_000, null, null, null, null]);
    expect(changed).toMatchObject({
      tableTime: 65_000,
      total: 99_000,
      overrides: [
        {
          kind: "line",
          line,
          recorded: 55_000,
          previous: 55_000,
          amount: 40_000,
          droppedAt: Option.none(),
          reason: "The light over V1 was out",
          actorName: Option.some("ana@example.com"),
        },
      ],
    });

    const [event] = overrideEventsOf(venueObject);

    expect(event).toStrictEqual({
      type: "LineOverridden.v1",
      actor_id: changed.overrides[0]?.actorId,
      occurred_at: utc("10:40"),
      payload: {
        billId: before.billId,
        sessionId: session.sessionId,
        line,
        recorded: 55_000,
        previous: 55_000,
        amount: 40_000,
        reason: "The light over V1 was out",
      },
    });

    const again = await bill(session);

    expect({ ...again, pricedAt: changed.pricedAt }).toStrictEqual(changed);
  });

  it("skips the Minimum charge at 0", async () => {
    const {
      changeSettings,
      started,
      stopped,
      bill,
      lineOverridden,
      venueObject,
    } = await venueOfAna();

    await changeSettings({ minimumCharge: 50_000 });

    const session = await started("1");

    venueObject.clock.advance(60);
    await stopped(session.sessionId);

    const { billId } = await bill(session);

    const skipped = await lineOverridden(
      billId,
      { kind: "minimum-charge" },
      0,
      "Regular customer"
    );

    expect(linesOf(skipped)).toStrictEqual([
      "table-time Table time 30000 on 1",
      "minimum-charge Minimum charge 0",
    ]);
    expect(lineOf(skipped, "minimum-charge").recordedAmount).toStrictEqual(
      Option.some(20_000)
    );
    expect(skipped.total).toBe(30_000);
    expect(overrideEventsOf(venueObject)[0]?.payload).toMatchObject({
      line: { kind: "minimum-charge" },
      recorded: 20_000,
      previous: 20_000,
      amount: 0,
    });
  });

  it.each([
    {
      appliesTo: "open-sessions" as const,
      before: ["package Package 25000"],
      skip: 404,
      after: ["package Package 25000"],
    },
    {
      appliesTo: "all-sessions" as const,
      before: ["package Package 25000", "minimum-charge Minimum charge 15000"],
      skip: 200,
      after: ["package Package 25000", "minimum-charge Minimum charge 0"],
    },
  ])(
    "skips the Minimum charge of a Package session only when it applies to $appliesTo",
    async ({ appliesTo, before, skip, after }) => {
      const {
        changeSettings,
        newPackage,
        started,
        stopped,
        bill,
        sendLineOverride,
        venueObject,
      } = await venueOfAna();

      await changeSettings({
        minimumCharge: 40_000,
        minimumChargeAppliesTo: appliesTo,
      });

      const made = await newPackage();
      const session = await started("1", made.id);

      venueObject.clock.advance(30);
      await stopped(session.sessionId);

      const shown = await bill(session);

      expect(linesOf(shown)).toStrictEqual(before);

      const response = await sendLineOverride(shown.billId, {
        line: { kind: "minimum-charge" },
        amount: 0,
        reason: "Regular customer",
      });

      expect(response.status).toBe(skip);
      expect(linesOf(await bill(session))).toStrictEqual(after);
    }
  );

  it("changes a Package Line", async () => {
    const { newPackage, started, stopped, bill, lineOverridden, venueObject } =
      await venueOfAna();

    const made = await newPackage();
    const session = await started("1", made.id);

    venueObject.clock.advance(30);
    await stopped(session.sessionId);

    const { billId } = await bill(session);

    const changed = await lineOverridden(
      billId,
      { kind: "package" },
      20_000,
      "Promo price"
    );

    expect(linesOf(changed)).toStrictEqual(["package Package 20000"]);
    expect(lineOf(changed, "package").recordedAmount).toStrictEqual(
      Option.some(25_000)
    );
  });

  it("is dropped when a fix of the times prices table time again, and can be made again", async () => {
    const { started, stopped, bill, lineOverridden, timesFixed, venueObject } =
      await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(60);
    await stopped(session.sessionId);

    const shown = await bill(session);
    const line = { kind: "table-time", segmentId: segmentsOf(shown)[0] ?? "" };

    await lineOverridden(shown.billId, line, 20_000);
    venueObject.clock.advance(5);
    await timesFixed(session.sessionId, [
      { segmentId: session.segmentId, edge: "end", at: utc("09:30") },
    ]);

    const repriced = await bill(session);

    expect(linesOf(repriced)).toStrictEqual([
      "table-time Table time 15000 on 1",
    ]);
    expect(lineOf(repriced, "table-time").recordedAmount).toStrictEqual(
      Option.none()
    );
    expect(
      repriced.overrides.map((made) =>
        made.kind === "line"
          ? Option.map(made.droppedAt, DateTime.formatIso)
          : Option.none()
      )
    ).toStrictEqual([Option.some(utc("10:05"))]);

    const again = await lineOverridden(shown.billId, line, 10_000);

    expect(linesOf(again)).toStrictEqual(["table-time Table time 10000 on 1"]);
    expect(again.overrides).toMatchObject([
      { amount: 20_000 },
      {
        recorded: 15_000,
        previous: 15_000,
        amount: 10_000,
        droppedAt: Option.none(),
      },
    ]);
  });

  it("shows its history to any Member, even one whose Role holds no Permission", async () => {
    const {
      memberWith,
      grant,
      started,
      stopped,
      bill,
      lineOverridden,
      venueObject,
    } = await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", []);

    const session = await started("1");

    venueObject.clock.advance(60);
    await stopped(session.sessionId);

    const shown = await bill(session);

    await lineOverridden(
      shown.billId,
      { kind: "table-time", segmentId: segmentsOf(shown)[0] ?? "" },
      25_000
    );

    const seen = await bill(session, budi);

    expect(seen.overrides).toMatchObject([
      { amount: 25_000, actorName: Option.some("ana@example.com") },
    ]);
  });

  it("refuses a Line the Bill hasn't got, a running Session, or the amount in force, and writes nothing", async () => {
    const {
      started,
      stopped,
      newSale,
      ordered,
      bill,
      sendLineOverride,
      venueObject,
      tea,
    } = await venueOfAna();

    const running = await started("2");
    const runningBill = await bill(running);
    const session = await started("1");

    venueObject.clock.advance(60);
    await stopped(session.sessionId);

    const { billId } = await bill(session);
    const sale = await newSale();

    await ordered(sale, tea.id);

    const send = async (
      to: string,
      line: { readonly kind: string; readonly segmentId?: string },
      amount = 1000
    ) => await sendLineOverride(to, { line, amount, reason: "Light was out" });

    const ownSegment = { kind: "table-time", segmentId: session.segmentId };

    const answers = [
      await send(runningBill.billId, {
        kind: "table-time",
        segmentId: running.segmentId,
      }),
      await send(sale.billId, ownSegment),
      await send(billId, { kind: "package" }),
      await send(billId, { kind: "minimum-charge" }),
      await send(billId, { kind: "table-time", segmentId: running.segmentId }),
      await send(billId, ownSegment, 30_000),
      await send("no-such-bill", ownSegment),
    ];

    expect(answers.map((answer) => answer.status)).toStrictEqual([
      409, 404, 404, 404, 404, 409, 404,
    ]);
    await expect(Promise.all(answers.map(tagOf))).resolves.toStrictEqual([
      "LineNotPriced",
      "LineNotFound",
      "LineNotFound",
      "LineNotFound",
      "LineNotFound",
      "OverrideUnchanged",
      "BillNotFound",
    ]);
    expect(overrideEventsOf(venueObject)).toStrictEqual([]);
  });

  it.each([
    { why: "a negative amount", body: { amount: -1 } },
    { why: "part of a rupiah", body: { amount: 0.5 } },
    { why: "an Order as a Line", body: { line: { kind: "order" } } },
    { why: "no reason", body: { reason: undefined } },
    { why: "a 201-character reason", body: { reason: "x".repeat(201) } },
  ])("refuses $why with a 400", async ({ body }) => {
    const { started, stopped, bill, sendLineOverride, venueObject } =
      await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(60);
    await stopped(session.sessionId);

    const { billId } = await bill(session);

    const response = await sendLineOverride(billId, {
      line: { kind: "table-time", segmentId: session.segmentId },
      amount: 1000,
      reason: "Light was out",
      ...body,
    });

    expect(response.status).toBe(400);
  });

  it("needs override-lines, which a Cashier starts without", async () => {
    const {
      memberWith,
      grant,
      started,
      stopped,
      bill,
      sendLineOverride,
      venueObject,
    } = await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");
    const session = await started("1");

    venueObject.clock.advance(60);
    await stopped(session.sessionId);

    const { billId } = await bill(session);

    const body = {
      line: { kind: "table-time", segmentId: session.segmentId },
      amount: 1000,
      reason: "Light was out",
    };

    const refused = await sendLineOverride(billId, body, budi);

    grant("Cashier", ["override-lines"]);

    const allowed = await sendLineOverride(billId, body, budi);

    expect([refused.status, allowed.status]).toStrictEqual([403, 200]);
    await expect(refused.json()).resolves.toMatchObject({
      _tag: "NotAllowed",
      reason: "missing-permission",
    });
  });
});

describe("an Override once the Bill is paid", () => {
  it("is refused, even for the Owner: it is a Correction", async () => {
    const {
      started,
      stopped,
      ordered,
      sendOrderOverride,
      sendLineOverride,
      venueObject,
      tea,
    } = await venueOfAna();

    const session = await started("1");
    const { billId, orders } = await ordered(session, tea.id);

    venueObject.clock.advance(60);
    await stopped(session.sessionId);
    // Checkout (#84) sets it.
    venueObject.sqlite
      .prepare("UPDATE bills SET paid_at = ? WHERE id = ?")
      .run(utc("10:30"), billId);

    const order = await sendOrderOverride(orders[0]?.orderId ?? "", {
      unitPrice: 1000,
      quantity: 1,
      reason: "Too late",
    });

    const line = await sendLineOverride(billId, {
      line: { kind: "table-time", segmentId: session.segmentId },
      amount: 1000,
      reason: "Too late",
    });

    expect([order.status, line.status]).toStrictEqual([403, 403]);
    await expect(
      Promise.all([order.json(), line.json()])
    ).resolves.toMatchObject([
      { _tag: "NotAllowed", reason: "bill-paid" },
      { _tag: "NotAllowed", reason: "bill-paid" },
    ]);
    expect(overrideEventsOf(venueObject)).toStrictEqual([]);
  });
});
