import type { BalanceOwedHistory } from "@qulo/api";
import {
  BillOrders,
  BillView,
  Board,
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
const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeSale = Schema.decodeUnknownSync(StartedCounterSale);
const decodeTables = Schema.decodeUnknownSync(VenueTables);
const decodeOrders = Schema.decodeUnknownSync(BillOrders);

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

/** 16:00 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1600 = "2026-12-11T09:00:00Z";

/** An instant on 11 December 2026, from `HH:MM` in UTC. */
const utc = (time: string) => `2026-12-11T${time}:00.000Z`;

/** A Balance owed as a paid Bill shows it, without its generated id. */
const owedOf = ({ balanceOwedId: _, ...owed }: BalanceOwedHistory) => owed;

/** Each Line as `kind label amount`. */
const linesOf = (bill: BillView) =>
  bill.lines.map((line) => `${line.kind} ${line.label} ${line.amount}`);

/**
 * Ana signs in and creates a Venue with the suggested settings, in
 * Asia/Jakarta: Regular Tables 1 to 4 at Rp30,000 an hour. The Menu has
 * Drinks, with Iced tea at Rp8,000 and Coffee at Rp12,000. The server clock
 * is at 16:00.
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

  const tableId = async (name: string) => {
    const response = await app.call(`${base}/tables`, { cookie: ana });
    const { tables } = decodeTables(await response.json());
    const found = tables.find((table) => table.name === name);

    if (found === undefined) {
      throw new Error(`No Table named ${name}`);
    }

    return found.id;
  };

  const addedCategory = await app.call(`${base}/menu-categories`, {
    cookie: ana,
    body: { name: "Drinks" },
  });

  const drinks = Schema.decodeUnknownSync(MenuCategory)(
    await addedCategory.json()
  );

  const newItem = async (name: string, price: number) => {
    const response = await app.call(`${base}/menu-items`, {
      cookie: ana,
      body: { name, menuCategoryId: drinks.id, price },
    });

    expect(response.status).toBe(200);

    return Schema.decodeUnknownSync(MenuItem)(await response.json());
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

  const started = async (table: string) => {
    const response = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: await tableId(table), packageId: null },
    });

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  const stopped = async (sessionId: string) => {
    const response = await app.call(`${base}/sessions/${sessionId}/stop`, {
      cookie: ana,
      method: "POST",
    });

    expect(response.status).toBe(200);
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

  const newSale = async () => {
    const response = await app.call(`${base}/counter-sales`, {
      cookie: ana,
      body: { label: "Bar, Budi" },
    });

    expect(response.status).toBe(200);

    return decodeSale(await response.json());
  };

  /** A Bill that must be read. */
  const bill = async (
    of: { readonly sessionId: string } | { readonly billId: string }
  ) => {
    const response = await app.call(
      "sessionId" in of
        ? `${base}/sessions/${of.sessionId}/bill`
        : `${base}/counter-sales/${of.billId}/bill`,
      { cookie: ana }
    );

    expect(response.status).toBe(200);

    return decodeBill(await response.json());
  };

  const board = async () => {
    const response = await app.call(`${base}/board`, { cookie: ana });

    expect(response.status).toBe(200);

    return decodeBoard(await response.json());
  };

  /** Pays a Bill, as it comes. */
  const sendPayment = async (
    billId: string,
    body: {
      readonly total: unknown;
      readonly payments: unknown;
      readonly tip?: unknown;
      readonly shortfall?: unknown;
    },
    cookie = ana
  ) =>
    await app.call(`${base}/bills/${billId}/pay`, {
      cookie,
      body: { tip: 0, shortfall: null, ...body },
    });

  /** A payment that must go through: the paid Bill it answers. */
  const paid = async (
    billId: string,
    body: Parameters<typeof sendPayment>[1],
    cookie = ana
  ) => {
    const response = await sendPayment(billId, body, cookie);

    expect(response.status).toBe(200);

    return decodeBill(await response.json());
  };

  /** Every BillPaid Event, oldest first, as written. */
  const paidEvents = () =>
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
          "SELECT actor_id, occurred_at, payload FROM events WHERE type = 'BillPaid.v2' ORDER BY id"
        )
        .all()
    );

  /** How many rows a table of the VenueObject holds. */
  const count = (table: string) =>
    Schema.decodeUnknownSync(Schema.Struct({ n: Schema.Number }))(
      venueObject.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()
    ).n;

  return {
    app,
    ana,
    base,
    venueObject,
    memberWith,
    grant,
    changeSettings,
    started,
    stopped,
    ordered,
    newSale,
    bill,
    board,
    sendPayment,
    paid,
    paidEvents,
    count,
    tea,
    coffee,
  };
};

