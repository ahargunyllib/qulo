import { D1Client } from "@effect/sql-d1";
import {
  BillOrders,
  BillView,
  StartedCounterSale,
  StartedSession,
  VenueTables,
} from "@qulo/api";
import type { BillPaid, VenueEvent } from "@qulo/domain";
import {
  BillId,
  EventId,
  MenuCategory,
  MenuItem,
  Membership,
  ReceiptToken,
  suggestedVenueSettings,
  VenueEvent as VenueEventSchema,
  VenueSettings,
} from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { maxStatementsPerEvent } from "../src/events/handlers.ts";
import type { MessageBody } from "../src/events/message.ts";
import { maxEventsPerMessage } from "../src/events/message.ts";
import * as Mailer from "../src/mail/mailer.ts";
import * as Receipts from "../src/receipts/handler.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { delivery, makeConsumer } from "./support/consumer.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBill = Schema.decodeUnknownSync(BillView);
const decodeOrders = Schema.decodeUnknownSync(BillOrders);
const decodeSale = Schema.decodeUnknownSync(StartedCounterSale);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));
const decodeEvent = Schema.decodeUnknownSync(VenueEventSchema);
const encodeEvent = Schema.encodeSync(VenueEventSchema);

const decodeSent = Schema.decodeUnknownSync(
  Schema.Struct({ venueId: Schema.String, events: Schema.Array(Schema.Json) })
);

/** A request body as a tablet sends it. */
type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

/** The Receipt token of a paid Bill, as the app shows it. */
const tokenOf = (bill: BillView) =>
  Option.getOrThrow(Option.flatMap(bill.paid, (paid) => paid.receiptToken));

/**
 * An evening at Rack & Roll, in Asia/Jakarta, through the HTTP API as the
 * tablets drive it. Regular Tables cost Rp30,000 an hour and Iced tea
 * Rp8,000. Ana is the Owner. Nothing is sent to the queue until the end.
 *
 * - A plays Table 1 from 19:00 to 20:00 with two Iced teas: Rp46,000, paid
 *   with Rp50,000 in cash and Rp4,000 kept as a Tip. The Venue has no
 *   Receipt details yet.
 * - Then Ana sets every Receipt detail.
 * - A Counter sale of two Iced teas, Rp16,000: Budi pays Rp6,000 in cash
 *   and owes Rp10,000, with a note.
 * - At 21:00 Budi pays Rp4,000 by QRIS, and the rest is written off.
 * - A gets a refund of Rp2,000 in cash and a price fix of -Rp1,000.
 */
