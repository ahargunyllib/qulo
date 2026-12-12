import type { BillView } from "@qulo/api";
import type { BillDiscount, BillLineView, Discount } from "@qulo/domain";
import {
  amountFromText,
  BillId,
  discountReasonMaxLength,
  DiscountReasonInput,
  formatPercent,
  percentFromText,
  SessionId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  ApplyDiscount,
  GetCounterSaleBill,
  GetSessionBill,
} from "../api/bills.ts";
import { rupiahText } from "./rate-windows.ts";

/** Minutes as people say them: "45 min", "1 h", "1 h 17 min". */
export const minutesText = (minutes: number) => {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;

  if (hours === 0) {
    return `${rest} min`;
  }

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
};

/** A time in the Venue's time zone, such as `17:30`. */
export const timeIn = (timeZone: DateTime.TimeZone) => {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: DateTime.zoneToString(timeZone),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  return (instant: DateTime.Utc) =>
    format.format(DateTime.toEpochMillis(instant));
};

/** An amount that may take money off, such as a discount: "−Rp1,200". */
const signedText = (amount: number) =>
  amount < 0 ? `−${rupiahText(-amount)}` : rupiahText(amount);

const decodeReason = Schema.decodeUnknownOption(DiscountReasonInput);

const decodeDenial = Schema.decodeUnknownOption(
  Schema.Struct({ _tag: Schema.Literal("NotAllowed"), reason: Schema.String })
);

/** How a Member gives a discount: off the subtotal by percent, or an amount. */
const DiscountKind = Schema.Literals(["percent", "amount"]);

type DiscountKind = typeof DiscountKind.Type;

/** A discount as a person typed it, if it reads as one. */
const discountOf = (kind: DiscountKind, typed: string) =>
  kind === "percent"
    ? Option.map(percentFromText(typed), (percent): Discount => ({ percent }))
    : Option.map(amountFromText(typed), (amount): Discount => ({ amount }));

/** A discount as the form shows it: its kind and the number typed. */
const typedOf = (discount: Discount) =>
  "percent" in discount
    ? {
        kind: "percent" as const,
        value: formatPercent(discount.percent).replace("%", ""),
      }
    : { kind: "amount" as const, value: String(discount.amount) };

/** A discount for people: "10%" or "Rp5,000". */
const discountText = (discount: Discount) =>
  "percent" in discount
    ? formatPercent(discount.percent)
    : rupiahText(discount.amount);

/** A refused discount, in plain words. */
const discountProblemText = (failure: { readonly _tag: string }) => {
  if (
    Option.exists(
      decodeDenial(failure),
      (denied) => denied.reason === "bill-paid"
    )
  ) {
    return "This Bill is paid. Only a Correction can change it now.";
  }

  switch (failure._tag) {
    case "NotAllowed": {
      return "Your Role can’t give discounts. Ask your Venue’s Owner.";
    }

    case "BillNotFound": {
      return "This Bill is gone. Reload the Board.";
    }

    case "DiscountUnchanged": {
      return "Nothing changed: the Bill already has this discount, or none to take off. Someone may have changed it first.";
    }

    case "InvalidRequest": {
      return `Check the discount, a percentage from 0 to 100 or an amount in rupiah, and keep the reason to ${discountReasonMaxLength} characters.`;
    }

    default: {
      return "That didn’t go through. Check your internet connection and try again.";
    }
  }
};

/**
 * Under the discount Line: why it was given, and when an amount is more
 * than the subtotal, that it stops there (P9).
 */
const discountDetail = (
  line: Extract<BillLineView, { readonly kind: "discount" }>,
  given: Option.Option<BillDiscount>
) =>
  Option.match(given, {
    onNone: () => null,
    onSome: ({ discount, reason }) =>
      "amount" in discount && discount.amount > -line.amount
        ? `${rupiahText(discount.amount)} given, which stops at the subtotal. “${reason}”`
        : `“${reason}”`,
  });

