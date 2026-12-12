import { Option, Result, Schema, SchemaTransformation } from "effect";

import type { BillLineView } from "./bill.ts";
import { menuLimits } from "./menu.ts";
import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { Rupiah } from "./pricing/money.ts";
import { PaymentMethodName } from "./venue-settings.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/** One amount received for a Bill, with its Payment method. */
export const PaymentId = Schema.String.pipe(Schema.brand("PaymentId"));

export type PaymentId = typeof PaymentId.Type;

/** The part of a Bill a customer didn't pay, kept under their name. */
export const BalanceOwedId = Schema.String.pipe(Schema.brand("BalanceOwedId"));

export type BalanceOwedId = typeof BalanceOwedId.Type;

/**
 * The limits of checkout. A Payment holds at most Rp100,000,000, as a Menu
 * item's price does: more is a typing mistake. A Bill takes at most 10
 * Payments, enough for a group that pays one by one. A customer's name
 * holds 80 characters, as the owner decided, and a note or a reason 200,
 * as a void or an Override does.
 */
export const checkoutLimits = {
  payment: menuLimits.price,
  payments: 10,
  customerName: 80,
  note: 200,
  reason: 200,
} as const;

/** One Payment's amount, in whole rupiah: at least Rp1. */
export const PaymentAmount = Rupiah.check(
  Schema.isBetween({ minimum: 1, maximum: checkoutLimits.payment })
);

export type PaymentAmount = typeof PaymentAmount.Type;

const text = (maxLength: number) =>
  Schema.String.check(
    Schema.isTrimmed(),
    Schema.isMinLength(1),
    Schema.isMaxLength(maxLength)
  );

/**
 * The name a Balance owed is kept under, such as "Budi". Qulo keeps no
 * contact details: the owner decided so on 12 December 2026.
 */
export const CustomerName = text(checkoutLimits.customerName).pipe(
  Schema.brand("CustomerName")
);

export type CustomerName = typeof CustomerName.Type;

/** A note on a Balance owed for staff, such as "Pays on Friday". */
export const BalanceOwedNote = text(checkoutLimits.note).pipe(
  Schema.brand("BalanceOwedNote")
);

export type BalanceOwedNote = typeof BalanceOwedNote.Type;

/** Why the Venue gives up an amount of a Bill, in a Member's own words. */
export const WriteOffReason = text(checkoutLimits.reason).pipe(
  Schema.brand("WriteOffReason")
);

export type WriteOffReason = typeof WriteOffReason.Type;

/** A Write-off's reason as a person types it: trimmed on decode. */
export const WriteOffReasonInput = Schema.String.pipe(
  Schema.decodeTo(WriteOffReason, SchemaTransformation.trim())
);

/** One Payment as a Member records it: the Payment method and the amount. */
export const PaymentInput = Schema.Struct({
  method: PaymentMethodName,
  amount: PaymentAmount,
});

export type PaymentInput = typeof PaymentInput.Type;

/**
 * What happens to the part of a Bill the Payments don't cover: a Balance
 * owed under the customer's name, with an optional note, or a Write-off
 * with a reason.
 */
export const Shortfall = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("balance-owed"),
    customerName: CustomerName,
    note: Schema.OptionFromNullOr(BalanceOwedNote),
  }),
  Schema.Struct({
    kind: Schema.Literal("write-off"),
    reason: WriteOffReason,
  }),
]);

export type Shortfall = typeof Shortfall.Type;

/** A Shortfall as a person types it: each text trimmed on decode. */
export const ShortfallInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("balance-owed"),
    customerName: Schema.String.pipe(
      Schema.decodeTo(CustomerName, SchemaTransformation.trim())
    ),
    note: Schema.OptionFromOptionalNullOr(
      Schema.String.pipe(
        Schema.decodeTo(BalanceOwedNote, SchemaTransformation.trim())
      ),
      {
        onNoneEncoding: null,
      }
    ),
  }),
  Schema.Struct({
    kind: Schema.Literal("write-off"),
    reason: WriteOffReasonInput,
  }),
]);

/**
 * What a Member sends to close a Bill. `total` is the total the Bill
 * showed them, so a Bill that changed meanwhile is refused instead of paid
 * at a price nobody saw. `payments` are the amounts received, each with a
 * Payment method the Venue accepts. When they come to more than the total,
 * `tip` is the part the customer leaves as a Tip, and the rest is change.
 * When they come to less, `shortfall` says what happens to the rest.
 */
