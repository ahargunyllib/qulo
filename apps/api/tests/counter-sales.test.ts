import {
  BillOrders,
  Board,
  BoardPushJson,
  CancelledCounterSale,
  StartedCounterSale,
  StartedSession,
  VenueTables,
} from "@qulo/api";
import type { OpenCounterSale } from "@qulo/api";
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
import type { BoardSocketStandIn } from "./support/venue-object.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedCounterSale);
const decodeCancelled = Schema.decodeUnknownSync(CancelledCounterSale);
const decodeSession = Schema.decodeUnknownSync(StartedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);
const decodeCategory = Schema.decodeUnknownSync(MenuCategory);
const decodeItem = Schema.decodeUnknownSync(MenuItem);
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

/** The status a request answers with. */
const statusOf = async (pending: Promise<Response>) => {
  const response = await pending;

  return response.status;
};

/** 16:00 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1600 = "2026-12-11T09:00:00Z";

/**
 * Ana signs in and creates a Venue with the suggested setup: Regular Tables
 * 1 to 4. The Menu has Drinks, with Iced tea at Rp8,000 and Coffee at
 * Rp12,000. The server clock is at 16:00.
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

  /** Sends Start Counter Sale as it comes. */
  const start = async (body: { readonly label?: unknown }, cookie = ana) =>
    await app.call(`${base}/counter-sales`, { cookie, body });

  /** A Counter sale that must start. */
  const started = async (label: string | null = null) => {
    const response = await start({ label });

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  /** Sends Cancel Counter Sale as it comes. */
  const cancel = async (billId: string, cookie = ana) =>
    await app.call(`${base}/counter-sales/${billId}/cancel`, {
      cookie,
      method: "POST",
    });

  /** Sends Add Order on a Counter sale as it comes. */
  const addOrder = async (
    billId: string,
    body: { readonly menuItemId: string; readonly quantity: number },
    cookie = ana
  ) =>
    await app.call(`${base}/counter-sales/${billId}/orders`, { cookie, body });

  /** An Order that must be added, with the Counter sale's Orders after it. */
  const ordered = async (billId: string, menuItemId: string, quantity = 1) => {
    const response = await addOrder(billId, { menuItemId, quantity });

    expect(response.status).toBe(200);

    return decodeOrders(await response.json());
  };

  /** Sends Void Order as it comes. */
  const voidOrder = async (orderId: string, cookie = ana) =>
    await app.call(`${base}/orders/${orderId}/void`, {
      cookie,
      body: { reason: "Customer changed their mind" },
    });

  /** Sends Read Orders on a Counter sale as it comes. */
  const readOrders = async (billId: string, cookie = ana) =>
    await app.call(`${base}/counter-sales/${billId}/orders`, { cookie });

  const board = async () => {
    const response = await app.call(`${base}/board`, { cookie: ana });

    expect(response.status).toBe(200);

    return decodeBoard(await response.json());
  };

  /** Starts an Open session on Table 1. */
  const sessionStarted = async () => {
    const listed = await app.call(`${base}/tables`, { cookie: ana });
    const tables = decodeTables(await listed.json());

    const response = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: tables.tables[0]?.id, packageId: null },
    });

    expect(response.status).toBe(200);

    return decodeSession(await response.json());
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

  /** Sets the Minimum charge, and which Sessions it applies to. */
  const minimumCharge = async (amount: number, appliesTo: string) => {
    const response = await app.call(`${base}/settings`, {
      cookie: ana,
      method: "PUT",
      body: {
        ...suggested,
        minimumCharge: amount,
        minimumChargeAppliesTo: appliesTo,
      },
    });

    expect(response.status).toBe(200);
  };

  return {
    venueObject,
    ana,
    minimumCharge,
    memberWith,
    grant,
    tea,
    coffee,
    start,
    started,
    cancel,
    addOrder,
    ordered,
    voidOrder,
    readOrders,
    board,
    sessionStarted,
    events,
    watch,
  };
};

/** An open Counter sale as the "Awaiting payment" list shows it. */
const row = (sale: OpenCounterSale) => ({
  billId: sale.billId,
  label: Option.getOrNull(sale.label),
  billedOrders: sale.billedOrders,
  ordersTotal: sale.ordersTotal,
});