/**
 * Table 1 from 16:00 to 17:00, with two Iced teas: Rp30,000 of table time
 * and Rp16,000 of food and drinks, Rp46,000 in all, awaiting payment.
 */
const awaitingPayment = async () => {
  const venue = await venueOfAna();
  const session = await venue.started("1");
  const { billId } = await venue.ordered(session, venue.tea.id, 2);

  venue.venueObject.clock.advance(60);
  await venue.stopped(session.sessionId);

  return { ...venue, session, billId };
};

describe("paying a Bill in full", () => {
  it("closes it with each Payment, and takes it off Awaiting payment", async () => {
    const { session, billId, paid, bill, board } = await awaitingPayment();

    const answered = await paid(billId, {
      total: 46_000,
      payments: [
        { method: "Cash", amount: 30_000 },
        { method: "QRIS", amount: 16_000 },
      ],
    });

    expect(answered).toStrictEqual(await bill(session));
    expect(answered.total).toBe(46_000);
    expect(
      Option.map(answered.paid, (done) => ({
        paidAt: DateTime.formatIso(done.paidAt),
        paidByName: done.paidByName,
        businessDay: done.businessDay,
        payments: done.payments.map(({ method, amount }) => [method, amount]),
        change: done.change,
        tip: done.tip,
        balanceOwed: done.balanceOwed,
        writeOff: done.writeOff,
      }))
    ).toStrictEqual(
      Option.some({
        paidAt: utc("10:00"),
        paidByName: Option.some("ana@example.com"),
        businessDay: "2026-12-11",
        payments: [
          ["Cash", 30_000],
          ["QRIS", 16_000],
        ],
        change: 0,
        tip: 0,
        balanceOwed: Option.none(),
        writeOff: Option.none(),
      })
    );
    const after = await board();

    expect(after.awaitingPayment).toStrictEqual([]);
  });

  it("closes a Counter sale, which leaves Awaiting payment", async () => {
    const { newSale, ordered, coffee, paid, bill, board } = await venueOfAna();

    const sale = await newSale();

    await ordered(sale, coffee.id);

    const before = await board();

    expect(before.counterSales).toHaveLength(1);

    const answered = await paid(sale.billId, {
      total: 12_000,
      payments: [{ method: "E-wallet", amount: 12_000 }],
    });

    expect(linesOf(answered)).toStrictEqual(["order Coffee 12000"]);
    expect(answered.sessionId).toStrictEqual(Option.none());
    await expect(bill(sale)).resolves.toStrictEqual(answered);
    const after = await board();

    expect(after.counterSales).toStrictEqual([]);
  });
});

describe("a Bill paid too much", () => {
  it("gives the extra back as change", async () => {
    const { session, billId, paid, bill } = await awaitingPayment();

    await paid(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 50_000 }],
    });

    const shown = await bill(session);

    expect(
      Option.map(shown.paid, ({ change, tip }) => ({
        change,
        tip,
      }))
    ).toStrictEqual(Option.some({ change: 4000, tip: 0 }));
  });

  it("keeps the extra as a Tip, with any Payment method", async () => {
    const { billId, paid } = await awaitingPayment();

    const answered = await paid(billId, {
      total: 46_000,
      payments: [{ method: "QRIS", amount: 50_000 }],
      tip: 4000,
    });

    expect(
      Option.map(answered.paid, ({ change, tip }) => ({ change, tip }))
    ).toStrictEqual(Option.some({ change: 0, tip: 4000 }));
  });

  it("refuses a Tip of more than the extra, and writes nothing", async () => {
    const { billId, sendPayment, paidEvents, count } = await awaitingPayment();

    const response = await sendPayment(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 50_000 }],
      tip: 5000,
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 422,
      _tag: "PaymentRefused",
      problem: "tip-too-large",
    });
    expect(paidEvents()).toStrictEqual([]);
    expect(count("payments")).toBe(0);
  });
});

