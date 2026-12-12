import type { BalanceOwedView, BalancesOwed } from "@qulo/api";
import {
  amountFromText,
  BalanceOwedId,
  balanceOwedAllowed,
  checkoutLimits,
  correctionAllowed,
  PaymentMethodName,
  VenueId,
  WriteOffReasonInput,
} from "@qulo/domain";
import { DateTime, Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  CollectBalanceOwed,
  ListBalancesOwed,
  WriteOffBalanceOwed,
} from "../api/balances-owed.ts";
import { GetVenue } from "../api/venues.ts";
import { BillPanel, businessDayText, timeIn } from "../components/bill.ts";
import { rupiahText } from "../components/rate-windows.ts";

/** What a row has open under it: the collect form, the write-off form or the Bill. */
const Open = Schema.Literals(["collect", "write-off", "bill"]);

type Open = typeof Open.Type;

const decodeReason = Schema.decodeUnknownOption(WriteOffReasonInput);

const decodeCollectionRefused = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("CollectionRefused"),
    message: Schema.String,
  })
);

/** A refused collection or Write-off, in plain words. */
const problemText = (
  failure: { readonly _tag: string },
  doing: "collect" | "write-off"
) =>
  Option.getOrElse(
    Option.map(decodeCollectionRefused(failure), (refused) => refused.message),
    () =>
      Match.value(failure._tag).pipe(
        Match.withReturnType<string>(),
        Match.when("NotAllowed", () =>
          doing === "collect"
            ? "Your Role can’t collect a Balance owed. Ask your Venue’s Owner."
            : "Your Role can’t write off a Balance owed. Ask your Venue’s Owner."
        ),
        Match.when(
          "BalanceOwedNotFound",
          () => "This Balance owed is gone. Reload the page."
        ),
        Match.when(
          "BalanceOwedSettled",
          () =>
            "Someone already settled this Balance owed, so nothing is left to collect. It stays on its Bill."
        ),
        Match.when(
          "BalanceOwedChanged",
          () =>
            "Someone recorded a Payment for this Balance owed meanwhile. Check what’s left, then try again."
        ),
        Match.when("InvalidRequest", () =>
          doing === "collect"
            ? "Enter an amount in whole rupiah, like 10000 or 10.000, and pick a Payment method."
            : `Give a reason of up to ${checkoutLimits.reason} characters.`
        ),
        Match.orElse(
          () =>
            "That didn’t go through. Check your internet connection and try again."
        )
      )
  );

/** What a Balance owed is for: a Table's Session, or a Counter sale. */
const forText = (owed: BalanceOwedView) =>
  owed.for.kind === "session"
    ? `Table ${owed.for.tableName}`
    : Option.match(owed.for.label, {
        onNone: () => "Counter sale",
        onSome: (label) => `Counter sale, ${label}`,
      });

/** What the page says once a Payment for a Balance owed went through. */
const collectedText = (done: BalanceOwedView, amount: number) =>
  done.left === 0
    ? `Collected ${rupiahText(amount)} from ${done.customerName}. Nothing is owed now, and the Bill keeps the history.`
    : `Collected ${rupiahText(amount)} from ${done.customerName}. ${rupiahText(done.left)} is still owed.`;

export const VenueBalancesOwedMessage = UiSchema.TaggedEnum({
  /** Opens the collect form with what is left and the first Payment method. */
  PressedCollect: {
    balanceOwedId: Schema.String,
    method: Schema.String,
    amount: Schema.String,
  },
  PressedWriteOff: { balanceOwedId: Schema.String },
  /** Shows or hides the Bill of a Balance owed. */
  PressedBill: { balanceOwedId: Schema.String },
  PressedCancel: {},
  ChangedMethod: { value: Schema.String },
  ChangedAmount: { value: Schema.String },
  ChangedReason: { value: Schema.String },
  /** Records the Payment, against `left` as the page shows it. */
  PressedSaveCollect: { balanceOwedId: Schema.String, left: Schema.Int },
  /** Writes off `left`, as the page shows it. */
  PressedSaveWriteOff: { balanceOwedId: Schema.String, left: Schema.Int },
  Done: { text: Schema.String },
  NotDone: { text: Schema.String },
});

const Message = VenueBalancesOwedMessage;

const FIELD_ID = "balance-owed";

/**
 * The open Balances owed of a Venue, newest first, for any Member: each
 * customer's name and note, what is left of how much, what the Bill was
 * for and when it closed. A Member with `collect-balances-owed` records a
 * Payment for one, in full or in part, and a Member with
 * `record-write-offs` writes off what is left, with a reason. One paid in
 * full or written off leaves the list, and its Bill keeps the history.
 */
