import {
  BillView,
  PaidBills,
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
const decodePaidBills = Schema.decodeUnknownSync(PaidBills);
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

/** A request body as a tablet may send it, right or wrong. */
type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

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
  const jsonOf = async (path: string, body?: Json) => {
    const response = await app.call(
      path,
      body === undefined ? { cookie: ana } : { cookie: ana, body }
    );

    const json: unknown = await response.json();

    return json;
  };

  /** Starts a Session on the Table with two Iced teas, and stops it after an hour. */
  const playedOn = async (table: string) => {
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

    return { sessionId: started.sessionId, billId: bill.billId };
  };

  /** Pays a Bill of `total` as the body says, and answers the paid Bill. */
  const pay = async (billId: string, body: Json) => {
    const response = await app.call(`${base}/bills/${billId}/pay`, {
      cookie: ana,
      body,
    });

    expect(response.status).toBe(200);

    return decodeBill(await response.json());
  };

  /**
   * A Session on the Table from 16:00 to 17:00 with two Iced teas, Rp46,000,
   * paid with Rp50,000 in cash: Rp4,000 change.
   */
  const paidOnTable = async (table: string) => {
    const played = await playedOn(table);

    await pay(played.billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 50_000 }],
      tip: 0,
      shortfall: null,
    });

    return played;
  };

  /** A Counter sale with one Iced tea, Rp8,000, paid in full by QRIS. */
  const paidCounterSale = async (label: string) => {
    const sale = decodeSale(await jsonOf(`${base}/counter-sales`, { label }));

    await app.call(`${base}/counter-sales/${sale.billId}/orders`, {
      cookie: ana,
      body: { menuItemId: tea.id, quantity: 1, note: null },
    });

    await pay(sale.billId, {
      total: 8000,
      payments: [{ method: "QRIS", amount: 8000 }],
      tip: 0,
      shortfall: null,
    });

    return sale;
  };

  const sendCorrection = async (billId: string, body: Json, cookie = ana) =>
    await app.call(`${base}/bills/${billId}/corrections`, { cookie, body });

  /** A Correction that must go through: the Bill it answers. */
  const corrected = async (billId: string, body: Json, cookie = ana) => {
    const response = await sendCorrection(billId, body, cookie);

    expect(response.status).toBe(200);

    return decodeBill(await response.json());
  };

  const paidBillsAs = async (cookie: string, businessDay?: string) => {
    const response = await app.call(
      businessDay === undefined
        ? `${base}/paid-bills`
        : `${base}/paid-bills?businessDay=${businessDay}`,
      { cookie }
    );

    expect(response.status).toBe(200);

    return decodePaidBills(await response.json());
  };

  const paidBills = async (businessDay?: string) =>
    await paidBillsAs(ana, businessDay);

  const sessionBill = async (sessionId: string) =>
    decodeBill(await jsonOf(`${base}/sessions/${sessionId}/bill`));

  /** Every Event of the type, oldest first, as written. */
  const eventsOf = (type: string) =>
    Schema.decodeUnknownSync(
      Schema.Array(
        Schema.Struct({
          actor_id: Schema.String,
          occurred_at: Schema.String,
          payload: Schema.fromJsonString(Schema.Unknown),
        })
      )
    )(
      venueObject.sqlite
        .prepare(
          "SELECT actor_id, occurred_at, payload FROM events WHERE type = ? ORDER BY id"
        )
        .all(type)
    );

  /** Every row of a table of the VenueObject. */
  const rowsOf = (query: string) =>
    venueObject.sqlite
      .prepare(query)
      .all()
      .map((row) => ({ ...row }));

  /** Ana's User id. */
  const anaId = () =>
    Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
      venueObject.sqlite.prepare("SELECT paid_by AS id FROM bills").get()
    ).id;

  return {
    app,
    ana,
    signIn,
    base,
    venueObject,
    memberWith,
    grant,
    changeSettings,
    jsonOf,
    playedOn,
    pay,
    paidOnTable,
    paidCounterSale,
    sendCorrection,
    corrected,
    paidBills,
    paidBillsAs,
    sessionBill,
    eventsOf,
    rowsOf,
    anaId,
  };
};