/** The Board in a tablet socket's last message. */
const lastBoard = (socket: BoardSocketStandIn) =>
  decodePush(socket.received.at(-1) ?? "").board;

describe("Start a Counter sale", () => {
  it("opens a Bill with no Session, with its trimmed label, and records it", async () => {
    const { venueObject, started, events, board } = await venueOfAna();

    const sale = await started("  Bar, Budi ");

    expect(sale).toStrictEqual({
      billId: sale.billId,
      label: Option.some("Bar, Budi"),
      openedAt: DateTime.makeUnsafe(at1600),
    });
    expect(
      venueObject.sqlite
        .prepare(
          "SELECT session_id, label, opened_at, paid_at, cancelled_at FROM bills"
        )
        .all()
        .map((found) => ({ ...found }))
    ).toStrictEqual([
      {
        session_id: null,
        label: "Bar, Budi",
        opened_at: "2026-12-11T09:00:00.000Z",
        paid_at: null,
        cancelled_at: null,
      },
    ]);
    expect(events("CounterSaleStarted.v1")).toStrictEqual([
      { billId: sale.billId, label: "Bar, Budi" },
    ]);

    const read = await board();

    expect({
      listed: read.counterSales.map(row),
      openedAt: read.counterSales[0]?.openedAt,
      more: read.moreCounterSales,
    }).toStrictEqual({
      listed: [
        {
          billId: sale.billId,
          label: "Bar, Budi",
          billedOrders: 0,
          ordersTotal: 0,
        },
      ],
      openedAt: DateTime.makeUnsafe(at1600),
      more: false,
    });
  });

  it.each([
    { why: "no label", body: { label: null } },
    { why: "a label left out", body: {} },
  ])("takes $why", async ({ body }) => {
    const { start, events } = await venueOfAna();

    const response = await start(body);

    expect(response.status).toBe(200);
    expect(decodeStarted(await response.json()).label).toStrictEqual(
      Option.none()
    );
    expect(events("CounterSaleStarted.v1")).toMatchObject([{ label: null }]);
  });

  it("takes a 40-character label", async () => {
    const { start } = await venueOfAna();

    const response = await start({ label: "x".repeat(40) });

    expect(response.status).toBe(200);
  });

  it.each([
    { why: "a 41-character label", label: "x".repeat(41) },
    { why: "a blank label", label: "   " },
    { why: "a label that isn't text", label: 4 },
  ])("refuses $why with 400", async ({ label }) => {
    const { start, events } = await venueOfAna();

    const response = await start({ label });

    expect(response.status).toBe(400);
    expect(events("CounterSaleStarted.v1")).toStrictEqual([]);
  });

  it("lists the open Counter sales newest first, beside the stopped Sessions", async () => {
    const { venueObject, started, board } = await venueOfAna();

    const first = await started("Bar");

    venueObject.clock.advance(1);

    const second = await started();

    const read = await board();

    expect(read.counterSales.map((sale) => sale.billId)).toStrictEqual([
      second.billId,
      first.billId,
    ]);
    expect(read.awaitingPayment).toStrictEqual([]);
  });

  it("lists the 10 newest, and says there are more", async () => {
    const { venueObject, started, board } = await venueOfAna();
    const ids: string[] = [];

    for (let count = 0; count < 11; count += 1) {
      // oxlint-disable-next-line no-await-in-loop -- in order, so ids grow
      const sale = await started(`Sale ${count + 1}`);

      ids.push(sale.billId);
      venueObject.clock.advance(1);
    }

    const read = await board();

    expect(read.counterSales.map((sale) => sale.billId)).toStrictEqual(
      ids.toReversed().slice(0, 10)
    );
    expect(read.moreCounterSales).toBeTruthy();
  });
});

