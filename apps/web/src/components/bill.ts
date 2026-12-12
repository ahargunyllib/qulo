import type {
  BalanceOwedHistory,
  BillOverride,
  BillView,
  CorrectionView,
  PaidView,
} from "@qulo/api";
import type { BillDiscount, BillLineView, Discount } from "@qulo/domain";
import {
  amountFromText,
  BillId,
  checkoutLimits,
  discountReasonMaxLength,
  DiscountReasonInput,
  formatPercent,
  LineRef,
  OrderId,
  orderLimits,
  overrideReasonMaxLength,
  OverrideReasonInput,
  PaymentMethodName,
  percentFromText,
  sameLine,
  SessionId,
  ShortfallInput,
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
  OverrideLine,
  PayBill,
} from "../api/bills.ts";
import { OverrideOrder } from "../api/orders.ts";
import { CorrectionPanel } from "./correction.ts";
import { rupiahText } from "./rate-windows.ts";
import { ReceiptLink } from "./receipt-link.ts";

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

const decodeOverrideReason = Schema.decodeUnknownOption(OverrideReasonInput);

/** A refused Override, in plain words. */
const overrideProblemText = (failure: { readonly _tag: string }) => {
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
      return "Your Role can’t make this change. Ask your Venue’s Owner.";
    }

    case "BillNotFound":
    case "OrderNotFound": {
      return "This Bill is gone. Reload the Board.";
    }

    case "LineNotFound": {
      return "This Bill has no such Line any more. It may have been priced again.";
    }

    case "LineNotPriced": {
      return "This Session is still playing, so its table time is an estimate. Stop it first.";
    }

    case "OrderAlreadyVoided": {
      return "Someone voided this Order, so the Bill doesn’t charge it.";
    }

    case "OverrideUnchanged": {
      return "Nothing changed: it already has this amount. Someone may have changed it first.";
    }

    case "InvalidRequest": {
      return `Check the amounts, in whole rupiah, and keep the reason to ${overrideReasonMaxLength} characters.`;
    }

    default: {
      return "That didn’t go through. Check your internet connection and try again.";
    }
  }
};

/** What the panel calls a Line that an Override can change, for its form. */
const lineKey = (line: LineRef) =>
  line.kind === "table-time" ? `table-time:${line.segmentId}` : line.kind;

/** An Order's place in the panel's forms. */
const orderKey = (orderId: string) => `order:${orderId}`;

/**
 * What a Line is called on this Bill, such as "Table time, Table V1", for
 * the history and for a dropped Override.
 */
const lineName = (bill: BillView, line: LineRef) => {
  switch (line.kind) {
    case "table-time": {
      const found = bill.lines.find(
        (one) =>
          one.kind === "table-time" &&
          Option.contains(one.segmentId, line.segmentId)
      );

      return Option.match(
        Option.flatMap(Option.fromUndefinedOr(found), (one) =>
          one.kind === "table-time" ? one.tableName : Option.none()
        ),
        {
          onNone: () => "Table time",
          onSome: (name) => `Table time, Table ${name}`,
        }
      );
    }

    case "package": {
      return "Package";
    }

    case "minimum-charge": {
      return "Minimum charge";
    }

    default: {
      return line satisfies never;
    }
  }
};

type LineOverrideView = Extract<BillOverride, { readonly kind: "line" }>;

/**
 * The Line Overrides an Override of the times dropped, the newest of each
 * Line, when none was made again after it.
 */
const droppedOverrides = (bill: BillView): readonly LineOverrideView[] => {
  const lineOverrides = bill.overrides.filter(
    (made): made is LineOverrideView => made.kind === "line"
  );

  return lineOverrides.filter(
    (made, index) =>
      Option.isSome(made.droppedAt) &&
      !lineOverrides
        .slice(index + 1)
        .some((later) => sameLine(later.line, made.line))
  );
};

/** The Override in force on a Line, if any: the newest one not dropped. */
const lineOverrideOf = (bill: BillView, line: LineRef) =>
  Option.fromUndefinedOr(
    bill.overrides.findLast(
      (made): made is LineOverrideView =>
        made.kind === "line" &&
        sameLine(made.line, line) &&
        Option.isNone(made.droppedAt)
    )
  );

/** The newest Override of an Order, if any. */
const orderOverrideOf = (bill: BillView, orderId: string) =>
  Option.fromUndefinedOr(
    bill.overrides.findLast(
      (made) => made.kind === "order" && made.orderId === orderId
    )
  );

/** A quantity as a person types it: a whole number from 1 to 99. */
/** A reason in quotes, or nothing. */
const quoted = (reason: Option.Option<string>) =>
  Option.match(reason, { onNone: () => "", onSome: (why) => ` “${why}”` });

/** One Override, in words: what it changed, from what to what. */
const overrideText = (bill: BillView, made: BillOverride) => {
  if (made.kind === "order") {
    return `${made.name}: ${made.previous.quantity} × ${rupiahText(
      made.previous.unitPrice
    )} to ${made.quantity} × ${rupiahText(made.unitPrice)}`;
  }

  const worked =
    made.recorded === made.previous
      ? ""
      : ` (Qulo worked out ${rupiahText(made.recorded)})`;

  return `${lineName(bill, made.line)}: ${rupiahText(
    made.previous
  )} to ${rupiahText(made.amount)}${worked}`;
};

const quantityFromText = (text: string) => {
  const trimmed = text.trim();
  const quantity = Number(trimmed);

  return /^\d{1,2}$/u.test(trimmed) &&
    quantity >= 1 &&
    quantity <= orderLimits.quantity
    ? Option.some(quantity)
    : Option.none();
};

/** What the panel does with money paid above the total. */
const Extra = Schema.Literals(["change", "tip"]);

type Extra = typeof Extra.Type;

/** What the panel does with the part the Payments don't cover. */
const Rest = Schema.Literals(["balance-owed", "write-off"]);

type Rest = typeof Rest.Type;

/** One Payment as the Member types it: a Payment method and an amount. */
const PaymentDraft = Schema.Struct({
  method: Schema.String,
  amount: Schema.String,
});

type PaymentDraft = typeof PaymentDraft.Type;