describe("a Bill paid too little", () => {
  it("is refused when nothing says what happens to the rest", async () => {
    const { billId, sendPayment } = await awaitingPayment();

    const response = await sendPayment(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 30_000 }],
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 422,
      _tag: "PaymentRefused",
      problem: "short",
    });
  });

  it("keeps the rest as a Balance owed under the customer's name, and counts as closed", async () => {
    const { session, billId, paid, board, venueObject } =
      await awaitingPayment();

    const answered = await paid(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 30_000 }],
      shortfall: {
        kind: "balance-owed",
        customerName: " Budi ",
        note: "Pays on Friday",
      },
    });

    expect(
      Option.map(answered.paid, (done) => Option.map(done.balanceOwed, owedOf))
    ).toStrictEqual(
      Option.some(
        Option.some({
          customerName: "Budi",
          note: Option.some("Pays on Friday"),
          amount: 16_000,
          left: 16_000,
          collections: [],
          writeOff: Option.none(),
          settledAt: Option.none(),
        })
      )
    );
    expect(
      venueObject.sqlite
        .prepare(
          "SELECT customer_name, note, amount, bill_id FROM balances_owed"
        )
        .all()
        .map((row) => ({ ...row }))
    ).toStrictEqual([
      {
        customer_name: "Budi",
        note: "Pays on Friday",
        amount: 16_000,
        bill_id: billId,
      },
    ]);
    const after = await board();

    expect(after.awaitingPayment.map((row) => row.sessionId)).not.toContain(
      session.sessionId
    );
  });

  it("keeps a Balance owed with no Payment and no note", async () => {
    const { billId, paid } = await awaitingPayment();

    const answered = await paid(billId, {
      total: 46_000,
      payments: [],
      shortfall: { kind: "balance-owed", customerName: "Budi" },
    });

    expect(
      Option.map(answered.paid, (done) => [
        done.payments,
        Option.map(done.balanceOwed, owedOf),
      ])
    ).toStrictEqual(
      Option.some([
        [],
        Option.some({
          customerName: "Budi",
          note: Option.none(),
          amount: 46_000,
          left: 46_000,
          collections: [],
          writeOff: Option.none(),
          settledAt: Option.none(),
        }),
      ])
    );
  });

  it.each([
    { why: "with no customer name", customerName: "  " },
    { why: "with a name of 81 characters", customerName: "B".repeat(81) },
  ])("refuses a Balance owed $why", async ({ customerName }) => {
    const { billId, sendPayment } = await awaitingPayment();

    const response = await sendPayment(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 30_000 }],
      shortfall: { kind: "balance-owed", customerName, note: null },
    });

    expect(response.status).toBe(400);
  });

  it("gives up the rest as a Write-off with a reason", async () => {
    const { billId, paid, venueObject } = await awaitingPayment();

    const answered = await paid(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 45_000 }],
      shortfall: { kind: "write-off", reason: "Short on change" },
    });

    expect(Option.map(answered.paid, (done) => done.writeOff)).toStrictEqual(
      Option.some(Option.some({ amount: 1000, reason: "Short on change" }))
    );
    expect(
      venueObject.sqlite
        .prepare("SELECT amount, reason, bill_id FROM write_offs")
        .all()
        .map((row) => ({ ...row }))
    ).toStrictEqual([
      { amount: 1000, reason: "Short on change", bill_id: billId },
    ]);
  });

  it("refuses a Balance owed or a Write-off on a Bill paid in full", async () => {
    const { billId, sendPayment } = await awaitingPayment();

    const response = await sendPayment(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 46_000 }],
      shortfall: { kind: "write-off", reason: "Just because" },
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 422,
      _tag: "PaymentRefused",
      problem: "not-short",
    });
  });

  it.each([
    {
      shortfall: { kind: "balance-owed", customerName: "Budi", note: null },
      permission: "record-balances-owed",
    },
    {
      shortfall: { kind: "write-off", reason: "Short on change" },
      permission: "record-write-offs",
    },
  ])(
    "takes $permission for a $shortfall.kind, which a Cashier starts without",
    async ({ shortfall, permission }) => {
      const { billId, sendPayment, memberWith, grant, paidEvents } =
        await awaitingPayment();

      const budi = await memberWith("budi@example.com", "Cashier");

      const body = {
        total: 46_000,
        payments: [{ method: "Cash", amount: 30_000 }],
        shortfall,
      };

      await expect(
        refusalOf(await sendPayment(billId, body, budi))
      ).resolves.toStrictEqual({
        status: 403,
        _tag: "NotAllowed",
        reason: "missing-permission",
        permission,
      });
      expect(paidEvents()).toStrictEqual([]);

      grant("Cashier", ["record-payments", permission]);

      const granted = await sendPayment(billId, body, budi);

      expect(granted.status).toBe(200);
    }
  );
});