describe("Orders on a Counter sale", () => {
  it("adds and voids Orders as on a Session, with no Session on the Events", async () => {
    const { started, ordered, voidOrder, readOrders, tea, coffee, events } =
      await venueOfAna();

    const sale = await started("Bar");

    await ordered(sale.billId, tea.id, 2);

    const bill = await ordered(sale.billId, coffee.id);

    expect(bill).toMatchObject({
      billId: sale.billId,
      sessionId: Option.none(),
      total: 28_000,
    });

    const voided = await voidOrder(bill.orders[1]?.orderId ?? "");
    const read = await readOrders(sale.billId);

    expect([voided.status, read.status]).toStrictEqual([200, 200]);

    const after = decodeOrders(await read.json());

    expect({
      total: after.total,
      voided: after.orders.map((order) => Option.isSome(order.voided)),
    }).toStrictEqual({ total: 16_000, voided: [false, true] });
    expect(events("OrderAdded.v1")).toMatchObject([
      { billId: sale.billId, sessionId: null, name: "Iced tea", quantity: 2 },
      { billId: sale.billId, sessionId: null, name: "Coffee", quantity: 1 },
    ]);
    expect(events("OrderVoided.v1")).toMatchObject([
      { billId: sale.billId, sessionId: null, name: "Coffee" },
    ]);
  });

  it("shows the food and drinks total and the billed Orders on the Board", async () => {
    const { started, ordered, voidOrder, tea, coffee, board } =
      await venueOfAna();

    const sale = await started("Bar");

    await ordered(sale.billId, tea.id, 2);

    const bill = await ordered(sale.billId, coffee.id);

    await voidOrder(bill.orders[1]?.orderId ?? "");

    const read = await board();

    expect(read.counterSales.map(row)).toStrictEqual([
      {
        billId: sale.billId,
        label: "Bar",
        billedOrders: 1,
        ordersTotal: 16_000,
      },
    ]);
  });

  it.each(["open-sessions", "all-sessions"])(
    "never adds table time or the Minimum charge, when it applies to %s",
    async (appliesTo) => {
      const { venueObject, minimumCharge, started, ordered, tea, board } =
        await venueOfAna();

      await minimumCharge(50_000, appliesTo);

      const sale = await started();

      await ordered(sale.billId, tea.id);
      venueObject.clock.advance(60);

      const read = await board();

      expect(read.counterSales.map(row)).toStrictEqual([
        {
          billId: sale.billId,
          label: null,
          billedOrders: 1,
          ordersTotal: 8000,
        },
      ]);
      expect(read.awaitingPayment).toStrictEqual([]);
      expect(
        read.tables.every((table) => Option.isNone(table.session))
      ).toBeTruthy();
    }
  );

  it("refuses a sold-out Menu item", async () => {
    const { venueObject, started, addOrder, tea } = await venueOfAna();
    const sale = await started();

    venueObject.sqlite
      .prepare("UPDATE menu_items SET available = 0 WHERE id = ?")
      .run(tea.id);

    const refused = await addOrder(sale.billId, {
      menuItemId: tea.id,
      quantity: 1,
    });

    expect(refused.status).toBe(409);
    await expect(tagOf(refused)).resolves.toBe("MenuItemSoldOut");
  });

  it("answers an unknown Counter sale, or a Session's Bill, with 404", async () => {
    const { sessionStarted, readOrders, addOrder, cancel, tea, venueObject } =
      await venueOfAna();

    const session = await sessionStarted();

    const sessionBill = String(
      venueObject.sqlite
        .prepare("SELECT id FROM bills WHERE session_id = ?")
        .get(session.sessionId)?.id
    );

    for (const billId of ["no-such-sale", sessionBill]) {
      const responses = [
        // oxlint-disable-next-line no-await-in-loop -- one at a time
        await readOrders(billId),
        // oxlint-disable-next-line no-await-in-loop -- one at a time
        await addOrder(billId, { menuItemId: tea.id, quantity: 1 }),
        // oxlint-disable-next-line no-await-in-loop -- one at a time
        await cancel(billId),
      ];

      expect(responses.map((response) => response.status)).toStrictEqual([
        404, 404, 404,
      ]);

      for (const response of responses) {
        // oxlint-disable-next-line no-await-in-loop -- one at a time
        await expect(tagOf(response)).resolves.toBe("CounterSaleNotFound");
      }
    }
  });
});

