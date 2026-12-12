/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  BillOrders,
  Board,
  BoardPushJson,
  StartedSession,
  VenueTables,
} from "@qulo/api";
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
import type { BoardSocketStandIn } from "./support/venue-object.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);
const decodeCategory = Schema.decodeUnknownSync(MenuCategory);
const decodeItem = Schema.decodeUnknownSync(MenuItem);
const decodePackage = Schema.decodeUnknownSync(Package);
const decodeOrders = Schema.decodeUnknownSync(BillOrders);
const decodePush = Schema.decodeUnknownSync(BoardPushJson);

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const decodeTag = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

const tagOf = async (response: Response) =>
  decodeTag(await response.json())._tag;

/** 16:00 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1600 = "2026-12-11T09:00:00Z";

/** What a Member sends to add an Order, which a test may make invalid. */
type OrderBody = {
  readonly [Field in "menuItemId" | "quantity" | "note"]?:
    | string
    | number
    | null
    | undefined;
};

/**
 * Ana signs in and creates a Venue with the suggested setup: Regular Tables
 * 1 to 4 at Rp30,000 an hour, in Asia/Jakarta. The Menu has Drinks, with
 * Iced tea at Rp8,000 and Coffee at Rp12,000. The server clock is at 16:00.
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

  const tables = async () => {
    const response = await app.call(`${base}/tables`, { cookie: ana });

    return decodeTables(await response.json());
  };

  const tableId = async (name: string) => {
    const { tables: active } = await tables();
    const found = active.find((table) => table.name === name);

    if (found === undefined) {
      throw new Error(`No Table named ${name}`);
    }

    return found.id;
  };

  const started = async (table: string, packageId: string | null = null) => {
    const response = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: await tableId(table), packageId },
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

  /** Adds "1 hour for Rp25,000" to Regular. */
  const newPackage = async () => {
    const { tableTypes } = await tables();

    const response = await app.call(`${base}/packages`, {
      cookie: ana,
      body: {
        tableTypeId: tableTypes[0]?.id,
        name: "1 hour",
        minutes: 60,
        price: 25_000,
        hourlyRate: 25_000,
      },
    });

    expect(response.status).toBe(200);

    return decodePackage(await response.json());
  };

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

  /** Sends Add Order as it comes. */
  const addOrder = async (sessionId: string, body: OrderBody, cookie = ana) =>
    await app.call(`${base}/sessions/${sessionId}/orders`, { cookie, body });

  /** An Order that must be added, with the Bill's Orders after it. */
  const ordered = async (
    sessionId: string,
    menuItemId: string,
    quantity = 1,
    note: string | null = null
  ) => {
    const response = await addOrder(sessionId, { menuItemId, quantity, note });

    expect(response.status).toBe(200);

    return decodeOrders(await response.json());
  };

  /** Sends Void Order as it comes. */
  const voidOrder = async (
    orderId: string,
    body: { readonly reason?: string },
    cookie = ana
  ) => await app.call(`${base}/orders/${orderId}/void`, { cookie, body });

  const orders = async (sessionId: string, cookie = ana) => {
    const response = await app.call(`${base}/sessions/${sessionId}/orders`, {
      cookie,
    });

    expect(response.status).toBe(200);

    return decodeOrders(await response.json());
  };

  const board = async () => {
    const response = await app.call(`${base}/board`, { cookie: ana });

    expect(response.status).toBe(200);

    return decodeBoard(await response.json());
  };

  /** The payloads of the Events of this type, oldest first. */
  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** Opens a Board socket, as a tablet does. */
  const watch = async (cookie = ana) => {
    const before = venueObject.sockets.length;
    const response = await app.openBoard(venue.id, { cookie });

    expect(response.status).toBe(200);

    const socket = venueObject.sockets[before];

    if (socket === undefined) {
      throw new Error("No socket opened");
    }

    return socket;
  };

  return {
    app,
    venue,
    venueObject,
    ana,
    base,
    memberWith,
    grant,
    started,
    stopped,
    newPackage,
    newItem,
    tea,
    coffee,
    addOrder,
    ordered,
    voidOrder,
    orders,
    board,
    events,
    watch,
  };
};

/** The Orders as a Bill lists them: `quantity × name (amount)`, struck through when voided. */
const listed = (bill: BillOrders) =>
  bill.orders.map(
    (order) =>
      `${order.quantity} × ${order.name} (${order.amount})${
        Option.isSome(order.voided) ? " voided" : ""
      }`
  );