/**
 * What the typed Payments come to, or none while an amount doesn't read as
 * whole rupiah of at least Rp1.
 */
const paidOf = (drafts: readonly PaymentDraft[]) => {
  let paid = 0;

  for (const draft of drafts) {
    const amount = amountFromText(draft.amount);

    if (Option.isNone(amount) || amount.value === 0) {
      return Option.none<number>();
    }

    paid += amount.value;
  }

  return Option.some(paid);
};

const decodeShortfall = Schema.decodeUnknownOption(ShortfallInput);

const decodePaymentRefused = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("PaymentRefused"),
    message: Schema.String,
  })
);

const decodeMissing = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("NotAllowed"),
    permission: Schema.String,
  })
);

/** The label of the Bill's total. */
const totalLabel = (bill: BillView) => {
  if (bill.estimate) {
    return "Total so far";
  }

  return Option.isSome(bill.paid) ? "Total paid" : "Total";
};

/** What the Payments entered so far add up to, against the total. */
const paidSumText = (sum: number, total: number) => {
  if (sum > total) {
    return `Paid ${rupiahText(sum)}, ${rupiahText(sum - total)} over.`;
  }

  if (sum < total) {
    return `Paid ${rupiahText(sum)}, ${rupiahText(total - sum)} short.`;
  }

  return `Paid ${rupiahText(sum)}, the whole total.`;
};

/** A refused payment, in plain words. */
const paymentProblemText = (failure: { readonly _tag: string }) => {
  const refused = decodePaymentRefused(failure);

  if (Option.isSome(refused)) {
    return refused.value.message;
  }

  const missing = Option.map(
    decodeMissing(failure),
    ({ permission }) => permission
  );

  if (Option.contains(missing, "record-balances-owed")) {
    return "Your Role can’t keep a Balance owed. Take the full amount, or ask your Venue’s Owner.";
  }

  if (Option.contains(missing, "record-write-offs")) {
    return "Your Role can’t write off part of a Bill. Take the full amount, or ask your Venue’s Owner.";
  }

  switch (failure._tag) {
    case "NotAllowed": {
      return "Your Role can’t take payment. Ask your Venue’s Owner.";
    }

    case "BillAlreadyPaid": {
      return "Someone already closed this Bill. It shows as paid now.";
    }

    case "SessionStillPlaying": {
      return "This Session is still playing. Stop it, then take payment.";
    }

    case "BillTotalChanged": {
      return "The Bill changed since it was shown. Check the new total, then take payment again.";
    }

    case "BillNotFound": {
      return "This Bill is gone. Reload the Board.";
    }

    case "InvalidRequest": {
      return `Check each amount, in whole rupiah, the customer’s name, up to ${checkoutLimits.customerName} characters, and the note or reason, up to ${checkoutLimits.reason}.`;
    }

    default: {
      return "That didn’t go through. Check your internet connection and try again.";
    }
  }
};

/** A Business day for people, such as "Fri 11 Dec". */
export const businessDayText = (day: string) =>
  new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));

