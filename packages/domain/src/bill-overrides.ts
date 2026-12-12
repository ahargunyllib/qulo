import { Option, Result, Schema } from "effect";

import { MenuItemPrice, menuLimits } from "./menu.ts";
import { OrderQuantity, sameOrderPrice } from "./order.ts";
import type { OrderPrice } from "./order.ts";
import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import type {
  Bill,
  LineAmounts,
  MinimumChargeLine,
  PackageLine,
  TableTimeLine,
} from "./pricing/bill.ts";
import { Rupiah } from "./pricing/money.ts";
import { OverrideReasonInput } from "./session-times.ts";
import { SegmentId } from "./session.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/**
 * A Line of a Session's Bill that an Override can name, by what it prices
 * rather than by its place on the Bill: the table time of one Segment, the
 * Package, or the Minimum charge. Each one stays the same Line however the
 * Bill is priced again, so checkout (#84) can freeze the Lines in force.
 * An Order is named by its own id: see `OrderOverrideInput`.
 */
export const LineRef = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("table-time"), segmentId: SegmentId }),
  Schema.Struct({ kind: Schema.Literal("package") }),
  Schema.Struct({ kind: Schema.Literal("minimum-charge") }),
]);

export type LineRef = typeof LineRef.Type;

/** Whether two refs name the same Line. */
export const sameLine = (a: LineRef, b: LineRef) =>
  a.kind === "table-time"
    ? b.kind === "table-time" && a.segmentId === b.segmentId
    : a.kind === b.kind;

/**
 * The most a Line Override may put on a Line, as for a Menu item's price:
 * more is a typing mistake.
 */
export const lineOverrideMaxAmount = menuLimits.price;

/** A Line's amount as an Override puts it, in whole rupiah. */
export const LineAmount = Rupiah.check(
  Schema.isLessThanOrEqualTo(lineOverrideMaxAmount)
);

/**
 * What a Member sends to change a Line's amount on an unpaid Bill, and
 * why. 0 on the Minimum charge skips it.
 */
export const LineOverrideInput = Schema.Struct({
  line: LineRef,
  amount: LineAmount,
  reason: OverrideReasonInput,
});

export type LineOverrideInput = typeof LineOverrideInput.Type;

/** What a Member sends to change an Order's price or quantity, and why. */
export const OrderOverrideInput = Schema.Struct({
  unitPrice: MenuItemPrice,
  quantity: OrderQuantity,
  reason: OverrideReasonInput,
});

export type OrderOverrideInput = typeof OrderOverrideInput.Type;

/** A Line Override as the Venue keeps it, oldest first. */
export interface KeptLineOverride {
  readonly line: LineRef;
  readonly amount: number;
  /**
   * Whether an Override of the Session's times priced table time again
   * after it, which drops it.
   */
  readonly dropped: boolean;
}

/**
 * The amounts Line Overrides put in force: the newest Override of each
 * Line that no Override of the times dropped. `segmentIds` are the
 * Session's Segments in time order, which is how pricing names the table
 * time Lines.
 */
export const lineAmountsOf = (
  overrides: readonly KeptLineOverride[],
  segmentIds: readonly SegmentId[]
): LineAmounts => {
  const tableTime = new Map<number, number>();
  let packageAmount = Option.none<number>();
  let minimumCharge = Option.none<number>();

  for (const override of overrides) {
    if (override.dropped) {
      continue;
    }

    const { line } = override;

    switch (line.kind) {
      case "table-time": {
        const index = segmentIds.indexOf(line.segmentId);

        if (index !== -1) {
          tableTime.set(index, override.amount);
        }

        break;
      }

      case "package": {
        packageAmount = Option.some(override.amount);
        break;
      }

      case "minimum-charge": {
        minimumCharge = Option.some(override.amount);
        break;
      }

      default: {
        line satisfies never;
      }
    }
  }

  return { tableTime, package: packageAmount, minimumCharge };
};

/** A Line an Override can change. */
export type OverridableLine = TableTimeLine | PackageLine | MinimumChargeLine;

/**
 * The Line of a priced Bill that `ref` names, if the Bill has it: a
 * Package Line only on a Package session, and a Minimum charge Line only
 * when it applies.
 */
export const lineOf = (
  bill: Pick<Bill, "lines">,
  ref: LineRef,
  segmentIds: readonly SegmentId[]
): Option.Option<OverridableLine> =>
  Option.fromUndefinedOr(
    bill.lines.find((line): line is OverridableLine => {
      switch (ref.kind) {
        case "table-time": {
          return (
            line.kind === "table-time" &&
            segmentIds[line.segment] === ref.segmentId
          );
        }

        case "package":
        case "minimum-charge": {
          return line.kind === ref.kind;
        }

        default: {
          return ref satisfies never;
        }
      }
    })
  );