describe("Cancel a Counter sale", () => {
  it("cancels an empty one: it leaves the list, and its Bill stays on record", async () => {
    const { venueObject, started, cancel, board, events } = await venueOfAna();

    const sale = await started("Bar");

    venueObject.clock.advance(5);

    const response = await cancel(sale.billId);

    expect(response.status).toBe(200);
    expect(decodeCancelled(await response.json())).toStrictEqual({
      billId: sale.billId,
      cancelledAt: DateTime.makeUnsafe("2026-12-11T09:05:00Z"),
    });
    expect(events("CounterSaleCancelled.v1")).toStrictEqual([
      { billId: sale.billId, label: "Bar" },
    ]);
    const read = await board();

    expect(read.counterSales).toStrictEqual([]);
    expect(
      venueObject.sqlite
        .prepare("SELECT id, cancelled_at FROM bills")
        .all()
        .map((found) => ({ ...found }))
    ).toStrictEqual([
      { id: sale.billId, cancelled_at: "2026-12-11T09:05:00.000Z" },
    ]);
  });

  it("refuses one with an Order that isn't voided, then cancels it once every Order is", async () => {
    const { started, ordered, voidOrder, cancel, tea, coffee, events } =
      await venueOfAna();

    const sale = await started();

    await ordered(sale.billId, tea.id);

    const bill = await ordered(sale.billId, coffee.id);

    await voidOrder(bill.orders[0]?.orderId ?? "");

    const refused = await cancel(sale.billId);

    expect(refused.status).toBe(409);
    await expect(tagOf(refused)).resolves.toBe("CounterSaleHasOrders");
    expect(events("CounterSaleCancelled.v1")).toStrictEqual([]);

    await voidOrder(bill.orders[1]?.orderId ?? "");

    await expect(statusOf(cancel(sale.billId))).resolves.toBe(200);
  });

  it("takes no more Orders once cancelled, and can't be cancelled again", async () => {
    const { started, cancel, addOrder, readOrders, tea, events } =
      await venueOfAna();

    const sale = await started();

    await cancel(sale.billId);

    const added = await addOrder(sale.billId, {
      menuItemId: tea.id,
      quantity: 1,
    });

    const read = await readOrders(sale.billId);
    const again = await cancel(sale.billId);

    expect([added.status, read.status, again.status]).toStrictEqual([
      404, 404, 404,
    ]);
    expect(events("OrderAdded.v1")).toStrictEqual([]);
    expect(events("CounterSaleCancelled.v1")).toHaveLength(1);
  });

  it("refuses once the Bill is paid, even for the Owner", async () => {
    const { venueObject, started, cancel, addOrder, tea, events } =
      await venueOfAna();

    const sale = await started();

    // Checkout (#84) pays a Bill. Until then, mark it paid by hand.
    venueObject.sqlite
      .prepare("UPDATE bills SET paid_at = ? WHERE id = ?")
      .run("2026-12-11T09:30:00.000Z", sale.billId);

    const responses = [
      await cancel(sale.billId),
      await addOrder(sale.billId, { menuItemId: tea.id, quantity: 1 }),
    ];

    for (const response of responses) {
      expect(response.status).toBe(403);
      // oxlint-disable-next-line no-await-in-loop -- one at a time
      await expect(response.json()).resolves.toStrictEqual({
        _tag: "NotAllowed",
        reason: "bill-paid",
        permission: null,
      });
    }

    expect(events("CounterSaleCancelled.v1")).toStrictEqual([]);
    expect(events("OrderAdded.v1")).toStrictEqual([]);
  });
});

