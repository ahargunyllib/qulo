import type { PaidBills, PaidBillSummary } from "@qulo/api";
import { BusinessDay, correctionAllowed, VenueId } from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListPaidBills } from "../api/corrections.ts";
import { GetVenue } from "../api/venues.ts";
import { BillPanel, businessDayText, timeIn } from "../components/bill.ts";
import { rupiahText } from "../components/rate-windows.ts";

/** The Business day `days` after `day`, such as `2026-12-11` for -1 from the 12th. */
const dayAfter = (day: string, days: number) => {
  const date = new Date(`${day}T00:00:00Z`);

  date.setUTCDate(date.getUTCDate() + days);

  return date.toISOString().slice(0, 10);
};

const isDay = Schema.is(
  Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u))
);

/** What a paid Bill was for: a Table's Session, or a Counter sale. */
const forText = (bill: PaidBillSummary) =>
  bill.for.kind === "session"
    ? `Table ${bill.for.tableName}`
    : Option.match(bill.for.label, {
        onNone: () => "Counter sale",
        onSome: (label) => `Counter sale, ${label}`,
      });

export const VenuePaidBillsMessage = UiSchema.TaggedEnum({
  /** Shows the Bills of another Business day. Empty for today. */
  PickedDay: { day: Schema.String },
  /** Shows or hides one paid Bill. */
  PressedBill: { billId: Schema.String },
});

const Message = VenuePaidBillsMessage;

/**
 * The Bills paid on one Business day, newest first, for any Member: what
 * each was for, who closed it when, its total, and its corrected total
 * once it has Corrections. It opens on today, and steps back a day at a
 * time, so staff find the Bill to correct. "Bill" shows the paid Bill, and
 * a Member with `correct-bills` adds a Correction there.
 */
