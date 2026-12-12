import {
  BalanceOwedView,
  BalancesOwed,
  BillView,
  StartedCounterSale,
  StartedSession,
  VenueTables,
} from "@qulo/api";
import {
  MenuCategory,
  MenuItem,
  Membership,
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
const decodeList = Schema.decodeUnknownSync(BalancesOwed);
const decodeOwed = Schema.decodeUnknownSync(BalanceOwedView);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeSale = Schema.decodeUnknownSync(StartedCounterSale);
const decodeTables = Schema.decodeUnknownSync(VenueTables);

const decodeRefusal = Schema.decodeUnknownSync(
  Schema.Struct({
    _tag: Schema.String,
    reason: Schema.optionalKey(Schema.String),
    permission: Schema.optionalKey(Schema.NullOr(Schema.String)),
    problem: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
  })
);

/** What a refused call answered, without its message. */
const refusalOf = async (response: Response) => {
  const { message: _, ...refusal } = decodeRefusal(await response.json());

  return { status: response.status, ...refusal };
};

/** A request body as a tablet sends it. */
type Body = Readonly<Record<string, number | string | null>>;

/** 16:00 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1600 = "2026-12-11T09:00:00Z";

/** 10:00 on Saturday 12 December 2026 in Jakarta: the next Business day. */
const nextMorning = "2026-12-12T03:00:00Z";

/**
 * Ana signs in and creates a Venue with the suggested settings, in
 * Asia/Jakarta: Regular Tables 1 to 4 at Rp30,000 an hour, and Iced tea at
 * Rp8,000 on the Menu. The server clock is at 16:00.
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

  const addedCategory = await app.call(`${base}/menu-categories`, {
    cookie: ana,
    body: { name: "Drinks" },
  });

  const drinks = Schema.decodeUnknownSync(MenuCategory)(
    await addedCategory.json()
  );

  const addedTea = await app.call(`${base}/menu-items`, {
    cookie: ana,
    body: { name: "Iced tea", menuCategoryId: drinks.id, price: 8000 },
  });

  const tea = Schema.decodeUnknownSync(MenuItem)(await addedTea.json());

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

  /** What Ana's call answers, read as JSON: a POST when it has a body. */
  const jsonOf = async (path: string, body?: Body) => {
    const response = await app.call(
      path,
      body === undefined ? { cookie: ana } : { cookie: ana, body }
    );

    const json: unknown = await response.json();

    return json;
  };

  /**
   * A Session on the Table from 16:00 to 17:00 with two Iced teas, Rp46,000,
   * paid with `paid` in cash and the rest kept as Budi's Balance owed.
   */
  const owedOnTable = async (table: string, paid: number) => {
    const tables = decodeTables(await jsonOf(`${base}/tables`));

    const tableId =
      tables.tables.find((found) => found.name === table)?.id ?? "";

    const started = decodeStarted(
      await jsonOf(`${base}/sessions`, { tableId, packageId: null })
    );

    await app.call(`${base}/sessions/${started.sessionId}/orders`, {
      cookie: ana,
      body: { menuItemId: tea.id, quantity: 2, note: null },
    });

    venueObject.clock.advance(60);

    await app.call(`${base}/sessions/${started.sessionId}/stop`, {
      cookie: ana,
      method: "POST",
    });

    const bill = decodeBill(
      await jsonOf(`${base}/sessions/${started.sessionId}/bill`)
    );

    const response = await app.call(`${base}/bills/${bill.billId}/pay`, {
      cookie: ana,
      body: {
        total: 46_000,
        payments: paid === 0 ? [] : [{ method: "Cash", amount: paid }],
        tip: 0,
        shortfall: {
          kind: "balance-owed",
          customerName: "Budi",
          note: "Pays on Friday",
        },
      },
    });

    expect(response.status).toBe(200);

    return { sessionId: started.sessionId, billId: bill.billId };
  };

  /** A Counter sale with one Iced tea, Rp8,000, all kept as Cici's Balance owed. */
  const owedOnCounterSale = async () => {
    const sale = decodeSale(
      await jsonOf(`${base}/counter-sales`, { label: "Bar, Cici" })
    );

    await app.call(`${base}/counter-sales/${sale.billId}/orders`, {
      cookie: ana,
      body: { menuItemId: tea.id, quantity: 1, note: null },
    });

    const response = await app.call(`${base}/bills/${sale.billId}/pay`, {
      cookie: ana,
      body: {
        total: 8000,
        payments: [],
        tip: 0,
        shortfall: { kind: "balance-owed", customerName: "Cici", note: null },
      },
    });

    expect(response.status).toBe(200);

    return sale;
  };

  const listAs = async (cookie: string) => {
    const response = await app.call(`${base}/balances-owed`, { cookie });

    expect(response.status).toBe(200);

    return decodeList(await response.json());
  };

  const list = async () => await listAs(ana);

  /** The one open Balance owed. */
  const onlyOpen = async () => {
    const { balancesOwed } = await list();

    expect(balancesOwed).toHaveLength(1);

    return Option.getOrThrow(Option.fromUndefinedOr(balancesOwed[0]));
  };

  const sendCollect = async (balanceOwedId: string, body: Body, cookie = ana) =>
    await app.call(`${base}/balances-owed/${balanceOwedId}/collect`, {
      cookie,
      body,
    });

  /** A collection that must go through: the Balance owed it answers. */
  const collected = async (balanceOwedId: string, body: Body, cookie = ana) => {
    const response = await sendCollect(balanceOwedId, body, cookie);

    expect(response.status).toBe(200);

    return decodeOwed(await response.json());
  };

  const sendWriteOff = async (
    balanceOwedId: string,
    body: Body,
    cookie = ana
  ) =>
    await app.call(`${base}/balances-owed/${balanceOwedId}/write-off`, {
      cookie,
      body,
    });

  const sessionBill = async (sessionId: string) =>
    decodeBill(await jsonOf(`${base}/sessions/${sessionId}/bill`));

  /** Every Event of the type, oldest first, as written. */
  const eventsOf = (type: string) =>
    Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          occurred_at: Schema.String,
          payload: Schema.fromJsonString(Schema.Unknown),
        })
      )
    )(
      venueObject.sqlite
        .prepare(
          "SELECT occurred_at, payload FROM events WHERE type = ? ORDER BY id"
        )
        .all(type)
    );

  /** Every row of a table of the VenueObject. */
  const rowsOf = (query: string) =>
    venueObject.sqlite
      .prepare(query)
      .all()
      .map((row) => ({ ...row }));

  return {
    app,
    ana,
    venueObject,
    memberWith,
    grant,
    changeSettings,
    owedOnTable,
    owedOnCounterSale,
    list,
    listAs,
    onlyOpen,
    sendCollect,
    collected,
    sendWriteOff,
    sessionBill,
    eventsOf,
    rowsOf,
  };
};