export const VenueBalancesOwedPageNoDeps = Html.component({
  name: "VenueBalancesOwedPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    /** The Balance owed with something open under it. */
    selected: Schema.NullOr(Schema.String),
    open: Schema.NullOr(Open),
    method: Schema.String,
    amount: Schema.String,
    reason: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Schema.String),
    notice: Schema.NullOr(Schema.String),
  }),
  message: VenueBalancesOwedMessage,
  queries: {
    balancesOwed: {
      query: ListBalancesOwed,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
    // Which controls the Member's Role allows.
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    selected: null,
    open: null,
    method: "",
    amount: "",
    reason: "",
    saving: false,
    problem: null,
    notice: null,
  }),
  update: {
    PressedCollect: ($, { balanceOwedId, method, amount }) =>
      $.evolve({
        selected: balanceOwedId,
        open: "collect",
        method,
        amount,
        problem: null,
        notice: null,
      }),
    PressedWriteOff: ($, { balanceOwedId }) =>
      $.evolve({
        selected: balanceOwedId,
        open: "write-off",
        reason: "",
        problem: null,
        notice: null,
      }),
    PressedBill: ($, { balanceOwedId }) =>
      $.model.selected === balanceOwedId && $.model.open === "bill"
        ? $.evolve({ selected: null, open: null })
        : $.evolve({
            selected: balanceOwedId,
            open: "bill",
            problem: null,
            notice: null,
          }),
    PressedCancel: ($) =>
      $.evolve({ selected: null, open: null, problem: null }),
    ChangedMethod: ($, { value }) => $.evolve({ method: value, problem: null }),
    ChangedAmount: ($, { value }) => $.evolve({ amount: value, problem: null }),
    ChangedReason: ($, { value }) => $.evolve({ reason: value, problem: null }),
    PressedSaveCollect: ($, { balanceOwedId, left }) => {
      if ($.model.saving) {
        return $.model;
      }

      const amount = Option.filter(
        amountFromText($.model.amount),
        (typed) => typed >= 1
      );

      if (Option.isNone(amount)) {
        return $.evolve({
          problem:
            "Enter an amount in whole rupiah of at least Rp1, like 10000 or 10.000.",
        });
      }

      if (amount.value > left) {
        return $.evolve({
          problem: `That’s more than the ${rupiahText(left)} still owed. Enter what goes toward the Balance owed, and give back the rest.`,
        });
      }

      return $.evolve({ saving: true, problem: null }).run(
        CollectBalanceOwed.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            balanceOwedId: BalanceOwedId.make(balanceOwedId),
          },
          payload: {
            left,
            method: PaymentMethodName.make($.model.method),
            amount: amount.value,
          },
        }).pipe(
          Command.match({
            onSuccess: (done: BalanceOwedView) =>
              Message.Done({ text: collectedText(done, amount.value) }),
            onFailure: (failure: { readonly _tag: string }) =>
              Message.NotDone({ text: problemText(failure, "collect") }),
          })
        )
      );
    },
    PressedSaveWriteOff: ($, { balanceOwedId, left }) => {
      if ($.model.saving) {
        return $.model;
      }

      const reason = decodeReason($.model.reason);

      if (Option.isNone(reason)) {
        return $.evolve({
          problem: `Give a reason of up to ${checkoutLimits.reason} characters, like “Moved away, the Owner agreed”.`,
        });
      }

      return $.evolve({ saving: true, problem: null }).run(
        WriteOffBalanceOwed.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            balanceOwedId: BalanceOwedId.make(balanceOwedId),
          },
          payload: { left, reason: reason.value },
        }).pipe(
          Command.match({
            onSuccess: (done: BalanceOwedView) =>
              Message.Done({
                text: `Wrote off ${rupiahText(left)} of ${done.customerName}’s Balance owed. The Bill keeps the history.`,
              }),
            onFailure: (failure: { readonly _tag: string }) =>
              Message.NotDone({ text: problemText(failure, "write-off") }),
          })
        )
      );
    },
    Done: ($, { text }) =>
      $.evolve({
        saving: false,
        selected: null,
        open: null,
        problem: null,
        notice: text,
      }),
    NotDone: ($, { text }) => $.evolve({ saving: false, problem: text }),
  },
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;
    const membership = AsyncResult.value(h.queries.venue);

    const allowed = Option.match(membership, {
      onNone: () => ({ collect: false, writeOff: false, correct: false }),
      onSome: (found) => ({
        ...balanceOwedAllowed(found),
        correct: correctionAllowed(found),
      }),
    });

    const back = h.a
      .class("back-link")
      .attr("href", venueHref)
      .children("← Your Venue");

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
        "Qulo couldn’t load the Balances owed. Check your internet connection and reload the page."
      );

    const problem =
      model.problem === null
        ? null
        : h.p.class("alert").attr("role", "alert").children(model.problem);

    const collectForm = (owed: BalanceOwedView, list: BalancesOwed) =>
      h.form
        .class("payment-form stack-tight")
        .attrs({
          novalidate: "",
          "aria-label": `Collect from ${owed.customerName}`,
        })
        .on(
          "submit",
          Message.PressedSaveCollect({
            balanceOwedId: owed.balanceOwedId,
            left: owed.left,
          }),
          { preventDefault: true }
        )
        .children(
          h.p
            .class("payment-due")
            .children(
              h.span.children("Still owed"),
              h.span.class("money").children(rupiahText(owed.left))
            ),
          h.div.class("payment-row").children(
            h.div.class("field").children(
              h.label
                .class("field-label")
                .attr("for", `${FIELD_ID}-method`)
                .children("Payment method"),
              h.select
                .class("input")
                .attr("id", `${FIELD_ID}-method`)
                .value(model.method)
                .on("change", ({ value }) => Message.ChangedMethod({ value }))
                .children(
                  ...list.paymentMethods.map((method) =>
                    h.option.attr("value", method).children(method)
                  )
                )
            ),
            h.div.class("field").children(
              h.label
                .class("field-label")
                .attr("for", `${FIELD_ID}-amount`)
                .children("Amount"),
              h.div.class("input-with-unit").children(
                h.span.class("unit").attr("aria-hidden", "true").children("Rp"),
                h.input
                  .class("input")
                  .attrs({
                    id: `${FIELD_ID}-amount`,
                    type: "text",
                    inputmode: "numeric",
                    autocomplete: "off",
                  })
                  .value(model.amount)
                  .on("input", ({ value }) => Message.ChangedAmount({ value }))
              )
            )
          ),
          h.p
            .class("muted")
            .children(
              "Part of it leaves the rest owed. If the customer hands over more, give back the change."
            ),
          problem,
          h.div.class("venue-actions").children(
            h.button
              .class("button button-primary")
              .attr("type", "submit")
              .children(model.saving ? "Collecting…" : "Collect"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancel())
              .children("Cancel")
          )
        );

    const writeOffForm = (owed: BalanceOwedView) =>
      h.form
        .class("payment-form stack-tight")
        .attrs({
          novalidate: "",
          "aria-label": `Write off what ${owed.customerName} owes`,
        })
        .on(
          "submit",
          Message.PressedSaveWriteOff({
            balanceOwedId: owed.balanceOwedId,
            left: owed.left,
          }),
          { preventDefault: true }
        )
        .children(
          h.p.children(
            `Write off the ${rupiahText(owed.left)} ${owed.customerName} still owes? The Venue gives it up, and the Bill keeps the history.`
          ),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", `${FIELD_ID}-reason`)
              .children("Reason"),
            h.input
              .class("input")
              .attrs({
                id: `${FIELD_ID}-reason`,
                type: "text",
                autocomplete: "off",
                maxlength: String(checkoutLimits.reason),
                placeholder: "Moved away, the Owner agreed",
              })
              .value(model.reason)
              .on("input", ({ value }) => Message.ChangedReason({ value }))
          ),
          problem,
          h.div.class("venue-actions").children(
            h.button
              .class("button button-danger")
              .attr("type", "submit")
              .children(model.saving ? "Writing off…" : "Write it off"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancel())
              .children("Cancel")
          )
        );

    const billOf = (owed: BalanceOwedView, list: BalancesOwed) =>
      BillPanel(h, {
        key: owed.billId,
        props: {
          venueId: h.props.venueId,
          bill:
            owed.for.kind === "session"
              ? { _tag: "Session", sessionId: owed.for.sessionId }
              : { _tag: "CounterSale", billId: owed.billId },
          timeZone: DateTime.zoneToString(list.timeZone),
          // A paid Bill takes no discount, Override or Payment: only a
          // Correction.
          canDiscount: false,
          canOverrideOrders: false,
          canOverrideLines: false,
          canPay: false,
          canKeepBalances: false,
          canWriteOff: false,
          canCorrect: allowed.correct,
        },
      });

    const owedRow = (owed: BalanceOwedView, list: BalancesOwed) => {
      const time = timeIn(list.timeZone);
      const selected = model.selected === owed.balanceOwedId;
      const open = selected ? model.open : null;

      const collected = owed.collections.reduce(
        (sum, collection) => sum + collection.amount,
        0
      );

      return h.li
        .class("card stack-tight balance-owed")
        .attr("aria-label", owed.customerName)
        .children(
          h.div.class("balance-owed-head").children(
            h.div.class("stack-tight balance-owed-who").children(
              h.span.class("table-name").children(owed.customerName),
              Option.match(owed.note, {
                onNone: () => null,
                onSome: (note) => h.span.class("muted").children(note),
              }),
              h.span
                .class("muted")
                .children(
                  `${forText(owed)} · closed ${businessDayText(
                    owed.businessDay
                  )} at ${time(owed.recordedAt)} by ${Option.getOrElse(
                    owed.recordedByName,
                    () => "a former Member"
                  )}`
                )
            ),
            h.div
              .class("balance-owed-money")
              .children(
                h.span
                  .class("money balance-owed-left")
                  .children(`${rupiahText(owed.left)} left`),
                collected > 0
                  ? h.span
                      .class("muted money")
                      .children(
                        `of ${rupiahText(owed.amount)}, ${rupiahText(collected)} collected`
                      )
                  : null
              )
          ),
          h.div.class("venue-actions").children(
            allowed.collect && open !== "collect"
              ? h.button
                  .class("button button-primary")
                  .attrs({
                    type: "button",
                    "aria-label": `Collect from ${owed.customerName}`,
                  })
                  .on(
                    "click",
                    Message.PressedCollect({
                      balanceOwedId: owed.balanceOwedId,
                      method: list.paymentMethods[0] ?? "",
                      amount: String(owed.left),
                    })
                  )
                  .children("Collect")
              : null,
            allowed.writeOff && open !== "write-off"
              ? h.button
                  .class("button button-quiet")
                  .attrs({
                    type: "button",
                    "aria-label": `Write off what ${owed.customerName} owes`,
                  })
                  .on(
                    "click",
                    Message.PressedWriteOff({
                      balanceOwedId: owed.balanceOwedId,
                    })
                  )
                  .children("Write off the rest")
              : null,
            h.button
              .class("button button-quiet")
              .attrs({
                type: "button",
                "aria-expanded": open === "bill" ? "true" : "false",
              })
              .on(
                "click",
                Message.PressedBill({ balanceOwedId: owed.balanceOwedId })
              )
              .children(open === "bill" ? "Hide the Bill" : "Bill")
          ),
          open === "collect" ? collectForm(owed, list) : null,
          open === "write-off" ? writeOffForm(owed) : null,
          open === "bill" ? billOf(owed, list) : null
        );
    };

    const intro = h.div
      .class("stack-tight")
      .children(
        back,
        h.h1.children("Balances owed"),
        h.p
          .class("muted")
          .children(
            "What customers still owe on Bills that closed short. A Payment counts as collected on the day it comes in, not as a new sale. Once nothing is left, the Balance owed leaves this list and stays on its Bill."
          )
      );

    return AsyncResult.match(h.queries.balancesOwed, {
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
            model.notice === null
              ? null
              : h.p
                  .class("notice")
                  .attr("role", "status")
                  .children(model.notice),
            value.balancesOwed.length === 0
              ? h.div
                  .class("card empty-state")
                  .children(
                    h.h2.children("Nobody owes anything"),
                    h.p
                      .class("muted")
                      .children(
                        "When a Bill closes short and the rest is kept under the customer’s name, it shows here until it’s paid."
                      )
                  )
              : h.ul
                  .class("table-list")
                  .children(
                    ...value.balancesOwed.map((owed) => owedRow(owed, value))
                  ),
            value.more
              ? h.p
                  .class("muted")
                  .children(
                    `Showing the ${value.balancesOwed.length} newest. Collect or write off some to see older ones.`
                  )
              : null
          ),
    });
  },
});

export const VenueBalancesOwedPage = VenueBalancesOwedPageNoDeps.pipe(
  Component.provide(ListBalancesOwed.layer),
  Component.provide(CollectBalanceOwed.layer),
  Component.provide(WriteOffBalanceOwed.layer),
  Component.provide(GetVenue.layer)
);
