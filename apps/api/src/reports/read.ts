import { D1Client } from "@effect/sql-d1";
import type { CorrectionTotals, VenueId } from "@qulo/domain";
import {
  BillId,
  BusinessDay,
  correctionTotalsOf,
  MenuItemId,
  MenuItemName,
  Revenue,
  Rupiah,
  TableId,
  TableName,
} from "@qulo/domain";
import { Effect, Schema } from "effect";
import { SqlSchema } from "effect/sql";

/** The Business days a report covers, from `from` to `to`, both included. */
export interface ReportDays {
  readonly from: BusinessDay;
  readonly to: BusinessDay;
}

/** A Bill that Corrections counting toward the report's days corrected. */
export const CorrectedBill = Schema.Struct({
  billId: BillId,
  /** The Business day the Bill closed on, which may be outside the report. */
  billBusinessDay: BusinessDay,
  corrections: Schema.Int,
  /** What the Bill comes to after the newest of them. */
  total: Rupiah,
});

export type CorrectedBill = typeof CorrectedBill.Type;

/** What paid Sessions played on one Table. */
export const TableUsage = Schema.Struct({
  tableId: TableId,
  /** None for a Table no Event named yet. */
  name: Schema.OptionFromNullOr(TableName),
  minutes: Schema.Int,
  /** A Session that moved counts on each Table it played on. */
  sessions: Schema.Int,
});

export type TableUsage = typeof TableUsage.Type;

/** What paid Bills sold of one Menu item. */
export const ItemSales = Schema.Struct({
  menuItemId: MenuItemId,
  name: MenuItemName,
  quantity: Schema.Int,
  /** At each Order's price in force, before the Bill's discount. */
  amount: Rupiah,
});

export type ItemSales = typeof ItemSales.Type;

/** A report of some Business days, from the read models in D1. */
export interface Report {
  readonly revenue: Revenue;
  readonly corrections: {
    readonly totals: CorrectionTotals;
    readonly bills: readonly CorrectedBill[];
  };
  readonly tables: readonly TableUsage[];
  /** Each paid Session once, however many Tables it played on. */
  readonly sessions: number;
  /** Best sellers first: by quantity, then amount. */
  readonly items: readonly ItemSales[];
}

const Days = Schema.Struct({
  venueId: Schema.String,
  from: Schema.String,
  to: Schema.String,
});

const CorrectionRow = Schema.Struct({
  billId: BillId,
  billBusinessDay: BusinessDay,
  kind: Schema.Literals([
    "refund",
    "extra-payment",
    "payment-method",
    "price-fix",
  ]),
  amount: Schema.Int,
  total: Rupiah,
});

/**
 * Reads a report of a Venue's Business days from D1. It never asks the
 * VenueObject, so it can lag a few seconds behind the Board. Each read
 * touches one row per day of revenue, and one per Correction, paid
 * Session and Table, and Menu item sold each day.
 */
export const readReport = Effect.fn("Reports.readReport")(function* (
  venueId: VenueId,
  days: ReportDays
) {
  const d1 = yield* D1Client.D1Client;
  const request = { venueId, from: days.from, to: days.to };

  // Sums without GROUP BY always answer one row, of zeros for no rows.
  const revenue = yield* SqlSchema.findOne({
    Request: Days,
    Result: Revenue,
    execute: (range) =>
      d1`SELECT
           COALESCE(SUM(bills), 0) AS bills,
           COALESCE(SUM(table_time), 0) AS table_time,
           COALESCE(SUM(food_and_drinks), 0) AS food_and_drinks,
           COALESCE(SUM(discount), 0) AS discount,
           COALESCE(SUM(service_charge), 0) AS service_charge,
           COALESCE(SUM(tax), 0) AS tax,
           COALESCE(SUM(included_tax), 0) AS included_tax,
           COALESCE(SUM(rounding), 0) AS rounding,
           COALESCE(SUM(total), 0) AS total,
           COALESCE(SUM(tips), 0) AS tips,
           COALESCE(SUM(owed_at_close), 0) AS owed_at_close,
           COALESCE(SUM(written_off_at_close), 0) AS written_off_at_close,
           COALESCE(SUM(collected), 0) AS collected,
           COALESCE(SUM(written_off_later), 0) AS written_off_later
         FROM report_daily_revenue
         WHERE venue_id = ${range.venueId}
           AND business_day BETWEEN ${range.from} AND ${range.to}`,
  })(request);

  const corrections = yield* SqlSchema.findAll({
    Request: Days,
    Result: CorrectionRow,
    execute: (range) =>
      d1`SELECT bill_id, bill_business_day, kind, amount, total
         FROM report_corrections
         WHERE venue_id = ${range.venueId}
           AND business_day BETWEEN ${range.from} AND ${range.to}
         ORDER BY correction_id`,
  })(request);

  const tables = yield* SqlSchema.findAll({
    Request: Days,
    Result: TableUsage,
    execute: (range) =>
      d1`SELECT usage.table_id, named.name,
           SUM(usage.minutes) AS minutes, COUNT(*) AS sessions
         FROM report_table_usage usage
         LEFT JOIN report_tables named
           ON named.venue_id = usage.venue_id
          AND named.table_id = usage.table_id
         WHERE usage.venue_id = ${range.venueId}
           AND usage.business_day BETWEEN ${range.from} AND ${range.to}
         GROUP BY usage.table_id
         ORDER BY minutes DESC, named.name`,
  })(request);

  const sessions = yield* SqlSchema.findOne({
    Request: Days,
    Result: Schema.Struct({ sessions: Schema.Int }),
    execute: (range) =>
      d1`SELECT COUNT(DISTINCT session_id) AS sessions
         FROM report_table_usage
         WHERE venue_id = ${range.venueId}
           AND business_day BETWEEN ${range.from} AND ${range.to}`,
  })(request);

  // With MAX(), SQLite takes the bare `name` from the row with the newest
  // `named_by`, so a Menu item renamed during the range shows its new name.
  const items = yield* SqlSchema.findAll({
    Request: Days,
    Result: ItemSales,
    execute: (range) =>
      d1`SELECT menu_item_id, name, MAX(named_by) AS named_by,
           SUM(quantity) AS quantity, SUM(amount) AS amount
         FROM report_item_sales
         WHERE venue_id = ${range.venueId}
           AND business_day BETWEEN ${range.from} AND ${range.to}
         GROUP BY menu_item_id
         ORDER BY quantity DESC, amount DESC, name`,
  })(request);

  const corrected = new Map<string, CorrectedBill>();

  for (const row of corrections) {
    corrected.set(row.billId, {
      billId: row.billId,
      billBusinessDay: row.billBusinessDay,
      corrections: (corrected.get(row.billId)?.corrections ?? 0) + 1,
      total: row.total,
    });
  }

  return {
    revenue,
    corrections: {
      totals: correctionTotalsOf(corrections),
      bills: [...corrected.values()],
    },
    tables,
    sessions: sessions.sessions,
    items,
  } satisfies Report;
});