/** Whose Bill the panel shows: a Session's, or a Counter sale's. */
export const BillOf = Schema.Union([
  Schema.TaggedStruct("Session", { sessionId: Schema.String }),
  Schema.TaggedStruct("CounterSale", { billId: Schema.String }),
]);

export type BillOf = typeof BillOf.Type;

export const BillMessage = UiSchema.TaggedEnum({
  /** Shows or hides how each table time Line was priced. */
  PressedDetails: {},
  /** Opens the discount form, with the discount the Bill has, if any. */
  PressedDiscount: { kind: DiscountKind, value: Schema.String },
  PickedKind: { kind: DiscountKind },
  ChangedValue: { value: Schema.String },
  ChangedReason: { value: Schema.String },
  PressedCancelDiscount: {},
  PressedSaveDiscount: { billId: Schema.String },
  PressedRemoveDiscount: { billId: Schema.String },
  Saved: { text: Schema.String },
  NotSaved: { text: Schema.String },
});

const Message = BillMessage;

/**
 * The Bill of a Session or a Counter sale, opened from a Playing Table's
 * card, a Session awaiting payment or an open Counter sale, for every
 * Member who may see the Board. Each Line has its amount in one column,
 * so they line up on a tablet and a phone: table time per Segment (or the
 * Package and its overtime), the Minimum charge, each Order, then discount,
 * service charge, tax and rounding, and the total. While the Session runs
 * it is an estimate, read again every minute.
 *
 * A Member with `apply-discounts` gives a discount, as a percentage or an
 * amount, with a reason, and changes it or takes it off until the Bill is
 * paid. The discount Line shows why, and when an amount is more than the
 * subtotal, that it stops there.
 */