describe("a Payment's method", () => {
  it("is copied, so renaming or removing it later never changes the Payment", async () => {
    const { session, billId, paid, bill, changeSettings } =
      await awaitingPayment();

    await paid(billId, {
      total: 46_000,
      payments: [
        { method: "qris", amount: 40_000 },
        { method: "E-wallet", amount: 6000 },
      ],
    });

    await changeSettings({ paymentMethods: ["Cash", "QRIS BCA"] });

    const shown = await bill(session);

    expect(
      Option.map(shown.paid, (done) =>
        done.payments.map((payment) => payment.method)
      )
    ).toStrictEqual(Option.some(["QRIS", "E-wallet"]));
    expect(shown.paymentMethods).toStrictEqual(["Cash", "QRIS BCA"]);
  });

  it("must be one the Venue accepts", async () => {
    const { billId, sendPayment } = await awaitingPayment();

    const response = await sendPayment(billId, {
      total: 46_000,
      payments: [{ method: "Card", amount: 46_000 }],
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 422,
      _tag: "PaymentRefused",
      problem: "method-not-accepted",
    });
  });

  it("is offered from the Venue's list on an unpaid Bill", async () => {
    const { session, bill } = await awaitingPayment();

    const shown = await bill(session);

    expect(shown.paymentMethods).toStrictEqual(["Cash", "QRIS", "E-wallet"]);
  });
});

/** Paid with service charge 10%, tax 11% and rounding to Rp1,000. */
const paidWithCharges = async () => {
  const venue = await awaitingPayment();

  await venue.changeSettings({
    serviceCharge: 1000,
    tax: 1100,
    totalRounding: 1000,
  });

  const before = await venue.bill(venue.session);

  expect(linesOf(before)).toStrictEqual([
    "table-time Table time 30000",
    "order Iced tea 16000",
    "service-charge Service charge 10% 4600",
    "tax Tax 11% 5566",
    "total-rounding Rounding -166",
  ]);

  await venue.paid(venue.billId, {
    total: 56_000,
    payments: [{ method: "Cash", amount: 56_000 }],
  });

  return { ...venue, before };
};

describe("a paid Bill", () => {
  it("keeps its Lines as they were paid when the Venue settings change", async () => {
    const { session, bill, changeSettings, before } = await paidWithCharges();

    await changeSettings({
      serviceCharge: 0,
      tax: 500,
      pricesIncludeTax: true,
      totalRounding: "none",
      roundingStep: 60,
    });

    const after = await bill(session);

    expect(after.lines).toStrictEqual(before.lines);
    expect([after.tableTime, after.orders, after.total]).toStrictEqual([
      30_000, 16_000, 56_000,
    ]);
    expect(after.estimate).toBeFalsy();
    expect(DateTime.formatIso(after.pricedAt)).toBe(utc("10:00"));
  });

  it("can't be paid again: the second tablet is refused", async () => {
    const { billId, sendPayment, paidEvents, count } = await paidWithCharges();

    const again = await sendPayment(billId, {
      total: 56_000,
      payments: [{ method: "Cash", amount: 56_000 }],
    });

    await expect(refusalOf(again)).resolves.toStrictEqual({
      status: 409,
      _tag: "BillAlreadyPaid",
    });
    expect(paidEvents()).toHaveLength(1);
    expect(count("payments")).toBe(1);
  });

  it("refuses every change but a Correction", async () => {
    const { app, ana, base, session, billId, tea, venueObject } =
      await paidWithCharges();

    const orderId = Schema.decodeUnknownSync(
      Schema.Struct({ id: Schema.String })
    )(venueObject.sqlite.prepare("SELECT id FROM orders").get()).id;

    const attempts: readonly (readonly [string, unknown])[] = [
      [
        `sessions/${session.sessionId}/orders`,
        { menuItemId: tea.id, quantity: 1, note: null },
      ],
      [`orders/${orderId}/void`, { reason: "Spilled" }],
      [
        `orders/${orderId}/override`,
        { unitPrice: 1000, quantity: 1, reason: "Happy hour" },
      ],
      [
        `bills/${billId}/discount`,
        { discount: { percent: 1000 }, reason: "Regular" },
      ],
      [
        `bills/${billId}/lines`,
        {
          line: { kind: "table-time", segmentId: session.segmentId },
          amount: 1000,
          reason: "Light was out",
        },
      ],
      [
        `sessions/${session.sessionId}/times`,
        {
          changes: [
            { segmentId: session.segmentId, edge: "end", at: utc("09:30") },
          ],
          reason: "Forgot to stop",
        },
      ],
    ];

    const refusals = await Promise.all(
      attempts.map(
        async ([path, body]) =>
          await refusalOf(
            await app.call(`${base}/${path}`, { cookie: ana, body })
          )
      )
    );

    for (const refusal of refusals) {
      expect(refusal).toMatchObject({ status: 403, reason: "bill-paid" });
    }
  });
});