describe("Permissions", () => {
  it("lets a Cashier start, sell on and cancel a Counter sale", async () => {
    const { memberWith, start, addOrder, voidOrder, cancel, tea } =
      await venueOfAna();

    const cashier = await memberWith("budi@example.com", "Cashier");
    const response = await start({ label: "Bar" }, cashier);

    expect(response.status).toBe(200);

    const { billId } = decodeStarted(await response.json());

    const added = await addOrder(
      billId,
      { menuItemId: tea.id, quantity: 1 },
      cashier
    );

    const bill = decodeOrders(await added.json());

    await expect(
      statusOf(voidOrder(bill.orders[0]?.orderId ?? "", cashier))
    ).resolves.toBe(200);
    await expect(statusOf(cancel(billId, cashier))).resolves.toBe(200);
  });

  it("refuses a Member without add-orders with 403", async () => {
    const { memberWith, grant, start, started, cancel, events } =
      await venueOfAna();

    const runner = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", ["void-orders", "start-sessions"]);

    const sale = await started();

    for (const response of [
      await start({ label: null }, runner),
      await cancel(sale.billId, runner),
    ]) {
      expect(response.status).toBe(403);
      // oxlint-disable-next-line no-await-in-loop -- one at a time
      await expect(response.json()).resolves.toStrictEqual({
        _tag: "NotAllowed",
        reason: "missing-permission",
        permission: "add-orders",
      });
    }

    expect(events("CounterSaleStarted.v1")).toHaveLength(1);
    expect(events("CounterSaleCancelled.v1")).toStrictEqual([]);
  });

  it("refuses in the VenueObject too, when D1 still says the Member may", async () => {
    const { memberWith, venueObject, start, started, cancel, events } =
      await venueOfAna();

    const cashier = await memberWith("budi@example.com", "Cashier");
    const sale = await started();

    // The Role lost add-orders in the VenueObject; D1's copy is behind.
    venueObject.sqlite
      .prepare(
        "UPDATE roles SET permissions = '[\"start-sessions\"]' WHERE name = 'Cashier'"
      )
      .run();

    const statuses = [
      await statusOf(start({ label: null }, cashier)),
      await statusOf(cancel(sale.billId, cashier)),
    ];

    expect(statuses).toStrictEqual([403, 403]);
    expect(events("CounterSaleStarted.v1")).toHaveLength(1);
    expect(events("CounterSaleCancelled.v1")).toStrictEqual([]);
  });

  it("lets any Member read a Counter sale's Orders", async () => {
    const { memberWith, grant, started, ordered, readOrders, tea } =
      await venueOfAna();

    const watcher = await memberWith("budi@example.com", "Cashier");

    grant("Cashier", []);

    const sale = await started();

    await ordered(sale.billId, tea.id);

    const read = await readOrders(sale.billId, watcher);

    expect(read.status).toBe(200);
    expect(decodeOrders(await read.json()).total).toBe(8000);
  });

  it("leaves no D1 rows behind: only the VenueObject reads Bills", async () => {
    const { venueObject, started, cancel } = await venueOfAna();
    const sale = await started();

    await cancel(sale.billId);

    const behind = venueObject.sqlite
      .prepare("SELECT COUNT(*) AS count FROM d1_behind")
      .get();

    expect(Number(behind?.count)).toBe(0);
  });
});

describe("the live Board", () => {
  it("pushes every change to every tablet", async () => {
    const { ana, memberWith, watch, started, ordered, voidOrder, cancel, tea } =
      await venueOfAna();

    const budi = await memberWith("budi@example.com", "Cashier");
    const tablets = [await watch(ana), await watch(budi)];

    const listed = () =>
      tablets.map((tablet) => lastBoard(tablet).counterSales.map(row));

    const sale = await started("Bar");

    const open = { billId: sale.billId, label: "Bar" };

    expect(listed()).toStrictEqual([
      [{ ...open, billedOrders: 0, ordersTotal: 0 }],
      [{ ...open, billedOrders: 0, ordersTotal: 0 }],
    ]);

    const bill = await ordered(sale.billId, tea.id, 2);

    expect(listed()).toStrictEqual([
      [{ ...open, billedOrders: 1, ordersTotal: 16_000 }],
      [{ ...open, billedOrders: 1, ordersTotal: 16_000 }],
    ]);

    await voidOrder(bill.orders[0]?.orderId ?? "");
    await cancel(sale.billId);

    expect(listed()).toStrictEqual([[], []]);
    // The first Board on connect, then one push for each change.
    expect(tablets.map((tablet) => tablet.received.length)).toStrictEqual([
      5, 5,
    ]);
  });

  it("pushes nothing after a refused cancel", async () => {
    const { watch, started, ordered, cancel, tea } = await venueOfAna();
    const sale = await started();

    await ordered(sale.billId, tea.id);

    const tablet = await watch();

    await expect(statusOf(cancel(sale.billId))).resolves.toBe(409);
    expect(tablet.received).toHaveLength(1);
  });
});