export const BillPanelNoDeps = Html.component({
  name: "BillPanel",
  props: Schema.Struct({
    venueId: Schema.String,
    bill: BillOf,
    /** The Venue's time zone, such as `Asia/Jakarta`. */
    timeZone: Schema.String,
    /** Whether the Member may give discounts: `apply-discounts`. */
    canDiscount: Schema.Boolean,
  }),
  model: Schema.Struct({
    details: Schema.Boolean,
    /** Whether the discount form is open. */
    discounting: Schema.Boolean,
    kind: DiscountKind,
    value: Schema.String,
    reason: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Schema.String),
    notice: Schema.NullOr(Schema.String),
  }),
  message: BillMessage,
  queries: {
    // Only the query of the panel's kind of Bill runs.
    sessionBill: {
      query: GetSessionBill,
      args: ($) =>
        $.props.bill._tag === "Session"
          ? {
              params: {
                venueId: VenueId.make($.props.venueId),
                sessionId: SessionId.make($.props.bill.sessionId),
              },
            }
          : undefined,
    },
    counterSaleBill: {
      query: GetCounterSaleBill,
      args: ($) =>
        $.props.bill._tag === "CounterSale"
          ? {
              params: {
                venueId: VenueId.make($.props.venueId),
                billId: BillId.make($.props.bill.billId),
              },
            }
          : undefined,
    },
  },
}).make({
  init: () => ({
    details: false,
    discounting: false,
    kind: "percent" as const,
    value: "",
    reason: "",
    saving: false,
    problem: null,
    notice: null,
  }),
  update: {
    PressedDetails: ($) => $.evolve({ details: !$.model.details }),
    PressedDiscount: ($, { kind, value }) =>
      $.evolve({
        discounting: true,
        kind,
        value,
        reason: "",
        problem: null,
        notice: null,
      }),
    PickedKind: ($, { kind }) => $.evolve({ kind, value: "", problem: null }),
    ChangedValue: ($, { value }) => $.evolve({ value, problem: null }),
    ChangedReason: ($, { value }) => $.evolve({ reason: value, problem: null }),
    PressedCancelDiscount: ($) =>
      $.evolve({ discounting: false, problem: null }),
    PressedSaveDiscount: ($, { billId }) => {
      if ($.model.saving) {
        return $.model;
      }

      const discount = discountOf($.model.kind, $.model.value);

      if (Option.isNone(discount)) {
        return $.evolve({
          problem:
            $.model.kind === "percent"
              ? "Enter a percentage from 0 to 100, like 10 or 12.5, with at most two decimal places."
              : "Enter an amount in whole rupiah, like 5000 or 5.000.",
        });
      }

      const reason = decodeReason($.model.reason);

      if (Option.isNone(reason)) {
        return $.evolve({
          problem: `Write why, in up to ${discountReasonMaxLength} characters. Qulo keeps the reason.`,
        });
      }

      return $.evolve({ saving: true, problem: null, notice: null }).run(
        ApplyDiscount.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            billId: BillId.make(billId),
          },
          payload: { discount, reason: reason.value },
        }).pipe(
          Command.match({
            onSuccess: () =>
              Message.Saved({
                text: `Gave ${discountText(discount.value)} off.`,
              }),
            onFailure: (failure) =>
              Message.NotSaved({ text: discountProblemText(failure) }),
          })
        )
      );
    },
    PressedRemoveDiscount: ($, { billId }) => {
      if ($.model.saving) {
        return $.model;
      }

      const reason = decodeReason($.model.reason);

      if (Option.isNone(reason)) {
        return $.evolve({
          problem: `Write why you take it off, in up to ${discountReasonMaxLength} characters.`,
        });
      }

      return $.evolve({ saving: true, problem: null, notice: null }).run(
        ApplyDiscount.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            billId: BillId.make(billId),
          },
          payload: { discount: Option.none(), reason: reason.value },
        }).pipe(
          Command.match({
            onSuccess: () => Message.Saved({ text: "Took the discount off." }),
            onFailure: (failure) =>
              Message.NotSaved({ text: discountProblemText(failure) }),
          })
        )
      );
    },
    Saved: ($, { text }) =>
      $.evolve({ saving: false, discounting: false, reason: "", notice: text }),
    NotSaved: ($, { text }) => $.evolve({ saving: false, problem: text }),
  },
  view: (h, model) => {
    const time = timeIn(DateTime.zoneMakeNamedUnsafe(h.props.timeZone));

    /**
     * One row: a label, a detail under it, and the amount on the right,
     * then any notes, such as how table time was priced.
     */
    const row = (
      kind: string,
      label: string,
      detail: string | null,
      amount: string,
      notes: readonly string[] = []
    ) =>
      h.li
        .class("bill-line")
        .attr("data-kind", kind)
        .children(
          h.span.class("bill-label").children(label),
          h.span.class("money bill-amount").children(amount),
          detail === null
            ? null
            : h.span.class("muted bill-detail").children(detail),
          ...notes.map((note) => h.p.class("muted bill-piece").children(note))
        );

    const lineView = (
      line: BillLineView,
      moved: boolean,
      given: Option.Option<BillDiscount>
    ) => {
      switch (line.kind) {
        case "table-time": {
          const label = moved
            ? Option.match(line.tableName, {
                onNone: () => line.label,
                onSome: (name) => `${line.label}, Table ${name}`,
              })
            : line.label;

          const billed =
            line.billedMinutes === line.minutes
              ? minutesText(line.minutes)
              : `${minutesText(line.billedMinutes)} billed, ${minutesText(
                  line.minutes
                )} played`;

          return row(
            line.kind,
            label,
            billed,
            rupiahText(line.amount),
            model.details
              ? line.pieces.map(
                  (piece) =>
                    `${time(piece.startedAt)}–${time(piece.endedAt)}: ${minutesText(
                      piece.billedMinutes
                    )} at ${rupiahText(piece.hourlyRate)} an hour`
                )
              : []
          );
        }

        case "package": {
          return row(
            line.kind,
            line.label,
            `${minutesText(line.minutes)} of play`,
            rupiahText(line.amount)
          );
        }

        case "minimum-charge": {
          return row(
            line.kind,
            line.label,
            "Tops table time up to the minimum",
            rupiahText(line.amount)
          );
        }

        case "order": {
          return row(
            line.kind,
            line.label,
            `${line.quantity} × ${rupiahText(line.unitPrice)}`,
            rupiahText(line.amount)
          );
        }

        case "discount": {
          return row(
            line.kind,
            line.label,
            discountDetail(line, given),
            signedText(line.amount)
          );
        }

        case "service-charge": {
          return row(
            line.kind,
            line.label,
            `On ${rupiahText(line.base)}`,
            rupiahText(line.amount)
          );
        }

        case "tax": {
          return line.included
            ? row(
                line.kind,
                line.label,
                `Already inside the prices, on ${rupiahText(line.base)}`,
                `(${rupiahText(line.amount)})`
              )
            : row(
                line.kind,
                line.label,
                `On ${rupiahText(line.base)}`,
                rupiahText(line.amount)
              );
        }

        case "total-rounding": {
          return row(line.kind, line.label, null, signedText(line.amount));
        }

        default: {
          return line satisfies never;
        }
      }
    };

    /** The discount form: how, how much, and why. */
    const discountForm = (bill: BillView) => {
      const formId = `discount-${bill.billId}`;
      const disabled = model.saving ? "" : undefined;
      const subtotal = bill.tableTime + bill.orders;

      return h.form
        .class("stack-tight discount-form")
        .attrs({ novalidate: "", "aria-label": "Discount" })
        .on("submit", Message.PressedSaveDiscount({ billId: bill.billId }), {
          preventDefault: true,
        })
        .children(
          h.fieldset.class("choices").children(
            h.legend.class("field-label").children("Discount"),
            h.div.class("choice-list discount-kinds").children(
              ...(
                [
                  ["percent", "Percentage"],
                  ["amount", "Amount"],
                ] as const
              ).map(([kind, label]) =>
                h.label.class("choice").children(
                  h.input
                    .attrs({
                      type: "radio",
                      name: `${formId}-kind`,
                      value: kind,
                      disabled,
                    })
                    .checked(model.kind === kind)
                    .on("change", () => Message.PickedKind({ kind })),
                  h.span.children(label)
                )
              )
            )
          ),
          h.label
            .class("field-label")
            .attr("for", `${formId}-value`)
            .children(
              model.kind === "percent" ? "Percentage off" : "Amount off"
            ),
          h.div.class("discount-value").children(
            model.kind === "amount"
              ? h.span.class("muted").attr("aria-hidden", "true").children("Rp")
              : null,
            h.input
              .class("input money")
              .attrs({
                id: `${formId}-value`,
                type: "text",
                inputmode: model.kind === "percent" ? "decimal" : "numeric",
                placeholder: model.kind === "percent" ? "10" : "5.000",
                autocomplete: "off",
                "aria-describedby": `${formId}-hint`,
                disabled,
              })
              .value(model.value)
              .on("input", ({ value }) => Message.ChangedValue({ value })),
            model.kind === "percent"
              ? h.span.class("muted").attr("aria-hidden", "true").children("%")
              : null
          ),
          h.p
            .class("muted field-hint")
            .attr("id", `${formId}-hint`)
            .children(
              model.kind === "percent"
                ? "From 0 to 100, with up to two decimal places. It comes off the subtotal, before service charge and tax."
                : `Whole rupiah. It never takes off more than the subtotal, now ${rupiahText(subtotal)}.`
            ),
          h.label
            .class("field-label")
            .attr("for", `${formId}-reason`)
            .children("Why?"),
          h.input
            .class("input")
            .attrs({
              id: `${formId}-reason`,
              type: "text",
              maxlength: String(discountReasonMaxLength),
              placeholder: "Regular customer",
              autocomplete: "off",
              disabled,
            })
            .value(model.reason)
            .on("input", ({ value }) => Message.ChangedReason({ value })),
          h.div.class("order-form-actions").children(
            h.button
              .class("button button-primary")
              .attrs({ type: "submit", disabled })
              .children(model.saving ? "Saving…" : "Save discount"),
            Option.isSome(bill.discount)
              ? h.button
                  .class("button button-danger")
                  .attrs({ type: "button", disabled })
                  .on(
                    "click",
                    Message.PressedRemoveDiscount({ billId: bill.billId })
                  )
                  .children("Take it off")
              : null,
            h.button
              .class("button button-quiet")
              .attrs({ type: "button", disabled })
              .on("click", Message.PressedCancelDiscount())
              .children("Cancel")
          )
        );
    };

    /**
     * For a Member who may give discounts: what happened last, any problem,
     * and the form, or the button that opens it.
     */
    const discountArea = (bill: BillView) =>
      h.div.class("stack-tight bill-discount").children(
        model.notice === null
          ? null
          : h.p.class("notice").attr("role", "status").children(model.notice),
        model.problem === null
          ? null
          : h.p.class("alert").attr("role", "alert").children(model.problem),
        model.discounting
          ? discountForm(bill)
          : h.button
              .class("button button-quiet bill-details")
              .attr("type", "button")
              .on(
                "click",
                Option.match(bill.discount, {
                  onNone: () =>
                    Message.PressedDiscount({ kind: "percent", value: "" }),
                  onSome: (given) =>
                    Message.PressedDiscount(typedOf(given.discount)),
                })
              )
              .children(
                Option.isSome(bill.discount)
                  ? "Change the discount"
                  : "Give a discount"
              )
      );

    const billView = (bill: BillView) => {
      // A Session that moved has one table time Line per Segment: name each
      // one's Table.
      const moved =
        new Set(
          bill.lines.flatMap((line) =>
            line.kind === "table-time" ? Option.toArray(line.tableName) : []
          )
        ).size > 1;

      const played = bill.lines.filter(
        (line) =>
          line.kind === "table-time" ||
          line.kind === "package" ||
          line.kind === "minimum-charge" ||
          line.kind === "order"
      );

      const charges = bill.lines.filter((line) => !played.includes(line));
      const hasPieces = bill.lines.some((line) => line.kind === "table-time");

      return h.div.class("stack-tight bill").children(
        h.p
          .class("muted bill-status")
          .children(
            bill.estimate
              ? `Estimate up to ${time(bill.pricedAt)}. Table time counts until the Session stops.`
              : `Priced at ${time(bill.pricedAt)}. Food and drinks, service charge, tax and rounding follow the Venue settings until it’s paid.`
          ),
        played.length === 0
          ? h.p.class("muted").children("Nothing to pay yet.")
          : null,
        h.ul.class("bill-lines").children(
          ...played.map((line) => lineView(line, moved, bill.discount)),
          charges.length > 0
            ? row(
                "subtotal",
                "Subtotal",
                null,
                rupiahText(bill.tableTime + bill.orders)
              )
            : null,
          ...charges.map((line) => lineView(line, moved, bill.discount)),
          h.li
            .class("bill-line bill-total")
            .attr("data-kind", "total")
            .children(
              h.span
                .class("bill-label")
                .children(bill.estimate ? "Total so far" : "Total"),
              h.span.class("money bill-amount").children(rupiahText(bill.total))
            )
        ),
        hasPieces
          ? h.button
              .class("button button-quiet bill-details")
              .attrs({
                type: "button",
                "aria-expanded": model.details ? "true" : "false",
              })
              .on("click", Message.PressedDetails())
              .children(
                model.details
                  ? "Hide how table time was priced"
                  : "Show how table time was priced"
              )
          : null,
        h.props.canDiscount ? discountArea(bill) : null
      );
    };

    const loaded = {
      onInitial: () => h.p.class("loading").children("Loading the Bill…"),
      onFailure: () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "Qulo couldn’t load the Bill. Check your internet connection and try again."
          ),
      onSuccess: ({ value }: { readonly value: BillView }) => billView(value),
    };

    return h.props.bill._tag === "Session"
      ? AsyncResult.match(h.queries.sessionBill, loaded)
      : AsyncResult.match(h.queries.counterSaleBill, loaded);
  },
});

export const BillPanel = BillPanelNoDeps.pipe(
  Component.provide(ApplyDiscount.layer),
  Component.provide(GetSessionBill.layer),
  Component.provide(GetCounterSaleBill.layer)
);