/** The Board in a tablet socket's last message. */
const lastBoard = (socket: BoardSocketStandIn) =>
  decodePush(socket.received.at(-1) ?? "").board;

describe("every Session has one Bill", () => {
  it("opens the Bill when the Session starts, with no Orders", async () => {
    const { started, orders, venueObject } = await venueOfAna();
    const session = await started("1");

    const bill = await orders(session.sessionId);

    expect(bill).toMatchObject({
      sessionId: Option.some(session.sessionId),
      orders: [],
      total: 0,
    });
    expect(
      venueObject.sqlite
        .prepare("SELECT id, session_id FROM bills")
        .all()
        .map((row) => ({ ...row }))
    ).toStrictEqual([{ id: bill.billId, session_id: session.sessionId }]);
  });

  it("answers an unknown Session with 404", async () => {
    const { app, base, ana, tea, addOrder } = await venueOfAna();

    const read = await app.call(`${base}/sessions/no-such-session/orders`, {
      cookie: ana,
    });

    expect(read.status).toBe(404);
    await expect(tagOf(read)).resolves.toBe("SessionNotFound");

    const added = await addOrder("no-such-session", {
      menuItemId: tea.id,
      quantity: 1,
    });

    expect(added.status).toBe(404);
    await expect(tagOf(added)).resolves.toBe("SessionNotFound");
  });
});