/**
 * Why an Override can't be made. Paid Bills are `can()`'s to refuse.
 *
 * - `line-not-found`: the Bill has no such Line, such as a Package on an
 *   Open session, a Minimum charge that doesn't apply, or any table time
 *   on a Counter sale.
 * - `not-priced`: the Session still plays, so its table time is an
 *   estimate, not a price. Stop it first.
 * - `order-voided`: the Order is voided, so the Bill doesn't charge it.
 * - `unchanged`: the Line or the Order already has this amount or price.
 */
export const OverrideProblem = Schema.Literals([
  "line-not-found",
  "not-priced",
  "order-voided",
  "unchanged",
]);

export type OverrideProblem = typeof OverrideProblem.Type;

/** Each refusal in plain words, for the person who made the Override. */
export const overrideProblemText = (problem: OverrideProblem): string => {
  switch (problem) {
    case "line-not-found": {
      return "This Bill has no such Line any more. Reload the Bill and try again.";
    }

    case "not-priced": {
      return "This Session is still playing, so its table time is an estimate. Stop it first.";
    }

    case "order-voided": {
      return "This Order is voided, so the Bill doesn’t charge it.";
    }

    case "unchanged": {
      return "Nothing changed: it already has this amount. Someone may have changed it first.";
    }

    default: {
      return problem satisfies never;
    }
  }
};

/** A Line Override that may be made: the amount recorded, and the one in force. */
export interface LineOverrideOutcome {
  /** What pricing works out for the Line, without any Override. */
  readonly recorded: number;
  /** The amount in force before this Override. */
  readonly previous: number;
}

/**
 * Checks an Override of a Line's amount on a Session's Bill, priced with
 * the Line Overrides already in force. `priced` is whether the Session has
 * stopped, so its table time is a price and not an estimate.
 */
export const overrideLine = (input: {
  readonly bill: Pick<Bill, "lines">;
  readonly segmentIds: readonly SegmentId[];
  readonly priced: boolean;
  readonly line: LineRef;
  readonly amount: number;
}): Result.Result<LineOverrideOutcome, OverrideProblem> => {
  if (!input.priced) {
    return Result.fail("not-priced");
  }

  const found = lineOf(input.bill, input.line, input.segmentIds);

  if (Option.isNone(found)) {
    return Result.fail("line-not-found");
  }

  const previous = found.value.amount;

  if (previous === input.amount) {
    return Result.fail("unchanged");
  }

  return Result.succeed({
    recorded: Option.getOrElse(found.value.recordedAmount, () => previous),
    previous,
  });
};

/** An Order Override that may be made: the price copied, and the one in force. */
export interface OrderOverrideOutcome {
  readonly recorded: OrderPrice;
  readonly previous: OrderPrice;
}

/**
 * Checks an Override of an Order's price or quantity. `order` has its
 * price in force and, when an Override changed it, the one it copied.
 */
export const overrideOrder = (input: {
  readonly order: OrderPrice & {
    readonly recorded: Option.Option<OrderPrice>;
    readonly voided: boolean;
  };
  readonly next: OrderPrice;
}): Result.Result<OrderOverrideOutcome, OverrideProblem> => {
  const { order } = input;

  if (order.voided) {
    return Result.fail("order-voided");
  }

  const previous = { unitPrice: order.unitPrice, quantity: order.quantity };

  if (sameOrderPrice(previous, input.next)) {
    return Result.fail("unchanged");
  }

  return Result.succeed({
    recorded: Option.getOrElse(order.recorded, () => previous),
    previous,
  });
};

/** The `can()` action for an Override of an Order on a Bill that may be paid. */
export const overrideOrderAction = (
  billPaid: boolean
): ActionOf<"OverrideOrder"> => ({ _tag: "OverrideOrder", billPaid });

/** The `can()` action for an Override of a Line on a Bill that may be paid. */
export const overrideLineAction = (
  billPaid: boolean
): ActionOf<"OverrideLine"> => ({ _tag: "OverrideLine", billPaid });

/**
 * Whether a Membership may change Orders' prices and quantities. The web
 * app uses it only to choose what to show. The VenueObject checks again,
 * with the Bill.
 */
export const canOverrideOrders = (membership: Membership) =>
  can(actorOfMembership(membership), overrideOrderAction(false), {
    demo: false,
  }).allowed;

/** Whether a Membership may change Lines' amounts, as `canOverrideOrders` does. */
export const canOverrideLines = (membership: Membership) =>
  can(actorOfMembership(membership), overrideLineAction(false), {
    demo: false,
  }).allowed;