/** What the panel says once the Bill closes: what to hand back, or keep. */
const paidText = (input: {
  readonly over: number;
  readonly short: number;
  readonly extra: Extra;
  readonly rest: Rest;
}) => {
  if (input.over > 0) {
    return input.extra === "tip"
      ? `Paid. ${rupiahText(input.over)} kept as a Tip.`
      : `Paid. Give ${rupiahText(input.over)} change.`;
  }

  if (input.short > 0) {
    return input.rest === "balance-owed"
      ? `Closed. ${rupiahText(input.short)} is kept as a Balance owed.`
      : `Closed. ${rupiahText(input.short)} is written off.`;
  }

  return "Paid in full.";
};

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
  /** Opens the form that changes a Line's amount, with the amount in force. */
  PressedChangeLine: { key: Schema.String, amount: Schema.String },
  /** Opens the form that changes an Order, with its price and quantity. */
  PressedChangeOrder: {
    orderId: Schema.String,
    unitPrice: Schema.String,
    quantity: Schema.String,
  },
  ChangedAmount: { value: Schema.String },
  ChangedUnitPrice: { value: Schema.String },
  ChangedQuantity: { value: Schema.String },
  ChangedOverrideReason: { value: Schema.String },
  PressedCancelChange: {},
  /** Saves the Line's new amount, or 0 to skip the Minimum charge. */
  PressedSaveLine: {
    billId: Schema.String,
    line: LineRef,
    name: Schema.String,
    skip: Schema.Boolean,
  },
  PressedSaveOrder: { orderId: Schema.String, name: Schema.String },
  /** Shows or hides every Override on the Bill. */
  PressedHistory: {},
  /**
   * Opens the payment form with one Payment of the whole total, and what
   * to do with a part left unpaid that the Member's Role allows.
   */
  PressedTakePayment: {
    method: Schema.String,
    amount: Schema.String,
    rest: Rest,
  },
  ChangedPaymentMethod: { index: Schema.Int, method: Schema.String },
  ChangedPaymentAmount: { index: Schema.Int, value: Schema.String },
  /** Adds a Payment of what is left to pay, with another method. */
  PressedAddPayment: { method: Schema.String, amount: Schema.String },
  PressedRemovePayment: { index: Schema.Int },
  PickedExtra: { extra: Extra },
  PickedRest: { rest: Rest },
  ChangedCustomerName: { value: Schema.String },
  ChangedOwedNote: { value: Schema.String },
  ChangedWriteOffReason: { value: Schema.String },
  PressedCancelPayment: {},
  /** Records the Payments and closes the Bill of `total`, as shown. */
  PressedPay: { billId: Schema.String, total: Schema.Int },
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
 *
 * A Member with `record-payments` takes payment for a stopped Session's
 * or a Counter sale's Bill: one or more Payments, each with a Payment
 * method. Paid too much, the extra is change or a Tip. Paid too little,
 * the rest is a Balance owed under the customer's name or a Write-off, as
 * the Member's Role allows. A paid Bill shows its Lines as they were paid,
 * each Payment, the change, the Tip and what was left unpaid, then each
 * Correction and the corrected total. A Member with `correct-bills` adds a
 * Correction there.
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
    /** Whether the Member may change Orders: `override-orders`. */
    canOverrideOrders: Schema.Boolean,
    /** Whether the Member may change Lines: `override-lines`. */
    canOverrideLines: Schema.Boolean,
    /** Whether the Member may take payment: `record-payments`. */
    canPay: Schema.Boolean,
    /** Whether the Member may keep a Balance owed: `record-balances-owed`. */
    canKeepBalances: Schema.Boolean,
    /** Whether the Member may make a Write-off: `record-write-offs`. */
    canWriteOff: Schema.Boolean,
    /** Whether the Member may correct a paid Bill: `correct-bills`. */
    canCorrect: Schema.Boolean,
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
    /** The Line or Order whose change form is open, by `lineKey` or `orderKey`. */
    changing: Schema.NullOr(Schema.String),
    amount: Schema.String,
    unitPrice: Schema.String,
    quantity: Schema.String,
    overrideReason: Schema.String,
    /** Whether every Override on the Bill shows. */
    history: Schema.Boolean,
    /** Whether the payment form is open. */
    paying: Schema.Boolean,
    payments: Schema.Array(PaymentDraft),
    extra: Extra,
    rest: Rest,
    customerName: Schema.String,
    owedNote: Schema.String,
    writeOffReason: Schema.String,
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
    changing: null,
    amount: "",
    unitPrice: "",
    quantity: "",
    overrideReason: "",
    history: false,
    paying: false,
    payments: [],
    extra: "change" as const,
    rest: "balance-owed" as const,
    customerName: "",
    owedNote: "",
    writeOffReason: "",
  }),
  update: {
    PressedDetails: ($) => $.evolve({ details: !$.model.details }),
    PressedDiscount: ($, { kind, value }) =>
      $.evolve({
        discounting: true,
        changing: null,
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
      $.evolve({
        saving: false,
        discounting: false,
        paying: false,
        changing: null,
        reason: "",
        overrideReason: "",
        notice: text,
      }),
    NotSaved: ($, { text }) => $.evolve({ saving: false, problem: text }),
    PressedChangeLine: ($, { key, amount }) =>
      $.evolve({
        changing: key,
        amount,
        overrideReason: "",
        discounting: false,
        problem: null,
        notice: null,
      }),
    PressedChangeOrder: ($, { orderId, unitPrice, quantity }) =>
      $.evolve({
        changing: orderKey(orderId),
        unitPrice,
        quantity,
        overrideReason: "",
        discounting: false,
        problem: null,
        notice: null,
      }),
    ChangedAmount: ($, { value }) => $.evolve({ amount: value, problem: null }),
    ChangedUnitPrice: ($, { value }) =>
      $.evolve({ unitPrice: value, problem: null }),
    ChangedQuantity: ($, { value }) =>
      $.evolve({ quantity: value, problem: null }),
    ChangedOverrideReason: ($, { value }) =>
      $.evolve({ overrideReason: value, problem: null }),
    PressedCancelChange: ($) => $.evolve({ changing: null, problem: null }),
    PressedSaveLine: ($, { billId, line, name, skip }) => {
      if ($.model.saving) {
        return $.model;
      }

      const amount = skip ? Option.some(0) : amountFromText($.model.amount);

      if (Option.isNone(amount)) {
        return $.evolve({
          problem: "Enter an amount in whole rupiah, like 25000 or 25.000.",
        });
      }

      const reason = decodeOverrideReason($.model.overrideReason);

      if (Option.isNone(reason)) {
        return $.evolve({
          problem: `Write why, in up to ${overrideReasonMaxLength} characters. Qulo keeps the reason.`,
        });
      }

      return $.evolve({ saving: true, problem: null, notice: null }).run(
        OverrideLine.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            billId: BillId.make(billId),
          },
          payload: { line, amount: amount.value, reason: reason.value },
        }).pipe(
          Command.match({
            onSuccess: () =>
              Message.Saved({
                text: skip
                  ? "Skipped the Minimum charge."
                  : `Changed ${name} to ${rupiahText(amount.value)}.`,
              }),
            onFailure: (failure) =>
              Message.NotSaved({ text: overrideProblemText(failure) }),
          })
        )
      );
    },
    PressedSaveOrder: ($, { orderId, name }) => {
      if ($.model.saving) {
        return $.model;
      }

      const unitPrice = amountFromText($.model.unitPrice);
      const quantity = quantityFromText($.model.quantity);

      if (Option.isNone(unitPrice)) {
        return $.evolve({
          problem: "Enter the price each in whole rupiah, like 8000 or 8.000.",
        });
      }

      if (Option.isNone(quantity)) {
        return $.evolve({
          problem: `Enter a quantity from 1 to ${orderLimits.quantity}. To take an Order off, void it.`,
        });
      }

      const reason = decodeOverrideReason($.model.overrideReason);

      if (Option.isNone(reason)) {
        return $.evolve({
          problem: `Write why, in up to ${overrideReasonMaxLength} characters. Qulo keeps the reason.`,
        });
      }

      return $.evolve({ saving: true, problem: null, notice: null }).run(
        OverrideOrder.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            orderId: OrderId.make(orderId),
          },
          payload: {
            unitPrice: unitPrice.value,
            quantity: quantity.value,
            reason: reason.value,
          },
        }).pipe(
          Command.match({
            onSuccess: () =>
              Message.Saved({
                text: `Changed ${name} to ${quantity.value} × ${rupiahText(unitPrice.value)}.`,
              }),
            onFailure: (failure) =>
              Message.NotSaved({ text: overrideProblemText(failure) }),
          })
        )
      );
    },
    PressedHistory: ($) => $.evolve({ history: !$.model.history }),
    PressedTakePayment: ($, { method, amount, rest }) =>
      $.evolve({
        paying: true,
        discounting: false,
        changing: null,
        payments: [{ method, amount }],
        extra: "change",
        rest,
        customerName: "",
        owedNote: "",
        writeOffReason: "",
        problem: null,
        notice: null,
      }),
    ChangedPaymentMethod: ($, { index, method }) =>
      $.evolve({
        payments: $.model.payments.map((draft, at) =>
          at === index ? { ...draft, method } : draft
        ),
        problem: null,
      }),
    ChangedPaymentAmount: ($, { index, value }) =>
      $.evolve({
        payments: $.model.payments.map((draft, at) =>
          at === index ? { ...draft, amount: value } : draft
        ),
        problem: null,
      }),
    PressedAddPayment: ($, { method, amount }) =>
      $.model.payments.length >= checkoutLimits.payments
        ? $.model
        : $.evolve({
            payments: [...$.model.payments, { method, amount }],
            problem: null,
          }),
    PressedRemovePayment: ($, { index }) =>
      $.evolve({
        payments: $.model.payments.filter((_, at) => at !== index),
        problem: null,
      }),
    PickedExtra: ($, { extra }) => $.evolve({ extra, problem: null }),
    PickedRest: ($, { rest }) => $.evolve({ rest, problem: null }),
    ChangedCustomerName: ($, { value }) =>
      $.evolve({ customerName: value, problem: null }),
    ChangedOwedNote: ($, { value }) =>
      $.evolve({ owedNote: value, problem: null }),
    ChangedWriteOffReason: ($, { value }) =>
      $.evolve({ writeOffReason: value, problem: null }),
    PressedCancelPayment: ($) => $.evolve({ paying: false, problem: null }),
    PressedPay: ($, { billId, total }) => {
      if ($.model.saving) {
        return $.model;
      }

      const paid = paidOf($.model.payments);

      if (Option.isNone(paid)) {
        return $.evolve({
          problem:
            "Enter each amount in whole rupiah, like 50000 or 50.000. Remove a Payment you don’t need.",
        });
      }

      const over = Math.max(paid.value - total, 0);
      const short = Math.max(total - paid.value, 0);

      const owedNote = $.model.owedNote.trim();

      const shortfall =
        short === 0
          ? Option.some(Option.none())
          : Option.map(
              decodeShortfall(
                $.model.rest === "balance-owed"
                  ? {
                      kind: "balance-owed",
                      customerName: $.model.customerName,
                      note: owedNote === "" ? null : owedNote,
                    }
                  : { kind: "write-off", reason: $.model.writeOffReason }
              ),
              Option.some
            );

      if (Option.isNone(shortfall)) {
        return $.evolve({
          problem:
            $.model.rest === "balance-owed"
              ? `Write the customer’s name, up to ${checkoutLimits.customerName} characters, and keep the note to ${checkoutLimits.note}.`
              : `Write why you write it off, in up to ${checkoutLimits.reason} characters.`,
        });
      }

      const tip = $.model.extra === "tip" ? over : 0;

      return $.evolve({ saving: true, problem: null, notice: null }).run(
        PayBill.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            billId: BillId.make(billId),
          },
          payload: {
            total,
            payments: $.model.payments.map((draft) => ({
              method: PaymentMethodName.make(draft.method),
              amount: Option.getOrElse(amountFromText(draft.amount), () => 0),
            })),
            tip,
            shortfall: shortfall.value,
          },
        }).pipe(
          Command.match({
            onSuccess: () =>
              Message.Saved({
                text: paidText({
                  over,
                  short,
                  extra: $.model.extra,
                  rest: $.model.rest,
                }),
              }),
            onFailure: (failure) =>
              Message.NotSaved({ text: paymentProblemText(failure) }),
          })
        )
      );
    },
  },
  view: (h, model) => {
    const time = timeIn(DateTime.zoneMakeNamedUnsafe(h.props.timeZone));

    /**
     * One row: a label, a detail under it, and the amount on the right,
     * then any notes, such as how table time was priced.
     */
    const unchanged = { changed: null, control: null };

    const row = (
      kind: string,
      label: string,
      detail: string | null,
      amount: string,
      notes: readonly string[] = [],
      change: {
        /** What an Override changed, such as "Qulo worked out Rp55,000". */
        readonly changed: string | null;
        /** The button that opens the change form, or the form. */
        readonly control: ReturnType<typeof changeControl> | null;
      } = unchanged
    ) =>
      h.li
        .class("bill-line")
        .attr("data-kind", kind)
        .attr("data-changed", change.changed === null ? undefined : "true")
        .children(
          h.span.class("bill-label").children(label),
          h.span.class("money bill-amount").children(amount),
          detail === null
            ? null
            : h.span.class("muted bill-detail").children(detail),
          ...notes.map((note) => h.p.class("muted bill-piece").children(note)),
          change.changed === null
            ? null
            : h.p
                .class("bill-piece bill-changed")
                .children(
                  h.span.class("board-fixed").children("Changed"),
                  ` ${change.changed}`
                ),
          change.control
        );

    /**
     * The form that changes a Line's amount: the new amount and why. The
     * Minimum charge can also be skipped.
     */
    const lineForm = (
      bill: BillView,
      line: LineRef,
      name: string,
      recorded: number
    ) => {
      const formId = `change-${lineKey(line)}`;
      const disabled = model.saving ? "" : undefined;

      return h.form
        .class("stack-tight bill-piece bill-change-form")
        .attrs({ novalidate: "", "aria-label": `Change ${name}` })
        .on(
          "submit",
          Message.PressedSaveLine({
            billId: bill.billId,
            line,
            name,
            skip: false,
          }),
          { preventDefault: true }
        )
        .children(
          h.label
            .class("field-label")
            .attr("for", `${formId}-amount`)
            .children(`New amount for ${name}`),
          h.div.class("discount-value").children(
            h.span.class("muted").attr("aria-hidden", "true").children("Rp"),
            h.input
              .class("input money")
              .attrs({
                id: `${formId}-amount`,
                type: "text",
                inputmode: "numeric",
                autocomplete: "off",
                "aria-describedby": `${formId}-hint`,
                disabled,
              })
              .value(model.amount)
              .on("input", ({ value }) => Message.ChangedAmount({ value }))
          ),
          h.p
            .class("muted field-hint")
            .attr("id", `${formId}-hint`)
            .children(
              `Qulo worked out ${rupiahText(recorded)}. Service charge, tax and rounding follow the new amount.`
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
              maxlength: String(overrideReasonMaxLength),
              placeholder:
                line.kind === "minimum-charge"
                  ? "Regular customer"
                  : "The light over the table was out",
              autocomplete: "off",
              disabled,
            })
            .value(model.overrideReason)
            .on("input", ({ value }) =>
              Message.ChangedOverrideReason({ value })
            ),
          h.div.class("order-form-actions").children(
            h.button
              .class("button button-primary")
              .attrs({ type: "submit", disabled })
              .children(model.saving ? "Saving…" : "Save change"),
            line.kind === "minimum-charge"
              ? h.button
                  .class("button")
                  .attrs({ type: "button", disabled })
                  .on(
                    "click",
                    Message.PressedSaveLine({
                      billId: bill.billId,
                      line,
                      name,
                      skip: true,
                    })
                  )
                  .children("Skip it")
              : null,
            h.button
              .class("button button-quiet")
              .attrs({ type: "button", disabled })
              .on("click", Message.PressedCancelChange())
              .children("Cancel")
          )
        );
    };

    /** The form that changes an Order's price each and quantity, and why. */
    const orderForm = (
      line: Extract<BillLineView, { readonly kind: "order" }>
    ) => {
      const formId = `change-${orderKey(line.orderId)}`;
      const disabled = model.saving ? "" : undefined;

      return h.form
        .class("stack-tight bill-piece bill-change-form")
        .attrs({ novalidate: "", "aria-label": `Change ${line.label}` })
        .on(
          "submit",
          Message.PressedSaveOrder({ orderId: line.orderId, name: line.label }),
          { preventDefault: true }
        )
        .children(
          h.div.class("bill-change-order").children(
            h.div.class("stack-tight").children(
              h.label
                .class("field-label")
                .attr("for", `${formId}-price`)
                .children("Price each"),
              h.div.class("discount-value").children(
                h.span
                  .class("muted")
                  .attr("aria-hidden", "true")
                  .children("Rp"),
                h.input
                  .class("input money")
                  .attrs({
                    id: `${formId}-price`,
                    type: "text",
                    inputmode: "numeric",
                    autocomplete: "off",
                    disabled,
                  })
                  .value(model.unitPrice)
                  .on("input", ({ value }) =>
                    Message.ChangedUnitPrice({ value })
                  )
              )
            ),
            h.div.class("stack-tight").children(
              h.label
                .class("field-label")
                .attr("for", `${formId}-quantity`)
                .children("Quantity"),
              h.input
                .class("input money order-quantity")
                .attrs({
                  id: `${formId}-quantity`,
                  type: "text",
                  inputmode: "numeric",
                  autocomplete: "off",
                  disabled,
                })
                .value(model.quantity)
                .on("input", ({ value }) => Message.ChangedQuantity({ value }))
            )
          ),
          h.p.class("muted field-hint").children(
            Option.match(line.recorded, {
              onNone: () =>
                `Ordered as ${line.quantity} × ${rupiahText(line.unitPrice)}. To take it off the Bill, void it.`,
              onSome: (copied) =>
                `Ordered as ${copied.quantity} × ${rupiahText(copied.unitPrice)}. To take it off the Bill, void it.`,
            })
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
              maxlength: String(overrideReasonMaxLength),
              placeholder: "Happy hour price",
              autocomplete: "off",
              disabled,
            })
            .value(model.overrideReason)
            .on("input", ({ value }) =>
              Message.ChangedOverrideReason({ value })
            ),
          h.div.class("order-form-actions").children(
            h.button
              .class("button button-primary")
              .attrs({ type: "submit", disabled })
              .children(model.saving ? "Saving…" : "Save change"),
            h.button
              .class("button button-quiet")
              .attrs({ type: "button", disabled })
              .on("click", Message.PressedCancelChange())
              .children("Cancel")
          )
        );
    };

    /** The "Change" button of a Line or an Order, or its open form. */
    const changeControl = (
      key: string,
      name: string,
      open: () => ReturnType<typeof lineForm>,
      pressed: Parameters<typeof h.button.on>[1]
    ) =>
      model.changing === key
        ? open()
        : h.button
            .class("button button-quiet bill-change")
            .attrs({ type: "button", "aria-label": `Change ${name}` })
            .on("click", pressed)
            .children("Change");

    /**
     * What an Override of a Line changed, for the Line: what Qulo worked
     * out, and why.
     */
    const lineChange = (
      bill: BillView,
      line: Extract<
        BillLineView,
        { readonly kind: "table-time" | "package" | "minimum-charge" }
      >,
      ref: LineRef,
      name: string,
      canChange: boolean
    ) => ({
      changed: Option.match(line.recordedAmount, {
        onNone: () => null,
        onSome: (recorded) =>
          `Qulo worked out ${rupiahText(recorded)}.${quoted(
            Option.map(lineOverrideOf(bill, ref), (made) => made.reason)
          )}`,
      }),
      control: canChange
        ? changeControl(
            lineKey(ref),
            name,
            () =>
              lineForm(
                bill,
                ref,
                name,
                Option.getOrElse(line.recordedAmount, () => line.amount)
              ),
            Message.PressedChangeLine({
              key: lineKey(ref),
              amount: String(line.amount),
            })
          )
        : null,
    });

    const lineView = (
      bill: BillView,
      line: BillLineView,
      moved: boolean,
      given: Option.Option<BillDiscount>
    ) => {
      // Only a stopped Session's table time is priced, so only it changes,
      // until the Bill is paid.
      const canChangeLines =
        h.props.canOverrideLines &&
        !bill.estimate &&
        Option.isSome(bill.sessionId) &&
        Option.isNone(bill.paid);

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
              : [],
            Option.match(line.segmentId, {
              onNone: () => unchanged,
              onSome: (segmentId) => {
                const ref: LineRef = { kind: "table-time", segmentId };

                return lineChange(
                  bill,
                  line,
                  ref,
                  lineName(bill, ref),
                  canChangeLines
                );
              },
            })
          );
        }

        case "package": {
          return row(
            line.kind,
            line.label,
            `${minutesText(line.minutes)} of play`,
            rupiahText(line.amount),
            [],
            lineChange(
              bill,
              line,
              { kind: "package" },
              "the Package",
              canChangeLines
            )
          );
        }

        case "minimum-charge": {
          const skipped =
            line.amount === 0 && Option.isSome(line.recordedAmount);

          return row(
            line.kind,
            line.label,
            skipped ? "Skipped" : "Tops table time up to the minimum",
            rupiahText(line.amount),
            [],
            lineChange(
              bill,
              line,
              { kind: "minimum-charge" },
              "the Minimum charge",
              canChangeLines
            )
          );
        }

        case "order": {
          return row(
            line.kind,
            line.label,
            `${line.quantity} × ${rupiahText(line.unitPrice)}`,
            rupiahText(line.amount),
            [],
            {
              changed: Option.match(line.recorded, {
                onNone: () => null,
                onSome: (copied) =>
                  `Ordered as ${copied.quantity} × ${rupiahText(
                    copied.unitPrice
                  )}.${quoted(
                    Option.map(
                      orderOverrideOf(bill, line.orderId),
                      (made) => made.reason
                    )
                  )}`,
              }),
              control:
                h.props.canOverrideOrders && Option.isNone(bill.paid)
                  ? changeControl(
                      orderKey(line.orderId),
                      line.label,
                      () => orderForm(line),
                      Message.PressedChangeOrder({
                        orderId: line.orderId,
                        unitPrice: String(line.unitPrice),
                        quantity: String(line.quantity),
                      })
                    )
                  : null,
            }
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
        !model.discounting || model.notice === null
          ? null
          : h.p.class("notice").attr("role", "status").children(model.notice),
        !model.discounting || model.problem === null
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

    /** One Payment's method and amount, and the button that removes it. */
    const paymentRow = (
      bill: BillView,
      draft: PaymentDraft,
      index: number,
      disabled: string | undefined
    ) => {
      const id = `pay-${bill.billId}-${index}`;

      const methods = bill.paymentMethods.includes(
        PaymentMethodName.make(draft.method)
      )
        ? bill.paymentMethods
        : [draft.method, ...bill.paymentMethods];

      return h.div.class("payment-row").children(
        h.div.class("stack-tight").children(
          h.label
            .class("field-label")
            .attr("for", `${id}-method`)
            .children(index === 0 ? "Payment method" : `Payment ${index + 1}`),
          h.select
            .class("input")
            .attrs({ id: `${id}-method`, disabled })
            .value(draft.method)
            .on("change", ({ value }) =>
              Message.ChangedPaymentMethod({ index, method: value })
            )
            .children(
              ...methods.map((method) =>
                h.option.attr("value", method).children(method)
              )
            )
        ),
        h.div.class("stack-tight").children(
          h.label
            .class("field-label")
            .attr("for", `${id}-amount`)
            .children("Amount"),
          h.div.class("discount-value").children(
            h.span.class("muted").attr("aria-hidden", "true").children("Rp"),
            h.input
              .class("input money")
              .attrs({
                id: `${id}-amount`,
                type: "text",
                inputmode: "numeric",
                autocomplete: "off",
                disabled,
              })
              .value(draft.amount)
              .on("input", ({ value }) =>
                Message.ChangedPaymentAmount({ index, value })
              )
          )
        ),
        model.payments.length > 1
          ? h.button
              .class("button button-quiet payment-remove")
              .attrs({
                type: "button",
                disabled,
                "aria-label": `Remove payment ${index + 1}`,
              })
              .on("click", Message.PressedRemovePayment({ index }))
              .children("Remove")
          : null
      );
    };

    /** Radio choices, one per answer, as the discount form shows them. */
    const choices = <A extends string>(
      legend: string,
      name: string,
      picked: A,
      options: readonly (readonly [A, string])[],
      pick: (value: A) => typeof Message.Type,
      disabled: string | undefined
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

    /**
     * What happens to the part the Payments don't cover: a Balance owed
     * under the customer's name, or a Write-off with a reason, as the
     * Member's Role allows.
     */
    const restFields = (
      bill: BillView,
      short: number,
      disabled: string | undefined
    ) => {
      const allowed = [
        ...(h.props.canKeepBalances
          ? [["balance-owed", "Keep it as a Balance owed"] as const]
          : []),
        ...(h.props.canWriteOff
          ? [["write-off", "Write it off"] as const]
          : []),
      ];

      if (allowed.length === 0) {
        return h.p
          .class("muted")
          .children(
            `${rupiahText(short)} is still to pay. Your Role can’t leave part of a Bill unpaid, so take the full amount.`
          );
      }

      const id = `rest-${bill.billId}`;

      const rest = allowed.some(([value]) => value === model.rest)
        ? model.rest
        : allowed[0][0];

      return h.div.class("stack-tight").children(
        choices(
          `${rupiahText(short)} is still to pay`,
          `${id}-kind`,
          rest,
          allowed,
          (value) => Message.PickedRest({ rest: value }),
          disabled
        ),
        ...(rest === "balance-owed"
          ? [
              h.label
                .class("field-label")
                .attr("for", `${id}-name`)
                .children("Customer’s name"),
              h.input
                .class("input")
                .attrs({
                  id: `${id}-name`,
                  type: "text",
                  maxlength: String(checkoutLimits.customerName),
                  placeholder: "Budi",
                  autocomplete: "off",
                  "aria-describedby": `${id}-hint`,
                  disabled,
                })
                .value(model.customerName)
                .on("input", ({ value }) =>
                  Message.ChangedCustomerName({ value })
                ),
              h.p
                .class("muted field-hint")
                .attr("id", `${id}-hint`)
                .children(
                  "Only a name. Qulo keeps no phone numbers or other contact details."
                ),
              h.label
                .class("field-label")
                .attr("for", `${id}-note`)
                .children("Note (optional)"),
              h.input
                .class("input")
                .attrs({
                  id: `${id}-note`,
                  type: "text",
                  maxlength: String(checkoutLimits.note),
                  placeholder: "Pays on Friday",
                  autocomplete: "off",
                  disabled,
                })
                .value(model.owedNote)
                .on("input", ({ value }) => Message.ChangedOwedNote({ value })),
            ]
          : [
              h.label
                .class("field-label")
                .attr("for", `${id}-reason`)
                .children("Why?"),
              h.input
                .class("input")
                .attrs({
                  id: `${id}-reason`,
                  type: "text",
                  maxlength: String(checkoutLimits.reason),
                  placeholder: "Regular, short on cash",
                  autocomplete: "off",
                  disabled,
                })
                .value(model.writeOffReason)
                .on("input", ({ value }) =>
                  Message.ChangedWriteOffReason({ value })
                ),
            ])
      );
    };

    /**
     * The payment form: each Payment with its method and amount, what they
     * come to, and what happens to any difference from the total.
     */
    const paymentForm = (bill: BillView) => {
      const disabled = model.saving ? "" : undefined;
      const paid = paidOf(model.payments);
      const over = Option.map(paid, (sum) => Math.max(sum - bill.total, 0));
      const short = Option.map(paid, (sum) => Math.max(bill.total - sum, 0));
      const firstMethod = bill.paymentMethods[0] ?? "";

      return h.form
        .class("stack-tight payment-form")
        .attrs({ novalidate: "", "aria-label": "Take payment" })
        .on(
          "submit",
          Message.PressedPay({ billId: bill.billId, total: bill.total }),
          { preventDefault: true }
        )
        .children(
          h.p
            .class("payment-due")
            .children(
              h.span.children("To pay"),
              h.span.class("money").children(rupiahText(bill.total))
            ),
          ...model.payments.map((draft, index) =>
            paymentRow(bill, draft, index, disabled)
          ),
          model.payments.length < checkoutLimits.payments
            ? h.button
                .class("button button-quiet bill-details")
                .attrs({ type: "button", disabled })
                .on(
                  "click",
                  Message.PressedAddPayment({
                    method:
                      bill.paymentMethods.find(
                        (method) =>
                          !model.payments.some(
                            (draft) => draft.method === method
                          )
                      ) ?? firstMethod,
                    amount: String(Option.getOrElse(short, () => 0)),
                  })
                )
                .children("Add a Payment")
            : null,
          h.p
            .class("payment-sum")
            .attr("aria-live", "polite")
            .children(
              Option.match(paid, {
                onNone: () => "Enter each amount in whole rupiah.",
                onSome: (sum) => paidSumText(sum, bill.total),
              })
            ),
          Option.exists(over, (extra) => extra > 0)
            ? choices(
                `${rupiahText(Option.getOrElse(over, () => 0))} over`,
                `extra-${bill.billId}`,
                model.extra,
                [
                  ["change", "Give it back as change"],
                  ["tip", "Keep it as a Tip"],
                ],
                (value) => Message.PickedExtra({ extra: value }),
                disabled
              )
            : null,
          Option.exists(short, (rest) => rest > 0)
            ? restFields(
                bill,
                Option.getOrElse(short, () => 0),
                disabled
              )
            : null,
          model.problem === null
            ? null
            : h.p.class("alert").attr("role", "alert").children(model.problem),
          h.div.class("order-form-actions").children(
            h.button
              .class("button button-primary")
              .attrs({ type: "submit", disabled })
              .children(model.saving ? "Closing…" : "Close the Bill"),
            h.button
              .class("button button-quiet")
              .attrs({ type: "button", disabled })
              .on("click", Message.PressedCancelPayment())
              .children("Cancel")
          )
        );
    };

    /**
     * For a Member who may take payment on a priced, unpaid Bill: the form,
     * or the button that opens it with one Payment of the whole total.
     */
    const paymentArea = (bill: BillView) => {
      if (bill.estimate) {
        return h.p.class("muted").children("Stop the Session to take payment.");
      }

      return model.paying
        ? paymentForm(bill)
        : h.button
            .class("button button-primary payment-open")
            .attr("type", "button")
            .on(
              "click",
              Message.PressedTakePayment({
                method: bill.paymentMethods[0] ?? "",
                amount: String(bill.total),
                rest: h.props.canKeepBalances ? "balance-owed" : "write-off",
              })
            )
            .children(`Take payment, ${rupiahText(bill.total)}`);
    };

    /**
     * A Balance owed and its history: each Payment collected since, on the
     * Business day it counts toward, any Write-off of the rest, and what is
     * still owed. The Bill's own Lines never change.
     */
    const owedLines = (owed: BalanceOwedHistory) => {
      const history =
        owed.collections.length > 0 || Option.isSome(owed.writeOff);

      return [
        row(
          "balance-owed",
          `Balance owed, ${owed.customerName}`,
          Option.getOrNull(owed.note),
          rupiahText(owed.amount)
        ),
        ...owed.collections.map((collection) =>
          row(
            "collection",
            `Collected, ${collection.method}`,
            `${businessDayText(collection.businessDay)} at ${time(
              collection.collectedAt
            )} · ${Option.getOrElse(
              collection.collectedByName,
              () => "a former Member"
            )}`,
            rupiahText(collection.amount)
          )
        ),
        ...Option.toArray(owed.writeOff).map((written) =>
          row(
            "write-off",
            "Written off later",
            `${businessDayText(written.businessDay)} · “${written.reason}”`,
            rupiahText(written.amount)
          )
        ),
        history
          ? row("still-owed", "Still owed", null, rupiahText(owed.left))
          : null,
      ];
    };

    /**
     * How a paid Bill was paid: each Payment, the change and the Tip, and
     * any part left as a Balance owed, with its history, or written off.
     */
    const paidLines = (paid: PaidView) =>
      h.ul
        .class("bill-lines payment-lines")
        .children(
          ...paid.payments.map((payment) =>
            row("payment", payment.method, null, rupiahText(payment.amount))
          ),
          paid.change > 0
            ? row("change", "Change given", null, rupiahText(paid.change))
            : null,
          paid.tip > 0 ? row("tip", "Tip", null, rupiahText(paid.tip)) : null,
          ...Option.toArray(paid.balanceOwed).flatMap(owedLines),
          ...Option.toArray(paid.writeOff).map((written) =>
            row(
              "write-off",
              "Written off",
              `“${written.reason}”`,
              rupiahText(written.amount)
            )
          )
        );

    /** What one Correction did, as a row: label, detail and amount. */
    const correctionRow = (made: CorrectionView) => {
      const detail = `${businessDayText(made.businessDay)} at ${time(
        made.correctedAt
      )} · ${Option.getOrElse(
        made.correctedByName,
        () => "a former Member"
      )} · “${made.reason}”`;

      const { correction } = made;

      switch (correction.kind) {
        case "refund": {
          return row(
            "refund",
            `Refund, ${correction.method}`,
            detail,
            signedText(-correction.amount)
          );
        }

        case "extra-payment": {
          return row(
            "extra-payment",
            `Extra Payment, ${correction.method}`,
            detail,
            rupiahText(correction.amount)
          );
        }

        case "payment-method": {
          return row(
            "payment-method",
            `${correction.previous} → ${correction.method}`,
            `A ${rupiahText(correction.amount)} Payment changed method · ${detail}`,
            rupiahText(0)
          );
        }

        case "price-fix": {
          return row(
            "price-fix",
            "Price fixed",
            detail,
            signedText(correction.amount)
          );
        }

        default: {
          return correction satisfies never;
        }
      }
    };

    /**
     * Each Correction after the paid Lines, oldest first, then the total
     * with every price fix and what the Bill took in after every refund and
     * extra Payment.
     */
    const correctionLines = (paid: PaidView) =>
      paid.corrections.length === 0
        ? null
        : h.div.class("stack-tight bill-corrections").children(
            h.h4.class("bill-corrections-title").children("Corrections"),
            h.ul.class("bill-lines").children(
              ...paid.corrections.map(correctionRow),
              h.li
                .class("bill-line bill-total")
                .attr("data-kind", "corrected-total")
                .children(
                  h.span.class("bill-label").children("Corrected total"),
                  h.span
                    .class("money bill-amount")
                    .children(rupiahText(paid.correctedTotal))
                ),
              row("taken-in", "Taken in", null, rupiahText(paid.takenIn))
            )
          );

    /** When the Bill was priced or paid, and what can still change it. */
    const statusText = (bill: BillView) =>
      Option.match(bill.paid, {
        onNone: () =>
          bill.estimate
            ? `Estimate up to ${time(bill.pricedAt)}. Table time counts until the Session stops.`
            : `Priced at ${time(bill.pricedAt)}. Food and drinks, service charge, tax and rounding follow the Venue settings until it’s paid.`,
        onSome: (paid) =>
          `Paid at ${time(paid.paidAt)} by ${Option.getOrElse(
            paid.paidByName,
            () => "a former Member"
          )}. It counts toward ${businessDayText(
            paid.businessDay
          )}, and only a Correction can change it.`,
      });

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

      const dropped = droppedOverrides(bill);

      return h.div.class("stack-tight bill").children(
        ...dropped.map((made) =>
          h.p
            .class("notice")
            .attr("role", "status")
            .children(
              `The times were fixed at ${Option.match(made.droppedAt, {
                onNone: () => "",
                onSome: time,
              })}, so Qulo priced table time again and dropped the change to ${lineName(
                bill,
                made.line
              )} (${rupiahText(made.amount)}). Make it again if it still applies.`
            )
        ),
        model.discounting || model.paying || model.problem === null
          ? null
          : h.p.class("alert").attr("role", "alert").children(model.problem),
        model.discounting || model.notice === null
          ? null
          : h.p.class("notice").attr("role", "status").children(model.notice),
        h.p.class("muted bill-status").children(statusText(bill)),
        played.length === 0
          ? h.p.class("muted").children("Nothing to pay yet.")
          : null,
        h.ul.class("bill-lines").children(
          ...played.map((line) => lineView(bill, line, moved, bill.discount)),
          charges.length > 0
            ? row(
                "subtotal",
                "Subtotal",
                null,
                rupiahText(bill.tableTime + bill.orders)
              )
            : null,
          ...charges.map((line) => lineView(bill, line, moved, bill.discount)),
          h.li
            .class("bill-line bill-total")
            .attr("data-kind", "total")
            .children(
              h.span.class("bill-label").children(totalLabel(bill)),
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
        bill.overrides.length > 0
          ? h.button
              .class("button button-quiet bill-details")
              .attrs({
                type: "button",
                "aria-expanded": model.history ? "true" : "false",
              })
              .on("click", Message.PressedHistory())
              .children(
                model.history
                  ? "Hide changes"
                  : `Show changes (${bill.overrides.length})`
              )
          : null,
        Option.match(bill.paid, {
          onNone: () => null,
          onSome: paidLines,
        }),
        Option.match(bill.paid, {
          onNone: () => null,
          onSome: correctionLines,
        }),
        Option.match(
          Option.flatMap(bill.paid, (paid) => paid.receiptToken),
          {
            onNone: () => null,
            onSome: (token) => ReceiptLink(h, { key: token, props: { token } }),
          }
        ),
        model.history ? historyView(bill) : null,
        h.props.canDiscount && Option.isNone(bill.paid)
          ? discountArea(bill)
          : null,
        h.props.canPay && Option.isNone(bill.paid) ? paymentArea(bill) : null,
        h.props.canCorrect
          ? Option.match(bill.paid, {
              onNone: () => null,
              onSome: (paid) =>
                CorrectionPanel(h, {
                  key: bill.billId,
                  props: {
                    venueId: h.props.venueId,
                    billId: bill.billId,
                    corrections: paid.corrections.length,
                    correctedTotal: paid.correctedTotal,
                    takenIn: paid.takenIn,
                    paymentMethods: bill.paymentMethods,
                    payments: paid.paymentsInForce,
                  },
                }),
            })
          : null
      );
    };

    /** Every Override on the Bill, oldest first: when, who, what and why. */
    const historyView = (bill: BillView) =>
      h.ul
        .class("bill-history")
        .children(
          ...bill.overrides.map((made) =>
            h.li
              .class("stack-tight")
              .children(
                h.p.children(overrideText(bill, made)),
                h.p
                  .class("muted")
                  .children(
                    `${time(made.overriddenAt)} · ${Option.getOrElse(
                      made.actorName,
                      () => "A former Member"
                    )} · “${made.reason}”`
                  ),
                made.kind === "line" && Option.isSome(made.droppedAt)
                  ? h.p
                      .class("muted")
                      .children(
                        `Dropped when the times were fixed at ${time(
                          made.droppedAt.value
                        )}.`
                      )
                  : null
              )
          )
        );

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
  Component.provide(PayBill.layer),
  Component.provide(OverrideLine.layer),
  Component.provide(OverrideOrder.layer),
  Component.provide(GetSessionBill.layer),
  Component.provide(GetCounterSaleBill.layer)
);
