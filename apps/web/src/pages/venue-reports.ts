import type {
  CorrectedBill,
  ItemSales,
  Report,
  ReportDay,
  TableUsage,
} from "@qulo/api";
import {
  BusinessDay,
  maxReportDays,
  reportAccess,
  VenueId,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetReport, RefreshReport } from "../api/reports.ts";
import { GetVenue } from "../api/venues.ts";
import { businessDayText } from "../components/bill.ts";
import { rupiahText } from "../components/rate-windows.ts";

/** The day `days` after `day`, such as `2026-12-11` for -1 from the 12th. */
const dayAfter = (day: string, days: number) => {
  const date = new Date(`${day}T00:00:00Z`);

  date.setUTCDate(date.getUTCDate() + days);

  return date.toISOString().slice(0, 10);
};

const minDay = (left: string, right: string) => (left < right ? left : right);

const maxDay = (left: string, right: string) => (left > right ? left : right);

const isDay = Schema.is(
  Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u))
);

/** Minutes as hours played, such as "3 h 20 min" or "40 min". */
const hoursText = (minutes: number) => {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;

  if (hours === 0) {
    return `${rest} min`;
  }

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
};

/** An amount that may take money off, such as a price fix: "−Rp1,000". */
const signedText = (amount: number) =>
  amount < 0 ? `−${rupiahText(-amount)}` : rupiahText(amount);

const countText = (count: number, one: string, many: string) =>
  count === 1 ? `1 ${one}` : `${count} ${many}`;

/** A Business day with its year, such as "Fri 11 Dec 2026". */
const dayWithYear = (day: string) =>
  new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));

/** What the report covers: today, one Business day or a range. */
const heading = (report: Report) => {
  if (report.from === report.to) {
    return report.from === report.today
      ? `Today, ${dayWithYear(report.from)}`
      : dayWithYear(report.from);
  }

  return `${dayWithYear(report.from)} to ${dayWithYear(report.to)}`;
};

export const VenueReportsMessage = UiSchema.TaggedEnum({
  /** Shows one Business day. Empty for today. */
  PickedDay: { day: Schema.String },
  /**
   * Shows a range. `moved` is the day the Member picked: the other one
   * follows it, so the range never ends before it starts or runs past 31
   * days.
   */
  PickedRange: {
    from: Schema.String,
    to: Schema.String,
    moved: Schema.Literals(["from", "to"]),
  },
  /** Reads the report again. */
  PressedRefresh: {},
  Refreshed: {},
});

const Message = VenueReportsMessage;

/**
 * The report of a Venue's Business days, from the read models in D1:
 * revenue split into table time and food and drinks, then the discount,
 * service charge, tax and total, with Tips, Balances owed, collections and
 * Write-offs apart from sales; the Corrections that count toward the days,
 * with the Bills they corrected; hours played and Sessions per Table; and
 * the best-selling Menu items. A range adds up per day and in total.
 *
 * A Member with `view-today-report` sees today's Business day. One with
 * `view-all-reports` picks any day, or a range of up to 31 days. The report
 * is built from Events after the fact, so it can lag a few seconds behind
 * the Board, and the page says so.
 */
