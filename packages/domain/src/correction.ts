import type { DateTime } from "effect";
import { Option, Result, Schema, SchemaTransformation } from "effect";

import type { BusinessDayCutoff } from "./business-day.ts";
import { BusinessDay, businessDayOf } from "./business-day.ts";
import {
  acceptedName,
  checkoutLimits,
  PaymentAmount,
  PaymentId,
} from "./checkout.ts";
import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import type { CorrectionReportDay } from "./venue-settings.ts";
import { PaymentMethodName } from "./venue-settings.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/** One Correction of a paid Bill. A UUIDv7, so they sort by when they were made. */
export const CorrectionId = Schema.String.pipe(Schema.brand("CorrectionId"));

export type CorrectionId = typeof CorrectionId.Type;

/**
 * The limits of a Correction. A reason holds 200 characters, as the ticket
 * says and as an Override's does. An amount holds Rp100,000,000, as a
 * Payment does: more is a typing mistake. The Paid Bills page lists at most
 * 200 Bills of one Business day, newest first, so one read stays small on
 * the Free plan.
 */
export const correctionLimits = {
  reason: 200,
  amount: checkoutLimits.payment,
  listed: 200,
} as const;

/** Why a Member corrects a paid Bill, in their own words. */
export const CorrectionReason = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(correctionLimits.reason)
).pipe(Schema.brand("CorrectionReason"));

export type CorrectionReason = typeof CorrectionReason.Type;

/** A Correction's reason as a person types it: trimmed on decode. */
export const CorrectionReasonInput = Schema.String.pipe(
  Schema.decodeTo(CorrectionReason, SchemaTransformation.trim())
);

/**
 * What a price fix adds to a paid Bill's total, in whole rupiah: negative
 * when the customer was charged too much, positive when too little. Never
 * 0, and at most Rp100,000,000 either way.
 */
export const PriceFixAmount = Schema.Int.check(
  Schema.isBetween({
    minimum: -correctionLimits.amount,
    maximum: correctionLimits.amount,
  }),
  Schema.makeFilter((amount: number) => amount !== 0, {
    expected: "an amount other than 0",
  })
);

export type PriceFixAmount = typeof PriceFixAmount.Type;

/**
 * A Correction as a Member asks for it:
 *
 * - `refund`: money given back to the customer, with the Payment method it
 *   went back by.
 * - `extra-payment`: money the customer paid after the Bill closed.
 * - `payment-method`: one Payment of the Bill was really made with another
 *   Payment method. The whole Payment moves.
 * - `price-fix`: the Bill should have come to more or less.
 */
export const CorrectionInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("refund"),
    method: PaymentMethodName,
    amount: PaymentAmount,
  }),
  Schema.Struct({
    kind: Schema.Literal("extra-payment"),
    method: PaymentMethodName,
    amount: PaymentAmount,
  }),
  Schema.Struct({
    kind: Schema.Literal("payment-method"),
    paymentId: PaymentId,
    method: PaymentMethodName,
  }),
  Schema.Struct({
    kind: Schema.Literal("price-fix"),
    amount: PriceFixAmount,
  }),
]);

export type CorrectionInput = typeof CorrectionInput.Type;

/**
 * What a Member sends to correct a paid Bill: the Correction, why, and
 * `corrections`, how many Corrections the Bill showed them. A Bill that
 * another tablet corrected meanwhile is refused instead of corrected twice.
 */
export const CorrectBillInput = Schema.Struct({
  corrections: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  correction: CorrectionInput,
  reason: CorrectionReasonInput,
});

export type CorrectBillInput = typeof CorrectBillInput.Type;

/**
 * A Correction as the Bill keeps it, and as `BillCorrected.v1` carries it.
 * Each Payment method is the Venue's own spelling. A refund and an extra
 * Payment are amounts that moved. A change of Payment method names the
 * Payment, the method it had before and its amount. A price fix is what
 * it adds to the total, negative to take off.
 */