const evening = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  await app.call("/api/auth/magic-link", {
    body: { email: "ana@example.com" },
  });

  const signInToken = Option.fromNullishOr(
    /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(mail.sent.at(-1)?.text ?? "")
      ?.groups?.token
  ).pipe(Option.getOrThrow);

  const ana = cookieFrom(
    await app.call("/api/auth/magic-link/redeem", {
      body: { token: signInToken },
    })
  );

  const created = await app.call("/api/venues", {
    cookie: ana,
    body: {
      name: "Rack & Roll",
      settings: suggested,
      tableTypes: [{ name: "Regular", tables: ["1", "2"], hourlyRate: 30_000 }],
    },
  });

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  const call = async (
    path: string,
    body?: Json,
    method: "POST" | "PUT" = "POST"
  ) => {
    const response = await app.call(
      path,
      body === undefined ? { cookie: ana } : { cookie: ana, body, method }
    );

    expect(response.status).toBe(200);

    const json: unknown = await response.json();

    return json;
  };

  // Friday 19:00 in Jakarta.
  venueObject.clock.set("2026-12-11T12:00:00Z");

  const drinks = Schema.decodeUnknownSync(MenuCategory)(
    await call(`${base}/menu-categories`, { name: "Drinks" })
  );

  const tea = Schema.decodeUnknownSync(MenuItem)(
    await call(`${base}/menu-items`, {
      name: "Iced tea",
      menuCategoryId: drinks.id,
      price: 8000,
    })
  );

  const { tables } = decodeTables(await call(`${base}/tables`));

  const a = decodeStarted(
    await call(`${base}/sessions`, {
      tableId: tables.find((table) => table.name === "1")?.id ?? "",
      packageId: null,
    })
  );

  decodeOrders(
    await call(`${base}/sessions/${a.sessionId}/orders`, {
      menuItemId: tea.id,
      quantity: 2,
      note: null,
    })
  );

  // 20:00.
  venueObject.clock.set("2026-12-11T13:00:00Z");

  const stopped = await app.call(`${base}/sessions/${a.sessionId}/stop`, {
    cookie: ana,
    method: "POST",
  });

  expect(stopped.status).toBe(200);

  const pay = async (billId: string, body: Json) =>
    decodeBill(await call(`${base}/bills/${billId}/pay`, body));

  const billA = decodeBill(await call(`${base}/sessions/${a.sessionId}/bill`));

  const paidA = await pay(billA.billId, {
    total: 46_000,
    payments: [{ method: "Cash", amount: 50_000 }],
    tip: 4000,
    shortfall: null,
  });

  await call(
    `${base}/settings`,
    {
      ...suggested,
      receiptName: "Rack & Roll Billiards",
      receiptAddress: "Jl. Kaliurang 12, Yogyakarta",
      receiptTaxId: "01.234.567.8-901.000",
      receiptFooter: "Thank you, see you again!",
    },
    "PUT"
  );

  const sale = decodeSale(
    await call(`${base}/counter-sales`, { label: "Bar, Budi" })
  );

  decodeOrders(
    await call(`${base}/counter-sales/${sale.billId}/orders`, {
      menuItemId: tea.id,
      quantity: 2,
      note: null,
    })
  );

  const paidSale = await pay(sale.billId, {
    total: 16_000,
    payments: [{ method: "Cash", amount: 6000 }],
    tip: 0,
    shortfall: {
      kind: "balance-owed",
      customerName: "Budi",
      note: "Pays on Friday",
    },
  });

  // 21:00.
  venueObject.clock.set("2026-12-11T14:00:00Z");

  const owed = Option.getOrThrow(
    Option.flatMap(paidSale.paid, (paid) =>
      Option.map(paid.balanceOwed, (balance) => balance.balanceOwedId)
    )
  );

  await call(`${base}/balances-owed/${owed}/collect`, {
    left: 10_000,
    method: "QRIS",
    amount: 4000,
  });

  await call(`${base}/balances-owed/${owed}/write-off`, {
    left: 6000,
    reason: "Moved away",
  });

  await call(`${base}/bills/${billA.billId}/corrections`, {
    corrections: 0,
    reason: "Spilled tea",
    correction: { kind: "refund", method: "Cash", amount: 2000 },
  });

  await call(`${base}/bills/${billA.billId}/corrections`, {
    corrections: 1,
    reason: "Charged a minute too many",
    correction: { kind: "price-fix", amount: -1000 },
  });

  /** Sends every unsent Event, as the alarms would. */
  const sendAll = async () => {
    const before = venueObject.queue.sends.length;

    while (
      Number(
        venueObject.sqlite
          .prepare(
            "SELECT COUNT(*) AS unsent FROM events WHERE sent_at IS NULL"
          )
          .get()?.unsent
      ) > 0
    ) {
      // oxlint-disable-next-line no-await-in-loop -- one alarm after another
      await venueObject.alarm();
    }

    return venueObject.queue.sends
      .slice(before)
      .flat()
      .map((json): MessageBody => decodeBody(json));
  };

  const messages = await sendAll();

  /** A Receipt as anyone gets it: no cookie. */
  const receipt = async (token: string) =>
    await app.call(`/api/receipts/${token}`);

  const receiptStatus = async (token: string) => {
    const response = await receipt(token);

    return response.status;
  };

  const receiptJson = async (token: string) => {
    const response = await receipt(token);
    const json: unknown = await response.json();

    return json;
  };

  const receiptText = async (token: string) => {
    const response = await receipt(token);

    return await response.text();
  };

  return {
    app,
    ana,
    base,
    venueId: venue.id,
    venueObject,
    messages,
    sendAll,
    receipt,
    receiptStatus,
    receiptJson,
    receiptText,
    pay,
    call,
    tea,
    tables,
    a: { bill: paidA, billId: billA.billId },
    sale: { bill: paidSale, billId: sale.billId },
  };
};