describe("the Balances owed page", () => {
  it("lists each open Balance owed: the name, note, amount left, Bill and when", async () => {
    const { owedOnTable, owedOnCounterSale, list, venueObject } =
      await venueOfAna();

    const { sessionId, billId } = await owedOnTable("3", 30_000);

    venueObject.clock.set("2026-12-11T12:00:00Z");

    const sale = await owedOnCounterSale();
    const shown = await list();

    expect([
      DateTime.zoneToString(shown.timeZone),
      shown.paymentMethods,
      shown.more,
    ]).toStrictEqual(["Asia/Jakarta", ["Cash", "QRIS", "E-wallet"], false]);
    expect(
      shown.balancesOwed.map((owed) => ({
        billId: owed.billId,
        for: owed.for,
        customerName: owed.customerName,
        note: owed.note,
        amount: owed.amount,
        left: owed.left,
        businessDay: owed.businessDay,
        recordedAt: DateTime.formatIso(owed.recordedAt),
        recordedByName: owed.recordedByName,
        collections: owed.collections,
        settledAt: owed.settledAt,
      }))
    ).toStrictEqual([
      // Newest first.
      {
        billId: sale.billId,
        for: { kind: "counter-sale", label: Option.some("Bar, Cici") },
        customerName: "Cici",
        note: Option.none(),
        amount: 8000,
        left: 8000,
        businessDay: "2026-12-11",
        recordedAt: "2026-12-11T12:00:00.000Z",
        recordedByName: Option.some("ana@example.com"),
        collections: [],
        settledAt: Option.none(),
      },
      {
        billId,
        for: { kind: "session", sessionId, tableName: "3" },
        customerName: "Budi",
        note: Option.some("Pays on Friday"),
        amount: 16_000,
        left: 16_000,
        businessDay: "2026-12-11",
        recordedAt: "2026-12-11T10:00:00.000Z",
        recordedByName: Option.some("ana@example.com"),
        collections: [],
        settledAt: Option.none(),
      },
    ]);
  });

  it("is open to any Member, such as a Cashier who can't collect", async () => {
    const { owedOnTable, memberWith, listAs } = await venueOfAna();

    await owedOnTable("1", 30_000);

    const dewi = await memberWith("dewi@example.com", "Cashier");
    const shown = await listAs(dewi);

    expect(shown.balancesOwed.map((owed) => owed.customerName)).toStrictEqual([
      "Budi",
    ]);
  });

  it("shows the 100 newest, and says there are more", async () => {
    const { owedOnCounterSale, list, venueObject } = await venueOfAna();

    await owedOnCounterSale();

    const owedBy = venueObject.sqlite.prepare(
      "SELECT recorded_by AS id FROM balances_owed"
    );

    const ana = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
      owedBy.get()
    ).id;

    const bill = venueObject.sqlite.prepare(
      "INSERT INTO bills (id, opened_at, paid_at, paid_by, business_day, change_given, tip) VALUES (?, ?, ?, ?, '2026-12-11', 0, 0)"
    );

    const owed = venueObject.sqlite.prepare(
      "INSERT INTO balances_owed (id, bill_id, customer_name, amount, recorded_at, recorded_by) VALUES (?, ?, ?, 1000, ?, ?)"
    );

    // 100 more, each a minute later than the one before.
    for (let index = 1; index <= 100; index += 1) {
      const at = `2026-12-11T${String(10 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:30.000Z`;

      bill.run(`bill-${index}`, at, at, ana);
      owed.run(`owed-${index}`, `bill-${index}`, `Guest ${index}`, at, ana);
    }

    const shown = await list();

    expect({
      count: shown.balancesOwed.length,
      newest: shown.balancesOwed[0]?.customerName,
      oldest: shown.balancesOwed.at(-1)?.customerName,
      more: shown.more,
    }).toStrictEqual({
      count: 100,
      newest: "Guest 100",
      oldest: "Guest 1",
      more: true,
    });
  });

  it("is empty when nobody owes anything", async () => {
    const { list } = await venueOfAna();

    const shown = await list();

    expect([shown.balancesOwed, shown.more]).toStrictEqual([[], false]);
  });
});

