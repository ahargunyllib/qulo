import type { BillView } from "@qulo/api";
import type { CorrectionInput } from "@qulo/domain";
import {
  amountFromText,
  BillId,
  correctionLimits,
  CorrectionReasonInput,
  PaymentId,
  PaymentMethodName,
  VenueId,
} from "@qulo/domain";
import { Match, Option, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { CorrectBill } from "../api/corrections.ts";
import { rupiahText } from "./rate-windows.ts";

/** What a Correction does, as the form offers it. */
const Kind = Schema.Literals([
  "refund",
  "extra-payment",
  "payment-method",
  "price-fix",
]);

type Kind = typeof Kind.Type;

/** Whether a price fix lowers the total or raises it. */
const Direction = Schema.Literals(["lower", "raise"]);

type Direction = typeof Direction.Type;

const kinds: readonly (readonly [Kind, string])[] = [
  ["refund", "Refund"],
  ["extra-payment", "Extra Payment"],
  ["payment-method", "Change a Payment method"],
  ["price-fix", "Fix the price"],
];

const decodeReason = Schema.decodeUnknownOption(CorrectionReasonInput);

const decodeRefused = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("CorrectionRefused"),
    message: Schema.String,
  })
);

/** A refused Correction, in plain words. */
const problemText = (failure: { readonly _tag: string }) =>
  Option.getOrElse(
    Option.map(decodeRefused(failure), (refused) => refused.message),
    () =>
      Match.value(failure._tag).pipe(
        Match.withReturnType<string>(),
        Match.when(
          "NotAllowed",
          () =>
            "Your Role can’t correct a paid Bill. Ask your Venue’s Owner for correct-bills."
        ),
        Match.when("BillNotFound", () => "This Bill is gone. Reload the page."),
        Match.when(
          "BillCorrectionsChanged",
          () =>
            "Someone corrected this Bill meanwhile. Check its Corrections, then try again."
        ),
        Match.when(
          "InvalidRequest",
          () =>
            `Enter an amount in whole rupiah, and a reason of up to ${correctionLimits.reason} characters.`
        ),
        Match.orElse(
          () =>
            "That didn’t go through. Check your internet connection and try again."
        )
      )
  );

/** What the panel says once a Correction went through. */
const doneText = (correction: CorrectionInput, method: string) => {
  switch (correction.kind) {
    case "refund": {
      return `Refunded ${rupiahText(correction.amount)} by ${method}.`;
    }

    case "extra-payment": {
      return `Recorded an extra Payment of ${rupiahText(correction.amount)} by ${method}.`;
    }

    case "payment-method": {
      return `Moved the Payment to ${method}.`;
    }

    case "price-fix": {
      return correction.amount < 0
        ? `Took ${rupiahText(-correction.amount)} off the total.`
        : `Added ${rupiahText(correction.amount)} to the total.`;
    }

    default: {
      return correction satisfies never;
    }
  }
};

/**
 * The method a change of Payment method starts on: the one picked, unless
 * the Payment has it already, then the Venue's first other method.
 */
const otherMethod = (
  props: {
    readonly paymentMethods: readonly string[];
    readonly payments: readonly {
      readonly paymentId: string;
      readonly method: string;
    }[];
  },
  paymentId: string,
  picked: string
) => {
  const has = props.payments
    .find((payment) => payment.paymentId === paymentId)
    ?.method.toLowerCase();

  return picked.toLowerCase() === has
    ? (props.paymentMethods.find((method) => method.toLowerCase() !== has) ??
        picked)
    : picked;
};

export const CorrectionMessage = UiSchema.TaggedEnum({
  /** Opens the form on a refund, with the first Payment method and Payment. */
  PressedCorrect: { method: Schema.String, paymentId: Schema.String },
  PickedKind: { kind: Kind },
  PickedDirection: { direction: Direction },
  ChangedMethod: { value: Schema.String },
  ChangedPayment: { value: Schema.String },
  ChangedAmount: { value: Schema.String },
  ChangedReason: { value: Schema.String },
  PressedCancel: {},
  PressedSave: {},
  Done: { text: Schema.String },
  NotDone: { text: Schema.String },
});