type Evening = Awaited<ReturnType<typeof evening>>;

/** The queue consumer over the app's D1, with the receipts Handler. */
const consumerOf = (world: Evening) => {
  const consumer = makeConsumer(world.app.database, (client) => [
    Receipts.make(client),
  ]);

  return {
    receiveAll: async (bodies: readonly MessageBody[]) => {
      for (const body of bodies) {
        // oxlint-disable-next-line no-await-in-loop -- one message at a time
        const received = await consumer.receive(delivery(body));

        expect(received.retries).toStrictEqual([]);
      }
    },
  };
};

/** Every Event of the evening, each alone in a message, in log order. */
const eachEventOf = (messages: readonly MessageBody[]) =>
  messages.flatMap((body) => {
    const sent = decodeSent(body);

    return sent.events.map((event): MessageBody => ({
      venueId: sent.venueId,
      events: [event],
    }));
  });

/** Every Receipt row in D1, sorted, to compare two runs. */
const rowsOf = (world: Evening) =>
  Object.fromEntries(
    ["receipts", "receipt_history"].map((table) => [
      table,
      world.app.sqlite
        .prepare(`SELECT * FROM ${table}`)
        .all()
        .map((row) => JSON.stringify(row))
        .toSorted(),
    ])
  );

/** The same items in a fixed scrambled order, from a small seeded generator. */
const scrambled = <A>(items: readonly A[], seed: number): A[] => {
  let state = seed;

  const next = () => {
    state = (state * 48_271) % 2_147_483_647;

    return state;
  };

  return items
    .map((item) => ({ item, key: next() }))
    .toSorted((left, right) => left.key - right.key)
    .map(({ item }) => item);
};

