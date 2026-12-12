import type { DateTime } from "effect";
import { Option, Schema } from "effect";

import type { Correction } from "./correction.ts";
import type {
  BalanceOwedCollected,
  BalanceOwedWrittenOff,
  BillPaidV1,
} from "./event.ts";
import type { MenuItemId, MenuItemName } from "./menu.ts";
import { Rupiah } from "./pricing/money.ts";
import { toEpochMinute } from "./pricing/time-pieces.ts";

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * A Venue's revenue on one Business day, or what one Event adds to it, in
 * whole rupiah. Revenue counts on the Business day a Bill closes. Sales are
 * table time (with the Package and the Minimum charge) and food and drinks,
 * after the discount, as pricing splits them (P9). A Counter sale's Orders
 * are food and drinks. `includedTax` is the part of `tax` already inside
 * prices (P10), so `total` is the sales, the service charge, `tax` less
 * `includedTax`, and `rounding`.
 *
 * Apart from sales: `tips`, what Bills left as a Balance owed or wrote off
 * when they closed, and what was `collected` or written off of Balances
 * owed later, on the Business day that happened (the owner decided on 12
 * December 2026 that a collection is "collected" that day, not new sales).
 */
export const Revenue = Schema.Struct({
  bills: Count,
  tableTime: Rupiah,
  foodAndDrinks: Rupiah,
  discount: Rupiah,
  serviceCharge: Rupiah,
  tax: Rupiah,
  includedTax: Rupiah,
  rounding: Schema.Int,
  total: Rupiah,
  tips: Rupiah,
  owedAtClose: Rupiah,
  writtenOffAtClose: Rupiah,
  collected: Rupiah,
  writtenOffLater: Rupiah,
});

export type Revenue = typeof Revenue.Type;

/** No revenue: what a day without Bills, collections or Write-offs has. */
export const noRevenue: Revenue = {
  bills: 0,
  tableTime: 0,
  foodAndDrinks: 0,
  discount: 0,
  serviceCharge: 0,
  tax: 0,
  includedTax: 0,
  rounding: 0,
  total: 0,
  tips: 0,
  owedAtClose: 0,
  writtenOffAtClose: 0,
  collected: 0,
  writtenOffLater: 0,
};

/**
 * What a closed Bill adds to the revenue of the Business day it closed on:
 * one Bill and its money, its Tip, and any Balance owed or Write-off left
 * when it closed.
 */
export const revenueOfBillPaid = (paid: BillPaidV1["payload"]): Revenue => ({
  ...noRevenue,
  bills: 1,
  tableTime: paid.sales.tableTime,
  foodAndDrinks: paid.sales.foodAndDrinks,
  discount: paid.discount,
  serviceCharge: paid.serviceCharge,
  tax: paid.tax,
  includedTax: paid.taxIncluded ? paid.tax : 0,
  rounding: paid.rounding,
  total: paid.total,
  tips: paid.tip,
  owedAtClose: Option.match(paid.balanceOwed, {
    onNone: () => 0,
    onSome: (owed) => owed.amount,
  }),
  writtenOffAtClose: Option.match(paid.writeOff, {
    onNone: () => 0,
    onSome: (writeOff) => writeOff.amount,
  }),
});

/** What a collection of a Balance owed adds to the day it was paid: no sales. */
export const revenueOfCollection = (
  collection: BalanceOwedCollected["payload"]
): Revenue => ({ ...noRevenue, collected: collection.amount });

/** What a later Write-off of a Balance owed adds to its own day: no sales. */
export const revenueOfWriteOff = (
  writeOff: BalanceOwedWrittenOff["payload"]
): Revenue => ({ ...noRevenue, writtenOffLater: writeOff.amount });

/** What paid Bills sold of one Menu item. */
export interface ItemSale {
  readonly menuItemId: MenuItemId;
  readonly name: MenuItemName;
  readonly quantity: number;
  /** Each Order's price in force times its quantity, before the discount. */
  readonly amount: Rupiah;
}

/**
 * What a closed Bill sold of each Menu item, from its billed Orders: one
 * entry per Menu item, in the order it first appears. Voided Orders aren't
 * billed, so `BillPaid.v1` never carries them. The name is the one the
 * last Order of the Menu item copied.
 */
export const itemSalesOf = (
  orders: BillPaidV1["payload"]["orders"]
): readonly ItemSale[] => {
  const sales = new Map<MenuItemId, ItemSale>();

  for (const order of orders) {
    const sold = sales.get(order.menuItemId);

    sales.set(order.menuItemId, {
      menuItemId: order.menuItemId,
      name: order.name,
      quantity: (sold?.quantity ?? 0) + order.quantity,
      amount: (sold?.amount ?? 0) + order.unitPrice * order.quantity,
    });
  }

  return [...sales.values()];
};

/**
 * What Corrections came to, apart from sales: how many, the money refunded
 * and paid as extra Payments, the Payments moved to another Payment method,
 * and the price fixes, which are negative when they took off more than
 * they added.
 */
export const CorrectionTotals = Schema.Struct({
  corrections: Count,
  refunds: Rupiah,
  extraPayments: Rupiah,
  methodChanges: Rupiah,
  priceFixes: Schema.Int,
});

export type CorrectionTotals = typeof CorrectionTotals.Type;

/** A Correction's kind and amount: all its totals need. */
export type CorrectionAmount = {
  readonly [Kind in Correction["kind"]]: {
    readonly kind: Kind;
    readonly amount: number;
  };
}[Correction["kind"]];

/** Sums Corrections by kind. */
export const correctionTotalsOf = (
  corrections: readonly CorrectionAmount[]
): CorrectionTotals => {
  const totals = {
    corrections: corrections.length,
    refunds: 0,
    extraPayments: 0,
    methodChanges: 0,
    priceFixes: 0,
  };

  for (const correction of corrections) {
    switch (correction.kind) {
      case "refund": {
        totals.refunds += correction.amount;
        break;
      }

      case "extra-payment": {
        totals.extraPayments += correction.amount;
        break;
      }

      case "payment-method": {
        totals.methodChanges += correction.amount;
        break;
      }

      case "price-fix": {
        totals.priceFixes += correction.amount;
        break;
      }

      default: {
        correction satisfies never;
      }
    }
  }

  return totals;
};

/**
 * The minute an instant falls in, in whole minutes since the Unix epoch,
 * with the seconds dropped as pricing drops them (P1). A Segment played the
 * minutes between its start's and its end's.
 */
export const playedMinuteOf = (instant: DateTime.DateTime): number =>
  toEpochMinute(instant);
