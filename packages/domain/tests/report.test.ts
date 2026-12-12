import { DateTime, Schema, Result } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission } from "../src/index.ts";
import {
  addCorrectionTotals,
  addRevenue,
  BalanceOwedCollected,
  BalanceOwedWrittenOff,
  BillPaidV1,
  BusinessDay,
  correctionTotalsOf,
  itemSalesOf,
  maxReportDays,
  Membership,
  noCorrections,
  noRevenue,
  ownerRoleId,
  ownerRoleName,
  permissions,
  playedMinuteOf,
  reportAccess,
  reportDays,
  reportRangeProblemText,
  revenueOfBillPaid,
  revenueOfCollection,
  revenueOfWriteOff,
  RoleId,
  RoleName,
  starterRoles,
  Venue,
  VenueId,
  VenueName,
  viewReport,
} from "../src/index.ts";

const paidPayload = Schema.decodeUnknownSync(BillPaidV1.fields.payload);

/**
 * A Session's Bill of Rp59,000 on Friday: Rp42,000 of table time and
 * Rp6,000 of food and drinks after Rp3,000 off, a 10% service charge of
 * Rp4,800, 11% tax of Rp5,808, and the total rounded to the nearest
 * Rp1,000, up by Rp392. Paid with Rp60,000 in cash, Rp1,000 kept as a Tip.
 */
const paid = {
  billId: "bill-1",
  sessionId: "session-1",
  businessDay: "2026-12-11",
  sales: { tableTime: 42_000, foodAndDrinks: 6000 },
  discount: 3000,
  serviceCharge: 4800,
  tax: 5808,
  taxIncluded: false,
  rounding: 392,
  total: 59_000,
  orders: [
    {
      orderId: "order-1",
      menuItemId: "tea",
      name: "Iced tea",
      unitPrice: 8000,
      quantity: 1,
    },
  ],
  payments: [{ paymentId: "payment-1", method: "Cash", amount: 60_000 }],
  change: 0,
  tip: 1000,
  balanceOwed: null,
  writeOff: null,
};

describe(revenueOfBillPaid, () => {
  it("adds one Bill, its sales split, its money and its Tip", () => {
    expect(revenueOfBillPaid(paidPayload(paid))).toStrictEqual({
      ...noRevenue,
      bills: 1,
      tableTime: 42_000,
      foodAndDrinks: 6000,
      discount: 3000,
      serviceCharge: 4800,
      tax: 5808,
      includedTax: 0,
      rounding: 392,
      total: 59_000,
      tips: 1000,
    });
  });

  it("adds up to the total", () => {
    const revenue = revenueOfBillPaid(paidPayload(paid));

    expect(
      revenue.tableTime +
        revenue.foodAndDrinks +
        revenue.serviceCharge +
        revenue.tax -
        revenue.includedTax +
        revenue.rounding
    ).toBe(revenue.total);
  });

  it("keeps tax already inside prices apart, so the total still adds up", () => {
    const included = revenueOfBillPaid(
      paidPayload({
        ...paid,
        sales: { tableTime: 30_000, foodAndDrinks: 0 },
        discount: 0,
        serviceCharge: 0,
        tax: 2973,
        taxIncluded: true,
        rounding: 0,
        total: 30_000,
        orders: [],
      })
    );

    expect(included.includedTax).toBe(2973);
    expect(
      included.tableTime +
        included.foodAndDrinks +
        included.serviceCharge +
        included.tax -
        included.includedTax +
        included.rounding
    ).toBe(included.total);
  });

  it("keeps a Balance owed left at close apart from sales", () => {
    const owed = revenueOfBillPaid(
      paidPayload({
        ...paid,
        payments: [{ paymentId: "payment-1", method: "Cash", amount: 20_000 }],
        tip: 0,
        balanceOwed: {
          balanceOwedId: "owed-1",
          customerName: "Budi",
          note: null,
          amount: 39_000,
        },
      })
    );

    expect(owed).toMatchObject({
      total: 59_000,
      tips: 0,
      owedAtClose: 39_000,
      writtenOffAtClose: 0,
    });
  });

  it("keeps a Write-off at close apart from sales", () => {
    const writtenOff = revenueOfBillPaid(
      paidPayload({
        ...paid,
        payments: [{ paymentId: "payment-1", method: "Cash", amount: 50_000 }],
        tip: 0,
        writeOff: { amount: 9000, reason: "Short on change" },
      })
    );

    expect(writtenOff).toMatchObject({
      total: 59_000,
      owedAtClose: 0,
      writtenOffAtClose: 9000,
    });
  });

  it("counts a Counter sale's Orders as food and drinks", () => {
    const sale = revenueOfBillPaid(
      paidPayload({
        ...paid,
        sessionId: null,
        sales: { tableTime: 0, foodAndDrinks: 16_000 },
        discount: 0,
        serviceCharge: 0,
        tax: 0,
        rounding: 0,
        total: 16_000,
        tip: 0,
      })
    );

    expect(sale).toMatchObject({
      bills: 1,
      tableTime: 0,
      foodAndDrinks: 16_000,
      total: 16_000,
    });
  });
});