describe("paying is one Command", () => {
  it("refuses a Session that still plays", async () => {
    const { started, ordered, tea, sendPayment, count } = await venueOfAna();
    const session = await started("2");
    const { billId } = await ordered(session, tea.id);

    const response = await sendPayment(billId, {
      total: 8000,
      payments: [{ method: "Cash", amount: 8000 }],
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 409,
      _tag: "SessionStillPlaying",
    });
    expect(count("payments")).toBe(0);
  });

  it("refuses a total the Bill no longer has, and writes nothing", async () => {
    const { billId, sendPayment, ordered, session, coffee, paidEvents, count } =
      await awaitingPayment();

    // Another tablet adds a Coffee after this one showed Rp46,000.
    await ordered(session, coffee.id);

    const response = await sendPayment(billId, {
      total: 46_000,
      payments: [{ method: "Cash", amount: 46_000 }],
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 409,
      _tag: "BillTotalChanged",
    });
    expect(paidEvents()).toStrictEqual([]);
    expect([count("payments"), count("bill_lines")]).toStrictEqual([0, 0]);
  });

  it("needs record-payments", async () => {
    const { billId, sendPayment, memberWith, grant } = await awaitingPayment();

    const budi = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", ["add-orders"]);

    const response = await sendPayment(
      billId,
      { total: 46_000, payments: [{ method: "Cash", amount: 46_000 }] },
      budi
    );

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 403,
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "record-payments",
    });
  });

  it("refuses an unknown Bill", async () => {
    const { sendPayment } = await venueOfAna();

    const response = await sendPayment("no-such-bill", {
      total: 0,
      payments: [],
    });

    await expect(refusalOf(response)).resolves.toStrictEqual({
      status: 404,
      _tag: "BillNotFound",
    });
  });

  it("writes BillPaid.v2 with what the reports and the Receipt need", async () => {
    const venue = await awaitingPayment();
    const { session, billId, ordered, coffee, venueObject } = venue;

    const withCoffee = await ordered(session, coffee.id);

    const coffeeId =
      withCoffee.orders.find((order) => order.name === "Coffee")?.orderId ?? "";

    await venue.app.call(`${venue.base}/orders/${coffeeId}/void`, {
      cookie: venue.ana,
      body: { reason: "Spilled" },
    });

    await venue.changeSettings({
      serviceCharge: 1000,
      tax: 1100,
      totalRounding: 1000,
    });

    const discounted = await venue.app.call(
      `${venue.base}/bills/${billId}/discount`,
      {
        cookie: venue.ana,
        body: { discount: { amount: 4600 }, reason: "Regular" },
      }
    );

    expect(discounted.status).toBe(200);

    const answered = await venue.paid(billId, {
      total: 51_000,
      payments: [
        { method: "Cash", amount: 40_000 },
        { method: "QRIS", amount: 15_000 },
      ],
      tip: 2000,
    });

    const [event] = venue.paidEvents();

    const payments = Option.match(answered.paid, {
      onNone: () => [],
      onSome: (done) => done.payments,
    });

    // Rp46,000 less Rp4,600: Rp3,000 of it on table time (P9). Service
    // charge is 10% of Rp41,400, tax 11% of that and the service, and
    // Rp50,549 rounds to Rp51,000. Rp55,000 paid leaves Rp4,000 over.
    expect(event).toStrictEqual({
      actor_id: Option.getOrThrow(answered.paid).paidBy,
      occurred_at: utc("10:00"),
      payload: {
        billId,
        sessionId: session.sessionId,
        businessDay: "2026-12-11",
        sales: { tableTime: 27_000, foodAndDrinks: 14_400 },
        discount: 4600,
        serviceCharge: 4140,
        tax: 5009,
        taxIncluded: false,
        rounding: 451,
        total: 51_000,
        orders: [
          {
            orderId: withCoffee.orders[0]?.orderId,
            menuItemId: venue.tea.id,
            name: "Iced tea",
            unitPrice: 8000,
            quantity: 2,
          },
        ],
        payments: payments.map((payment) => ({
          paymentId: payment.paymentId,
          method: payment.method,
          amount: payment.amount,
        })),
        change: 2000,
        tip: 2000,
        balanceOwed: null,
        writeOff: null,
        // The Receipt: its token, kept on the Bill, the Venue's Receipt
        // details now, and the paid Lines as it prints them.
        receipt: {
          token: Option.getOrThrow(
            Option.flatMap(answered.paid, (done) => done.receiptToken)
          ),
          venue: {
            name: "Rack & Roll",
            address: null,
            taxId: null,
            footer: null,
          },
          timeZone: "Asia/Jakarta",
          lines: [
            {
              kind: "table-time",
              label: "Table time",
              tableName: "1",
              startedAt: "2026-12-11T09:00:00.000Z",
              endedAt: "2026-12-11T10:00:00.000Z",
              minutes: 60,
              billedMinutes: 60,
              amount: 30_000,
            },
            {
              kind: "order",
              label: "Iced tea",
              quantity: 2,
              unitPrice: 8000,
              amount: 16_000,
            },
            { kind: "discount", label: "Discount", amount: -4600 },
            {
              kind: "service-charge",
              label: "Service charge 10%",
              amount: 4140,
            },
            { kind: "tax", label: "Tax 11%", included: false, amount: 5009 },
            { kind: "total-rounding", label: "Rounding", amount: 451 },
          ],
        },
      },
    });
    expect(payments.map((payment) => payment.method)).toStrictEqual([
      "Cash",
      "QRIS",
    ]);
    expect({
      ...venueObject.sqlite
        .prepare("SELECT business_day, receipt_token FROM bills WHERE id = ?")
        .get(billId),
    }).toStrictEqual({
      business_day: "2026-12-11",
      receipt_token: Option.getOrNull(
        Option.flatMap(answered.paid, (done) => done.receiptToken)
      ),
    });
  });
});

