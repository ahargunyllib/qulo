import { DateTime, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type {
  BillFor,
  LineAmounts,
  LineRef,
  Permission,
  PricingSettings,
  SessionSegment,
} from "../src/index.ts";
import {
  can,
  canOverrideLines,
  canOverrideOrders,
  LineOverrideInput,
  lineAmountsOf,
  Membership,
  noLineAmounts,
  OrderOverrideInput,
  orderPriceInForce,
  overrideLine,
  overrideLineAction,
  overrideOrder,
  overrideOrderAction,
  ownerRoleId,
  ownerRoleName,
  PackageId,
  PackageName,
  permissions,
  RoleId,
  RoleName,
  SegmentId,
  showBill,
  starterRoles,
  Venue,
  VenueEvent,
  VenueId,
  VenueName,
} from "../src/index.ts";
import {
  local,
  order,
  regular,
  regularRules,
  settingsWith,
  summary,
} from "./pricing-fixtures.ts";

const first = SegmentId.make("segment-1");
const second = SegmentId.make("segment-2");

/** A Regular Segment between two Jakarta local times. */
const segment = (from: string, to: string): SessionSegment => ({
  tableTypeId: regular,
  startedAt: local(from),
  endedAt: Option.some(local(to)),
  rateRules: regularRules,
});

/**
 * An Open session stopped after 17:30 to 18:00 on one Table and 18:00 to
 * 18:30 on the next: Rp15,000 at Rp30,000 an hour, then Rp20,000 at
 * Rp40,000 an hour.
 */
const twoTables: BillFor = {
  kind: "session",
  session: { kind: "open" },
  segments: [
    segment("2026-12-11 17:30", "2026-12-11 18:00"),
    segment("2026-12-11 18:00", "2026-12-11 18:30"),
  ],
  pricedWith: Option.some(settingsWith()),
};

/** Rp10,000 of Iced tea. */
const tea = order("Iced tea", 2, 5000);

const amounts = (changes: Partial<LineAmounts>): LineAmounts => ({
  ...noLineAmounts,
  ...changes,
});

/** The two-Table Session with tea, shown with `settings` and `lineAmounts`. */
const shown = (
  settings: Partial<PricingSettings>,
  lineAmounts: LineAmounts,
  billFor: BillFor = twoTables
) =>
  showBill({
    settings: settingsWith(settings),
    billFor:
      billFor.kind === "session"
        ? { ...billFor, pricedWith: Option.some(settingsWith(settings)) }
        : billFor,
    orders: [tea],
    discount: Option.none(),
    until: local("2026-12-11 18:30"),
    lineAmounts,
  });

/** The second Table's time at Rp5,000, in place of Rp20,000. */
const secondAt5000 = amounts({ tableTime: new Map([[1, 5000]]) });

describe("a Bill with a Line Override", () => {
  it("shows the amount in force, and keeps the one priced", () => {
    const bill = shown({}, secondAt5000);
    const [, overridden] = bill.lines;

    expect(summary(bill)).toStrictEqual({
      lines: ["table-time 15000", "table-time 5000", "order 10000"],
      total: 30_000,
    });
    expect(
      overridden?.kind === "table-time" ? overridden.recordedAmount : null
    ).toStrictEqual(Option.some(20_000));
    expect(bill.tableTime).toBe(20_000);
  });

  it("changes nothing without one", () => {
    expect(summary(shown({}, noLineAmounts))).toStrictEqual({
      lines: ["table-time 15000", "table-time 20000", "order 10000"],
      total: 45_000,
    });
  });

  describe("works out the charges again from the amounts in force", () => {
    it.each([
      {
        name: "a 10% service charge on table time and food and drinks",
        settings: { serviceCharge: 1000 },
        lines: ["service-charge 3000"],
        total: 33_000,
      },
      {
        name: "a 10% service charge on table time only",
        settings: {
          serviceCharge: 1000,
          serviceChargeAppliesTo: "table" as const,
        },
        lines: ["service-charge 2000"],
        total: 32_000,
      },
      {
        name: "a 10% service charge on food and drinks only",
        settings: {
          serviceCharge: 1000,
          serviceChargeAppliesTo: "orders" as const,
        },
        lines: ["service-charge 1000"],
        total: 31_000,
      },
      {
        name: "11% tax on top, counting the service charge",
        settings: { serviceCharge: 1000, tax: 1100 },
        lines: ["service-charge 3000", "tax 3630"],
        total: 36_630,
      },
      {
        name: "11% tax on top, not counting the service charge",
        settings: {
          serviceCharge: 1000,
          tax: 1100,
          taxIncludesServiceCharge: false,
        },
        lines: ["service-charge 3000", "tax 3300"],
        total: 36_300,
      },
      {
        name: "11% tax included in prices",
        settings: { tax: 1100, pricesIncludeTax: true },
        lines: ["tax 2973"],
        total: 30_000,
      },
      {
        name: "the total rounded to Rp1,000",
        settings: { serviceCharge: 1000, tax: 1100, totalRounding: 1000 },
        lines: ["service-charge 3000", "tax 3630", "total-rounding 370"],
        total: 37_000,
      },
      {
        name: "the total rounded to Rp500",
        settings: { serviceCharge: 1000, tax: 1100, totalRounding: 500 },
        lines: ["service-charge 3000", "tax 3630", "total-rounding -130"],
        total: 36_500,
      },
      {
        name: "the total rounded to Rp100",
        settings: { serviceCharge: 1000, tax: 1100, totalRounding: 100 },
        lines: ["service-charge 3000", "tax 3630", "total-rounding -30"],
        total: 36_600,
      },
    ] satisfies readonly {
      readonly name: string;
      readonly settings: Partial<PricingSettings>;
      readonly lines: readonly string[];
      readonly total: number;
    }[])("$name", ({ settings, lines, total }) => {
      expect(summary(shown(settings, secondAt5000))).toStrictEqual({
        lines: ["table-time 15000", "table-time 5000", "order 10000", ...lines],
        total,
      });
    });
  });

  it("splits a discount by the table time in force (P9)", () => {
    const bill = showBill({
      settings: settingsWith(),
      billFor: twoTables,
      orders: [tea],
      discount: Option.some({ percent: 1000 }),
      until: local("2026-12-11 18:30"),
      lineAmounts: secondAt5000,
    });

    expect(bill.lines.find((line) => line.kind === "discount")).toStrictEqual({
      kind: "discount",
      label: "Discount 10%",
      amount: -3000,
      onTableTime: 2000,
      onOrders: 1000,
    });
  });
});

describe("the Minimum charge with a Line Override", () => {
  const oneTable: BillFor = {
    kind: "session",
    session: { kind: "open" },
    segments: [segment("2026-12-11 17:30", "2026-12-11 18:00")],
    pricedWith: Option.some(settingsWith()),
  };

  const withMinimum = { minimumCharge: 25_000 };

  it("tops up the table time in force", () => {
    const bill = shown(
      withMinimum,
      amounts({ tableTime: new Map([[0, 5000]]) }),
      oneTable
    );

    expect(summary(bill).lines).toStrictEqual([
      "table-time 5000",
      "minimum-charge 20000",
      "order 10000",
    ]);
  });

  it("is skipped at 0, which keeps the top-up it replaced", () => {
    const bill = shown(
      withMinimum,
      amounts({ minimumCharge: Option.some(0) }),
      oneTable
    );

    expect(summary(bill)).toStrictEqual({
      lines: ["table-time 15000", "minimum-charge 0", "order 10000"],
      total: 25_000,
    });
    expect(
      bill.lines.find((line) => line.kind === "minimum-charge")
    ).toMatchObject({ amount: 0, recordedAmount: Option.some(10_000) });
  });

  it("has no Line, and nothing to skip, once table time is above it", () => {
    const bill = shown(
      withMinimum,
      amounts({
        tableTime: new Map([[0, 30_000]]),
        minimumCharge: Option.some(0),
      }),
      oneTable
    );

    expect(summary(bill).lines).toStrictEqual([
      "table-time 30000",
      "order 10000",
    ]);
  });

  describe("for every answer of what it applies to", () => {
    const packageSession: BillFor = {
      ...oneTable,
      session: {
        kind: "package",
        packageId: PackageId.make("two-hours"),
        packageName: PackageName.make("Two hours"),
        package: {
          tableTypeId: regular,
          minutes: 60,
          price: 20_000,
          hourlyRate: 20_000,
        },
      },
    };

    it.each([
      {
        name: "Open sessions only, on a Package session",
        appliesTo: "open-sessions" as const,
        lines: ["package 12000", "order 10000"],
      },
      {
        name: "every Session, on a Package session",
        appliesTo: "all-sessions" as const,
        lines: ["package 12000", "minimum-charge 13000", "order 10000"],
      },
    ])("$name", ({ appliesTo, lines }) => {
      const settings = { ...withMinimum, minimumChargeAppliesTo: appliesTo };

      expect(
        summary(
          shown(
            settings,
            amounts({ package: Option.some(12_000) }),
            packageSession
          )
        ).lines
      ).toStrictEqual(lines);
    });
  });
});

/** The table time Line of a Segment. */
const tableTime = (segmentId: SegmentId): LineRef => ({
  kind: "table-time",
  segmentId,
});

describe(lineAmountsOf, () => {
  it("takes the newest Override of each Line", () => {
    expect(
      lineAmountsOf(
        [
          { line: tableTime(second), amount: 1000, dropped: false },
          { line: { kind: "package" }, amount: 9000, dropped: false },
          { line: tableTime(second), amount: 2000, dropped: false },
          { line: { kind: "minimum-charge" }, amount: 0, dropped: false },
        ],
        [first, second]
      )
    ).toStrictEqual({
      tableTime: new Map([[1, 2000]]),
      package: Option.some(9000),
      minimumCharge: Option.some(0),
    });
  });

  it("leaves out an Override that a fix of the times dropped", () => {
    expect(
      lineAmountsOf(
        [
          { line: tableTime(first), amount: 1000, dropped: true },
          { line: { kind: "minimum-charge" }, amount: 0, dropped: true },
        ],
        [first]
      )
    ).toStrictEqual(noLineAmounts);
  });

  it("leaves out a Segment the Session hasn't got", () => {
    expect(
      lineAmountsOf(
        [
          {
            line: tableTime(SegmentId.make("other")),
            amount: 1000,
            dropped: false,
          },
        ],
        [first]
      ).tableTime.size
    ).toBe(0);
  });
});

describe(overrideLine, () => {
  const priced = shown({ minimumCharge: 0 }, noLineAmounts);

  const check = (line: LineRef, amount: number, isPriced = true) =>
    overrideLine({
      bill: priced,
      segmentIds: [first, second],
      priced: isPriced,
      line,
      amount,
    });

  it("gives the amount pricing worked out and the one in force", () => {
    expect(
      check({ kind: "table-time", segmentId: second }, 5000)
    ).toStrictEqual(Result.succeed({ recorded: 20_000, previous: 20_000 }));
  });

  it("keeps what pricing worked out after an earlier Override", () => {
    expect(
      overrideLine({
        bill: shown({}, secondAt5000),
        segmentIds: [first, second],
        priced: true,
        line: { kind: "table-time", segmentId: second },
        amount: 0,
      })
    ).toStrictEqual(Result.succeed({ recorded: 20_000, previous: 5000 }));
  });

  it.each([
    {
      why: "a running Session",
      line: { kind: "table-time", segmentId: first } as const,
      amount: 5000,
      priced: false,
      problem: "not-priced",
    },
    {
      why: "a Segment the Session hasn't got",
      line: { kind: "table-time", segmentId: SegmentId.make("x") } as const,
      amount: 5000,
      priced: true,
      problem: "line-not-found",
    },
    {
      why: "a Package on an Open session",
      line: { kind: "package" } as const,
      amount: 5000,
      priced: true,
      problem: "line-not-found",
    },
    {
      why: "a Minimum charge that doesn't apply",
      line: { kind: "minimum-charge" } as const,
      amount: 0,
      priced: true,
      problem: "line-not-found",
    },
    {
      why: "the amount in force",
      line: { kind: "table-time", segmentId: first } as const,
      amount: 15_000,
      priced: true,
      problem: "unchanged",
    },
  ])("refuses $why", ({ line, amount, priced: isPriced, problem }) => {
    expect(check(line, amount, isPriced)).toStrictEqual(Result.fail(problem));
  });
});

describe(overrideOrder, () => {
  const copied = { unitPrice: 8000, quantity: 2 };

  it("gives the price copied and the one in force", () => {
    expect(
      overrideOrder({
        order: { ...copied, recorded: Option.none(), voided: false },
        next: { unitPrice: 6000, quantity: 2 },
      })
    ).toStrictEqual(Result.succeed({ recorded: copied, previous: copied }));
  });

  it("keeps the price copied after an earlier Override", () => {
    const inForce = { unitPrice: 6000, quantity: 3 };

    expect(
      overrideOrder({
        order: { ...inForce, recorded: Option.some(copied), voided: false },
        next: copied,
      })
    ).toStrictEqual(Result.succeed({ recorded: copied, previous: inForce }));
  });

  it.each([
    {
      why: "a voided Order",
      voided: true,
      next: { unitPrice: 1, quantity: 1 },
      problem: "order-voided",
    },
    {
      why: "the price and quantity in force",
      voided: false,
      next: copied,
      problem: "unchanged",
    },
  ])("refuses $why", ({ voided, next, problem }) => {
    expect(
      overrideOrder({
        order: { ...copied, recorded: Option.none(), voided },
        next,
      })
    ).toStrictEqual(Result.fail(problem));
  });
});

describe(orderPriceInForce, () => {
  const copied = { unitPrice: 8000, quantity: 2 };

  it("is the copied price without an Override", () => {
    expect(orderPriceInForce(copied, Option.none())).toStrictEqual({
      ...copied,
      recorded: Option.none(),
    });
  });

  it("is the Override's, and keeps the copied one", () => {
    expect(
      orderPriceInForce(copied, Option.some({ unitPrice: 0, quantity: 2 }))
    ).toStrictEqual({
      unitPrice: 0,
      quantity: 2,
      recorded: Option.some(copied),
    });
  });

  it("marks nothing changed when an Override put the copied price back", () => {
    expect(orderPriceInForce(copied, Option.some(copied))).toStrictEqual({
      ...copied,
      recorded: Option.none(),
    });
  });
});

describe("what a Member sends", () => {
  const decodeLine = Schema.decodeUnknownOption(LineOverrideInput);
  const decodeOrder = Schema.decodeUnknownOption(OrderOverrideInput);

  const line = {
    line: { kind: "table-time", segmentId: "segment-1" },
    amount: 5000,
    reason: " Light was out ",
  };

  const orderChange = { unitPrice: 6000, quantity: 2, reason: "Happy hour" };

  it("trims the reason", () => {
    expect(Option.map(decodeLine(line), (input) => input.reason)).toStrictEqual(
      Option.some("Light was out")
    );
  });

  it.each([
    {
      why: "skipping the Minimum charge",
      change: { line: { kind: "minimum-charge" }, amount: 0 },
    },
    { why: "a Package Line", change: { line: { kind: "package" } } },
    { why: "Rp100,000,000", change: { amount: 100_000_000 } },
    { why: "a 200-character reason", change: { reason: "x".repeat(200) } },
  ])("takes a Line Override with $why", ({ change }) => {
    expect(Option.isSome(decodeLine({ ...line, ...change }))).toBeTruthy();
  });

  it.each([
    { why: "a negative amount", change: { amount: -1 } },
    { why: "part of a rupiah", change: { amount: 0.5 } },
    { why: "more than Rp100,000,000", change: { amount: 100_000_001 } },
    { why: "an Order as a Line", change: { line: { kind: "order" } } },
    {
      why: "table time with no Segment",
      change: { line: { kind: "table-time" } },
    },
    { why: "no reason", change: { reason: undefined } },
    { why: "a blank reason", change: { reason: "   " } },
    { why: "a 201-character reason", change: { reason: "x".repeat(201) } },
  ])("refuses a Line Override with $why", ({ change }) => {
    expect(Option.isNone(decodeLine({ ...line, ...change }))).toBeTruthy();
  });

  it.each([
    { why: "a price of 0", change: { unitPrice: 0 } },
    { why: "a quantity of 99", change: { quantity: 99 } },
  ])("takes an Order Override with $why", ({ change }) => {
    expect(
      Option.isSome(decodeOrder({ ...orderChange, ...change }))
    ).toBeTruthy();
  });

  it.each([
    { why: "a quantity of 0", change: { quantity: 0 } },
    { why: "a quantity of 100", change: { quantity: 100 } },
    { why: "a negative price", change: { unitPrice: -1 } },
    { why: "a price over Rp100,000,000", change: { unitPrice: 100_000_001 } },
    { why: "no reason", change: { reason: undefined } },
  ])("refuses an Order Override with $why", ({ change }) => {
    expect(
      Option.isNone(decodeOrder({ ...orderChange, ...change }))
    ).toBeTruthy();
  });
});

describe("the Override Events", () => {
  const envelope = {
    venueId: "venue-1",
    actorId: "user-ana",
    correlationId: "correlation-1",
    occurredAt: "2026-12-12T09:00:00.000Z",
  };

  it.each([
    {
      type: "OrderOverridden.v1",
      id: "01960000-0000-7000-8000-000000000070",
      ...envelope,
      payload: {
        orderId: "order-1",
        billId: "bill-1",
        sessionId: null,
        menuItemId: "item-1",
        name: "Iced tea",
        recorded: { unitPrice: 8000, quantity: 2 },
        previous: { unitPrice: 8000, quantity: 2 },
        unitPrice: 6000,
        quantity: 2,
        reason: "Happy hour",
      },
    },
    {
      type: "LineOverridden.v1",
      id: "01960000-0000-7000-8000-000000000071",
      ...envelope,
      payload: {
        billId: "bill-1",
        sessionId: "session-1",
        line: { kind: "table-time", segmentId: "segment-1" },
        recorded: 20_000,
        previous: 20_000,
        amount: 5000,
        reason: "Light was out",
      },
    },
    {
      type: "LineOverridden.v1",
      id: "01960000-0000-7000-8000-000000000072",
      ...envelope,
      payload: {
        billId: "bill-1",
        sessionId: "session-1",
        line: { kind: "minimum-charge" },
        recorded: 10_000,
        previous: 10_000,
        amount: 0,
        reason: "Regular customer",
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(
        Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written))
      ).toStrictEqual(written);
    }
  );
});

describe("who may make an Override", () => {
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
    { who: "the Owner", membership: owner, orders: true, lines: true },
    { who: "a Cashier", membership: cashier, orders: false, lines: false },
    {
      who: "a Member with override-orders",
      membership: memberWith("override-orders"),
      orders: true,
      lines: false,
    },
    {
      who: "a Member with override-lines",
      membership: memberWith("override-lines"),
      orders: false,
      lines: true,
    },
  ])(
    "lets $who change Orders: $orders, Lines: $lines",
    ({ membership, orders, lines }) => {
      expect({
        orders: canOverrideOrders(membership),
        lines: canOverrideLines(membership),
      }).toStrictEqual({ orders, lines });
    }
  );

  it.each([
    { action: overrideOrderAction(true), name: "an Order" },
    { action: overrideLineAction(true), name: "a Line" },
  ])(
    "refuses an Override of $name once the Bill is paid, even for the Owner",
    ({ action }) => {
      expect(can({ role: "owner" }, action, { demo: false })).toStrictEqual({
        allowed: false,
        reason: "bill-paid",
      });
    }
  );
});
