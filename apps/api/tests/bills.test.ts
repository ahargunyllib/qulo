import {
  BillOrders,
  billEstimateAt,
  BillView,
  Board,
  StartedCounterSale,
  StartedSession,
  VenueTables,
} from "@qulo/api";
import type { BillLineView } from "@qulo/domain";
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