export const PayBillInput = Schema.Struct({
  total: Rupiah,
  payments: Schema.Array(PaymentInput).check(
    Schema.isMaxLength(checkoutLimits.payments)
  ),
  tip: Rupiah,
  shortfall: Schema.OptionFromOptionalNullOr(ShortfallInput, {
    onNoneEncoding: null,
  }),
});

export type PayBillInput = typeof PayBillInput.Type;

/**
 * Why Payments can't close a Bill. A paid Bill is refused before this.
 *
 * - `method-not-accepted`: a Payment names a Payment method the Venue
 *   doesn't accept now. Someone may have removed it.
 * - `short`: the Payments come to less than the total, and nothing says
 *   what happens to the rest.
 * - `not-short`: a Balance owed or a Write-off, but the Payments cover the
 *   total.
 * - `tip-too-large`: the Tip is more than the Payments come to above the
 *   total.
 */
export const PaymentProblem = Schema.Literals([
  "method-not-accepted",
  "short",
  "not-short",
  "tip-too-large",
]);

export type PaymentProblem = typeof PaymentProblem.Type;

/** Each refusal in plain words, for the Member taking payment. */
export const paymentProblemText = (problem: PaymentProblem): string => {
  switch (problem) {
    case "method-not-accepted": {
      return "Your Venue no longer accepts one of these Payment methods. Pick another.";
    }

    case "short": {
      return "The Payments come to less than the total. Keep the rest as a Balance owed, or write it off.";
    }

    case "not-short": {
      return "The Payments cover the total, so nothing is left to owe or write off.";
    }

    case "tip-too-large": {
      return "The Tip can’t be more than the customer paid above the total.";
    }

    default: {
      return problem satisfies never;
    }
  }
};

/** A Payment as the Bill keeps it, with the Venue's name for its method. */
export interface SettledPayment {
  readonly method: PaymentMethodName;
  readonly amount: PaymentAmount;
}

/** How the Payments close a Bill: what was paid, and where the rest went. */
export interface Settlement {
  readonly payments: readonly SettledPayment[];
  /** What the Payments come to. */
  readonly paid: number;
  /** What the Member gives back. */
  readonly change: number;
  /** What the customer leaves above the total. */
  readonly tip: number;
  /** What the Payments don't cover, kept or given up. None when paid in full. */
  readonly shortfall: Option.Option<Shortfall & { readonly amount: number }>;
}

/**
 * The Venue's own name for a Payment method, compared without case, or none
 * when the Venue doesn't accept it.
 */
export const acceptedName = (
  accepted: readonly PaymentMethodName[],
  method: PaymentMethodName
) =>
  Option.fromUndefinedOr(
    accepted.find((name) => name.toLowerCase() === method.toLowerCase())
  );

/**
 * Checks that Payments close a Bill of `total`, and works out the change,
 * the Tip and the shortfall. Each Payment copies the Venue's name for its
 * method, so renaming or removing the method later never changes it.
 *
 * Paid in full, nothing is left over. Paid more, the extra is change, but
 * for the `tip`. Paid less, `shortfall` keeps the rest as a Balance owed or
 * gives it up as a Write-off. A Bill of Rp0 closes with no Payments.
 */
export const settle = (input: {
  readonly total: number;
  readonly payments: readonly PaymentInput[];
  readonly tip: number;
  readonly shortfall: Option.Option<Shortfall>;
  /** The Payment methods the Venue accepts now. */
  readonly accepted: readonly PaymentMethodName[];
}): Result.Result<Settlement, PaymentProblem> => {
  const payments: SettledPayment[] = [];

  for (const payment of input.payments) {
    const name = acceptedName(input.accepted, payment.method);

    if (Option.isNone(name)) {
      return Result.fail("method-not-accepted");
    }

    payments.push({ method: name.value, amount: payment.amount });
  }

  const paid = payments.reduce((sum, payment) => sum + payment.amount, 0);
  const over = Math.max(paid - input.total, 0);
  const short = Math.max(input.total - paid, 0);

  if (input.tip > over) {
    return Result.fail("tip-too-large");
  }

  if (short === 0 && Option.isSome(input.shortfall)) {
    return Result.fail("not-short");
  }

  if (short > 0 && Option.isNone(input.shortfall)) {
    return Result.fail("short");
  }

  return Result.succeed({
    payments,
    paid,
    change: over - input.tip,
    tip: input.tip,
    shortfall: Option.map(input.shortfall, (rest) => ({
      ...rest,
      amount: short,
    })),
  });
};

