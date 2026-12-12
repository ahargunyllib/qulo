import { DateTime, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type {
  Discount,
  PaymentInput,
  Permission,
  PricingSettings,
  Shortfall,
} from "../src/index.ts";
import {
  billLineViews,
  billMoneyOf,
  can,
  checkoutAllowed,
  Membership,
  ownerRoleId,
  ownerRoleName,
  OrderId,
  PayBillInput,
  PaymentMethodName,
  permissions,
  recordBalanceOwed,
  recordPayment,
  recordWriteOff,
  RoleId,
  RoleName,
  settle,
  shortfallAction,
  starterRoles,
  TableName,
  Venue,
  VenueEvent,
  VenueId,
  VenueName,
} from "../src/index.ts";
import {
  order,
  play,
  price,
  regular,
  settingsWith,
  vip,
} from "./pricing-fixtures.ts";

const methods = ["Cash", "QRIS", "E-wallet"].map((name) =>
  PaymentMethodName.make(name)
);

const pay = (method: string, amount: number): PaymentInput => ({
  method: PaymentMethodName.make(method),
  amount,
});

const settled = (input: {
  readonly total: number;
  readonly payments: readonly PaymentInput[];
  readonly tip?: number;
  readonly shortfall?: Shortfall | undefined;
}) =>
  settle({
    total: input.total,
    payments: input.payments,
    tip: input.tip ?? 0,
    shortfall: Option.fromUndefinedOr(input.shortfall),
    accepted: methods,
  });

const owed = (customerName: string): Shortfall =>
  Schema.decodeUnknownSync(PayBillInput)({
    total: 0,
    payments: [],
    tip: 0,
    shortfall: { kind: "balance-owed", customerName, note: null },
  }).shortfall.pipe(Option.getOrThrow);

const writtenOff: Shortfall = Schema.decodeUnknownSync(PayBillInput)({
  total: 0,
  payments: [],
  tip: 0,
  shortfall: { kind: "write-off", reason: "Regular, short on cash" },
}).shortfall.pipe(Option.getOrThrow);

describe(settle, () => {
  it("closes a Bill paid in full, with nothing left over", () => {
    expect(
      settled({ total: 87_000, payments: [pay("Cash", 87_000)] })
    ).toStrictEqual(
      Result.succeed({
        payments: [{ method: "Cash", amount: 87_000 }],
        paid: 87_000,
        change: 0,
        tip: 0,
        shortfall: Option.none(),
      })
    );
  });

  it("adds up several Payments, each with its own method", () => {
    expect(
      Result.map(
        settled({
          total: 87_000,
          payments: [pay("Cash", 50_000), pay("QRIS", 37_000)],
        }),
        (done) => [done.paid, done.change, done.payments.length]
      )
    ).toStrictEqual(Result.succeed([87_000, 0, 2]));
  });

  it("gives what was paid above the total back as change", () => {
    expect(
      Result.map(
        settled({ total: 87_000, payments: [pay("Cash", 100_000)] }),
        (done) => ({ change: done.change, tip: done.tip })
      )
    ).toStrictEqual(Result.succeed({ change: 13_000, tip: 0 }));
  });

  it.each([
    { tip: 13_000, change: 0 },
    { tip: 3000, change: 10_000 },
  ])("keeps $tip as a Tip and gives $change change", ({ tip, change }) => {
    expect(
      Result.map(
        settled({ total: 87_000, payments: [pay("QRIS", 100_000)], tip }),
        (done) => ({ change: done.change, tip: done.tip })
      )
    ).toStrictEqual(Result.succeed({ change, tip }));
  });

  it.each([
    { why: "more than was paid above the total", total: 87_000, paid: 90_000 },
    { why: "on a Bill paid in full", total: 87_000, paid: 87_000 },
    { why: "on a Bill paid short", total: 87_000, paid: 50_000 },
  ])("refuses a Tip $why", ({ total, paid }) => {
    expect(
      settled({
        total,
        payments: [pay("Cash", paid)],
        tip: 5000,
        shortfall: paid < total ? owed("Budi") : undefined,
      })
    ).toStrictEqual(Result.fail("tip-too-large"));
  });

  it("refuses a Bill paid short when nothing says what happens to the rest", () => {
    expect(
      settled({ total: 87_000, payments: [pay("Cash", 50_000)] })
    ).toStrictEqual(Result.fail("short"));
  });

  it("keeps what is left as a Balance owed under the customer's name", () => {
    expect(
      Result.map(
        settled({
          total: 87_000,
          payments: [pay("Cash", 50_000)],
          shortfall: owed("Budi"),
        }),
        (done) => done.shortfall
      )
    ).toStrictEqual(
      Result.succeed(
        Option.some({
          kind: "balance-owed",
          customerName: "Budi",
          note: Option.none(),
          amount: 37_000,
        })
      )
    );
  });

  it("keeps the whole total as a Balance owed with no Payment", () => {
    expect(
      Result.map(
        settled({ total: 87_000, payments: [], shortfall: owed("Budi") }),
        (done) => [done.paid, Option.map(done.shortfall, (rest) => rest.amount)]
      )
    ).toStrictEqual(Result.succeed([0, Option.some(87_000)]));
  });

  it("gives up what is left as a Write-off with its reason", () => {
    expect(
      Result.map(
        settled({
          total: 87_000,
          payments: [pay("Cash", 80_000)],
          shortfall: writtenOff,
        }),
        (done) => done.shortfall
      )
    ).toStrictEqual(
      Result.succeed(
        Option.some({
          kind: "write-off",
          reason: "Regular, short on cash",
          amount: 7000,
        })
      )
    );
  });

  it.each([
    { why: "paid in full", paid: 87_000 },
    { why: "paid more", paid: 100_000 },
  ])("refuses a Balance owed or a Write-off on a Bill $why", ({ paid }) => {
    for (const shortfall of [owed("Budi"), writtenOff]) {
      expect(
        settled({ total: 87_000, payments: [pay("Cash", paid)], shortfall })
      ).toStrictEqual(Result.fail("not-short"));
    }
  });

  it("closes a Bill of Rp0 with no Payment", () => {
    expect(
      Result.map(settled({ total: 0, payments: [] }), (done) => done.paid)
    ).toStrictEqual(Result.succeed(0));
  });

  it("copies the Venue's own name for a method, compared without case", () => {
    expect(
      Result.map(
        settled({ total: 10_000, payments: [pay("qris", 10_000)] }),
        (done) => done.payments.map((payment) => payment.method)
      )
    ).toStrictEqual(Result.succeed(["QRIS"]));
  });

  it("refuses a method the Venue doesn't accept", () => {
    expect(
      settled({ total: 10_000, payments: [pay("Card", 10_000)] })
    ).toStrictEqual(Result.fail("method-not-accepted"));
  });
});

/** The fields a test changes in raw Payments, before decoding. */
interface RawPaymentChanges {
  readonly payments?: readonly unknown[];
  readonly tip?: number;
  readonly shortfall?: unknown;
}

/** Payments that leave Rp37,000 short, with `changes`. */
const paymentsWith = (changes: RawPaymentChanges) => ({
  total: 87_000,
  payments: [{ method: "Cash", amount: 50_000 }],
  tip: 0,
  shortfall: null,
  ...changes,
});

describe("Payments as a Member records them", () => {
  const decode = Schema.decodeUnknownOption(PayBillInput);

  it("trims the customer's name and the note of a Balance owed", () => {
    expect(
      Option.map(
        decode(
          paymentsWith({
            shortfall: {
              kind: "balance-owed",
              customerName: "  Budi ",
              note: " Pays Friday ",
            },
          })
        ),
        (decoded) => decoded.shortfall
      )
    ).toStrictEqual(
      Option.some(
        Option.some({
          kind: "balance-owed",
          customerName: "Budi",
          note: Option.some("Pays Friday"),
        })
      )
    );
  });

  it("takes a Balance owed without a note", () => {
    expect(
      Option.isSome(
        decode(
          paymentsWith({
            shortfall: { kind: "balance-owed", customerName: "Budi" },
          })
        )
      )
    ).toBeTruthy();
  });

  it("takes a name of 80 characters", () => {
    expect(
      Option.isSome(
        decode(
          paymentsWith({
            shortfall: {
              kind: "balance-owed",
              customerName: "B".repeat(80),
              note: null,
            },
          })
        )
      )
    ).toBeTruthy();
  });

  it.each([
    {
      why: "a blank customer name",
      changes: {
        shortfall: { kind: "balance-owed", customerName: "  ", note: null },
      },
    },
    {
      why: "a customer name of 81 characters",
      changes: {
        shortfall: {
          kind: "balance-owed",
          customerName: "B".repeat(81),
          note: null,
        },
      },
    },
    {
      why: "a note of 201 characters",
      changes: {
        shortfall: {
          kind: "balance-owed",
          customerName: "Budi",
          note: "n".repeat(201),
        },
      },
    },
    {
      why: "a Write-off with no reason",
      changes: { shortfall: { kind: "write-off", reason: " " } },
    },
    {
      why: "a Payment of Rp0",
      changes: { payments: [{ method: "Cash", amount: 0 }] },
    },
    {
      why: "a Payment of more than Rp100,000,000",
      changes: { payments: [{ method: "Cash", amount: 100_000_001 }] },
    },
    {
      why: "11 Payments",
      changes: {
        payments: Array.from({ length: 11 }, () => ({
          method: "Cash",
          amount: 1000,
        })),
      },
    },
    { why: "a negative Tip", changes: { tip: -1 } },
  ])("refuses $why", ({ changes }) => {
    expect(decode(paymentsWith(changes))).toStrictEqual(Option.none());
  });
});

describe(billMoneyOf, () => {
  const names = {
    tableNames: [TableName.make("1"), TableName.make("V1")],
    segmentIds: [],
    orders: [1, 2, 3].map((n) => ({
      orderId: OrderId.make(`order-${n}`),
      recorded: Option.none(),
    })),
  };

  const food = [
    order("Iced tea", 2, 8000),
    order("Fried noodles", 1, 25_000),
    order("Coffee", 1, 12_000, true),
  ];

  const moved = [
    play(regular, "2026-12-11 17:30", "2026-12-11 18:20"),
    play(vip, "2026-12-11 18:20", "2026-12-11 19:05"),
  ];

  const rows: readonly {
    readonly name: string;
    readonly settings: Partial<PricingSettings>;
    readonly discount?: Discount;
  }[] = [
    { name: "no charges", settings: {} },
    {
      name: "a discount, service charge, tax and rounding",
      settings: { serviceCharge: 1000, tax: 1100, totalRounding: 1000 },
      discount: { percent: 1250 },
    },
    {
      name: "an amount off, service on food and drinks, tax not on service",
      settings: {
        serviceCharge: 500,
        serviceChargeAppliesTo: "orders",
        tax: 1100,
        taxIncludesServiceCharge: false,
        totalRounding: 500,
      },
      discount: { amount: 20_000 },
    },
    {
      name: "tax included in prices, service on table time",
      settings: {
        serviceCharge: 1000,
        serviceChargeAppliesTo: "table",
        tax: 1100,
        pricesIncludeTax: true,
        totalRounding: 100,
      },
      discount: { amount: 999_999 },
    },
  ];

  it.each(rows)(
    "adds up the Lines as pricing does, with $name",
    ({ settings, discount }) => {
      const bill = price({
        settings: settingsWith(settings),
        segments: moved,
        orders: food,
        discount: Option.fromUndefinedOr(discount),
      });

      const money = billMoneyOf(billLineViews(bill, names));

      expect({
        tableTime: money.tableTime,
        orders: money.orders,
        total: money.total,
      }).toStrictEqual({
        tableTime: bill.tableTime,
        orders: bill.orders,
        total: bill.total,
      });
      expect(
        money.sales.tableTime + money.sales.foodAndDrinks + money.discount
      ).toBe(bill.tableTime + bill.orders);
    }
  );

  it("splits sales after the discount, and keeps each charge apart", () => {
    const bill = price({
      settings: settingsWith({
        serviceCharge: 1000,
        tax: 1100,
        totalRounding: 1000,
      }),
      segments: moved,
      orders: food,
      discount: Option.some({ percent: 1000 }),
    });

    const money = billMoneyOf(billLineViews(bill, names));

    // Table time is Rp83,333 and food and drinks Rp41,000. 10% off is
    // Rp12,433: Rp8,333 of it on table time (P9). Service is 10% of
    // Rp111,900, tax 11% of that and the service, and Rp136,630 rounds to
    // Rp137,000.
    expect(money).toStrictEqual({
      tableTime: 83_333,
      orders: 41_000,
      discount: 12_433,
      sales: { tableTime: 75_000, foodAndDrinks: 36_900 },
      serviceCharge: 11_190,
      tax: 13_540,
      taxIncluded: false,
      rounding: 370,
      total: 137_000,
    });
  });
});

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

describe("the BillPaid Event", () => {
  const envelope = {
    venueId: "venue-1",
    actorId: "user-ana",
    correlationId: "correlation-1",
    occurredAt: "2026-12-11T19:00:00.000Z",
  };

  const money = {
    sales: { tableTime: 75_000, foodAndDrinks: 36_900 },
    discount: 12_433,
    serviceCharge: 11_190,
    tax: 13_640,
    taxIncluded: false,
    rounding: 270,
    total: 137_000,
    orders: [
      {
        orderId: "order-1",
        menuItemId: "item-1",
        name: "Iced tea",
        unitPrice: 8000,
        quantity: 2,
      },
    ],
  };

  it.each([
    {
      type: "BillPaid.v1",
      id: "01960000-0000-7000-8000-000000000090",
      ...envelope,
      payload: {
        billId: "bill-1",
        sessionId: "session-1",
        businessDay: "2026-12-11",
        ...money,
        payments: [
          { paymentId: "payment-1", method: "Cash", amount: 100_000 },
          { paymentId: "payment-2", method: "QRIS", amount: 40_000 },
        ],
        change: 2000,
        tip: 1000,
        balanceOwed: null,
        writeOff: null,
      },
    },
    {
      type: "BillPaid.v1",
      id: "01960000-0000-7000-8000-000000000091",
      ...envelope,
      payload: {
        billId: "bill-2",
        sessionId: null,
        businessDay: "2026-12-11",
        ...money,
        payments: [],
        change: 0,
        tip: 0,
        balanceOwed: {
          balanceOwedId: "owed-1",
          customerName: "Budi",
          note: "Pays Friday",
          amount: 137_000,
        },
        writeOff: null,
      },
    },
    {
      type: "BillPaid.v1",
      id: "01960000-0000-7000-8000-000000000092",
      ...envelope,
      payload: {
        billId: "bill-3",
        sessionId: null,
        businessDay: "2026-12-11",
        ...money,
        payments: [{ paymentId: "payment-3", method: "Cash", amount: 130_000 }],
        change: 0,
        tip: 0,
        balanceOwed: null,
        writeOff: { amount: 7000, reason: "Regular, short on cash" },
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("checkout Permissions", () => {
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

  const starter = (name: string) =>
    memberWith(
      ...(starterRoles.find((found) => found.name === name)?.permissions ?? [])
    );

  it.each([
    {
      who: "the Owner",
      membership: owner,
      allowed: { payments: true, balancesOwed: true, writeOffs: true },
    },
    {
      who: "a Cashier",
      membership: starter("Cashier"),
      allowed: { payments: true, balancesOwed: false, writeOffs: false },
    },
    {
      who: "a Member with record-balances-owed",
      membership: memberWith("record-payments", "record-balances-owed"),
      allowed: { payments: true, balancesOwed: true, writeOffs: false },
    },
    {
      who: "a Member with record-write-offs",
      membership: memberWith("record-payments", "record-write-offs"),
      allowed: { payments: true, balancesOwed: false, writeOffs: true },
    },
    {
      who: "a Member with none",
      membership: memberWith(),
      allowed: { payments: false, balancesOwed: false, writeOffs: false },
    },
  ])("lets $who take what they may", ({ membership, allowed }) => {
    expect(checkoutAllowed(membership)).toStrictEqual(allowed);
  });

  it("asks for the Permission of what happens to the rest", () => {
    expect(shortfallAction(owed("Budi"), false)).toStrictEqual(
      recordBalanceOwed(false)
    );
    expect(shortfallAction(writtenOff, false)).toStrictEqual(
      recordWriteOff(false)
    );
  });

  it("refuses Payments on a paid Bill, even for the Owner", () => {
    for (const action of [
      recordPayment(true),
      recordBalanceOwed(true),
      recordWriteOff(true),
    ]) {
      expect(can({ role: "owner" }, action, { demo: false })).toStrictEqual({
        allowed: false,
        reason: "bill-paid",
      });
    }
  });
});