export const Correction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("refund"),
    method: PaymentMethodName,
    amount: PaymentAmount,
  }),
  Schema.Struct({
    kind: Schema.Literal("extra-payment"),
    paymentId: PaymentId,
    method: PaymentMethodName,
    amount: PaymentAmount,
  }),
  Schema.Struct({
    kind: Schema.Literal("payment-method"),
    paymentId: PaymentId,
    previous: PaymentMethodName,
    method: PaymentMethodName,
    amount: PaymentAmount,
  }),
  Schema.Struct({
    kind: Schema.Literal("price-fix"),
    amount: PriceFixAmount,
  }),
]);

export type Correction = typeof Correction.Type;

/**
 * Why a Correction can't be made. A Bill that isn't paid, or one that
 * changed since the Member saw it, is refused before this.
 *
 * - `method-not-accepted`: the Venue doesn't accept the Payment method now.
 * - `refund-too-large`: the refund would make the Bill pay out more than
 *   it took in.
 * - `payment-not-found`: the Bill has no Payment with this id.
 * - `same-method`: the Payment already has this Payment method.
 * - `below-zero`: the price fix would take the Bill's total below Rp0.
 */
export const CorrectionProblem = Schema.Literals([
  "method-not-accepted",
  "refund-too-large",
  "payment-not-found",
  "same-method",
  "below-zero",
]);

export type CorrectionProblem = typeof CorrectionProblem.Type;

/** Each refusal in plain words, for the Member correcting. */
export const correctionProblemText = (problem: CorrectionProblem): string => {
  switch (problem) {
    case "method-not-accepted": {
      return "Your Venue doesn’t accept this Payment method now. Pick another.";
    }

    case "refund-too-large": {
      return "That refund is more than the Bill took in. A Bill can’t pay out more than it was paid.";
    }

    case "payment-not-found": {
      return "This Bill has no such Payment. Reload the Bill and pick one of its Payments.";
    }

    case "same-method": {
      return "That Payment already has this Payment method. Pick another.";
    }

    case "below-zero": {
      return "That would take the Bill’s total below Rp0. Take off at most what it comes to now.";
    }

    default: {
      return problem satisfies never;
    }
  }
};

/**
 * One Payment the Bill took: at checkout, toward its Balance owed, or as an
 * extra Payment of a Correction. `method` is the one in force: the newest
 * change of Payment method, or the one it was paid with.
 */
export interface PaymentTaken {
  readonly paymentId: PaymentId;
  readonly method: PaymentMethodName;
  readonly amount: PaymentAmount;
}

/** Where a paid Bill's money stands, after every Correction so far. */
export interface CorrectedMoney {
  /** The total it was paid at, with every price fix. Never below 0. */
  readonly total: number;
  /**
   * What the Bill took in: its Payments less the change given, each
   * collection of its Balance owed, and each extra Payment, less each
   * refund. A Tip the customer left counts: the Venue took it in.
   */
  readonly takenIn: number;
}

const sum = (amounts: readonly { readonly amount: number }[]) =>
  amounts.reduce((total, part) => total + part.amount, 0);

/**
 * Adds the Corrections to a paid Bill's `total` and to what it took in at
 * checkout and through its Balance owed.
 */
export const correctedMoneyOf = (input: {
  readonly total: number;
  readonly payments: readonly { readonly amount: number }[];
  readonly change: number;
  readonly collected: readonly { readonly amount: number }[];
  readonly corrections: readonly Correction[];
}): CorrectedMoney => {
  let { total } = input;
  let takenIn = sum(input.payments) - input.change + sum(input.collected);

  for (const correction of input.corrections) {
    switch (correction.kind) {
      case "refund": {
        takenIn -= correction.amount;
        break;
      }

      case "extra-payment": {
        takenIn += correction.amount;
        break;
      }

      case "price-fix": {
        total += correction.amount;
        break;
      }

      case "payment-method": {
        break;
      }

      default: {
        correction satisfies never;
      }
    }
  }

  return { total, takenIn };
};

/**
 * Checks a Correction of a paid Bill against where its money stands, and
 * works out what the Bill keeps. Each Payment method copies the Venue's
 * spelling, so renaming or removing it later never changes the Correction.
 *
 * A refund can't make the Bill pay out more than it took in. A change of
 * Payment method moves one whole Payment the Bill took, to a method it
 * doesn't have already. A price fix can't take the total below Rp0.
 * `paymentId` is the id an extra Payment gets.
 */