export const VenueReportsPageNoDeps = Html.component({
  name: "VenueReportsPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    /** The first and last day shown, or null for today's. */
    from: Schema.NullOr(Schema.String),
    to: Schema.NullOr(Schema.String),
  }),
  message: VenueReportsMessage,
  queries: {
    report: {
      query: GetReport,
      args: ($) => ({
        params: { venueId: VenueId.make($.props.venueId) },
        query:
          $.model.from === null || $.model.to === null
            ? {}
            : {
                from: BusinessDay.make($.model.from),
                to: BusinessDay.make($.model.to),
              },
      }),
    },
    // Whether the Member may pick days.
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({ from: null, to: null }),
  update: {
    PickedDay: ($, { day }) =>
      isDay(day)
        ? $.evolve({ from: day, to: day })
        : $.evolve({ from: null, to: null }),
    PickedRange: ($, { from, to, moved }) => {
      if (!isDay(from) || !isDay(to)) {
        return $.model;
      }

      const longest = maxReportDays - 1;

      return moved === "from"
        ? $.evolve({
            from,
            to: to < from ? from : minDay(to, dayAfter(from, longest)),
          })
        : $.evolve({
            to,
            from: from > to ? to : maxDay(from, dayAfter(to, -longest)),
          });
    },
    PressedRefresh: ($) =>
      $.run(
        RefreshReport.make({}).pipe(Command.map(() => Message.Refreshed()))
      ),
    Refreshed: ($) => $.model,
  },
  view: (h) => {
    const venueHref = `/venues/${h.props.venueId}`;

    const access = Option.match(AsyncResult.value(h.queries.venue), {
      onNone: () => "today" as const,
      onSome: reportAccess,
    });

    const back = h.a
      .class("back-link")
      .attr("href", venueHref)
      .children("← Your Venue");

    const intro = h.div
      .class("stack-tight")
      .children(
        back,
        h.h1.children("Reports"),
        h.p
          .class("muted")
          .children(
            "Revenue counts on the Business day a Bill closes. The report is built from what happens on the Board, so it can lag a few seconds behind it."
          )
      );

    const notFound = h.section
      .class("stack")
      .children(
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "We couldn’t find this Venue. It may not exist, or you may not be one of its Members."
          ),
        h.a
          .class("button button-quiet")
          .attr("href", "/")
          .children("Go to your Venues")
      );

    const alert = (text: string) =>
      h.p.class("alert").attr("role", "alert").children(text);

    /** One line of money: a label, an optional detail, and the amount. */
    const line = (
      label: string,
      amount: string,
      detail: string | null = null
    ) =>
      h.li
        .class("bill-line")
        .children(
          h.span.class("bill-label").children(label),
          h.span.class("bill-amount money").children(amount),
          detail === null ? null : h.span.class("bill-detail").children(detail)
        );

    const totalLine = (label: string, amount: string) =>
      h.li
        .class("bill-line report-total")
        .children(
          h.span.class("bill-label").children(label),
          h.span.class("bill-amount money").children(amount)
        );

    /** Steps between Business days, or picks a range, never past today. */
    const dayPicker = (report: Report) => {
      const single = report.from === report.to;
      const isToday = single && report.from === report.today;

      return h.div.class("stack-tight report-picker").children(
        h.div
          .class("paid-bills-days")
          .attr("role", "group")
          .attr("aria-label", "Business day")
          .children(
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on(
                "click",
                Message.PickedDay({ day: dayAfter(report.from, -1) })
              )
              .children("← Day before"),
            h.input
              .class("input paid-bills-day")
              .attrs({
                type: "date",
                max: report.today,
                "aria-label": "Business day",
              })
              .value(single ? report.from : "")
              .on("change", ({ value }) =>
                Message.PickedDay({
                  day: value === "" || value >= report.today ? "" : value,
                })
              ),
            h.button
              .class("button button-quiet")
              .attrs({
                type: "button",
                disabled: single && report.to >= report.today ? "" : undefined,
              })
              .on(
                "click",
                Message.PickedDay({
                  day:
                    dayAfter(report.to, 1) >= report.today
                      ? ""
                      : dayAfter(report.to, 1),
                })
              )
              .children("Day after →"),
            isToday
              ? null
              : h.button
                  .class("button button-quiet")
                  .attr("type", "button")
                  .on("click", Message.PickedDay({ day: "" }))
                  .children("Today")
          ),
        h.div
          .class("report-range")
          .attr("role", "group")
          .attr("aria-label", "Range of Business days")
          .children(
            h.label.class("field").children(
              h.span.class("field-label").children("From"),
              h.input
                .class("input paid-bills-day")
                .attrs({ type: "date", max: report.today })
                .value(report.from)
                .on("change", ({ value }) =>
                  Message.PickedRange({
                    from: value,
                    to: report.to,
                    moved: "from",
                  })
                )
            ),
            h.label.class("field").children(
              h.span.class("field-label").children("To"),
              h.input
                .class("input paid-bills-day")
                .attrs({ type: "date", max: report.today })
                .value(report.to)
                .on("change", ({ value }) =>
                  Message.PickedRange({
                    from: report.from,
                    to: value,
                    moved: "to",
                  })
                )
            ),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on(
                "click",
                Message.PickedRange({
                  from: dayAfter(report.today, -6),
                  to: report.today,
                  moved: "to",
                })
              )
              .children("Last 7 days")
          ),
        h.p
          .class("field-hint")
          .children(`A range covers up to ${maxReportDays} days.`)
      );
    };

    const revenueCard = (report: Report) => {
      const { revenue } = report.total;

      return h.section
        .class("card stack-tight")
        .attr("aria-labelledby", "report-revenue")
        .children(
          h.h2.attr("id", "report-revenue").children("Revenue"),
          h.p
            .class("muted")
            .children(
              `${countText(revenue.bills, "Bill", "Bills")} closed. Table time and food and drinks are after the discount. A Counter sale counts as food and drinks.`
            ),
          h.ul
            .class("bill-lines")
            .children(
              line("Table time", rupiahText(revenue.tableTime)),
              line("Food and drinks", rupiahText(revenue.foodAndDrinks)),
              line(
                "Discount",
                rupiahText(revenue.discount),
                "Already taken off table time and food and drinks"
              ),
              line("Service charge", rupiahText(revenue.serviceCharge)),
              line(
                "Tax",
                rupiahText(revenue.tax),
                revenue.includedTax > 0
                  ? `${rupiahText(revenue.includedTax)} of it is inside prices`
                  : null
              ),
              revenue.rounding === 0
                ? null
                : line("Rounding", signedText(revenue.rounding)),
              totalLine("Total", rupiahText(revenue.total))
            )
        );
    };

    const apartCard = (report: Report) => {
      const { revenue } = report.total;

      return h.section
        .class("card stack-tight")
        .attr("aria-labelledby", "report-apart")
        .children(
          h.h2.attr("id", "report-apart").children("Apart from sales"),
          h.p
            .class("muted")
            .children(
              "None of these add to the total. A Balance owed shows as unpaid on the day its Bill closed, and what is collected later counts on the day it is paid."
            ),
          h.ul
            .class("bill-lines")
            .children(
              line("Tips", rupiahText(revenue.tips)),
              line(
                "Left as Balances owed",
                rupiahText(revenue.owedAtClose),
                "Unpaid when the Bill closed"
              ),
              line(
                "Collected from Balances owed",
                rupiahText(revenue.collected)
              ),
              line(
                "Written off at checkout",
                rupiahText(revenue.writtenOffAtClose)
              ),
              line(
                "Balances owed written off",
                rupiahText(revenue.writtenOffLater)
              )
            )
        );
    };

    const correctedBillRow = (bill: CorrectedBill) =>
      h.li.class("bill-line").children(
        h.span
          .class("bill-label")
          .children(
            h.span.class("report-badge").children("Corrected"),
            ` Bill closed ${businessDayText(bill.billBusinessDay)}`
          ),
        h.span
          .class("bill-amount money")
          .children(`Now ${rupiahText(bill.total)}`),
        h.span.class("bill-detail").children(
          countText(bill.corrections, "Correction", "Corrections"),
          Option.match(bill.receiptToken, {
            onNone: () => null,
            onSome: (token) =>
              h.span.children(
                " · ",
                h.a.attr("href", `/receipts/${token}`).children("Receipt")
              ),
          })
        )
      );

    const correctionsCard = (report: Report) => {
      const { corrections } = report.total;

      return h.section
        .class("card stack-tight")
        .attr("aria-labelledby", "report-corrections")
        .children(
          h.h2.attr("id", "report-corrections").children("Corrections"),
          h.p
            .class("muted")
            .children(
              report.correctionsCountToward === "correction-day"
                ? "Corrections count toward the Business day they are made, as your Venue settings say."
                : "Corrections count toward the Business day the Bill closed, as your Venue settings say.",
              " Each one keeps the day the setting chose when it was made. They show apart from sales."
            ),
          corrections.corrections === 0
            ? h.p.children("No Corrections count toward these days.")
            : h.ul
                .class("bill-lines")
                .children(
                  line("Corrections", String(corrections.corrections)),
                  line("Refunds", rupiahText(corrections.refunds)),
                  line("Extra Payments", rupiahText(corrections.extraPayments)),
                  line(
                    "Payments moved to another method",
                    rupiahText(corrections.methodChanges)
                  ),
                  line("Price fixes", signedText(corrections.priceFixes))
                ),
          report.correctedBills.length === 0
            ? null
            : h.h3.class("report-subtitle").children("Corrected Bills"),
          report.correctedBills.length === 0
            ? null
            : h.ul
                .class("bill-lines")
                .children(...report.correctedBills.map(correctedBillRow))
        );
    };

    const dayRow = (day: ReportDay) =>
      h.tr.children(
        h.th.attr("scope", "row").children(businessDayText(day.businessDay)),
        h.td.class("money").children(String(day.revenue.bills)),
        h.td.class("money").children(rupiahText(day.revenue.total)),
        h.td.class("money").children(rupiahText(day.revenue.tips)),
        h.td.class("money").children(rupiahText(day.revenue.owedAtClose)),
        h.td.class("money").children(rupiahText(day.revenue.collected)),
        h.td.class("money").children(String(day.corrections.corrections)),
        h.td.class("money").children(hoursText(day.minutes))
      );

    const daysCard = (report: Report) =>
      h.section
        .class("card stack-tight")
        .attr("aria-labelledby", "report-days")
        .children(
          h.h2.attr("id", "report-days").children("Per day"),
          h.div
            .class("report-scroll")
            .children(
              h.table
                .class("report-table")
                .children(
                  h.thead.children(
                    h.tr.children(
                      h.th.attr("scope", "col").children("Business day"),
                      h.th.attr("scope", "col").children("Bills"),
                      h.th.attr("scope", "col").children("Total"),
                      h.th.attr("scope", "col").children("Tips"),
                      h.th.attr("scope", "col").children("Owed"),
                      h.th.attr("scope", "col").children("Collected"),
                      h.th.attr("scope", "col").children("Corrections"),
                      h.th.attr("scope", "col").children("Hours played")
                    )
                  ),
                  h.tbody.children(...report.days.map(dayRow)),
                  h.tfoot.children(
                    h.tr.children(
                      h.th.attr("scope", "row").children("Total"),
                      h.td
                        .class("money")
                        .children(String(report.total.revenue.bills)),
                      h.td
                        .class("money")
                        .children(rupiahText(report.total.revenue.total)),
                      h.td
                        .class("money")
                        .children(rupiahText(report.total.revenue.tips)),
                      h.td
                        .class("money")
                        .children(rupiahText(report.total.revenue.owedAtClose)),
                      h.td
                        .class("money")
                        .children(rupiahText(report.total.revenue.collected)),
                      h.td
                        .class("money")
                        .children(String(report.total.corrections.corrections)),
                      h.td
                        .class("money")
                        .children(hoursText(report.total.minutes))
                    )
                  )
                )
            )
        );

    const tableRow = (table: TableUsage) =>
      h.li.class("bill-line").children(
        h.span.class("bill-label").children(
          Option.match(table.name, {
            onNone: () => "A Table with no name yet",
            onSome: (name) => `Table ${name}`,
          })
        ),
        h.span.class("bill-amount money").children(hoursText(table.minutes)),
        h.span
          .class("bill-detail")
          .children(countText(table.sessions, "Session", "Sessions"))
      );

    const tablesCard = (report: Report) =>
      h.section
        .class("card stack-tight")
        .attr("aria-labelledby", "report-tables")
        .children(
          h.h2.attr("id", "report-tables").children("Table usage"),
          h.p
            .class("muted")
            .children(
              `${countText(report.total.sessions, "paid Session", "paid Sessions")}, ${hoursText(report.total.minutes)} played. Hours are the minutes played after any fix of the times, not the minutes billed. A Session that moved counts on each Table it played on.`
            ),
          report.tables.length === 0
            ? h.p.children("No paid Session played on these days.")
            : h.ul.class("bill-lines").children(...report.tables.map(tableRow))
        );

    const itemRow = (item: ItemSales) =>
      h.li
        .class("bill-line")
        .children(
          h.span.class("bill-label").children(item.name),
          h.span.class("bill-amount money").children(rupiahText(item.amount)),
          h.span.class("bill-detail").children(`${item.quantity} sold`)
        );

    const itemsCard = (report: Report) =>
      h.section
        .class("card stack-tight")
        .attr("aria-labelledby", "report-items")
        .children(
          h.h2.attr("id", "report-items").children("Best sellers"),
          h.p
            .class("muted")
            .children(
              "From paid Bills, at the price each Order was billed, before the discount. Voided Orders don’t count."
            ),
          report.items.length === 0
            ? h.p.children("No Menu item was sold on these days.")
            : h.ul.class("bill-lines").children(...report.items.map(itemRow))
        );

    const refresh = h.button
      .class("button button-quiet")
      .attr("type", "button")
      .on("click", Message.PressedRefresh())
      .children("Refresh");

    const failureText = (tag: string) => {
      switch (tag) {
        case "NotAllowed": {
          return access === "today"
            ? "Your Role can see today’s report only."
            : "Your Role can’t see reports. Ask the Owner for a Role that can.";
        }

        case "ReportRangeInvalid": {
          return `Pick a range of up to ${maxReportDays} days that ends on or after it starts.`;
        }

        default: {
          return "Qulo couldn’t load the report. Check your internet connection and reload the page.";
        }
      }
    };

    return AsyncResult.match(h.queries.report, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) => {
        const tag = Option.match(AsyncResult.error(failure), {
          onNone: () => "",
          onSome: (found) => found._tag,
        });

        return tag === "VenueNotFound"
          ? notFound
          : h.section.class("stack").children(
              intro,
              alert(failureText(tag)),
              tag === "ReportRangeInvalid" || tag === "NotAllowed"
                ? h.div.children(
                    h.button
                      .class("button button-quiet")
                      .attr("type", "button")
                      .on("click", Message.PickedDay({ day: "" }))
                      .children("Show today")
                  )
                : null
            );
      },
      onSuccess: ({ value }) =>
        h.section.class("stack report").children(
          intro,
          access === "any" ? dayPicker(value) : null,
          h.div
            .class("venue-heading")
            .children(h.h2.children(heading(value)), refresh),
          // A range adds up per day first, then in total below.
          value.days.length > 1 ? daysCard(value) : null,
          h.div
            .class("report-grid")
            .children(
              revenueCard(value),
              apartCard(value),
              correctionsCard(value),
              tablesCard(value),
              itemsCard(value)
            )
        ),
    });
  },
});

export const VenueReportsPage = VenueReportsPageNoDeps.pipe(
  Component.provide(GetReport.layer),
  Component.provide(RefreshReport.layer),
  Component.provide(GetVenue.layer)
);