describe("collections and later Write-offs", () => {
  const owed = {
    balanceOwedId: "owed-1",
    billId: "bill-1",
    sessionId: "session-1",
    businessDay: "2026-12-12",
  };

  it("counts a collection as collected, not as sales", () => {
    const collection = Schema.decodeUnknownSync(
      BalanceOwedCollected.fields.payload
    )({
      ...owed,
      paymentId: "payment-2",
      method: "QRIS",
      amount: 5000,
      left: 30_000,
    });

    expect(revenueOfCollection(collection)).toStrictEqual({
      ...noRevenue,
      collected: 5000,
    });
  });

  it("counts a later Write-off apart from the one at close", () => {
    const writeOff = Schema.decodeUnknownSync(
      BalanceOwedWrittenOff.fields.payload
    )({ ...owed, amount: 30_000, reason: "Moved away" });

    expect(revenueOfWriteOff(writeOff)).toStrictEqual({
      ...noRevenue,
      writtenOffLater: 30_000,
    });
  });
});

describe(itemSalesOf, () => {
  it("sums each Menu item's billed Orders, at the price in force", () => {
    const { orders } = paidPayload({
      ...paid,
      orders: [
        {
          orderId: "order-1",
          menuItemId: "tea",
          name: "Iced tea",
          unitPrice: 8000,
          quantity: 2,
        },
        {
          orderId: "order-2",
          menuItemId: "fries",
          name: "Fries",
          unitPrice: 15_000,
          quantity: 1,
        },
        // Changed by an Override, and renamed on the Menu since.
        {
          orderId: "order-3",
          menuItemId: "tea",
          name: "Iced lemon tea",
          unitPrice: 6000,
          quantity: 1,
        },
      ],
    });

    expect(itemSalesOf(orders)).toStrictEqual([
      {
        menuItemId: "tea",
        name: "Iced lemon tea",
        quantity: 3,
        amount: 22_000,
      },
      { menuItemId: "fries", name: "Fries", quantity: 1, amount: 15_000 },
    ]);
  });

  it("is empty for a Bill with no billed Orders", () => {
    expect(itemSalesOf([])).toStrictEqual([]);
  });
});

describe(correctionTotalsOf, () => {
  it("sums each kind apart, with price fixes signed", () => {
    expect(
      correctionTotalsOf([
        { kind: "refund", amount: 4000 },
        { kind: "refund", amount: 1000 },
        { kind: "extra-payment", amount: 2000 },
        { kind: "payment-method", amount: 20_000 },
        { kind: "price-fix", amount: -3000 },
        { kind: "price-fix", amount: 1000 },
      ])
    ).toStrictEqual({
      corrections: 6,
      refunds: 5000,
      extraPayments: 2000,
      methodChanges: 20_000,
      priceFixes: -2000,
    });
  });

  it("is all zeros without Corrections", () => {
    expect(correctionTotalsOf([])).toStrictEqual({
      corrections: 0,
      refunds: 0,
      extraPayments: 0,
      methodChanges: 0,
      priceFixes: 0,
    });
  });
});

describe(playedMinuteOf, () => {
  it("drops the seconds, as pricing does (P1)", () => {
    const start = playedMinuteOf(DateTime.makeUnsafe("2026-12-11T09:00:59Z"));
    const end = playedMinuteOf(DateTime.makeUnsafe("2026-12-11T09:45:01Z"));

    expect(end - start).toBe(45);
  });
});