/** A Correction's body, after `corrections` Corrections were seen. */
const correction = (
  change: Json,
  reason = "Coffee was cold",
  corrections = 0
) => ({ corrections, correction: change, reason });

describe("the Paid Bills page", () => {
  it("lists today's paid Bills, newest first, with what each was for", async () => {
    const { paidOnTable, paidCounterSale, paidBills, venueObject } =
      await venueOfAna();

    const { sessionId, billId } = await paidOnTable("3");

    venueObject.clock.set("2026-12-11T12:00:00Z");

    const sale = await paidCounterSale("Bar, Cici");
    const shown = await paidBills();

    expect([
      DateTime.zoneToString(shown.timeZone),
      shown.businessDay,
      shown.today,
      shown.more,
    ]).toStrictEqual(["Asia/Jakarta", "2026-12-11", "2026-12-11", false]);
    expect(
      shown.bills.map((bill) => ({
        billId: bill.billId,
        for: bill.for,
        paidAt: DateTime.formatIso(bill.paidAt),
        paidByName: bill.paidByName,
        total: bill.total,
        correctedTotal: bill.correctedTotal,
        corrections: bill.corrections,
      }))
    ).toStrictEqual([
      {
        billId: sale.billId,
        for: { kind: "counter-sale", label: Option.some("Bar, Cici") },
        paidAt: "2026-12-11T12:00:00.000Z",
        paidByName: Option.some("ana@example.com"),
        total: 8000,
        correctedTotal: 8000,
        corrections: 0,
      },
      {
        billId,
        for: { kind: "session", sessionId, tableName: "3" },
        paidAt: "2026-12-11T10:00:00.000Z",
        paidByName: Option.some("ana@example.com"),
        total: 46_000,
        correctedTotal: 46_000,
        corrections: 0,
      },
    ]);
  });

  it("opens on today and shows an earlier Business day when asked", async () => {
    const { paidOnTable, paidCounterSale, paidBills, venueObject } =
      await venueOfAna();

    await paidOnTable("1");

    venueObject.clock.set(nextMorning);

    await paidCounterSale("Bar");

    const today = await paidBills();
    const yesterday = await paidBills("2026-12-11");

    expect([today.businessDay, today.today]).toStrictEqual([
      "2026-12-12",
      "2026-12-12",
    ]);
    expect(today.bills.map((bill) => bill.total)).toStrictEqual([8000]);
    expect([yesterday.businessDay, yesterday.today]).toStrictEqual([
      "2026-12-11",
      "2026-12-12",
    ]);
    expect(yesterday.bills.map((bill) => bill.total)).toStrictEqual([46_000]);
    await expect(paidBills("2026-12-10")).resolves.toMatchObject({
      bills: [],
      more: false,
    });
  });

  it("leaves out Bills that aren't paid", async () => {
    const { playedOn, paidBills } = await venueOfAna();

    await playedOn("1");

    await expect(paidBills()).resolves.toMatchObject({ bills: [] });
  });

  it("counts tax that prices include once, as the Bill does", async () => {
    const { changeSettings, paidOnTable, paidBills, sessionBill } =
      await venueOfAna();

    await changeSettings({ tax: 1100, pricesIncludeTax: true });

    const { sessionId } = await paidOnTable("1");
    const bill = await sessionBill(sessionId);
    const shown = await paidBills();

    expect(shown.bills.map((summary) => summary.total)).toStrictEqual([
      bill.total,
    ]);
  });

  it("is open to any Member, such as a Cashier who can't correct", async () => {
    const { paidOnTable, memberWith, paidBillsAs } = await venueOfAna();

    await paidOnTable("1");

    const dewi = await memberWith("dewi@example.com", "Cashier");

    await expect(paidBillsAs(dewi)).resolves.toMatchObject({
      bills: [{ total: 46_000 }],
    });
  });

  it("shows the 200 newest, and says there are more", async () => {
    const { paidCounterSale, paidBills, venueObject, anaId } =
      await venueOfAna();

    await paidCounterSale("Bar");

    const bill = venueObject.sqlite.prepare(
      "INSERT INTO bills (id, opened_at, paid_at, paid_by, business_day, change_given, tip) VALUES (?, ?, ?, ?, '2026-12-11', 0, 0)"
    );

    // 200 more, each a second later than the one before.
    for (let index = 1; index <= 200; index += 1) {
      const at = `2026-12-11T11:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`;

      bill.run(`bill-${String(index).padStart(3, "0")}`, at, at, anaId());
    }

    const shown = await paidBills();

    expect({
      count: shown.bills.length,
      newest: shown.bills[0]?.billId,
      oldest: shown.bills.at(-1)?.billId,
      more: shown.more,
    }).toStrictEqual({
      count: 200,
      newest: "bill-200",
      oldest: "bill-001",
      more: true,
    });
  });

  it("refuses a Business day that isn't a date", async () => {
    const { app, ana, base } = await venueOfAna();

    const response = await app.call(`${base}/paid-bills?businessDay=today`, {
      cookie: ana,
    });

    expect(response.status).toBe(400);
  });

  it("is a 404 for a User who isn't a Member", async () => {
    const { app, base, paidOnTable, signIn } = await venueOfAna();

    await paidOnTable("1");

    const eve = await signIn("eve@example.com");
    const response = await app.call(`${base}/paid-bills`, { cookie: eve });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 404,
      _tag: "VenueNotFound",
    });
  });
});

