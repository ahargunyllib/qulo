import type { DateTime } from "effect";
import { Option, Result, Schema } from "effect";

import { BusinessDay } from "./business-day.ts";
import type { Correction } from "./correction.ts";
import type {
  BalanceOwedCollected,
  BalanceOwedWrittenOff,
  BillPaidV1,
} from "./event.ts";
import type { MenuItemId, MenuItemName } from "./menu.ts";
import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { Rupiah } from "./pricing/money.ts";
import { toEpochMinute } from "./pricing/time-pieces.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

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

/** Adds two Revenues, field by field: a day to a range's total. */
export const addRevenue = (left: Revenue, right: Revenue): Revenue => ({
  bills: left.bills + right.bills,
  tableTime: left.tableTime + right.tableTime,
  foodAndDrinks: left.foodAndDrinks + right.foodAndDrinks,
  discount: left.discount + right.discount,
  serviceCharge: left.serviceCharge + right.serviceCharge,
  tax: left.tax + right.tax,
  includedTax: left.includedTax + right.includedTax,
  rounding: left.rounding + right.rounding,
  total: left.total + right.total,
  tips: left.tips + right.tips,
  owedAtClose: left.owedAtClose + right.owedAtClose,
  writtenOffAtClose: left.writtenOffAtClose + right.writtenOffAtClose,
  collected: left.collected + right.collected,
  writtenOffLater: left.writtenOffLater + right.writtenOffLater,
});

/** No Corrections: what a day without them has. */
export const noCorrections: CorrectionTotals = correctionTotalsOf([]);

/** Adds two CorrectionTotals, field by field: a day to a range's total. */
export const addCorrectionTotals = (
  left: CorrectionTotals,
  right: CorrectionTotals
): CorrectionTotals => ({
  corrections: left.corrections + right.corrections,
  refunds: left.refunds + right.refunds,
  extraPayments: left.extraPayments + right.extraPayments,
  methodChanges: left.methodChanges + right.methodChanges,
  priceFixes: left.priceFixes + right.priceFixes,
});

/**
 * The most Business days one report covers: a month. A range reads one row
 * of revenue a day, and the rows of its paid Sessions, Menu items and
 * Corrections, so a month stays a few thousand rows of D1.
 */
export const maxReportDays = 31;

/**
 * Why Business days can't be read as one report.
 *
 * - `not-a-day`: a day that isn't on the calendar, such as `2026-02-30`.
 * - `ends-before-start`: the last day is before the first.
 * - `too-long`: more than `maxReportDays` days.
 */
export const ReportRangeProblem = Schema.Literals([
  "not-a-day",
  "ends-before-start",
  "too-long",
]);

export type ReportRangeProblem = typeof ReportRangeProblem.Type;

/** What each ReportRangeProblem means, in the words the report page shows. */
export const reportRangeProblemText = (problem: ReportRangeProblem): string => {
  switch (problem) {
    case "not-a-day": {
      return "Pick a day that is on the calendar.";
    }

    case "ends-before-start": {
      return "The last day must be on or after the first day.";
    }

    case "too-long": {
      return `A report covers at most ${maxReportDays} days. Pick a shorter range.`;
    }

    default: {
      return problem satisfies never;
    }
  }
};

const dayLength = 24 * 60 * 60 * 1000;

/** Milliseconds since the epoch at the start of the day, if it is on the calendar. */
const startOf = (day: BusinessDay): Option.Option<number> => {
  const start = Date.parse(`${day}T00:00:00Z`);

  // Date.parse rolls `2026-02-30` over to March: only a real day comes back.
  return Number.isNaN(start) ||
    new Date(start).toISOString().slice(0, 10) !== day
    ? Option.none()
    : Option.some(start);
};

/**
 * Every Business day from `from` to `to`, both included, in order, as one
 * report covers them: at most `maxReportDays`, and never a day that isn't
 * on the calendar.
 */
export const reportDays = (days: {
  readonly from: BusinessDay;
  readonly to: BusinessDay;
}): Result.Result<
  readonly [BusinessDay, ...BusinessDay[]],
  ReportRangeProblem
> => {
  const from = startOf(days.from);
  const to = startOf(days.to);

  if (Option.isNone(from) || Option.isNone(to)) {
    return Result.fail("not-a-day");
  }

  const count = Math.round((to.value - from.value) / dayLength) + 1;

  if (count < 1) {
    return Result.fail("ends-before-start");
  }

  if (count > maxReportDays) {
    return Result.fail("too-long");
  }

  const dayAt = (index: number) =>
    BusinessDay.make(
      new Date(from.value + index * dayLength).toISOString().slice(0, 10)
    );

  return Result.succeed([
    dayAt(0),
    ...Array.from({ length: count - 1 }, (_, index) => dayAt(index + 1)),
  ]);
};

/**
 * The `can()` action for a report of these Business days. Today's alone
 * needs `view-today-report` or `view-all-reports`; any other day or range
 * needs `view-all-reports`. Only the VenueObject knows today, from the
 * Venue's time zone and cutoff.
 */
export const viewReport = (
  days: { readonly from: BusinessDay; readonly to: BusinessDay },
  today: BusinessDay
): ActionOf<"ViewReport"> => ({
  _tag: "ViewReport",
  range: days.from === today && days.to === today ? "today" : "any",
});

/**
 * Which reports a Membership may read: none, today's alone, or any day and
 * range. The web app uses it only to choose what to show. The Worker and
 * the VenueObject check again.
 */
export const reportAccess = (
  membership: Membership
): "none" | "today" | "any" => {
  const actor = actorOfMembership(membership);
  const venue = { demo: false };

  if (can(actor, { _tag: "ViewReport", range: "any" }, venue).allowed) {
    return "any";
  }

  return can(actor, { _tag: "ViewReport", range: "today" }, venue).allowed
    ? "today"
    : "none";
};
