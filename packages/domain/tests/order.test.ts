import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission } from "../src/index.ts";
import {
  addOrder,
  can,
  canAddOrders,
  canVoidOrders,
  computeBill,
  Membership,
  OrderInput,
  OrderView,
  ordersTotal,
  ownerRoleId,
  ownerRoleName,
  permissions,
  pricedOrder,
  RoleId,
  RoleName,
  starterRoles,
  suggestedVenueSettings,
  Venue,
  VenueEvent,
  VenueId,
  VenueName,
  voidOrder,
  VoidReasonInput,
} from "../src/index.ts";

const envelope = {
  venueId: "venue-1",
  actorId: "user-ana",
  correlationId: "correlation-1",
  occurredAt: "2026-12-12T09:00:00.000Z",
};

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

const eventId = (n: number) =>
  `01960000-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;

describe("the Order Events", () => {
  it.each([
    {
      type: "OrderAdded.v1",
      id: eventId(60),
      ...envelope,
      payload: {
        orderId: "order-1",
        billId: "bill-1",
        sessionId: "session-1",
        menuItemId: "item-1",
        name: "Iced tea",
        unitPrice: 8000,
        quantity: 2,
        note: "No sugar",
      },
    },
    {
      type: "OrderAdded.v1",
      id: eventId(61),
      ...envelope,
      payload: {
        orderId: "order-2",
        billId: "bill-2",
        sessionId: null,
        menuItemId: "item-1",
        name: "Iced tea",
        unitPrice: 8000,
        quantity: 1,
        note: null,
      },
    },
    {
      type: "OrderVoided.v1",
      id: eventId(62),
      ...envelope,
      payload: {
        orderId: "order-1",
        billId: "bill-1",
        sessionId: "session-1",
        menuItemId: "item-1",
        name: "Iced tea",
        unitPrice: 8000,
        quantity: 2,
        reason: "Customer changed their mind",
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("an Order as a Member adds it", () => {
  const decodeInput = Schema.decodeUnknownOption(OrderInput);

  const valid = { menuItemId: "item-1", quantity: 2, note: " No sugar " };

  it("trims the note and keeps the Menu item and quantity", () => {
    expect(decodeInput(valid)).toStrictEqual(
      Option.some({
        menuItemId: "item-1",
        quantity: 2,
        note: Option.some("No sugar"),
      })
    );
  });

  it.each([
    { why: "no note", change: { note: null } },
    { why: "a note left out", change: { note: undefined } },
  ])("takes $why as no note", ({ change }) => {
    expect(
      Option.map(decodeInput({ ...valid, ...change }), (input) => input.note)
    ).toStrictEqual(Option.some(Option.none()));
  });

  it.each([
    { why: "a quantity of 1", change: { quantity: 1 } },
    { why: "a quantity of 99", change: { quantity: 99 } },
    { why: "a 100-character note", change: { note: "x".repeat(100) } },
  ])("takes $why", ({ change }) => {
    expect(Option.isSome(decodeInput({ ...valid, ...change }))).toBeTruthy();
  });

  it.each([
    { why: "a quantity of 0", change: { quantity: 0 } },
    { why: "a quantity of 100", change: { quantity: 100 } },
    { why: "a negative quantity", change: { quantity: -1 } },
    { why: "part of one", change: { quantity: 1.5 } },
    { why: "a quantity as text", change: { quantity: "2" } },
    { why: "a 101-character note", change: { note: "x".repeat(101) } },
    { why: "a blank note", change: { note: "   " } },
    { why: "no Menu item", change: { menuItemId: undefined } },
  ])("refuses $why", ({ change }) => {
    expect(Option.isNone(decodeInput({ ...valid, ...change }))).toBeTruthy();
  });
});

describe("a void's reason", () => {
  const decodeReason = Schema.decodeUnknownOption(VoidReasonInput);

  it("is trimmed", () => {
    expect(decodeReason("  Spilled ")).toStrictEqual(Option.some("Spilled"));
  });

  it("holds up to 200 characters", () => {
    expect(Option.isSome(decodeReason("x".repeat(200)))).toBeTruthy();
    expect(Option.isNone(decodeReason("x".repeat(201)))).toBeTruthy();
  });

  it("is required", () => {
    expect(Option.isNone(decodeReason("   "))).toBeTruthy();
  });
});

const decodeOrder = Schema.decodeUnknownSync(OrderView);

const order = (
  quantity: number,
  unitPrice: number,
  voided: boolean
): OrderView =>
  decodeOrder({
    orderId: "order-1",
    menuItemId: "item-1",
    name: "Iced tea",
    unitPrice,
    quantity,
    recorded: null,
    amount: quantity * unitPrice,
    note: null,
    addedAt: "2026-12-12T09:00:00.000Z",
    addedBy: "user-ana",
    voided: voided
      ? {
          voidedAt: "2026-12-12T09:05:00.000Z",
          voidedBy: "user-ana",
          reason: "Spilled",
        }
      : null,
  });

describe(ordersTotal, () => {
  it("adds every Order that isn't voided", () => {
    expect(
      ordersTotal(
        [order(2, 8000, false), order(1, 12_000, false)].map(pricedOrder)
      )
    ).toBe(28_000);
  });

  it("leaves a voided Order out", () => {
    expect(
      ordersTotal(
        [order(2, 8000, false), order(3, 12_000, true)].map(pricedOrder)
      )
    ).toBe(16_000);
  });

  it("is zero with no Orders, or only voided ones", () => {
    expect(ordersTotal([])).toBe(0);
    expect(ordersTotal([pricedOrder(order(1, 8000, true))])).toBe(0);
  });

  it("is what the pricing engine bills for food and drinks", () => {
    const orders = [
      order(2, 8000, false),
      order(3, 12_000, true),
      order(1, 5500, false),
    ].map(pricedOrder);

    const bill = computeBill({
      settings: suggestedVenueSettings,
      tableTimeSettings: Option.none(),
      rateRules: new Map(),
      session: { kind: "open" },
      segments: [],
      orders,
      discount: Option.none(),
    });

    expect(bill.orders).toBe(ordersTotal(orders));
    expect(
      bill.lines.flatMap((line) =>
        line.kind === "order" ? [[line.label, line.amount, line.voided]] : []
      )
    ).toStrictEqual([
      ["Iced tea", 16_000, false],
      ["Iced tea", 0, true],
      ["Iced tea", 5500, false],
    ]);
  });
});

describe("adding and voiding Orders", () => {
  const venue = new Venue({
    id: VenueId.make("venue-1"),
    name: VenueName.make("Rack & Roll"),
    createdAt: DateTime.makeUnsafe("2026-12-12T00:00:00Z"),
  });

  const memberWith = (...held: readonly Permission[]) =>
    new Membership({
      venue,
      role: { id: RoleId.make("role-1"), name: RoleName.make("Floor lead") },
      permissions: held,
    });

  const owner = new Membership({
    venue,
    role: { id: ownerRoleId, name: ownerRoleName },
    permissions,
  });

  const cashier = memberWith(
    ...(starterRoles.find((found) => found.name === "Cashier")?.permissions ??
      [])
  );

  it.each([
    { who: "the Owner", membership: owner, add: true, void: true },
    { who: "a Cashier", membership: cashier, add: true, void: true },
    {
      who: "a Member with add-orders",
      membership: memberWith("add-orders"),
      add: true,
      void: false,
    },
    {
      who: "a Member with void-orders",
      membership: memberWith("void-orders"),
      add: false,
      void: true,
    },
    {
      who: "a Member with neither",
      membership: memberWith("start-sessions"),
      add: false,
      void: false,
    },
  ])(
    "lets $who add Orders: $add, void them: $void",
    ({ membership, add, void: canVoid }) => {
      expect({
        add: canAddOrders(membership),
        void: canVoidOrders(membership),
      }).toStrictEqual({ add, void: canVoid });
    }
  );

  it.each([
    { action: addOrder(true), name: "adding" },
    { action: voidOrder(true), name: "voiding" },
  ])(
    "refuses $name once the Bill is paid, even for the Owner",
    ({ action }) => {
      expect(can({ role: "owner" }, action, { demo: false })).toStrictEqual({
        allowed: false,
        reason: "bill-paid",
      });
    }
  );
});