describe("a Correction", () => {
  it("shows after the paid Lines, with its reason, who and when, and the corrected total", async () => {
    const { paidOnTable, corrected, sessionBill, venueObject } =
      await venueOfAna();

    const { sessionId, billId } = await paidOnTable("1");
    const before = await sessionBill(sessionId);

    venueObject.clock.set(nextMorning);

    const answered = await corrected(
      billId,
      correction({ kind: "price-fix", amount: -8000 }, "  Iced tea was free ")
    );

    await expect(sessionBill(sessionId)).resolves.toStrictEqual(answered);
    // The paid Lines and total stay; the Correction comes after them.
    expect([answered.lines, answered.total]).toStrictEqual([
      before.lines,
      before.total,
    ]);
    expect(
      Option.map(answered.paid, (paid) => ({
        payments: paid.payments,
        correctedTotal: paid.correctedTotal,
        takenIn: paid.takenIn,
        corrections: paid.corrections.map((made) => ({
          correction: made.correction,
          reason: made.reason,
          businessDay: made.businessDay,
          correctedAt: DateTime.formatIso(made.correctedAt),
          correctedByName: made.correctedByName,
        })),
      }))
    ).toStrictEqual(
      Option.map(before.paid, (paid) => ({
        payments: paid.payments,
        correctedTotal: 38_000,
        takenIn: 46_000,
        corrections: [
          {
            correction: { kind: "price-fix", amount: -8000 },
            reason: "Iced tea was free",
            businessDay: "2026-12-12",
            correctedAt: "2026-12-12T03:00:00.000Z",
            correctedByName: Option.some("ana@example.com"),
          },
        ],
      }))
    );
  });

  it("never changes the paid Bill's Lines, Payments or row", async () => {
    const { paidOnTable, corrected, rowsOf } = await venueOfAna();

    const { billId } = await paidOnTable("1");
    const lines = rowsOf("SELECT * FROM bill_lines ORDER BY position");
    const payments = rowsOf("SELECT * FROM payments ORDER BY id");
    const bills = rowsOf("SELECT * FROM bills");

    await corrected(
      billId,
      correction({ kind: "refund", method: "Cash", amount: 8000 })
    );
    await corrected(
      billId,
      correction({ kind: "price-fix", amount: -8000 }, "Tea was free", 1)
    );

    expect(rowsOf("SELECT * FROM bill_lines ORDER BY position")).toStrictEqual(
      lines
    );
    expect(rowsOf("SELECT * FROM payments ORDER BY id")).toStrictEqual(
      payments
    );
    expect(rowsOf("SELECT * FROM bills")).toStrictEqual(bills);
  });

  it("writes BillCorrected.v1 with who, when, the Bill, the amounts and the methods", async () => {
    const { paidOnTable, corrected, eventsOf, venueObject, anaId } =
      await venueOfAna();

    const { sessionId, billId } = await paidOnTable("1");

    venueObject.clock.set(nextMorning);

    const answered = await corrected(
      billId,
      correction({ kind: "refund", method: "cash", amount: 6000 })
    );

    const correctionId = Option.getOrThrow(
      Option.flatMap(answered.paid, (paid) =>
        Option.fromUndefinedOr(paid.corrections[0]?.correctionId)
      )
    );

    expect(eventsOf("BillCorrected.v1")).toStrictEqual([
      {
        actor_id: anaId(),
        occurred_at: "2026-12-12T03:00:00.000Z",
        payload: {
          correctionId,
          billId,
          sessionId,
          businessDay: "2026-12-12",
          billBusinessDay: "2026-12-11",
          // The Venue's own spelling of the Payment method.
          correction: { kind: "refund", method: "Cash", amount: 6000 },
          reason: "Coffee was cold",
          total: 46_000,
        },
      },
    ]);
  });

  it("of a Counter sale names no Session", async () => {
    const { paidCounterSale, corrected, eventsOf } = await venueOfAna();

    const sale = await paidCounterSale("Bar");

    await corrected(
      sale.billId,
      correction({ kind: "price-fix", amount: 2000 }, "Charged too little")
    );

    expect(eventsOf("BillCorrected.v1")).toMatchObject([
      { payload: { sessionId: null, total: 10_000 } },
    ]);
  });

  it("records an extra Payment, which a later change of method can move", async () => {
    const { paidOnTable, corrected } = await venueOfAna();

    const { billId } = await paidOnTable("1");

    const once = await corrected(
      billId,
      correction({ kind: "extra-payment", method: "QRIS", amount: 2000 })
    );

    const extra = Option.getOrThrow(
      Option.flatMap(once.paid, (paid) =>
        Option.fromUndefinedOr(paid.paymentsInForce[1])
      )
    );

    const twice = await corrected(
      billId,
      correction(
        { kind: "payment-method", paymentId: extra.paymentId, method: "Cash" },
        "Paid in cash, not QRIS",
        1
      )
    );

    expect(
      Option.map(twice.paid, (paid) => ({
        takenIn: paid.takenIn,
        inForce: paid.paymentsInForce.map((payment) => [
          payment.method,
          payment.amount,
        ]),
        last: paid.corrections.at(-1)?.correction,
      }))
    ).toStrictEqual(
      Option.some({
        takenIn: 48_000,
        inForce: [
          ["Cash", 50_000],
          ["Cash", 2000],
        ],
        last: {
          kind: "payment-method",
          paymentId: extra.paymentId,
          previous: "QRIS",
          method: "Cash",
          amount: 2000,
        },
      })
    );
  });

  it("changes the Payment method of a Payment, and refuses the same method", async () => {
    const { paidOnTable, corrected, sendCorrection, sessionBill } =
      await venueOfAna();

    const { sessionId, billId } = await paidOnTable("1");
    const bill = await sessionBill(sessionId);

    const paymentId = Option.getOrThrow(
      Option.flatMap(bill.paid, (paid) =>
        Option.fromUndefinedOr(paid.payments[0]?.paymentId)
      )
    );

    await expect(
      refusalOf(
        await sendCorrection(
          billId,
          correction({ kind: "payment-method", paymentId, method: "cash" })
        )
      )
    ).resolves.toStrictEqual({
      status: 422,
      _tag: "CorrectionRefused",
      problem: "same-method",
    });

    const answered = await corrected(
      billId,
      correction({ kind: "payment-method", paymentId, method: "E-wallet" })
    );

    expect(
      Option.map(answered.paid, (paid) => [
        paid.payments.map((payment) => payment.method),
        paid.paymentsInForce.map((payment) => payment.method),
        paid.takenIn,
      ])
    ).toStrictEqual(Option.some([["Cash"], ["E-wallet"], 46_000]));
  });

  it("refuses a Payment the Bill doesn't have, and a method the Venue doesn't accept", async () => {
    const { paidOnTable, sendCorrection } = await venueOfAna();

    const { billId } = await paidOnTable("1");

    await expect(
      refusalOf(
        await sendCorrection(
          billId,
          correction({
            kind: "payment-method",
            paymentId: "no-such-payment",
            method: "QRIS",
          })
        )
      )
    ).resolves.toMatchObject({ status: 422, problem: "payment-not-found" });
    await expect(
      refusalOf(
        await sendCorrection(
          billId,
          correction({ kind: "refund", method: "Card", amount: 1000 })
        )
      )
    ).resolves.toMatchObject({ status: 422, problem: "method-not-accepted" });
  });

  it("refuses a price fix that takes the total below Rp0", async () => {
    const { paidOnTable, sendCorrection, rowsOf } = await venueOfAna();

    const { billId } = await paidOnTable("1");

    await expect(
      refusalOf(
        await sendCorrection(
          billId,
          correction({ kind: "price-fix", amount: -46_001 })
        )
      )
    ).resolves.toStrictEqual({
      status: 422,
      _tag: "CorrectionRefused",
      problem: "below-zero",
    });
    expect(rowsOf("SELECT * FROM corrections")).toStrictEqual([]);
  });

  it("refuses a Bill corrected on another tablet since the Member saw it", async () => {
    const { paidOnTable, corrected, sendCorrection, eventsOf } =
      await venueOfAna();

    const { billId } = await paidOnTable("1");
    const body = correction({ kind: "refund", method: "Cash", amount: 1000 });

    await corrected(billId, body);

    await expect(
      refusalOf(await sendCorrection(billId, body))
    ).resolves.toStrictEqual({
      status: 409,
      _tag: "BillCorrectionsChanged",
    });
    expect(eventsOf("BillCorrected.v1")).toHaveLength(1);
  });

  it.each([
    {
      why: "no reason",
      body: { corrections: 0, correction: { kind: "price-fix", amount: 1 } },
    },
    {
      why: "a blank reason",
      body: correction({ kind: "price-fix", amount: 1 }, "   "),
    },
    {
      why: "a reason of 201 characters",
      body: correction({ kind: "price-fix", amount: 1 }, "R".repeat(201)),
    },
    {
      why: "a price fix of Rp0",
      body: correction({ kind: "price-fix", amount: 0 }),
    },
    {
      why: "a refund in parts of a rupiah",
      body: correction({ kind: "refund", method: "Cash", amount: 10.5 }),
    },
  ])("refuses $why", async ({ body }) => {
    const { paidOnTable, sendCorrection, eventsOf } = await venueOfAna();

    const { billId } = await paidOnTable("1");
    const response = await sendCorrection(billId, body);

    expect(response.status).toBe(400);
    expect(eventsOf("BillCorrected.v1")).toStrictEqual([]);
  });

  it("takes a reason of 200 characters", async () => {
    const { paidOnTable, corrected } = await venueOfAna();

    const { billId } = await paidOnTable("1");

    const answered = await corrected(
      billId,
      correction({ kind: "price-fix", amount: 1 }, "R".repeat(200))
    );

    expect(
      Option.map(answered.paid, (paid) => paid.corrections[0]?.reason.length)
    ).toStrictEqual(Option.some(200));
  });

  it("refuses a Bill that isn't paid yet", async () => {
    const { playedOn, sendCorrection } = await venueOfAna();

    const { billId } = await playedOn("1");

    await expect(
      refusalOf(
        await sendCorrection(
          billId,
          correction({ kind: "price-fix", amount: -1000 })
        )
      )
    ).resolves.toStrictEqual({
      status: 403,
      _tag: "NotAllowed",
      reason: "bill-not-paid",
      permission: null,
    });
  });

  it("refuses an unknown Bill", async () => {
    const { sendCorrection } = await venueOfAna();

    await expect(
      refusalOf(
        await sendCorrection(
          "no-such-bill",
          correction({ kind: "price-fix", amount: -1000 })
        )
      )
    ).resolves.toStrictEqual({ status: 404, _tag: "BillNotFound" });
  });

  it("needs correct-bills, which the Cashier Role starts without", async () => {
    const { paidOnTable, sendCorrection, corrected, memberWith, grant } =
      await venueOfAna();

    const { billId } = await paidOnTable("1");
    const dewi = await memberWith("dewi@example.com", "Cashier");
    const body = correction({ kind: "refund", method: "Cash", amount: 1000 });

    await expect(
      refusalOf(await sendCorrection(billId, body, dewi))
    ).resolves.toStrictEqual({
      status: 403,
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "correct-bills",
    });

    grant("Cashier", ["correct-bills"]);

    const answered = await corrected(billId, body, dewi);

    expect(
      Option.map(answered.paid, (paid) =>
        paid.corrections.map((made) => made.correctedByName)
      )
    ).toStrictEqual(Option.some([Option.some("dewi@example.com")]));
  });
});