/**
 * The money of a Bill, from its Lines as shown, for a paid Bill and for
 * the reports. Table time is with the Package and the Minimum charge.
 * `sales` are table time and food and drinks after the discount, split as
 * pricing splits it (P9). The total adds every Line but tax that prices
 * already include (P10).
 */
export interface BillMoney {
  /** Table time with the Package and the Minimum charge, before discount. */
  readonly tableTime: number;
  /** Food and drinks that aren't voided, before discount. */
  readonly orders: number;
  /** What the discount took off. 0 without one. */
  readonly discount: number;
  readonly sales: {
    readonly tableTime: number;
    readonly foodAndDrinks: number;
  };
  readonly serviceCharge: number;
  readonly tax: number;
  readonly taxIncluded: boolean;
  /** What total rounding added, or took away as a negative amount. */
  readonly rounding: number;
  readonly total: number;
}

/** Adds up a Bill's Lines, as `computeBill` does. */
export const billMoneyOf = (lines: readonly BillLineView[]): BillMoney => {
  let tableTime = 0;
  let orders = 0;
  let onTableTime = 0;
  let onOrders = 0;
  let serviceCharge = 0;
  let tax = 0;
  let taxIncluded = false;
  let rounding = 0;

  for (const line of lines) {
    switch (line.kind) {
      case "table-time":
      case "package":
      case "minimum-charge": {
        tableTime += line.amount;
        break;
      }

      case "order": {
        orders += line.amount;
        break;
      }

      case "discount": {
        onTableTime += line.onTableTime;
        onOrders += line.onOrders;
        break;
      }

      case "service-charge": {
        serviceCharge += line.amount;
        break;
      }

      case "tax": {
        tax += line.amount;
        taxIncluded = line.included;
        break;
      }

      case "total-rounding": {
        rounding += line.amount;
        break;
      }

      default: {
        line satisfies never;
      }
    }
  }

  const sales = {
    tableTime: tableTime - onTableTime,
    foodAndDrinks: orders - onOrders,
  };

  return {
    tableTime,
    orders,
    discount: onTableTime + onOrders,
    sales,
    serviceCharge,
    tax,
    taxIncluded,
    rounding,
    total:
      sales.tableTime +
      sales.foodAndDrinks +
      serviceCharge +
      (taxIncluded ? 0 : tax) +
      rounding,
  };
};

/** The `can()` action for recording Payments on a Bill that may be paid. */
export const recordPayment = (
  billPaid: boolean
): ActionOf<"RecordPayment"> => ({ _tag: "RecordPayment", billPaid });

/** The `can()` action for leaving part of a Bill as a Balance owed. */
export const recordBalanceOwed = (
  billPaid: boolean
): ActionOf<"RecordBalanceOwed"> => ({ _tag: "RecordBalanceOwed", billPaid });

/** The `can()` action for writing off part of a Bill. */
export const recordWriteOff = (
  billPaid: boolean
): ActionOf<"RecordWriteOff"> => ({ _tag: "RecordWriteOff", billPaid });

/** The `can()` action for what happens to the part a Bill's Payments miss. */
export const shortfallAction = (shortfall: Shortfall, billPaid: boolean) =>
  shortfall.kind === "balance-owed"
    ? recordBalanceOwed(billPaid)
    : recordWriteOff(billPaid);

/**
 * What a Membership may do at checkout: take Payments, keep a Balance owed
 * and make a Write-off. The web app uses it only to choose what to show.
 * The VenueObject checks again, with the Bill.
 */
export const checkoutAllowed = (membership: Membership) => {
  const actor = actorOfMembership(membership);
  const venue = { demo: false };

  return {
    payments: can(actor, recordPayment(false), venue).allowed,
    balancesOwed: can(actor, recordBalanceOwed(false), venue).allowed,
    writeOffs: can(actor, recordWriteOff(false), venue).allowed,
  };
};
