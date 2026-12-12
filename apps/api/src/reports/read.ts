import { D1Client } from "@effect/sql-d1";
import type { CorrectedBill, ReportDay, ReportSums } from "@qulo/api";
import { ItemSales, TableUsage } from "@qulo/api";
import type { VenueId } from "@qulo/domain";
import {
  addCorrectionTotals,
  addRevenue,
  BillId,
  BusinessDay,
  correctionTotalsOf,
  noCorrections,
  noRevenue,
  ReceiptToken,
  Revenue,
  Rupiah,
} from "@qulo/domain";
import { Effect, Schema } from "effect";
import { SqlSchema } from "effect/sql";

/**
 * What the read models in D1 hold for some Business days: each day's sums,
 * their total, the Bills that Corrections counting toward them corrected,
 * and what paid Sessions played on each Table and paid Bills sold of each
 * Menu item over all of them.
 */
export interface ReadModels {
  readonly days: readonly ReportDay[];
  readonly total: ReportSums;
  readonly correctedBills: readonly CorrectedBill[];
  readonly tables: readonly TableUsage[];
  readonly items: readonly ItemSales[];
}

const Days = Schema.Struct({
  venueId: Schema.String,
  from: Schema.String,
  to: Schema.String,
});

const RevenueRow = Schema.Struct({
  businessDay: BusinessDay,
  ...Revenue.fields,
});

const CorrectionRow = Schema.Struct({
  businessDay: BusinessDay,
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
  receiptToken: Schema.OptionFromNullOr(ReceiptToken),
});

const SessionsRow = Schema.Struct({
  businessDay: BusinessDay,
  sessions: Schema.Int,
  minutes: Schema.Int,
});

/**
 * Reads a report of a Venue's Business days from D1: `days` in order, one
 * to 31 of them, as `reportDays` checked them. It never asks the
 * VenueObject, so it can lag a few seconds behind the Board.
 *
 * It makes five queries, at once, whatever the range: one row a day of
 * revenue, one per Correction, one per day of paid Sessions, and one per
 * Table and per Menu item over the range. D1 reads one row per paid
 * Session and Table, and per Menu item sold each day, to sum them.
 */
export const readReport = Effect.fn("Reports.readReport")(function* (
  venueId: VenueId,
  days: readonly [BusinessDay, ...BusinessDay[]]
) {
  const d1 = yield* D1Client.D1Client;
  const request = { venueId, from: days[0], to: days.at(-1) ?? days[0] };

  const revenue = SqlSchema.findAll({
    Request: Days,
    Result: RevenueRow,
    execute: (range) =>
      d1`SELECT business_day, bills, table_time, food_and_drinks, discount,
           service_charge, tax, included_tax, rounding, total, tips,
           owed_at_close, written_off_at_close, collected, written_off_later
         FROM report_daily_revenue
         WHERE venue_id = ${range.venueId}
           AND business_day BETWEEN ${range.from} AND ${range.to}`,
  })(request);

  // A Bill paid before #103 has no Receipt, so the join may find none.
  const corrections = SqlSchema.findAll({
    Request: Days,
    Result: CorrectionRow,
    execute: (range) =>
      d1`SELECT c.business_day, c.bill_id, c.bill_business_day, c.kind,
           c.amount, c.total, r.token AS receipt_token
         FROM report_corrections c
         LEFT JOIN receipts r
           ON r.venue_id = c.venue_id AND r.bill_id = c.bill_id
         WHERE c.venue_id = ${range.venueId}
           AND c.business_day BETWEEN ${range.from} AND ${range.to}
         ORDER BY c.correction_id`,
  })(request);

  // A paid Session's Tables all count on the day its Bill closed, so a
  // Session counts once a day, and once in the range.
  const sessions = SqlSchema.findAll({
    Request: Days,
    Result: SessionsRow,
    execute: (range) =>
      d1`SELECT business_day, COUNT(DISTINCT session_id) AS sessions,
           SUM(minutes) AS minutes
         FROM report_table_usage
         WHERE venue_id = ${range.venueId}
           AND business_day BETWEEN ${range.from} AND ${range.to}
         GROUP BY business_day`,
  })(request);

  const tables = SqlSchema.findAll({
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

  // With MAX(), SQLite takes the bare `name` from the row with the newest
  // `named_by`, so a Menu item renamed during the range shows its new name.
  const items = SqlSchema.findAll({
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

  const read = yield* Effect.all(
    { revenue, corrections, sessions, tables, items },
    { concurrency: "unbounded" }
  );

  const byDay = new Map<string, ReportDay>(
    days.map((businessDay) => [
      businessDay,
      {
        businessDay,
        revenue: noRevenue,
        corrections: noCorrections,
        sessions: 0,
        minutes: 0,
      },
    ])
  );

  /** Changes one day of the range. A row outside it can't come back. */
  const change = (
    businessDay: BusinessDay,
    update: (day: ReportDay) => ReportDay
  ) => {
    const day = byDay.get(businessDay);

    if (day !== undefined) {
      byDay.set(businessDay, update(day));
    }
  };

  for (const { businessDay, ...revenueOfDay } of read.revenue) {
    change(businessDay, (day) => ({ ...day, revenue: revenueOfDay }));
  }

  for (const row of read.sessions) {
    change(row.businessDay, (day) => ({
      ...day,
      sessions: row.sessions,
      minutes: row.minutes,
    }));
  }

  const corrected = new Map<string, CorrectedBill>();

  for (const row of read.corrections) {
    change(row.businessDay, (day) => ({
      ...day,
      corrections: addCorrectionTotals(
        day.corrections,
        correctionTotalsOf([row])
      ),
    }));

    corrected.set(row.billId, {
      billId: row.billId,
      billBusinessDay: row.billBusinessDay,
      corrections: (corrected.get(row.billId)?.corrections ?? 0) + 1,
      total: row.total,
      receiptToken: row.receiptToken,
    });
  }

  let total: ReportSums = {
    revenue: noRevenue,
    corrections: noCorrections,
    sessions: 0,
    minutes: 0,
  };

  for (const day of byDay.values()) {
    total = {
      revenue: addRevenue(total.revenue, day.revenue),
      corrections: addCorrectionTotals(total.corrections, day.corrections),
      sessions: total.sessions + day.sessions,
      minutes: total.minutes + day.minutes,
    };
  }

  return {
    days: [...byDay.values()],
    total,
    correctedBills: [...corrected.values()],
    tables: read.tables,
    items: read.items,
  } satisfies ReadModels;
});