describe("Add an Order", () => {
  it("copies the Menu item's name and price, and records it", async () => {
    const { started, ordered, tea, coffee, events } = await venueOfAna();
    const session = await started("1");

    await ordered(session.sessionId, tea.id, 2, "  No sugar ");

    const bill = await ordered(session.sessionId, coffee.id);

    expect(listed(bill)).toStrictEqual([
      "2 × Iced tea (16000)",
      "1 × Coffee (12000)",
    ]);
    expect(bill.total).toBe(28_000);
    expect(bill.orders[0]?.note).toStrictEqual(Option.some("No sugar"));
    expect(bill.orders[1]?.note).toStrictEqual(Option.none());
    expect(events("OrderAdded.v1")).toStrictEqual([
      {
        orderId: bill.orders[0]?.orderId,
        billId: bill.billId,
        sessionId: session.sessionId,
        menuItemId: tea.id,
        name: "Iced tea",
        unitPrice: 8000,
        quantity: 2,
        note: "No sugar",
      },
      {
        orderId: bill.orders[1]?.orderId,
        billId: bill.billId,
        sessionId: session.sessionId,
        menuItemId: coffee.id,
        name: "Coffee",
        unitPrice: 12_000,
        quantity: 1,
        note: null,
      },
    ]);
  });

  it("keeps the Order as it was when the Menu item is edited or archived", async () => {
    const { app, base, ana, started, ordered, orders, tea, coffee } =
      await venueOfAna();

    const session = await started("1");

    await ordered(session.sessionId, tea.id, 2);
    await ordered(session.sessionId, coffee.id);

    const edited = await app.call(`${base}/menu-items/${tea.id}`, {
      cookie: ana,
      method: "PUT",
      body: {
        name: "Iced lemon tea",
        menuCategoryId: tea.menuCategoryId,
        price: 10_000,
      },
    });

    expect(edited.status).toBe(200);

    const archived = await app.call(`${base}/menu-items/${coffee.id}/archive`, {
      cookie: ana,
      method: "POST",
    });

    expect(archived.status).toBe(204);

    const bill = await orders(session.sessionId);

    expect(listed(bill)).toStrictEqual([
      "2 × Iced tea (16000)",
      "1 × Coffee (12000)",
    ]);
    expect(bill.total).toBe(28_000);
  });

  it("orders the new price after an edit", async () => {
    const { app, base, ana, started, ordered, tea } = await venueOfAna();
    const session = await started("1");

    await app.call(`${base}/menu-items/${tea.id}`, {
      cookie: ana,
      method: "PUT",
      body: {
        name: "Iced tea",
        menuCategoryId: tea.menuCategoryId,
        price: 9000,
      },
    });

    const bill = await ordered(session.sessionId, tea.id);

    expect(listed(bill)).toStrictEqual(["1 × Iced tea (9000)"]);
  });

  it("refuses a sold-out Menu item, and takes it once it is back", async () => {
    const { app, base, ana, started, addOrder, ordered, tea, events } =
      await venueOfAna();

    const session = await started("1");

    const setAvailable = async (available: boolean) => {
      const response = await app.call(
        `${base}/menu-items/${tea.id}/availability`,
        { cookie: ana, method: "PUT", body: { available } }
      );

      expect(response.status).toBe(200);
    };

    await setAvailable(false);

    const refused = await addOrder(session.sessionId, {
      menuItemId: tea.id,
      quantity: 1,
    });

    expect(refused.status).toBe(409);
    await expect(tagOf(refused)).resolves.toBe("MenuItemSoldOut");
    expect(events("OrderAdded.v1")).toStrictEqual([]);

    await setAvailable(true);

    await expect(ordered(session.sessionId, tea.id)).resolves.toMatchObject({
      total: 8000,
    });
  });

  it("refuses an archived or unknown Menu item", async () => {
    const { app, base, ana, started, addOrder, coffee, events } =
      await venueOfAna();

    const session = await started("1");

    await app.call(`${base}/menu-items/${coffee.id}/archive`, {
      cookie: ana,
      method: "POST",
    });

    for (const menuItemId of [coffee.id, "no-such-item"]) {
      // oxlint-disable-next-line no-await-in-loop -- one at a time
      const refused = await addOrder(session.sessionId, {
        menuItemId,
        quantity: 1,
      });

      expect(refused.status).toBe(404);
      // oxlint-disable-next-line no-await-in-loop -- one at a time
      await expect(tagOf(refused)).resolves.toBe("MenuItemNotFound");
    }

    expect(events("OrderAdded.v1")).toStrictEqual([]);
  });

  it.each([
    { why: "a quantity of 0", body: { quantity: 0 } },
    { why: "a quantity of 100", body: { quantity: 100 } },
    { why: "part of one", body: { quantity: 1.5 } },
    { why: "no quantity", body: { quantity: undefined } },
    { why: "a 101-character note", body: { note: "x".repeat(101) } },
    { why: "a blank note", body: { note: "  " } },
  ])("refuses $why with 400", async ({ body }) => {
    const { started, addOrder, tea, events } = await venueOfAna();
    const session = await started("1");

    const refused = await addOrder(session.sessionId, {
      menuItemId: tea.id,
      quantity: 2,
      ...body,
    });

    expect(refused.status).toBe(400);
    expect(events("OrderAdded.v1")).toStrictEqual([]);
  });

  it("takes a quantity of 1 or 99 and a 100-character note", async () => {
    const { started, ordered, tea } = await venueOfAna();
    const session = await started("1");

    await ordered(session.sessionId, tea.id, 1);

    const bill = await ordered(session.sessionId, tea.id, 99, "x".repeat(100));

    expect(listed(bill)).toStrictEqual([
      "1 × Iced tea (8000)",
      "99 × Iced tea (792000)",
    ]);
  });

  it("adds to a Playing Session, one at Time's up and one awaiting payment", async () => {
    const { venueObject, started, stopped, newPackage, ordered, tea, board } =
      await venueOfAna();

    const hour = await newPackage();
    const playing = await started("1");
    const timesUp = await started("2", hour.id);
    const awaiting = await started("3");

    venueObject.clock.advance(61);
    await stopped(awaiting.sessionId);

    const read = await board();

    expect(read.tables.map((table) => table.status)).toStrictEqual([
      "playing",
      "times-up",
      "free",
      "free",
    ]);

    for (const session of [playing, timesUp, awaiting]) {
      // oxlint-disable-next-line no-await-in-loop -- one at a time
      await expect(ordered(session.sessionId, tea.id)).resolves.toMatchObject({
        total: 8000,
      });
    }
  });

  it("refuses an Order once the Bill is paid, even for the Owner", async () => {
    const { venueObject, started, stopped, addOrder, tea, events } =
      await venueOfAna();

    const session = await started("1");

    await stopped(session.sessionId);

    // Checkout (#84) pays a Bill. Until then, mark it paid by hand.
    venueObject.sqlite
      .prepare("UPDATE bills SET paid_at = ? WHERE session_id = ?")
      .run("2026-12-11T09:30:00.000Z", session.sessionId);

    const refused = await addOrder(session.sessionId, {
      menuItemId: tea.id,
      quantity: 1,
    });

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "bill-paid",
      permission: null,
    });
    expect(events("OrderAdded.v1")).toStrictEqual([]);
  });
});