describe(addRevenue, () => {
  it("adds every field, so a range's total is the sum of its days", () => {
    const friday = revenueOfBillPaid(paidPayload(paid));

    const saturday = {
      ...noRevenue,
      collected: 5000,
      tips: 2000,
      rounding: -100,
    };

    expect(addRevenue(friday, saturday)).toStrictEqual({
      ...friday,
      tips: friday.tips + 2000,
      rounding: friday.rounding - 100,
      collected: 5000,
    });
    expect(addRevenue(noRevenue, friday)).toStrictEqual(friday);
  });
});

describe(addCorrectionTotals, () => {
  it("adds every kind, with price fixes that may be negative", () => {
    expect(
      addCorrectionTotals(
        correctionTotalsOf([
          { kind: "refund", amount: 4000 },
          { kind: "price-fix", amount: -1000 },
        ]),
        correctionTotalsOf([
          { kind: "extra-payment", amount: 2000 },
          { kind: "payment-method", amount: 20_000 },
          { kind: "price-fix", amount: -500 },
        ])
      )
    ).toStrictEqual({
      corrections: 5,
      refunds: 4000,
      extraPayments: 2000,
      methodChanges: 20_000,
      priceFixes: -1500,
    });
    expect(noCorrections).toStrictEqual(correctionTotalsOf([]));
  });
});

const day = (value: string) => BusinessDay.make(value);

describe(reportDays, () => {
  it.each([
    { from: "2026-12-11", to: "2026-12-11", days: ["2026-12-11"] },
    {
      from: "2026-12-30",
      to: "2027-01-02",
      days: ["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"],
    },
    {
      from: "2028-02-28",
      to: "2028-03-01",
      days: ["2028-02-28", "2028-02-29", "2028-03-01"],
    },
  ])("lists every day from $from to $to", ({ from, to, days }) => {
    expect(reportDays({ from: day(from), to: day(to) })).toStrictEqual(
      Result.succeed(days)
    );
  });

  it("takes a month of 31 days, and no more", () => {
    const month = reportDays({
      from: day("2026-11-12"),
      to: day("2026-12-12"),
    });

    expect(Result.map(month, (days) => days.length)).toStrictEqual(
      Result.succeed(maxReportDays)
    );
    expect(
      reportDays({ from: day("2026-11-11"), to: day("2026-12-12") })
    ).toStrictEqual(Result.fail("too-long"));
  });

  it.each([
    { from: "2026-12-12", to: "2026-12-11", problem: "ends-before-start" },
    { from: "2026-02-29", to: "2026-03-01", problem: "not-a-day" },
    { from: "2026-12-11", to: "2026-12-32", problem: "not-a-day" },
    { from: "2026-13-01", to: "2026-13-01", problem: "not-a-day" },
  ])("refuses $from to $to: $problem", ({ from, to, problem }) => {
    expect(reportDays({ from: day(from), to: day(to) })).toStrictEqual(
      Result.fail(problem)
    );
  });

  it("explains each problem in plain words", () => {
    expect(reportRangeProblemText("too-long")).toBe(
      "A report covers at most 31 days. Pick a shorter range."
    );
  });
});

describe(viewReport, () => {
  const today = day("2026-12-12");

  it.each([
    { from: "2026-12-12", to: "2026-12-12", range: "today" },
    { from: "2026-12-11", to: "2026-12-11", range: "any" },
    { from: "2026-12-11", to: "2026-12-12", range: "any" },
    { from: "2026-12-13", to: "2026-12-13", range: "any" },
  ])("asks for $range from $from to $to", ({ from, to, range }) => {
    expect(viewReport({ from: day(from), to: day(to) }, today)).toStrictEqual({
      _tag: "ViewReport",
      range,
    });
  });
});

describe(reportAccess, () => {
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

  const cashier =
    starterRoles.find((found) => found.name === "Cashier")?.permissions ?? [];

  it.each([
    {
      who: "the Owner",
      membership: new Membership({
        venue,
        role: { id: ownerRoleId, name: ownerRoleName },
        permissions,
      }),
      access: "any",
    },
    { who: "a Cashier", membership: memberWith(...cashier), access: "today" },
    {
      who: "a Member with view-all-reports alone",
      membership: memberWith("view-all-reports"),
      access: "any",
    },
    {
      who: "a Member with neither",
      membership: memberWith("start-sessions"),
      access: "none",
    },
  ])("gives $who $access", ({ membership, access }) => {
    expect(reportAccess(membership)).toBe(access);
  });
});