describe("collecting a Balance owed", () => {
  it("in part leaves the rest owed, on the list and on the Bill", async () => {
    const { owedOnTable, onlyOpen, collected, sessionBill, venueObject } =
      await venueOfAna();

    const { sessionId } = await owedOnTable("1", 30_000);
    const owed = await onlyOpen();

    venueObject.clock.set(nextMorning);

    const answered = await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "qris",
      amount: 6000,
    });

    expect(answered.left).toBe(10_000);
    expect(answered.settledAt).toStrictEqual(Option.none());
    expect(
      answered.collections.map((collection) => ({
        method: collection.method,
        amount: collection.amount,
        businessDay: collection.businessDay,
        collectedAt: DateTime.formatIso(collection.collectedAt),
        collectedByName: collection.collectedByName,
      }))
    ).toStrictEqual([
      {
        // The Venue's own spelling of the Payment method.
        method: "QRIS",
        amount: 6000,
        businessDay: "2026-12-12",
        collectedAt: "2026-12-12T03:00:00.000Z",
        collectedByName: Option.some("ana@example.com"),
      },
    ]);
    await expect(onlyOpen()).resolves.toStrictEqual(answered);

    const bill = await sessionBill(sessionId);

    expect(Option.flatMap(bill.paid, (paid) => paid.balanceOwed)).toStrictEqual(
      Option.some({
        balanceOwedId: answered.balanceOwedId,
        customerName: answered.customerName,
        note: answered.note,
        amount: answered.amount,
        left: answered.left,
        collections: answered.collections,
        writeOff: answered.writeOff,
        settledAt: answered.settledAt,
      })
    );
  });

  it("in full leaves the list, and stays on its Bill's history", async () => {
    const { owedOnTable, onlyOpen, collected, list, sessionBill } =
      await venueOfAna();

    const { sessionId } = await owedOnTable("1", 30_000);
    const owed = await onlyOpen();

    await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 10_000,
    });

    const settled = await collected(owed.balanceOwedId, {
      left: 6000,
      method: "Cash",
      amount: 6000,
    });

    expect(settled.left).toBe(0);
    expect(Option.map(settled.settledAt, DateTime.formatIso)).toStrictEqual(
      Option.some("2026-12-11T10:00:00.000Z")
    );
    await expect(list()).resolves.toMatchObject({ balancesOwed: [] });

    const bill = await sessionBill(sessionId);
    const history = Option.flatMap(bill.paid, (paid) => paid.balanceOwed);

    expect(
      Option.map(history, (kept) => ({
        customerName: kept.customerName,
        amount: kept.amount,
        left: kept.left,
        collections: kept.collections.map((collection) => collection.amount),
      }))
    ).toStrictEqual(
      Option.some({
        customerName: "Budi",
        amount: 16_000,
        left: 0,
        collections: [10_000, 6000],
      })
    );
  });

  it("never changes the paid Bill: its Lines, Payments and total stay", async () => {
    const { owedOnTable, onlyOpen, collected, sessionBill, rowsOf } =
      await venueOfAna();

    const { sessionId } = await owedOnTable("1", 30_000);
    const before = await sessionBill(sessionId);
    const lines = rowsOf("SELECT * FROM bill_lines ORDER BY position");
    const payments = rowsOf("SELECT * FROM payments ORDER BY id");
    const bills = rowsOf("SELECT * FROM bills");
    const owed = await onlyOpen();

    await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 16_000,
    });

    const after = await sessionBill(sessionId);

    expect(rowsOf("SELECT * FROM bill_lines ORDER BY position")).toStrictEqual(
      lines
    );
    expect(rowsOf("SELECT * FROM payments ORDER BY id")).toStrictEqual(
      payments
    );
    expect(rowsOf("SELECT * FROM bills")).toStrictEqual(bills);
    expect([after.lines, after.total, after.pricedAt]).toStrictEqual([
      before.lines,
      before.total,
      before.pricedAt,
    ]);
    expect(
      Option.map(after.paid, (paid) => [paid.payments, paid.businessDay])
    ).toStrictEqual(
      Option.map(before.paid, (paid) => [paid.payments, paid.businessDay])
    );
  });

  it("writes BalanceOwedCollected.v1 on the Business day it was paid", async () => {
    const { owedOnTable, onlyOpen, collected, eventsOf, venueObject } =
      await venueOfAna();

    const { sessionId, billId } = await owedOnTable("1", 30_000);
    const owed = await onlyOpen();

    venueObject.clock.set(nextMorning);

    const answered = await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "E-wallet",
      amount: 6000,
    });

    expect(eventsOf("BalanceOwedCollected.v1")).toStrictEqual([
      {
        occurred_at: "2026-12-12T03:00:00.000Z",
        payload: {
          balanceOwedId: owed.balanceOwedId,
          billId,
          sessionId,
          businessDay: "2026-12-12",
          paymentId: answered.collections[0]?.paymentId,
          method: "E-wallet",
          amount: 6000,
          left: 10_000,
        },
      },
    ]);
  });

  it("of a Counter sale's Bill names no Session", async () => {
    const { owedOnCounterSale, onlyOpen, collected, eventsOf } =
      await venueOfAna();

    const sale = await owedOnCounterSale();
    const owed = await onlyOpen();

    await collected(owed.balanceOwedId, {
      left: 8000,
      method: "Cash",
      amount: 8000,
    });

    expect(eventsOf("BalanceOwedCollected.v1")).toMatchObject([
      { payload: { billId: sale.billId, sessionId: null, left: 0 } },
    ]);
  });

  it("refuses more than is left, and writes nothing", async () => {
    const { owedOnTable, onlyOpen, sendCollect, eventsOf } = await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();

    const response = await sendCollect(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 20_000,
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 422,
      _tag: "CollectionRefused",
      problem: "more-than-owed",
    });
    expect(eventsOf("BalanceOwedCollected.v1")).toStrictEqual([]);
    await expect(onlyOpen()).resolves.toStrictEqual(owed);
  });

  it("refuses a Payment method the Venue no longer accepts", async () => {
    const { owedOnTable, onlyOpen, sendCollect, collected, changeSettings } =
      await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();

    await changeSettings({ paymentMethods: ["Cash", "Transfer"] });

    const response = await sendCollect(owed.balanceOwedId, {
      left: 16_000,
      method: "QRIS",
      amount: 6000,
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 422,
      _tag: "CollectionRefused",
      problem: "method-not-accepted",
    });

    const answered = await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "transfer",
      amount: 6000,
    });

    expect(answered.collections.map((one) => one.method)).toStrictEqual([
      "Transfer",
    ]);
  });

  it("refuses an amount left that changed since the Member saw it", async () => {
    const { owedOnTable, onlyOpen, collected, sendCollect, eventsOf } =
      await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();

    await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 6000,
    });

    // A second tablet still shows Rp16,000 left.
    const response = await sendCollect(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 6000,
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 409,
      _tag: "BalanceOwedChanged",
    });
    expect(eventsOf("BalanceOwedCollected.v1")).toHaveLength(1);
  });

  it("refuses a Balance owed that is settled", async () => {
    const { owedOnTable, onlyOpen, collected, sendCollect } =
      await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();

    await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 16_000,
    });

    const response = await sendCollect(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 1000,
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 409,
      _tag: "BalanceOwedSettled",
    });
  });

  it("refuses an unknown Balance owed", async () => {
    const { sendCollect } = await venueOfAna();

    const response = await sendCollect("no-such-balance", {
      left: 1000,
      method: "Cash",
      amount: 1000,
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 404,
      _tag: "BalanceOwedNotFound",
    });
  });

  it.each([
    {
      why: "an amount of Rp0",
      body: { left: 16_000, method: "Cash", amount: 0 },
    },
    {
      why: "an amount in parts of a rupiah",
      body: { left: 16_000, method: "Cash", amount: 10.5 },
    },
    {
      why: "no Payment method",
      body: { left: 16_000, method: "", amount: 1000 },
    },
    { why: "no amount left", body: { method: "Cash", amount: 1000 } },
  ])("refuses $why", async ({ body }) => {
    const { owedOnTable, onlyOpen, sendCollect } = await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();
    const response = await sendCollect(owed.balanceOwedId, body);

    expect(response.status).toBe(400);
  });

  it("needs collect-balances-owed, which the Cashier Role starts without", async () => {
    const { owedOnTable, onlyOpen, sendCollect, collected, memberWith, grant } =
      await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();
    const dewi = await memberWith("dewi@example.com", "Cashier");
    const body = { left: 16_000, method: "Cash", amount: 1000 };

    await expect(
      refusalOf(await sendCollect(owed.balanceOwedId, body, dewi))
    ).resolves.toStrictEqual({
      status: 403,
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "collect-balances-owed",
    });

    grant("Cashier", ["collect-balances-owed"]);

    const answered = await collected(owed.balanceOwedId, body, dewi);

    expect(
      answered.collections.map((collection) => collection.collectedByName)
    ).toStrictEqual([Option.some("dewi@example.com")]);
  });
});