describe("Void an Order", () => {
  it("keeps it on record, with who, when and why, and stops billing it", async () => {
    const { venueObject, started, ordered, voidOrder, tea, coffee, events } =
      await venueOfAna();

    const session = await started("1");

    await ordered(session.sessionId, tea.id, 2);

    const before = await ordered(session.sessionId, coffee.id);
    const [, coffeeOrder] = before.orders;

    if (coffeeOrder === undefined) {
      throw new Error("No Coffee Order");
    }

    venueObject.clock.advance(5);

    const response = await voidOrder(coffeeOrder.orderId, {
      reason: "  Customer changed their mind ",
    });

    expect(response.status).toBe(200);

    const bill = decodeOrders(await response.json());

    expect(listed(bill)).toStrictEqual([
      "2 × Iced tea (16000)",
      "1 × Coffee (12000) voided",
    ]);
    expect(bill.total).toBe(16_000);
    expect(
      Option.map(bill.orders[1]?.voided ?? Option.none(), (voided) => ({
        at: DateTime.formatIso(voided.voidedAt),
        reason: voided.reason,
      }))
    ).toStrictEqual(
      Option.some({
        at: "2026-12-11T09:05:00.000Z",
        reason: "Customer changed their mind",
      })
    );
    expect(events("OrderVoided.v1")).toStrictEqual([
      {
        orderId: coffeeOrder.orderId,
        billId: bill.billId,
        sessionId: session.sessionId,
        menuItemId: coffeeOrder.menuItemId,
        name: "Coffee",
        unitPrice: 12_000,
        quantity: 1,
        reason: "Customer changed their mind",
      },
    ]);
  });

  it.each([
    { why: "no reason", body: {} },
    { why: "a blank reason", body: { reason: "   " } },
    { why: "a 201-character reason", body: { reason: "x".repeat(201) } },
  ])("refuses $why with 400", async ({ body }) => {
    const { started, ordered, voidOrder, tea, events } = await venueOfAna();
    const session = await started("1");
    const bill = await ordered(session.sessionId, tea.id);

    const refused = await voidOrder(bill.orders[0]?.orderId ?? "", body);

    expect(refused.status).toBe(400);
    expect(events("OrderVoided.v1")).toStrictEqual([]);
  });

  it("takes a 200-character reason", async () => {
    const { started, ordered, voidOrder, tea } = await venueOfAna();
    const session = await started("1");
    const bill = await ordered(session.sessionId, tea.id);

    const voided = await voidOrder(bill.orders[0]?.orderId ?? "", {
      reason: "x".repeat(200),
    });

    expect(voided.status).toBe(200);
  });

  it("refuses an Order voided already, and an unknown one", async () => {
    const { started, ordered, voidOrder, tea, events } = await venueOfAna();
    const session = await started("1");
    const bill = await ordered(session.sessionId, tea.id);
    const orderId = bill.orders[0]?.orderId ?? "";

    const first = await voidOrder(orderId, { reason: "Spilled" });
    const again = await voidOrder(orderId, { reason: "Spilled" });
    const unknown = await voidOrder("no-such-order", { reason: "Spilled" });

    expect([first.status, again.status, unknown.status]).toStrictEqual([
      200, 409, 404,
    ]);
    await expect(
      Promise.all([tagOf(again), tagOf(unknown)])
    ).resolves.toStrictEqual(["OrderAlreadyVoided", "OrderNotFound"]);
    expect(events("OrderVoided.v1")).toHaveLength(1);
  });

  it("voids on a Session awaiting payment", async () => {
    const { started, stopped, ordered, voidOrder, tea } = await venueOfAna();
    const session = await started("1");
    const bill = await ordered(session.sessionId, tea.id);

    await stopped(session.sessionId);

    const voided = await voidOrder(bill.orders[0]?.orderId ?? "", {
      reason: "Never served",
    });

    expect(voided.status).toBe(200);
  });

  it("refuses once the Bill is paid, even for the Owner", async () => {
    const { venueObject, started, stopped, ordered, voidOrder, tea, events } =
      await venueOfAna();

    const session = await started("1");
    const bill = await ordered(session.sessionId, tea.id);

    await stopped(session.sessionId);
    venueObject.sqlite
      .prepare("UPDATE bills SET paid_at = ? WHERE id = ?")
      .run("2026-12-11T09:30:00.000Z", bill.billId);

    const refused = await voidOrder(bill.orders[0]?.orderId ?? "", {
      reason: "Never served",
    });

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "bill-paid",
      permission: null,
    });
    expect(events("OrderVoided.v1")).toStrictEqual([]);
  });
});

