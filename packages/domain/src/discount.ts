import { Option, Schema, SchemaTransformation } from "effect";

import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { Discount } from "./pricing/bill.ts";
import { Timestamp, UserId } from "./user.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/**
 * The most characters a discount's reason holds, as for a void or an
 * Override: enough for a sentence such as "Regular customer, 10% as the
 * Owner agreed".
 */
export const discountReasonMaxLength = 200;

/** Why a Member gave, changed or took off a discount, in their own words. */
export const DiscountReason = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(discountReasonMaxLength)
).pipe(Schema.brand("DiscountReason"));

export type DiscountReason = typeof DiscountReason.Type;

/** A discount's reason as a person types it: trimmed on decode. */
export const DiscountReasonInput = Schema.String.pipe(
  Schema.decodeTo(DiscountReason, SchemaTransformation.trim())
);

/**
 * What a Member sends to give, change or take off the discount on an
 * unpaid Bill: a percentage in whole basis points, from 0% to 100%, or an
 * amount in whole rupiah, or none to take it off, and why. Pricing caps an
 * amount at the subtotal (P9).
 */
export const DiscountInput = Schema.Struct({
  discount: Schema.OptionFromNullOr(Discount),
  reason: DiscountReasonInput,
});

export type DiscountInput = typeof DiscountInput.Type;

/**
 * The discount on a Bill as the Venue keeps it: as given, a percentage or
 * an amount, why, and who gave it when, by the server clock. The Bill's
 * discount Line is what it takes off, after the cap at the subtotal.
 */
export const BillDiscount = Schema.Struct({
  discount: Discount,
  reason: DiscountReason,
  givenAt: Timestamp,
  givenBy: UserId,
});

export type BillDiscount = typeof BillDiscount.Type;

const sameGiven = (a: Discount, b: Discount) =>
  "percent" in a
    ? "percent" in b && a.percent === b.percent
    : "amount" in b && a.amount === b.amount;

/** Whether two discounts, or the lack of one, are the same. */
export const sameDiscount = (
  a: Option.Option<Discount>,
  b: Option.Option<Discount>
) =>
  Option.match(a, {
    onNone: () => Option.isNone(b),
    onSome: (given) => Option.exists(b, (other) => sameGiven(given, other)),
  });

/**
 * A percentage as a person types it, such as "10" or "12.5", in whole basis
 * points: from 0 to 100, with at most two decimal places.
 */
export const percentFromText = (text: string) => {
  const match = /^(?<whole>\d{1,3})(?:[.,](?<fraction>\d{1,2}))?$/u.exec(
    text.trim()
  );

  if (match?.groups === undefined) {
    return Option.none();
  }

  const rate =
    Number(match.groups.whole) * 100 +
    Number((match.groups.fraction ?? "").padEnd(2, "0"));

  return rate <= 10_000 ? Option.some(rate) : Option.none();
};

/**
 * An amount as a person types it, in whole rupiah: digits, with dots or
 * commas between thousands, such as "25000", "25.000" or "25,000".
 */
export const amountFromText = (text: string) => {
  const trimmed = text.trim();

  return /^(?:\d{1,12}|\d{1,3}(?:[.,]\d{3}){1,3})$/u.test(trimmed)
    ? Option.some(Number(trimmed.replaceAll(/[.,]/gu, "")))
    : Option.none();
};

/** The `can()` action for a discount on a Bill that may be paid. */
export const applyDiscount = (
  billPaid: boolean
): ActionOf<"ApplyDiscount"> => ({
  _tag: "ApplyDiscount",
  billPaid,
});

/**
 * Whether a Membership may give discounts. The web app uses it only to
 * choose what to show. The VenueObject checks again, with the Bill.
 */
export const canApplyDiscounts = (membership: Membership) =>
  can(actorOfMembership(membership), applyDiscount(false), { demo: false })
    .allowed;