export const VenuePaidBillsPageNoDeps = Html.component({
  name: "VenuePaidBillsPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    /** The Business day shown, or null for today's. */
    day: Schema.NullOr(Schema.String),
    /** The Bill open under its row. */
    open: Schema.NullOr(Schema.String),
  }),
  message: VenuePaidBillsMessage,
  queries: {
    paidBills: {
      query: ListPaidBills,
      args: ($) => ({
        params: { venueId: VenueId.make($.props.venueId) },
        query:
          $.model.day === null
            ? {}
            : { businessDay: BusinessDay.make($.model.day) },
      }),
    },
    // Which controls the Member's Role allows.
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({ day: null, open: null }),
  update: {
    PickedDay: ($, { day }) =>
      $.evolve({ day: isDay(day) ? day : null, open: null }),
    PressedBill: ($, { billId }) =>
      $.evolve({ open: $.model.open === billId ? null : billId }),
  },
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;
    const membership = AsyncResult.value(h.queries.venue);

    const canCorrect = Option.exists(membership, correctionAllowed);

    const back = h.a
      .class("back-link")
      .attr("href", venueHref)
      .children("← Your Venue");

    const intro = h.div
      .class("stack-tight")
      .children(
        back,
        h.h1.children("Paid Bills"),
        h.p
          .class("muted")
          .children(
            "The Bills that closed on a Business day, newest first. A paid Bill never changes: open one to see its Corrections, or to add one."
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

    const cantLoad = h.p
      .class("alert")
      .attr("role", "alert")
      .children(
        "Qulo couldn’t load the paid Bills. Check your internet connection and reload the page."
      );

    /** Steps between Business days, never past today. */
    const dayPicker = (list: PaidBills) => {
      const isToday = list.businessDay === list.today;

      return h.div
        .class("paid-bills-days")
        .attr("role", "group")
        .attr("aria-label", "Business day")
        .children(
          h.button
            .class("button button-quiet")
            .attr("type", "button")
            .on(
              "click",
              Message.PickedDay({ day: dayAfter(list.businessDay, -1) })
            )
            .children("← Day before"),
          h.input
            .class("input paid-bills-day")
            .attrs({
              id: "paid-bills-day",
              type: "date",
              max: list.today,
              "aria-label": "Business day",
            })
            .value(list.businessDay)
            .on("change", ({ value }) =>
              Message.PickedDay({
                day: value === "" || value >= list.today ? "" : value,
              })
            ),
          h.button
            .class("button button-quiet")
            .attrs({
              type: "button",
              disabled: isToday ? "" : undefined,
            })
            .on(
              "click",
              Message.PickedDay({
                day:
                  dayAfter(list.businessDay, 1) >= list.today
                    ? ""
                    : dayAfter(list.businessDay, 1),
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
        );
    };

    const billRow = (bill: PaidBillSummary, list: PaidBills) => {
      const time = timeIn(list.timeZone);
      const open = model.open === bill.billId;

      return h.li
        .class("card stack-tight balance-owed")
        .attr("aria-label", forText(bill))
        .children(
          h.div
            .class("balance-owed-head")
            .children(
              h.div
                .class("stack-tight balance-owed-who")
                .children(
                  h.span.class("table-name").children(forText(bill)),
                  h.span
                    .class("muted")
                    .children(
                      `Paid at ${time(bill.paidAt)} by ${Option.getOrElse(
                        bill.paidByName,
                        () => "a former Member"
                      )}`
                    )
                ),
              h.div
                .class("balance-owed-money")
                .children(
                  h.span
                    .class("money balance-owed-left")
                    .children(rupiahText(bill.correctedTotal)),
                  bill.corrections > 0
                    ? h.span
                        .class("muted money")
                        .children(
                          `Corrected from ${rupiahText(bill.total)}, ${
                            bill.corrections === 1
                              ? "1 Correction"
                              : `${bill.corrections} Corrections`
                          }`
                        )
                    : null
                )
            ),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-quiet")
              .attrs({
                type: "button",
                "aria-expanded": open ? "true" : "false",
              })
              .on("click", Message.PressedBill({ billId: bill.billId }))
              .children(open ? "Hide the Bill" : "Bill")
          ),
          open
            ? BillPanel(h, {
                key: bill.billId,
                props: {
                  venueId: h.props.venueId,
                  bill:
                    bill.for.kind === "session"
                      ? { _tag: "Session", sessionId: bill.for.sessionId }
                      : { _tag: "CounterSale", billId: bill.billId },
                  timeZone: DateTime.zoneToString(list.timeZone),
                  // A paid Bill takes no discount, Override or Payment:
                  // only a Correction.
                  canDiscount: false,
                  canOverrideOrders: false,
                  canOverrideLines: false,
                  canPay: false,
                  canKeepBalances: false,
                  canWriteOff: false,
                  canCorrect,
                },
              })
            : null
        );
    };

    return AsyncResult.match(h.queries.paidBills, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        Option.exists(
          AsyncResult.error(failure),
          (found) => found._tag === "VenueNotFound"
        )
          ? notFound
          : h.section.class("stack").children(intro, cantLoad),
      onSuccess: ({ value }) =>
        h.section
          .class("stack")
          .children(
            intro,
            dayPicker(value),
            h.h2.children(
              value.businessDay === value.today
                ? `Today, ${businessDayText(value.businessDay)}`
                : businessDayText(value.businessDay)
            ),
            value.bills.length === 0
              ? h.div
                  .class("card empty-state")
                  .children(
                    h.h2.children("No paid Bills"),
                    h.p
                      .class("muted")
                      .children(
                        "No Bill closed on this Business day. Pick another day."
                      )
                  )
              : h.ul
                  .class("table-list")
                  .children(...value.bills.map((bill) => billRow(bill, value))),
            value.more
              ? h.p
                  .class("muted")
                  .children(
                    `Showing the ${value.bills.length} newest Bills of this day.`
                  )
              : null
          ),
    });
  },
});

export const VenuePaidBillsPage = VenuePaidBillsPageNoDeps.pipe(
  Component.provide(ListPaidBills.layer),
  Component.provide(GetVenue.layer)
);