describe("the Business day of a collection", () => {
  it.each([
    {
      name: "before the 06:00 cutoff in Jakarta counts toward the day before",
      at: "2026-12-11T19:00:00Z",
      settings: {},
      businessDay: "2026-12-11",
    },
    {
      name: "after the 06:00 cutoff in Jakarta counts toward that day",
      at: "2026-12-11T23:30:00Z",
      settings: {},
      businessDay: "2026-12-12",
    },
    {
      name: "with a 00:00 cutoff, the calendar day",
      at: "2026-12-11T19:00:00Z",
      settings: { businessDayCutoff: 0 },
      businessDay: "2026-12-12",
    },
    {
      name: "in Makassar's time zone, an hour ahead of Jakarta",
      at: "2026-12-11T22:30:00Z",
      settings: { timeZone: "Asia/Makassar" },
      businessDay: "2026-12-12",
    },
  ])("$name", async ({ at, settings, businessDay }) => {
    const { owedOnTable, onlyOpen, collected, changeSettings, venueObject } =
      await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();

    await changeSettings(settings);
    venueObject.clock.set(at);

    const answered = await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 1000,
    });

    expect(
      answered.collections.map((collection) => collection.businessDay)
    ).toStrictEqual([businessDay]);
    // The Bill still counts toward the day it closed.
    expect(answered.businessDay).toBe("2026-12-11");
  });
});

