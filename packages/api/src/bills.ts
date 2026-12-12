import {
  BillDiscount,
  BillId,
  BillLineView,
  BusinessDay,
  Correction,
  CorrectionId,
  CorrectionReason,
  DiscountInput,
  LineOverrideInput,
  LineRef,
  MenuItemName,
  OrderId,
  OrderOverrideInput,
  OrderPrice,
  OverrideReason,
  PayBillInput,
  PaymentAmount,
  PaymentId,
  PaymentMethodName,
  PaymentProblem,
  ReceiptToken,
  Rupiah,
  SessionId,
  Timestamp,
  UserId,
  VenueId,
  WriteOffReason,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { BalanceOwedHistory } from "./balances-owed.ts";
import { SessionNotFound } from "./board.ts";
import { CounterSaleNotFound } from "./counter-sales.ts";
import { OrderAlreadyVoided, OrderNotFound } from "./orders.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * The Venue has no unpaid Bill with this id: it is unknown, or a Counter
 * sale that was cancelled.
 */
export class BillNotFound extends Schema.TaggedError<BillNotFound>()(
  "BillNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/**
 * The Bill already has this discount, or has none to take off, so nothing
 * changed. Someone else may have changed it first.
 */
export class DiscountUnchanged extends Schema.TaggedError<DiscountUnchanged>()(
  "DiscountUnchanged",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Bill has no such Line: a Package on an Open session, a Minimum charge
 * that doesn't apply, an unknown Segment, or any table time on a Counter
 * sale.
 */
export class LineNotFound extends Schema.TaggedError<LineNotFound>()(
  "LineNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/**
 * The Session still plays, so its table time is an estimate, not a price.
 * Its Lines can change once it stops.
 */
export class LineNotPriced extends Schema.TaggedError<LineNotPriced>()(
  "LineNotPriced",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Line or the Order already has this amount or price, so nothing
 * changed. Someone else may have changed it first.
 */
export class OverrideUnchanged extends Schema.TaggedError<OverrideUnchanged>()(
  "OverrideUnchanged",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Bill is already paid, so it can't be paid again: another tablet may
 * have closed it first. Only a Correction changes it now.
 */
export class BillAlreadyPaid extends Schema.TaggedError<BillAlreadyPaid>()(
  "BillAlreadyPaid",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Session still plays, so its table time isn't priced yet. Stop it,
 * then take payment.
 */
export class SessionStillPlaying extends Schema.TaggedError<SessionStillPlaying>()(
  "SessionStillPlaying",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Bill's total isn't the one the Member saw: an Order, a discount, an
 * Override or a Venue setting changed it meanwhile. Read the Bill again.
 */
export class BillTotalChanged extends Schema.TaggedError<BillTotalChanged>()(
  "BillTotalChanged",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Payments can't close the Bill, as `problem` says, in plain words in
 * `message`.
 */
export class PaymentRefused extends Schema.TaggedError<PaymentRefused>()(
  "PaymentRefused",
  { problem: PaymentProblem, message: Schema.String },
  { httpApiStatus: HttpStatus.fromLiteral("UnprocessableEntity") }
) {}

/**
 * One Correction of a paid Bill: a refund, an extra Payment, a change of
 * Payment method or a price fix, why, the Business day it counts toward in
 * reports, and who made it when, by the server clock.
 */
export const CorrectionView = Schema.Struct({
  correctionId: CorrectionId,
  correction: Correction,
  reason: CorrectionReason,
  businessDay: BusinessDay,
  correctedAt: Timestamp,
  correctedBy: UserId,
  /** Their name, or email without one. Empty for a deleted account. */
  correctedByName: Schema.OptionFromNullOr(Schema.String),
});

export type CorrectionView = typeof CorrectionView.Type;

/**
 * How a Bill was paid: who closed it, when by the server clock, and the
 * Business day it counts toward. Each Payment has the name its Payment
 * method had then. `change` went back to the customer and `tip` stayed as
 * a Tip. Paid short, the rest is a `balanceOwed` under the customer's name
 * or a `writeOff` with its reason. A Balance owed carries its history:
 * each collection since, any Write-off of the rest, and what is left. Each
 * Correction adds to the Bill. The Lines and Payments of the Bill never
 * change.
 */
export const PaidView = Schema.Struct({
  paidAt: Timestamp,
  paidBy: UserId,
  /** Their name, or email without one. Empty for a deleted account. */
  paidByName: Schema.OptionFromNullOr(Schema.String),
  businessDay: BusinessDay,
  payments: Schema.Array(
    Schema.Struct({
      paymentId: PaymentId,
      method: PaymentMethodName,
      amount: PaymentAmount,
    })
  ),
  change: Rupiah,
  tip: Rupiah,
  balanceOwed: Schema.OptionFromNullOr(BalanceOwedHistory),
  writeOff: Schema.OptionFromNullOr(
    Schema.Struct({ amount: Rupiah, reason: WriteOffReason })
  ),
  /**
   * Each Correction since it closed, oldest first. They add to the Bill:
   * its Lines and Payments above never change.
   */
  corrections: Schema.Array(CorrectionView),
  /** The total it was paid at, with every price fix. */
  correctedTotal: Rupiah,
  /**
   * What the Bill took in: its Payments less the change, each collection
   * of its Balance owed and each extra Payment, less each refund. A refund
   * can't be more.
   */
  takenIn: Rupiah,
  /**
   * Each Payment the Bill took, at checkout, toward its Balance owed or as
   * an extra Payment, with its Payment method in force after every change
   * of Payment method. A change of Payment method names one of these.
   */
  paymentsInForce: Schema.Array(
    Schema.Struct({
      paymentId: PaymentId,
      method: PaymentMethodName,
      amount: PaymentAmount,
    })
  ),
  /**
   * What the Receipt's link ends in, `/receipts/<token>`, for anyone the
   * customer shares it with. None for a Bill paid before Receipts (#103).
   */
  receiptToken: Schema.OptionFromNullOr(ReceiptToken),
});

export type PaidView = typeof PaidView.Type;

/** Who made an Override, when by the server clock, and why. */
const overrideMade = {
  overriddenAt: Timestamp,
  actorId: UserId,
  /** Their name, or email without one. Empty for a deleted account. */
  actorName: Schema.OptionFromNullOr(Schema.String),
  reason: OverrideReason,
};

/**
 * An Override of a Line: `recorded` is what pricing worked out then,
 * `previous` the amount in force before, and `amount` the new one.
 * `droppedAt` is when an Override of the Session's times priced table time
 * again, which dropped it. Empty while it is in force, or was replaced by
 * a newer one.
 */
export const LineOverrideView = Schema.Struct({
  kind: Schema.Literal("line"),
  line: LineRef,
  recorded: Rupiah,
  previous: Rupiah,
  amount: Rupiah,
  droppedAt: Schema.OptionFromNullOr(Timestamp),
  ...overrideMade,
});

/**
 * An Override of an Order: `recorded` is the price and quantity it copied
 * when it was added, `previous` the ones in force before, and `unitPrice`
 * and `quantity` the new ones.
 */
export const OrderOverrideView = Schema.Struct({
  kind: Schema.Literal("order"),
  orderId: OrderId,
  name: MenuItemName,
  recorded: OrderPrice,
  previous: OrderPrice,
  unitPrice: Rupiah,
  quantity: Schema.Int,
  ...overrideMade,
});

/** One Override on a Bill, of a Line or of an Order. */
export const BillOverride = Schema.Union([LineOverrideView, OrderOverrideView]);

export type BillOverride = typeof BillOverride.Type;

/**
 * A Bill as Qulo shows it. Before it is paid, every Line is priced by
 * `showBill` from what the Venue keeps and the Venue settings in force at
 * `pricedAt`, by the server clock. Once it is paid, `paid` says how, and
 * the Lines are the ones kept when it closed, so nothing reprices them:
 * `pricedAt` is when it was paid. `sessionId` is the Session the Bill is
 * for, and empty for a Counter sale.
 *
 * While the Session runs, `estimate` is true: its table time counts up to
 * `pricedAt`, as the Board's estimate does. Once it stops, its table time is
 * the one priced at the stop, or at an Override of its times. `tableTime`
 * is table time with the Package and the Minimum charge, and `orders` is
 * food and drinks, both before discount. The total adds every Line but tax
 * that prices already include. `discount` is the discount as a Member gave
 * it, with why, and its Line is what it takes off (P9).
 *
 * Each Line shows the amount in force. A Line or an Order that an Override
 * changed carries what was recorded, and `overrides` is every Override
 * made on the Bill, oldest first, for any Member who may see it.
 *
 * `paymentMethods` are the ones the Venue accepts now, in its order, for
 * the Member who takes payment.
 */
export const BillView = Schema.Struct({
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  estimate: Schema.Boolean,
  pricedAt: Timestamp,
  discount: Schema.OptionFromNullOr(BillDiscount),
  lines: Schema.Array(BillLineView),
  tableTime: Rupiah,
  orders: Rupiah,
  total: Rupiah,
  overrides: Schema.Array(BillOverride),
  paymentMethods: Schema.Array(PaymentMethodName),
  paid: Schema.OptionFromNullOr(PaidView),
});

export type BillView = typeof BillView.Type;

/**
 * Bills: a Session's, Playing, Time's up or awaiting payment, and an open
 * Counter sale's. Any Member reads them, as they read the Board. Giving,
 * changing or taking off a discount needs `apply-discounts`, an Override of
 * an Order `override-orders`, and an Override of a Line `override-lines`,
 * until the Bill is paid. Paying it needs `record-payments`, and keeping a
 * Balance owed or making a Write-off `record-balances-owed` or
 * `record-write-offs`.
 */
export class BillsApiGroup extends HttpApiGroup.make("bills")
  .add(
    // The Bill of a Session: an estimate while it runs.
    HttpApiEndpoint.get("sessionBill", "/:venueId/sessions/:sessionId/bill", {
      params: { venueId: VenueId, sessionId: SessionId },
      success: BillView,
      error: [VenueNotFound, NotAllowed, SessionNotFound],
    })
  )
  .add(
    // The Bill of an open Counter sale.
    HttpApiEndpoint.get(
      "counterSaleBill",
      "/:venueId/counter-sales/:billId/bill",
      {
        params: { venueId: VenueId, billId: BillId },
        success: BillView,
        error: [VenueNotFound, NotAllowed, CounterSaleNotFound],
      }
    )
  )
  .add(
    // Gives, changes or takes off the discount on an unpaid Bill, a
    // Session's or a Counter sale's, with a reason. Answers the Bill.
    HttpApiEndpoint.post("applyDiscount", "/:venueId/bills/:billId/discount", {
      params: { venueId: VenueId, billId: BillId },
      payload: DiscountInput,
      success: BillView,
      error: [VenueNotFound, NotAllowed, BillNotFound, DiscountUnchanged],
    })
  )
  .add(
    // Changes an Order's price or quantity on an unpaid Bill, with a
    // reason. Answers the Bill.
    HttpApiEndpoint.post(
      "overrideOrder",
      "/:venueId/orders/:orderId/override",
      {
        params: { venueId: VenueId, orderId: OrderId },
        payload: OrderOverrideInput,
        success: BillView,
        error: [
          VenueNotFound,
          NotAllowed,
          OrderNotFound,
          OrderAlreadyVoided,
          OverrideUnchanged,
        ],
      }
    )
  )
  .add(
    // Changes a Line's amount on a stopped Session's unpaid Bill, such as
    // 0 to skip the Minimum charge, with a reason. Answers the Bill.
    HttpApiEndpoint.post("overrideLine", "/:venueId/bills/:billId/lines", {
      params: { venueId: VenueId, billId: BillId },
      payload: LineOverrideInput,
      success: BillView,
      error: [
        VenueNotFound,
        NotAllowed,
        BillNotFound,
        LineNotFound,
        LineNotPriced,
        OverrideUnchanged,
      ],
    })
  )
  .add(
    // Records the Payments for an unpaid Bill, a stopped Session's or a
    // Counter sale's, and closes it. Answers the paid Bill.
    HttpApiEndpoint.post("payBill", "/:venueId/bills/:billId/pay", {
      params: { venueId: VenueId, billId: BillId },
      payload: PayBillInput,
      success: BillView,
      error: [
        VenueNotFound,
        NotAllowed,
        BillNotFound,
        BillAlreadyPaid,
        SessionStillPlaying,
        BillTotalChanged,
        PaymentRefused,
      ],
    })
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