describe("a refund", () => {
  it("can't make the Bill pay out more than it took in: the Payments less change", async () => {
    const { paidOnTable, sendCorrection, corrected } = await venueOfAna();

    const { billId } = await paidOnTable("1");

    // Rp50,000 in cash less Rp4,000 change: Rp46,000 taken in.
    await expect(
      refusalOf(
        await sendCorrection(
          billId,
          correction({ kind: "refund", method: "Cash", amount: 46_001 })
        )
      )
    ).resolves.toStrictEqual({
      status: 422,
      _tag: "CorrectionRefused",
      problem: "refund-too-large",
    });

    const answered = await corrected(
      billId,
      correction({ kind: "refund", method: "Cash", amount: 46_000 })
    );

    expect(Option.map(answered.paid, (paid) => paid.takenIn)).toStrictEqual(
      Option.some(0)
    );
  });

  it("counts earlier refunds and extra Payments", async () => {
    const { paidOnTable, sendCorrection, corrected } = await venueOfAna();

    const { billId } = await paidOnTable("1");

    await corrected(
      billId,
      correction({ kind: "refund", method: "Cash", amount: 40_000 })
    );
    await corrected(
      billId,
      correction(
        { kind: "extra-payment", method: "QRIS", amount: 1000 },
        "Paid more",
        1
      )
    );

    // Rp46,000 less Rp40,000 plus Rp1,000: Rp7,000 left to refund.
    await expect(
      refusalOf(
        await sendCorrection(
          billId,
          correction(
            { kind: "refund", method: "Cash", amount: 7001 },
            "Again",
            2
          )
        )
      )
    ).resolves.toMatchObject({ status: 422, problem: "refund-too-large" });
    await corrected(
      billId,
      correction({ kind: "refund", method: "QRIS", amount: 7000 }, "Again", 2)
    );
  });

  it("counts what was collected of a Balance owed", async () => {
    const { playedOn, pay, app, base, ana, sendCorrection, corrected } =
      await venueOfAna();

    const { billId } = await playedOn("1");

    // Rp30,000 at checkout, Rp16,000 kept as Budi's Balance owed.
    const paid = await pay(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 30_000 }],
      tip: 0,
      shortfall: { kind: "balance-owed", customerName: "Budi", note: null },
    });

    const owedId = Option.getOrThrow(
      Option.flatMap(paid.paid, (bill) =>
        Option.map(bill.balanceOwed, (owed) => owed.balanceOwedId)
      )
    );

    const collected = await app.call(
      `${base}/balances-owed/${owedId}/collect`,
      { cookie: ana, body: { left: 16_000, method: "QRIS", amount: 6000 } }
    );

    expect(collected.status).toBe(200);

    await expect(
      refusalOf(
        await sendCorrection(
          billId,
          correction({ kind: "refund", method: "Cash", amount: 36_001 })
        )
      )
    ).resolves.toMatchObject({ status: 422, problem: "refund-too-large" });

    const answered = await corrected(
      billId,
      correction({ kind: "refund", method: "Cash", amount: 36_000 })
    );

    expect(Option.map(answered.paid, (bill) => bill.takenIn)).toStrictEqual(
      Option.some(0)
    );
  });

  it("can move a collection of a Balance owed to another Payment method", async () => {
    const { playedOn, pay, app, base, ana, corrected } = await venueOfAna();

    const { billId } = await playedOn("1");

    const paid = await pay(billId, {
      total: 46_000,
      payments: [],
      tip: 0,
      shortfall: { kind: "balance-owed", customerName: "Budi", note: null },
    });

    const owedId = Option.getOrThrow(
      Option.flatMap(paid.paid, (bill) =>
        Option.map(bill.balanceOwed, (owed) => owed.balanceOwedId)
      )
    );

    await app.call(`${base}/balances-owed/${owedId}/collect`, {
      cookie: ana,
      body: { left: 46_000, method: "Cash", amount: 46_000 },
    });

    const read = await app.call(
      `${base}/sessions/${paid.sessionId.pipe(Option.getOrThrow)}/bill`,
      { cookie: ana }
    );

    const bill = decodeBill(await read.json());

    const paymentId = Option.getOrThrow(
      Option.flatMap(bill.paid, (kept) =>
        Option.fromUndefinedOr(kept.paymentsInForce[0]?.paymentId)
      )
    );

    const answered = await corrected(
      billId,
      correction({ kind: "payment-method", paymentId, method: "QRIS" })
    );

    expect(
      Option.map(answered.paid, (kept) =>
        kept.paymentsInForce.map((payment) => [payment.method, payment.amount])
      )
    ).toStrictEqual(Option.some([["QRIS", 46_000]]));
  });
});