describe("food and drinks on the Board", () => {
  it("shows each Session's total on its card and its Awaiting payment row", async () => {
    const {
      venueObject,
      started,
      stopped,
      ordered,
      voidOrder,
      tea,
      coffee,
      board,
    } = await venueOfAna();

    const one = await started("1");
    const two = await started("2");

    await ordered(one.sessionId, tea.id, 2);

    const voided = await ordered(one.sessionId, coffee.id);

    await voidOrder(voided.orders[1]?.orderId ?? "", { reason: "Spilled" });
    await ordered(two.sessionId, coffee.id, 3);
    venueObject.clock.advance(30);
    await stopped(two.sessionId);

    const read = await board();

    expect(
      read.tables.map((table) =>
        Option.map(table.session, (session) => session.ordersTotal)
      )
    ).toStrictEqual([
      Option.some(16_000),
      Option.none(),
      Option.none(),
      Option.none(),
    ]);
    expect(
      read.awaitingPayment.map((session) => [
        session.sessionId,
        session.ordersTotal,
      ])
    ).toStrictEqual([[two.sessionId, 36_000]]);
  });

  it("shows Rp0 for a Session with no Orders", async () => {
    const { started, board } = await venueOfAna();

    await started("1");

    const { tables } = await board();
    const [table] = tables;

    expect(
      Option.map(table?.session ?? Option.none(), (s) => s.ordersTotal)
    ).toStrictEqual(Option.some(0));
  });

  it("pushes every change to every tablet", async () => {
    const { ana, memberWith, watch, started, ordered, voidOrder, tea } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");
    const session = await started("1");
    const tablets = [await watch(ana), await watch(budi)];

    const totals = () =>
      tablets.map((tablet) =>
        Option.flatMap(
          Option.fromUndefinedOr(lastBoard(tablet).tables[0]),
          (table) => Option.map(table.session, (s) => s.ordersTotal)
        )
      );

    const bill = await ordered(session.sessionId, tea.id, 2);

    expect(totals()).toStrictEqual([Option.some(16_000), Option.some(16_000)]);

    await voidOrder(bill.orders[0]?.orderId ?? "", { reason: "Spilled" });

    expect(totals()).toStrictEqual([Option.some(0), Option.some(0)]);
    // The first Board on connect, then one push for each change.
    expect(tablets.map((tablet) => tablet.received.length)).toStrictEqual([
      3, 3,
    ]);
  });

  it("pushes nothing after a refused Order", async () => {
    const { watch, started, addOrder } = await venueOfAna();
    const session = await started("1");
    const tablet = await watch();

    const refused = await addOrder(session.sessionId, {
      menuItemId: "no-such-item",
      quantity: 1,
    });

    expect(refused.status).toBe(404);
    expect(tablet.received).toHaveLength(1);
  });
});

