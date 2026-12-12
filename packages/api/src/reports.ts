import {
  BillId,
  BusinessDay,
  BusinessDayInput,
  CorrectionReportDay,
  CorrectionTotals,
  MenuItemId,
  MenuItemName,
  ReceiptToken,
  ReportRangeProblem,
  Revenue,
  Rupiah,
  TableId,
  TableName,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * The Business days can't be read as one report, as `problem` says, in
 * plain words in `message`.
 */
export class ReportRangeInvalid extends Schema.TaggedError<ReportRangeInvalid>()(
  "ReportRangeInvalid",
  { problem: ReportRangeProblem, message: Schema.String },
  { httpApiStatus: HttpStatus.fromLiteral("UnprocessableEntity") }
) {}

/** A Bill that Corrections counting toward the report's days corrected. */
export const CorrectedBill = Schema.Struct({
  billId: BillId,
  /** The Business day the Bill closed on, which may be outside the report. */
  billBusinessDay: BusinessDay,
  /** The Corrections of it that count toward the report's days. */
  corrections: Schema.Int,
  /** What the Bill comes to after the newest of them. */
  total: Rupiah,
  /** Its Receipt's link, which shows every Correction. None before #103. */
  receiptToken: Schema.OptionFromNullOr(ReceiptToken),
});

export type CorrectedBill = typeof CorrectedBill.Type;

/** What paid Sessions played on one Table. */
export const TableUsage = Schema.Struct({
  tableId: TableId,
  /** None for a Table no Event named yet. */
  name: Schema.OptionFromNullOr(TableName),
  /** The minutes played, after any Override of the times, not those billed. */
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

/**
 * What one Business day, or a range in total, adds up to: its revenue, its
 * Corrections apart from sales, its paid Sessions, each once however many
 * Tables it played on, and the minutes they played.
 */
export const ReportSums = Schema.Struct({
  revenue: Revenue,
  corrections: CorrectionTotals,
  sessions: Schema.Int,
  minutes: Schema.Int,
});

export type ReportSums = typeof ReportSums.Type;

/** One Business day of a report. */
export const ReportDay = Schema.Struct({
  businessDay: BusinessDay,
  ...ReportSums.fields,
});

export type ReportDay = typeof ReportDay.Type;

/**
 * A report of the Business days from `from` to `to`, from the read models
 * in D1, so it can lag a few seconds behind the Board. `today` is the
 * Venue's Business day now. `correctionsCountToward` is the Venue setting
 * now: each Correction counts toward the day the setting chose when it was
 * made.
 */
export const Report = Schema.Struct({
  today: BusinessDay,
  from: BusinessDay,
  to: BusinessDay,
  correctionsCountToward: CorrectionReportDay,
  /** Every day of the range, in order, with zeros for a quiet one. */
  days: Schema.Array(ReportDay),
  total: ReportSums,
  correctedBills: Schema.Array(CorrectedBill),
  /** Most minutes first. */
  tables: Schema.Array(TableUsage),
  /** Best sellers first: by quantity, then amount. */
  items: Schema.Array(ItemSales),
});

export type Report = typeof Report.Type;

/**
 * Reports per Business day. Today's needs `view-today-report` or
 * `view-all-reports`; any other day, or a range of up to 31 days, needs
 * `view-all-reports`.
 */
export class ReportsApiGroup extends HttpApiGroup.make("reports")
  .add(
    // Today's report without days. `to` defaults to `from`, and `from` to
    // `to`.
    HttpApiEndpoint.get("report", "/:venueId/reports", {
      params: { venueId: VenueId },
      query: Schema.Struct({
        from: BusinessDayInput.pipe(Schema.optionalKey),
        to: BusinessDayInput.pipe(Schema.optionalKey),
      }),
      success: Report,
      error: [VenueNotFound, NotAllowed, ReportRangeInvalid],
    })
  )
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