export const correct = (input: {
  readonly correction: CorrectionInput;
  readonly money: CorrectedMoney;
  readonly payments: readonly PaymentTaken[];
  /** The Payment methods the Venue accepts now. */
  readonly accepted: readonly PaymentMethodName[];
  readonly paymentId: PaymentId;
}): Result.Result<Correction, CorrectionProblem> => {
  const asked = input.correction;

  switch (asked.kind) {
    case "refund":
    case "extra-payment": {
      const method = acceptedName(input.accepted, asked.method);

      if (Option.isNone(method)) {
        return Result.fail("method-not-accepted");
      }

      if (asked.kind === "refund") {
        return asked.amount > input.money.takenIn
          ? Result.fail("refund-too-large")
          : Result.succeed({
              kind: "refund",
              method: method.value,
              amount: asked.amount,
            });
      }

      return Result.succeed({
        kind: "extra-payment",
        paymentId: input.paymentId,
        method: method.value,
        amount: asked.amount,
      });
    }

    case "payment-method": {
      const payment = input.payments.find(
        (taken) => taken.paymentId === asked.paymentId
      );

      if (payment === undefined) {
        return Result.fail("payment-not-found");
      }

      const method = acceptedName(input.accepted, asked.method);

      if (Option.isNone(method)) {
        return Result.fail("method-not-accepted");
      }

      if (method.value.toLowerCase() === payment.method.toLowerCase()) {
        return Result.fail("same-method");
      }

      return Result.succeed({
        kind: "payment-method",
        paymentId: payment.paymentId,
        previous: payment.method,
        method: method.value,
        amount: payment.amount,
      });
    }

    case "price-fix": {
      return input.money.total + asked.amount < 0
        ? Result.fail("below-zero")
        : Result.succeed({ kind: "price-fix", amount: asked.amount });
    }

    default: {
      return asked satisfies never;
    }
  }
};

/**
 * Each Payment the Bill took, with its method in force after every change
 * of Payment method, oldest change last.
 */
export const paymentsInForce = (
  taken: readonly PaymentTaken[],
  corrections: readonly Correction[]
): readonly PaymentTaken[] => {
  const extra = corrections.flatMap((correction) =>
    correction.kind === "extra-payment"
      ? [
          {
            paymentId: correction.paymentId,
            method: correction.method,
            amount: correction.amount,
          },
        ]
      : []
  );

  return [...taken, ...extra].map((payment) => {
    const newest = corrections.findLast(
      (correction) =>
        correction.kind === "payment-method" &&
        correction.paymentId === payment.paymentId
    );

    return newest?.kind === "payment-method"
      ? { ...payment, method: newest.method }
      : payment;
  });
};

/**
 * The Business day a Correction counts toward in reports, as the
 * "Corrections count toward" Venue setting says: the day it was made, by
 * the Venue's time zone and cutoff now, or the day the Bill closed.
 */
export const correctionBusinessDay = (input: {
  readonly countToward: CorrectionReportDay;
  readonly now: DateTime.DateTime;
  readonly timeZone: DateTime.TimeZone;
  readonly cutoff: BusinessDayCutoff;
  readonly billBusinessDay: BusinessDay;
}): BusinessDay =>
  input.countToward === "bill-day"
    ? input.billBusinessDay
    : businessDayOf(input.now, {
        timeZone: input.timeZone,
        cutoff: input.cutoff,
      });

/** A Business day as the Paid Bills page asks for it: `2026-12-12`. */
export const BusinessDayInput = BusinessDay.check(
  Schema.isPattern(/^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u)
);

/** The `can()` action for a Correction of a Bill that may be paid. */
export const correctBill = (billPaid: boolean): ActionOf<"CorrectBill"> => ({
  _tag: "CorrectBill",
  billPaid,
});

/**
 * Whether a Membership may correct paid Bills. The web app uses it only to
 * choose what to show. The VenueObject checks again, with the Bill.
 */
export const correctionAllowed = (membership: Membership) =>
  can(actorOfMembership(membership), correctBill(true), { demo: false })
    .allowed;
