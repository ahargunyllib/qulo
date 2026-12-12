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
  MenuCategory,
  MenuItem,
  Membership,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { expect } from "vite-plus/test";

import type { MessageBody } from "../../src/events/message.ts";
import * as Mailer from "../../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./app.ts";
import { seedMember } from "./members.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBill = Schema.decodeUnknownSync(BillView);
const decodeOrders = Schema.decodeUnknownSync(BillOrders);
const decodeMoved = Schema.decodeUnknownSync(MovedSession);
const decodeSale = Schema.decodeUnknownSync(StartedCounterSale);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** A request body as a tablet sends it. */
type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

export const friday = BusinessDay.make("2026-12-11");
export const saturday = BusinessDay.make("2026-12-12");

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
export const night = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  /** Signs the email in through a Magic link, and answers its cookie. */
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

  return {
    app,
    ana,
    signIn,
    memberWith,
    changeSettings,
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

export type Night = Awaited<ReturnType<typeof night>>;