describe("Permissions", () => {
  it("lets any Member read the Orders, even one whose Role holds no Permission", async () => {
    const { memberWith, grant, started, ordered, orders, tea } =
      await venueOfAna();

    const session = await started("1");

    await ordered(session.sessionId, tea.id);

    const budi = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", []);

    await expect(orders(session.sessionId, budi)).resolves.toMatchObject({
      total: 8000,
    });
  });

  it("answers a Venue the User isn't a Member of with 404", async () => {
    const { base, started } = await venueOfAna();
    const session = await started("1");
    const other = await venueOfAna();

    const response = await other.app.call(
      `${base}/sessions/${session.sessionId}/orders`,
      { cookie: other.ana }
    );

    expect(response.status).toBe(404);
  });

  it("lets a Cashier, who holds add-orders and void-orders, add and void", async () => {
    const { memberWith, started, addOrder, voidOrder, tea } =
      await venueOfAna();

    const cashier = await memberWith("budi@example.com", "Cashier");
    const session = await started("1");

    const added = await addOrder(
      session.sessionId,
      { menuItemId: tea.id, quantity: 1 },
      cashier
    );

    expect(added.status).toBe(200);

    const bill = decodeOrders(await added.json());

    const voided = await voidOrder(
      bill.orders[0]?.orderId ?? "",
      { reason: "Spilled" },
      cashier
    );

    expect(voided.status).toBe(200);
  });

  it("refuses a Member without add-orders with 403", async () => {
    const { memberWith, grant, started, addOrder, tea, events } =
      await venueOfAna();

    const lead = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", ["void-orders"]);

    const session = await started("1");

    const refused = await addOrder(
      session.sessionId,
      { menuItemId: tea.id, quantity: 1 },
      lead
    );

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "add-orders",
    });
    expect(events("OrderAdded.v1")).toStrictEqual([]);
  });

  it("refuses a Member without void-orders with 403", async () => {
    const { memberWith, grant, started, ordered, voidOrder, tea, events } =
      await venueOfAna();

    const runner = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", ["add-orders"]);

    const session = await started("1");
    const bill = await ordered(session.sessionId, tea.id);

    const refused = await voidOrder(
      bill.orders[0]?.orderId ?? "",
      { reason: "Spilled" },
      runner
    );

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "void-orders",
    });
    expect(events("OrderVoided.v1")).toStrictEqual([]);
  });

  it("refuses in the VenueObject too, when D1 still says the Member may", async () => {
    const {
      memberWith,
      venueObject,
      started,
      ordered,
      addOrder,
      voidOrder,
      tea,
      events,
    } = await venueOfAna();

    const cashier = await memberWith("budi@example.com", "Cashier");
    const session = await started("1");
    const bill = await ordered(session.sessionId, tea.id);

    // The Role lost both in the VenueObject; D1's copy is behind.
    venueObject.sqlite
      .prepare(
        "UPDATE roles SET permissions = '[\"start-sessions\"]' WHERE name = 'Cashier'"
      )
      .run();

    const added = await addOrder(
      session.sessionId,
      { menuItemId: tea.id, quantity: 1 },
      cashier
    );

    const voided = await voidOrder(
      bill.orders[0]?.orderId ?? "",
      { reason: "Spilled" },
      cashier
    );

    expect([added.status, voided.status]).toStrictEqual([403, 403]);
    expect(events("OrderAdded.v1")).toHaveLength(1);
    expect(events("OrderVoided.v1")).toStrictEqual([]);
  });

  it("leaves no D1 rows behind: only the VenueObject reads Orders", async () => {
    const { venueObject, started, ordered, voidOrder, tea } =
      await venueOfAna();

    const session = await started("1");
    const bill = await ordered(session.sessionId, tea.id);

    await voidOrder(bill.orders[0]?.orderId ?? "", { reason: "Spilled" });

    const behind = venueObject.sqlite
      .prepare("SELECT COUNT(*) AS count FROM d1_behind")
      .get();

    expect(Number(behind?.count)).toBe(0);
  });
});

describe("the migration to Bills", () => {
  const migrations = path.join(import.meta.dirname, "../venue-migrations");
  const files = readdirSync(migrations).toSorted();
  const bills = files.indexOf("0011_orders.sql");

  const apply = (db: DatabaseSync, file: string) => {
    db.exec(readFileSync(path.join(migrations, file), "utf-8"));
  };

  it("opens a Bill for every Session that started before it", () => {
    const db = new DatabaseSync(":memory:");

    for (const file of files.slice(0, bills)) {
      apply(db, file);
    }

    db.exec(`
      INSERT INTO sessions (id, kind, started_at, started_by, stopped_at)
        VALUES ('session-1', 'open', '2026-12-11T09:00:00.000Z', 'user-ana',
                '2026-12-11T10:00:00.000Z'),
               ('session-2', 'open', '2026-12-11T09:30:00.000Z', 'user-ana',
                NULL);`);

    for (const file of files.slice(bills)) {
      apply(db, file);
    }

    const rows = db
      .prepare(
        "SELECT id, session_id, opened_at, paid_at FROM bills ORDER BY session_id"
      )
      .all();

    expect(
      rows.map((row) => ({
        // A random id: 32 hexadecimal digits.
        id: /^[\da-f]{32}$/u.test(String(row.id)),
        session_id: row.session_id,
        opened_at: row.opened_at,
        paid_at: row.paid_at,
      }))
    ).toStrictEqual([
      {
        id: true,
        session_id: "session-1",
        opened_at: "2026-12-11T09:00:00.000Z",
        paid_at: null,
      },
      {
        id: true,
        session_id: "session-2",
        opened_at: "2026-12-11T09:30:00.000Z",
        paid_at: null,
      },
    ]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  });
});