describe("the Business day a Bill closes on", () => {
  it.each([
    {
      name: "before the 06:00 cutoff in Jakarta counts toward the day before",
      paidAt: "2026-12-11T19:00:00Z",
      settings: {},
      businessDay: "2026-12-11",
    },
    {
      name: "after the 06:00 cutoff in Jakarta counts toward that day",
      paidAt: "2026-12-11T23:30:00Z",
      settings: {},
      businessDay: "2026-12-12",
    },
    {
      name: "with a 00:00 cutoff, the calendar day",
      paidAt: "2026-12-11T19:00:00Z",
      settings: { businessDayCutoff: 0 },
      businessDay: "2026-12-12",
    },
    {
      name: "in Makassar's time zone, an hour ahead of Jakarta",
      paidAt: "2026-12-11T22:30:00Z",
      settings: { timeZone: "Asia/Makassar" },
      businessDay: "2026-12-12",
    },
    {
      name: "in Jakarta at the same instant",
      paidAt: "2026-12-11T22:30:00Z",
      settings: {},
      businessDay: "2026-12-11",
    },
  ])("$name", async ({ paidAt, settings, businessDay }) => {
    const { newSale, ordered, tea, paid, changeSettings, venueObject } =
      await venueOfAna();

    await changeSettings(settings);

    const sale = await newSale();

    await ordered(sale, tea.id);
    venueObject.clock.set(paidAt);

    const answered = await paid(sale.billId, {
      total: 8000,
      payments: [{ method: "Cash", amount: 8000 }],
    });

    expect(Option.map(answered.paid, (done) => done.businessDay)).toStrictEqual(
      Option.some(businessDay)
    );
  });
});