describe("the Business day a Correction counts toward", () => {
  it.each([
    {
      setting: "correction-day",
      at: nextMorning,
      businessDay: "2026-12-12",
    },
    {
      setting: "bill-day",
      at: nextMorning,
      businessDay: "2026-12-11",
    },
    {
      // 02:00 on Saturday in Jakarta: before the 06:00 cutoff, so Friday.
      setting: "correction-day",
      at: "2026-12-11T19:00:00Z",
      businessDay: "2026-12-11",
    },
  ] as const)(
    "is $businessDay under $setting, corrected at $at",
    async ({ setting, at, businessDay }) => {
      const { paidOnTable, corrected, changeSettings, eventsOf, venueObject } =
        await venueOfAna();

      const { billId } = await paidOnTable("1");

      await changeSettings({ correctionsCountToward: setting });
      venueObject.clock.set(at);

      const answered = await corrected(
        billId,
        correction({ kind: "price-fix", amount: -1000 })
      );

      expect(
        Option.map(answered.paid, (paid) => [
          paid.businessDay,
          paid.corrections.map((made) => made.businessDay),
        ])
      ).toStrictEqual(Option.some(["2026-12-11", [businessDay]]));
      expect(eventsOf("BillCorrected.v1")).toMatchObject([
        { payload: { businessDay, billBusinessDay: "2026-12-11" } },
      ]);
    }
  );

  it("keeps the corrected Bill on the Paid Bills page of the day it closed", async () => {
    const { paidOnTable, corrected, paidBills, venueObject } =
      await venueOfAna();

    const { billId } = await paidOnTable("1");

    venueObject.clock.set(nextMorning);

    await corrected(billId, correction({ kind: "price-fix", amount: -6000 }));

    await expect(paidBills()).resolves.toMatchObject({ bills: [] });
    await expect(paidBills("2026-12-11")).resolves.toMatchObject({
      bills: [{ total: 46_000, correctedTotal: 40_000, corrections: 1 }],
    });
  });
});
