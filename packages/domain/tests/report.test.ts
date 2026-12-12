import { DateTime, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  BalanceOwedCollected,
  BalanceOwedWrittenOff,
  BillPaidV1,
  correctionTotalsOf,
  itemSalesOf,
  noRevenue,
  playedMinuteOf,
  revenueOfBillPaid,
  revenueOfCollection,
  revenueOfWriteOff,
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