describe("A paid Bill's Receipt", () => {
  it("is in the paid Bill at once, with a token of 128 bits for each Bill", async () => {
    const world = await evening();

    const tokens = [tokenOf(world.a.bill), tokenOf(world.sale.bill)];

    for (const token of tokens) {
      expect(Schema.is(ReceiptToken)(token)).toBeTruthy();
      // 22 base64url characters hold 132 bits: the token is 16 bytes.
      expect(Buffer.from(token, "base64url")).toHaveLength(16);
    }

    expect(new Set(tokens).size).toBe(2);

    // Reading the Bill again shows the same token.
    const again = decodeBill(
      await world.call(`${world.base}/counter-sales/${world.sale.billId}/bill`)
    );

    expect(tokenOf(again)).toBe(tokenOf(world.sale.bill));
  });

  it("shows the Bill as paid, then its history, to anyone with the link", async () => {
    const world = await evening();

    await consumerOf(world).receiveAll(world.messages);

    const response = await world.receipt(tokenOf(world.a.bill));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      // Paid before the Venue set any Receipt detail: its own name only.
      venue: {
        name: "Rack & Roll",
        address: null,
        taxId: null,
        footer: null,
      },
      timeZone: "Asia/Jakarta",
      paidAt: "2026-12-11T13:00:00.000Z",
      businessDay: "2026-12-11",
      lines: [
        {
          kind: "table-time",
          label: "Table time",
          tableName: "1",
          startedAt: "2026-12-11T12:00:00.000Z",
          endedAt: "2026-12-11T13:00:00.000Z",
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
      ],
      total: 46_000,
      payments: [{ method: "Cash", amount: 50_000 }],
      change: 0,
      tip: 4000,
      balanceOwed: null,
      writeOff: null,
      history: [
        {
          kind: "refund",
          at: "2026-12-11T14:00:00.000Z",
          method: "Cash",
          amount: 2000,
          total: 46_000,
        },
        {
          kind: "price-fix",
          at: "2026-12-11T14:00:00.000Z",
          amount: -1000,
          total: 45_000,
        },
      ],
    });
  });

  it("prints the Receipt details set when the Bill closed, and a Balance owed's history", async () => {
    const world = await evening();

    await consumerOf(world).receiveAll(world.messages);

    const response = await world.receipt(tokenOf(world.sale.bill));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toStrictEqual({
      venue: {
        name: "Rack & Roll Billiards",
        address: "Jl. Kaliurang 12, Yogyakarta",
        taxId: "01.234.567.8-901.000",
        footer: "Thank you, see you again!",
      },
      timeZone: "Asia/Jakarta",
      paidAt: "2026-12-11T13:00:00.000Z",
      businessDay: "2026-12-11",
      lines: [
        {
          kind: "order",
          label: "Iced tea",
          quantity: 2,
          unitPrice: 8000,
          amount: 16_000,
        },
      ],
      total: 16_000,
      payments: [{ method: "Cash", amount: 6000 }],
      change: 0,
      tip: 0,
      balanceOwed: 10_000,
      writeOff: null,
      history: [
        {
          kind: "collected",
          at: "2026-12-11T14:00:00.000Z",
          method: "QRIS",
          amount: 4000,
          left: 6000,
        },
        {
          kind: "written-off",
          at: "2026-12-11T14:00:00.000Z",
          amount: 6000,
        },
      ],
    });
  });

  it("never changes its paid part when the Venue changes its Receipt details later", async () => {
    const world = await evening();
    const consumer = consumerOf(world);

    await consumer.receiveAll(world.messages);

    const before = await world.receiptJson(tokenOf(world.sale.bill));

    await world.call(
      `${world.base}/settings`,
      { ...suggested, receiptName: "Another name" },
      "PUT"
    );

    await consumer.receiveAll(await world.sendAll());

    const after = await world.receiptJson(tokenOf(world.sale.bill));

    expect(after).toStrictEqual(before);
  });

  it("shows nothing a customer shouldn't see: no Member, customer name, note, reason, id or other Bill", async () => {
    const world = await evening();

    await consumerOf(world).receiveAll(world.messages);

    const bodies = await Promise.all(
      [tokenOf(world.a.bill), tokenOf(world.sale.bill)].map(
        async (token) => await world.receiptText(token)
      )
    );

    for (const body of bodies) {
      expect(body).not.toMatch(
        /ana@example\.com|Budi|Pays on Friday|Moved away|Spilled tea|Charged a minute|Bar, Budi/u
      );
      expect(body).not.toContain(world.venueId);
      expect(body).not.toContain(world.a.billId);
      expect(body).not.toContain(world.sale.billId);
    }
  });

  it("is the same after every Event twice, in any order", async () => {
    const inOrder = await evening();

    await consumerOf(inOrder).receiveAll(inOrder.messages);

    const events = eachEventOf(inOrder.messages);
    const before = rowsOf(inOrder);

    await consumerOf(inOrder).receiveAll(
      // A second consumer: every Event again, scrambled twice over.
      [...scrambled(events, 7), ...scrambled(events, 1234)]
    );

    expect(rowsOf(inOrder)).toStrictEqual(before);

    const counts = inOrder.app.sqlite
      .prepare(
        "SELECT (SELECT COUNT(*) FROM receipts) AS receipts, (SELECT COUNT(*) FROM receipt_history) AS history"
      )
      .get();

    expect({ ...counts }).toStrictEqual({ receipts: 2, history: 4 });
  });

  it("joins its history when a Correction arrives before the Bill's Event", async () => {
    const world = await evening();
    const events = eachEventOf(world.messages);

    // Every Event, newest first: the Corrections and the collection come
    // before `BillPaid.v2`.
    await consumerOf(world).receiveAll(events.toReversed());

    const fresh = await evening();

    await consumerOf(fresh).receiveAll(fresh.messages);

    const inReverse = await world.receiptJson(tokenOf(world.a.bill));
    const inOrder = await fresh.receiptJson(tokenOf(fresh.a.bill));

    expect(inReverse).toStrictEqual(inOrder);
  });

  it("answers 404 until the Receipt arrives, the same as for any unknown token", async () => {
    const world = await evening();

    const pending = await world.receipt(tokenOf(world.a.bill));
    const unknown = await world.receipt("AAAAAAAAAAAAAAAAAAAAAA");
    const malformed = await world.receipt("not-a-token");

    const answers = await Promise.all(
      [pending, unknown, malformed].map(async (response) => ({
        status: response.status,
        body: await response.text(),
      }))
    );

    expect(answers).toStrictEqual(
      Array.from({ length: 3 }, () => ({
        status: 404,
        body: JSON.stringify({ _tag: "ReceiptNotFound" }),
      }))
    );

    await consumerOf(world).receiveAll(world.messages);

    await expect(world.receiptStatus(tokenOf(world.a.bill))).resolves.toBe(200);
    await expect(world.receiptStatus("AAAAAAAAAAAAAAAAAAAAAA")).resolves.toBe(
      404
    );
  });

  it("is gone with its Venue", async () => {
    const world = await evening();

    await consumerOf(world).receiveAll(world.messages);

    const deleted = await world.app.call(world.base, {
      cookie: world.ana,
      method: "DELETE",
      body: { name: "Rack & Roll" },
    });

    expect(deleted.status).toBe(204);
    await expect(world.receiptStatus(tokenOf(world.a.bill))).resolves.toBe(404);
  });

  it("has no token or Receipt for a Bill paid before Receipts", async () => {
    const world = await evening();

    // A Bill paid before #103 kept no token, and its Event was
    // `BillPaid.v1`, which the receipts Handler doesn't want.
    world.venueObject.sqlite
      .prepare("UPDATE bills SET receipt_token = NULL WHERE id = ?")
      .run(world.a.billId);

    const bill = decodeBill(
      await world.call(
        `${world.base}/sessions/${Option.getOrThrow(world.a.bill.sessionId)}/bill`
      )
    );

    expect(
      Option.flatMap(bill.paid, (paid) => paid.receiptToken)
    ).toStrictEqual(Option.none());

    const handler = Receipts.make(
      await Effect.runPromise(
        Effect.provide(
          Effect.map(D1Client.D1Client, (client) => client),
          world.app.database.layer
        )
      )
    );

    expect(handler.wants.has("BillPaid.v1")).toBeFalsy();
    expect(handler.wants.has("BillPaid.v2")).toBeTruthy();
  });

  it("answers one statement for any Event, so the worst message stays a small D1 batch", async () => {
    const world = await evening();

    const handler = Receipts.make(
      await Effect.runPromise(
        Effect.provide(
          Effect.map(D1Client.D1Client, (client) => client),
          world.app.database.layer
        )
      )
    );

    const events = eachEventOf(world.messages).map((body) =>
      decodeEvent(decodeSent(body).events[0])
    );

    const paid = events.find(
      (event): event is BillPaid => event.type === "BillPaid.v2"
    );

    if (paid === undefined) {
      throw new Error("The evening has no paid Bill");
    }

    // A Bill with 200 Lines still writes one row.
    const crowded: BillPaid = {
      ...paid,
      payload: {
        ...paid.payload,
        receipt: {
          ...paid.payload.receipt,
          lines: Array.from({ length: 200 }, (_, index) => ({
            kind: "order" as const,
            label: `Item ${index}`,
            quantity: 1,
            unitPrice: 1000,
            amount: 1000,
          })),
        },
      },
    };

    const statementsOf = async (event: VenueEvent) => {
      const statements = await Effect.runPromise(handler.handle(event));

      return statements.length;
    };

    const counts = await Promise.all(
      [...events, crowded].flatMap((event) =>
        handler.wants.has(event.type) ? [statementsOf(event)] : []
      )
    );

    expect(Math.max(...counts)).toBe(1);
    expect(Math.max(...counts)).toBeLessThanOrEqual(maxStatementsPerEvent);

    // The worst message: as many crowded Bills as a message holds.
    const worst = Array.from({ length: maxEventsPerMessage }, (_, index) => {
      const suffix = index.toString(16).padStart(12, "0");

      return {
        ...crowded,
        id: EventId.make(`${crowded.id.slice(0, 24)}${suffix}`),
        payload: {
          ...crowded.payload,
          billId: BillId.make(
            crowded.payload.billId.replace(/.{12}$/u, suffix)
          ),
          receipt: {
            ...crowded.payload.receipt,
            token: ReceiptToken.make(`${"A".repeat(10)}${suffix}`),
          },
        },
      } satisfies BillPaid;
    });

    await consumerOf(world).receiveAll([
      {
        venueId: world.venueId,
        events: worst.map((event) => encodeEvent(event)),
      },
    ]);

    expect(
      Number(
        world.app.sqlite.prepare("SELECT COUNT(*) AS n FROM receipts").get()?.n
      )
    ).toBe(maxEventsPerMessage);
  });
});