describe("writing off what is left of a Balance owed", () => {
  it("settles it with a reason, on the Bill and in BalanceOwedWrittenOff.v1", async () => {
    const {
      owedOnTable,
      onlyOpen,
      collected,
      sendWriteOff,
      list,
      sessionBill,
      eventsOf,
      venueObject,
    } = await venueOfAna();

    const { sessionId, billId } = await owedOnTable("1", 30_000);
    const owed = await onlyOpen();

    await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 6000,
    });

    venueObject.clock.set(nextMorning);

    const response = await sendWriteOff(owed.balanceOwedId, {
      left: 10_000,
      reason: " Budi moved away ",
    });

    expect(response.status).toBe(200);

    const answered = decodeOwed(await response.json());

    expect(
      Option.map(answered.writeOff, (written) => ({
        left: answered.left,
        amount: written.amount,
        reason: written.reason,
        businessDay: written.businessDay,
        writtenOffAt: DateTime.formatIso(written.writtenOffAt),
        writtenOffByName: written.writtenOffByName,
      }))
    ).toStrictEqual(
      Option.some({
        left: 0,
        amount: 10_000,
        reason: "Budi moved away",
        businessDay: "2026-12-12",
        writtenOffAt: "2026-12-12T03:00:00.000Z",
        writtenOffByName: Option.some("ana@example.com"),
      })
    );
    await expect(list()).resolves.toMatchObject({ balancesOwed: [] });

    const bill = await sessionBill(sessionId);

    expect(
      Option.map(bill.paid, (paid) => ({
        // The Write-off made when the Bill closed: there was none.
        writeOff: paid.writeOff,
        later: Option.flatMap(paid.balanceOwed, (kept) =>
          Option.map(kept.writeOff, (written) => written.amount)
        ),
      }))
    ).toStrictEqual(
      Option.some({ writeOff: Option.none(), later: Option.some(10_000) })
    );
    expect(eventsOf("BalanceOwedWrittenOff.v1")).toStrictEqual([
      {
        occurred_at: "2026-12-12T03:00:00.000Z",
        payload: {
          balanceOwedId: owed.balanceOwedId,
          billId,
          sessionId,
          businessDay: "2026-12-12",
          amount: 10_000,
          reason: "Budi moved away",
        },
      },
    ]);
  });

  it.each([
    { why: "with no reason", reason: "  " },
    { why: "with a reason of 201 characters", reason: "R".repeat(201) },
  ])("refuses a Write-off $why", async ({ reason }) => {
    const { owedOnTable, onlyOpen, sendWriteOff } = await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();

    const response = await sendWriteOff(owed.balanceOwedId, {
      left: 16_000,
      reason,
    });

    expect(response.status).toBe(400);
  });

  it("refuses an amount left that changed, and a settled Balance owed", async () => {
    const { owedOnTable, onlyOpen, collected, sendWriteOff } =
      await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();

    await collected(owed.balanceOwedId, {
      left: 16_000,
      method: "Cash",
      amount: 6000,
    });

    await expect(
      refusalOf(
        await sendWriteOff(owed.balanceOwedId, { left: 16_000, reason: "Gone" })
      )
    ).resolves.toStrictEqual({ status: 409, _tag: "BalanceOwedChanged" });

    const written = await sendWriteOff(owed.balanceOwedId, {
      left: 10_000,
      reason: "Gone",
    });

    expect(written.status).toBe(200);

    await expect(
      refusalOf(
        await sendWriteOff(owed.balanceOwedId, { left: 10_000, reason: "Gone" })
      )
    ).resolves.toStrictEqual({ status: 409, _tag: "BalanceOwedSettled" });
  });

  it("needs record-write-offs, not collect-balances-owed", async () => {
    const { owedOnTable, onlyOpen, sendWriteOff, memberWith, grant } =
      await venueOfAna();

    await owedOnTable("1", 30_000);

    const owed = await onlyOpen();
    const dewi = await memberWith("dewi@example.com", "Cashier");

    grant("Cashier", ["collect-balances-owed"]);

    const body = { left: 16_000, reason: "Gone" };

    await expect(
      refusalOf(await sendWriteOff(owed.balanceOwedId, body, dewi))
    ).resolves.toStrictEqual({
      status: 403,
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "record-write-offs",
    });

    grant("Cashier", ["record-write-offs"]);

    const written = await sendWriteOff(owed.balanceOwedId, body, dewi);

    expect(written.status).toBe(200);
  });
});

describe("a Balance owed with no Payment at the close", () => {
  it("can be collected in full later", async () => {
    const { owedOnTable, onlyOpen, collected } = await venueOfAna();

    await owedOnTable("1", 0);

    const owed = await onlyOpen();

    expect(owed.amount).toBe(46_000);

    const settled = await collected(owed.balanceOwedId, {
      left: 46_000,
      method: "Cash",
      amount: 46_000,
    });

    expect(settled.left).toBe(0);
  });
});