const Message = CorrectionMessage;

/**
 * Adds a Correction to a paid Bill, for a Member with `correct-bills`: a
 * refund, an extra Payment, a change of one Payment's method, or a price
 * fix, each with a reason. The Bill's paid Lines and Payments never change:
 * the Correction shows after them, and the Bill reloads with it.
 */
export const CorrectionPanelNoDeps = Html.component({
  name: "CorrectionPanel",
  props: Schema.Struct({
    venueId: Schema.String,
    billId: Schema.String,
    /** How many Corrections the Bill shows, so a stale one is refused. */
    corrections: Schema.Int,
    correctedTotal: Schema.Int,
    takenIn: Schema.Int,
    /** The Payment methods the Venue accepts now. */
    paymentMethods: Schema.Array(Schema.String),
    /** Each Payment the Bill took, with its Payment method in force. */
    payments: Schema.Array(
      Schema.Struct({
        paymentId: Schema.String,
        method: Schema.String,
        amount: Schema.Int,
      })
    ),
  }),
  model: Schema.Struct({
    open: Schema.Boolean,
    kind: Kind,
    direction: Direction,
    method: Schema.String,
    paymentId: Schema.String,
    amount: Schema.String,
    reason: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Schema.String),
    notice: Schema.NullOr(Schema.String),
  }),
  message: CorrectionMessage,
}).make({
  init: () => ({
    open: false,
    kind: "refund" as const,
    direction: "lower" as const,
    method: "",
    paymentId: "",
    amount: "",
    reason: "",
    saving: false,
    problem: null,
    notice: null,
  }),
  update: {
    PressedCorrect: ($, { method, paymentId }) =>
      $.evolve({
        open: true,
        kind: "refund",
        direction: "lower",
        method,
        paymentId,
        amount: "",
        reason: "",
        problem: null,
        notice: null,
      }),
    PickedKind: ($, { kind }) =>
      $.evolve({
        kind,
        method:
          kind === "payment-method"
            ? otherMethod($.props, $.model.paymentId, $.model.method)
            : $.model.method,
        problem: null,
      }),
    PickedDirection: ($, { direction }) =>
      $.evolve({ direction, problem: null }),
    ChangedMethod: ($, { value }) => $.evolve({ method: value, problem: null }),
    ChangedPayment: ($, { value }) =>
      $.evolve({
        paymentId: value,
        method: otherMethod($.props, value, $.model.method),
        problem: null,
      }),
    ChangedAmount: ($, { value }) => $.evolve({ amount: value, problem: null }),
    ChangedReason: ($, { value }) => $.evolve({ reason: value, problem: null }),
    PressedCancel: ($) => $.evolve({ open: false, problem: null }),
    PressedSave: ($) => {
      if ($.model.saving) {
        return $.model;
      }

      const { kind, method } = $.model;

      const amount = Option.filter(
        amountFromText($.model.amount),
        (typed) => typed >= 1 && typed <= correctionLimits.amount
      );

      if (kind !== "payment-method" && Option.isNone(amount)) {
        return $.evolve({
          problem:
            "Enter an amount in whole rupiah of at least Rp1, like 10000 or 10.000.",
        });
      }

      const typed = Option.getOrElse(amount, () => 0);

      if (kind === "refund" && typed > $.props.takenIn) {
        return $.evolve({
          problem: `The Bill took in ${rupiahText($.props.takenIn)}, so it can’t refund more.`,
        });
      }

      if (
        kind === "price-fix" &&
        $.model.direction === "lower" &&
        typed > $.props.correctedTotal
      ) {
        return $.evolve({
          problem: `The total is ${rupiahText($.props.correctedTotal)}, so take off at most that.`,
        });
      }

      const payment = $.props.payments.find(
        (taken) => taken.paymentId === $.model.paymentId
      );

      if (kind === "payment-method") {
        if (payment === undefined) {
          return $.evolve({ problem: "Pick the Payment to change." });
        }

        if (payment.method.toLowerCase() === method.toLowerCase()) {
          return $.evolve({
            problem: `That Payment is already ${method}. Pick another Payment method.`,
          });
        }
      }

      const reason = decodeReason($.model.reason);

      if (Option.isNone(reason)) {
        return $.evolve({
          problem: `Write why, in up to ${correctionLimits.reason} characters. Qulo keeps the reason.`,
        });
      }

      const name = PaymentMethodName.make(method);

      const correction: CorrectionInput = Match.value(kind).pipe(
        Match.withReturnType<CorrectionInput>(),
        Match.when("refund", () => ({
          kind: "refund",
          method: name,
          amount: typed,
        })),
        Match.when("extra-payment", () => ({
          kind: "extra-payment",
          method: name,
          amount: typed,
        })),
        Match.when("payment-method", () => ({
          kind: "payment-method",
          paymentId: PaymentId.make($.model.paymentId),
          method: name,
        })),
        Match.when("price-fix", () => ({
          kind: "price-fix",
          amount: $.model.direction === "lower" ? -typed : typed,
        })),
        Match.exhaustive
      );

      return $.evolve({ saving: true, problem: null, notice: null }).run(
        CorrectBill.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            billId: BillId.make($.props.billId),
          },
          payload: {
            corrections: $.props.corrections,
            correction,
            reason: reason.value,
          },
        }).pipe(
          Command.match({
            onSuccess: (_: BillView) =>
              Message.Done({ text: doneText(correction, method) }),
            onFailure: (failure: { readonly _tag: string }) =>
              Message.NotDone({ text: problemText(failure) }),
          })
        )
      );
    },
    Done: ($, { text }) =>
      $.evolve({ saving: false, open: false, problem: null, notice: text }),
    NotDone: ($, { text }) => $.evolve({ saving: false, problem: text }),
  },
  view: (h, model) => {
    const id = `correct-${h.props.billId}`;
    const disabled = model.saving ? "" : undefined;

    const notice =
      model.notice === null
        ? null
        : h.p.class("notice").attr("role", "status").children(model.notice);

    if (!model.open) {
      return h.div.class("stack-tight bill-correct").children(
        notice,
        h.button
          .class("button button-quiet bill-details")
          .attr("type", "button")
          .on(
            "click",
            Message.PressedCorrect({
              method: h.props.paymentMethods[0] ?? "",
              paymentId: h.props.payments[0]?.paymentId ?? "",
            })
          )
          .children("Correct this Bill")
      );
    }

    const radios = <A extends string>(
      legend: string,
      name: string,
      picked: A,
      options: readonly (readonly [A, string])[],
      pick: (value: A) => typeof Message.Type
    ) =>
      h.fieldset.class("choices").children(
        h.legend.class("field-label").children(legend),
        h.div.class("choice-list").children(
          ...options.map(([value, label]) =>
            h.label.class("choice").children(
              h.input
                .attrs({ type: "radio", name, value, disabled })
                .checked(picked === value)
                .on("change", () => pick(value)),
              h.span.children(label)
            )
          )
        )
      );

    // A method the Venue no longer accepts still shows, so the select
    // matches the model.
    const methods = h.props.paymentMethods.includes(model.method)
      ? h.props.paymentMethods
      : [model.method, ...h.props.paymentMethods];

    const methodField = (label: string) =>
      h.div.class("stack-tight").children(
        h.label
          .class("field-label")
          .attr("for", `${id}-method`)
          .children(label),
        h.select
          .class("input")
          .attrs({ id: `${id}-method`, disabled })
          .value(model.method)
          .on("change", ({ value }) => Message.ChangedMethod({ value }))
          .children(
            ...methods.map((method) =>
              h.option.attr("value", method).children(method)
            )
          )
      );

    const amountField = (label: string, hint: string) =>
      h.div.class("stack-tight").children(
        h.label
          .class("field-label")
          .attr("for", `${id}-amount`)
          .children(label),
        h.div.class("discount-value").children(
          h.span.class("muted").attr("aria-hidden", "true").children("Rp"),
          h.input
            .class("input money")
            .attrs({
              id: `${id}-amount`,
              type: "text",
              inputmode: "numeric",
              autocomplete: "off",
              "aria-describedby": `${id}-hint`,
              disabled,
            })
            .value(model.amount)
            .on("input", ({ value }) => Message.ChangedAmount({ value }))
        ),
        h.p.class("muted field-hint").attr("id", `${id}-hint`).children(hint)
      );

    const fields = Match.value(model.kind).pipe(
      Match.when("refund", () => [
        h.div
          .class("payment-row")
          .children(
            methodField("Given back by"),
            amountField(
              "Amount",
              `Up to ${rupiahText(h.props.takenIn)}, what the Bill took in.`
            )
          ),
      ]),
      Match.when("extra-payment", () => [
        h.div
          .class("payment-row")
          .children(
            methodField("Paid by"),
            amountField(
              "Amount",
              "What the customer paid after the Bill closed."
            )
          ),
      ]),
      Match.when("payment-method", () => [
        h.div.class("payment-row").children(
          h.div.class("stack-tight").children(
            h.label
              .class("field-label")
              .attr("for", `${id}-payment`)
              .children("Payment"),
            h.select
              .class("input")
              .attrs({ id: `${id}-payment`, disabled })
              .value(model.paymentId)
              .on("change", ({ value }) => Message.ChangedPayment({ value }))
              .children(
                ...h.props.payments.map((payment) =>
                  h.option
                    .attr("value", payment.paymentId)
                    .children(
                      `${payment.method}, ${rupiahText(payment.amount)}`
                    )
                )
              )
          ),
          methodField("Really paid by")
        ),
      ]),
      Match.when("price-fix", () => [
        radios(
          "The total should be",
          `${id}-direction`,
          model.direction,
          [
            ["lower", "Lower"],
            ["raise", "Higher"],
          ],
          (direction) => Message.PickedDirection({ direction })
        ),
        amountField(
          model.direction === "lower" ? "Take off" : "Add",
          `The total is ${rupiahText(h.props.correctedTotal)} now. Refund or collect the difference with another Correction.`
        ),
      ]),
      Match.exhaustive
    );

    return h.form
      .class("stack-tight payment-form bill-correct")
      .attrs({ novalidate: "", "aria-label": "Correct this Bill" })
      .on("submit", Message.PressedSave(), { preventDefault: true })
      .children(
        h.p
          .class("muted")
          .children(
            "A paid Bill never changes. A Correction adds to it, with your reason, and the Bill keeps the history."
          ),
        radios(
          "Correction",
          `${id}-kind`,
          model.kind,
          h.props.payments.length === 0
            ? kinds.filter(([kind]) => kind !== "payment-method")
            : kinds,
          (kind) => Message.PickedKind({ kind })
        ),
        ...fields,
        h.label
          .class("field-label")
          .attr("for", `${id}-reason`)
          .children("Why?"),
        h.input
          .class("input")
          .attrs({
            id: `${id}-reason`,
            type: "text",
            maxlength: String(correctionLimits.reason),
            placeholder: "Charged for a drink they didn’t order",
            autocomplete: "off",
            disabled,
          })
          .value(model.reason)
          .on("input", ({ value }) => Message.ChangedReason({ value })),
        model.problem === null
          ? null
          : h.p.class("alert").attr("role", "alert").children(model.problem),
        h.div.class("order-form-actions").children(
          h.button
            .class("button button-primary")
            .attrs({ type: "submit", disabled })
            .children(model.saving ? "Saving…" : "Add the Correction"),
          h.button
            .class("button button-quiet")
            .attrs({ type: "button", disabled })
            .on("click", Message.PressedCancel())
            .children("Cancel")
        )
      );
  },
});

export const CorrectionPanel = CorrectionPanelNoDeps.pipe(
  Component.provide(CorrectBill.layer)
);
