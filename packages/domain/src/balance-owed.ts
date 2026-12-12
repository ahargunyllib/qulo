import { Option, Result, Schema } from "effect";

import {
  acceptedName,
  PaymentAmount,
  WriteOffReasonInput,
} from "./checkout.ts";
import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { Rupiah } from "./pricing/money.ts";
import { PaymentMethodName } from "./venue-settings.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/**
 * The limits of the Balances owed page. It lists at most 100 open Balances
 * owed, newest first, so one read stays small on the Free plan. A hall with
 * more has a bigger problem than a long list.
 */
export const balanceOwedLimits = { listed: 100 } as const;

/**
 * What a Member sends to record a Payment for a Balance owed: the Payment
 * method, the amount, and `left`, what the Balance owed showed them as still
 * to pay. A Balance owed that changed meanwhile, such as from a collection
 * on another tablet, is refused instead of collected twice.
 */
export const CollectBalanceOwedInput = Schema.Struct({
  left: Rupiah,
  method: PaymentMethodName,
  amount: PaymentAmount,
});

export type CollectBalanceOwedInput = typeof CollectBalanceOwedInput.Type;

/**
 * What a Member sends to write off what is left of a Balance owed: `left`,
 * the amount they saw, and why.
 */
export const WriteOffBalanceOwedInput = Schema.Struct({
  left: Rupiah,
  reason: WriteOffReasonInput,
});

export type WriteOffBalanceOwedInput = typeof WriteOffBalanceOwedInput.Type;

/**
 * Why a Payment can't go toward a Balance owed. A settled Balance owed, or
 * one that changed since the Member saw it, is refused before this.
 *
 * - `method-not-accepted`: the Venue doesn't accept the Payment method now.
 * - `more-than-owed`: the amount is more than what is left. Qulo records
 *   what goes toward the Balance owed, and the Member gives back the rest.
 */
export const CollectionProblem = Schema.Literals([
  "method-not-accepted",
  "more-than-owed",
]);

export type CollectionProblem = typeof CollectionProblem.Type;

/** Each refusal in plain words, for the Member collecting. */
export const collectionProblemText = (problem: CollectionProblem): string => {
  switch (problem) {
    case "method-not-accepted": {
      return "Your Venue no longer accepts this Payment method. Pick another.";
    }

    case "more-than-owed": {
      return "That’s more than the customer still owes. Enter what goes toward the Balance owed, and give back the rest.";
    }

    default: {
      return problem satisfies never;
    }
  }
};

/** A Payment toward a Balance owed, and what is left after it. */
export interface Collection {
  /** The Venue's own name for the Payment method. */
  readonly method: PaymentMethodName;
  readonly amount: PaymentAmount;
  /** What the customer still owes after this Payment. 0 settles it. */
  readonly left: number;
}

/**
 * Checks a Payment toward a Balance owed with `left` still to pay, and
 * works out what is left after it. The Payment copies the Venue's name for
 * its method, so renaming or removing the method later never changes it.
 * Part of what is left leaves the rest owed, and all of it settles it.
 */
export const collect = (input: {
  readonly left: number;
  readonly method: PaymentMethodName;
  readonly amount: PaymentAmount;
  /** The Payment methods the Venue accepts now. */
  readonly accepted: readonly PaymentMethodName[];
}): Result.Result<Collection, CollectionProblem> => {
  const method = acceptedName(input.accepted, input.method);

  if (Option.isNone(method)) {
    return Result.fail("method-not-accepted");
  }

  if (input.amount > input.left) {
    return Result.fail("more-than-owed");
  }

  return Result.succeed({
    method: method.value,
    amount: input.amount,
    left: input.left - input.amount,
  });
};

/**
 * What a customer still owes: the Balance owed when the Bill closed, less
 * every collection and any Write-off of the rest.
 */
export const leftOf = (owed: {
  readonly amount: number;
  readonly collected: readonly { readonly amount: number }[];
  readonly writtenOff: Option.Option<{ readonly amount: number }>;
}) =>
  owed.amount -
  owed.collected.reduce((sum, collection) => sum + collection.amount, 0) -
  Option.match(owed.writtenOff, {
    onNone: () => 0,
    onSome: (writeOff) => writeOff.amount,
  });

/** The `can()` action for recording a Payment for a Balance owed. */
export const collectBalanceOwedAction: ActionOf<"CollectBalanceOwed"> = {
  _tag: "CollectBalanceOwed",
};

/** The `can()` action for writing off what is left of a Balance owed. */
export const writeOffBalanceOwedAction: ActionOf<"WriteOffBalanceOwed"> = {
  _tag: "WriteOffBalanceOwed",
};

/**
 * What a Membership may do with a Balance owed: collect it, and write off
 * what is left. The web app uses it only to choose what to show. The
 * VenueObject checks again.
 */
export const balanceOwedAllowed = (membership: Membership) => {
  const actor = actorOfMembership(membership);
  const venue = { demo: false };

  return {
    collect: can(actor, collectBalanceOwedAction, venue).allowed,
    writeOff: can(actor, writeOffBalanceOwedAction, venue).allowed,
  };
};
