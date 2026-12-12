import type { BillOverride } from "@qulo/api";
import { BillView } from "@qulo/api";
import type {
  BillDiscount,
  BillFor,
  BillId as BillIdType,
  OverrideProblem,
  SegmentId,
  TableName,
} from "@qulo/domain";
import {
  applyDiscount as applyDiscountAction,
  BalanceOwedId,
  BillId,
  billLineViews,
  billMoneyOf,
  BillPaid,
  businessDayOf,
  can,
  correctedMoneyOf,
  CorrelationId,
  Discount,
  DiscountApplied,
  DiscountReason,
  DiscountRemoved,
  LineAmount,
  lineAmountsOf,
  LineOverridden,
  LineRef,
  MenuItemPrice,
  OrderId,
  OrderOverridden,
  OrderQuantity,
  overrideLine as checkLineOverride,
  overrideLineAction,
  overrideOrder as checkOrderOverride,
  overrideOrderAction,
  OverrideReason,
  PaymentId,
  PaymentInput,
  paymentsInForce,
  pricedOrder,
  pricingSettingKeys,
  ReceiptToken,
  receiptLinesOf,
  receiptTokenBytes,
  receiptVenueOf,
  recordPayment,
  Rupiah,
  sameDiscount,
  SessionId,
  settle,
  Shortfall,
  shortfallAction,
  showBill,
  UserId,
  VenueId,
  VenueName,
  viewBoard,
} from "@qulo/domain";
import { DateTime, Effect, Option, Result, Schema, Struct } from "effect";
import { SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { SqlClient, SqlSchema } from "effect/sql";

import { actorOf } from "./actors.ts";
import { loadBalanceOwedOfBill } from "./balance-owed-rows.ts";
import { loadBillDiscount, setBillDiscount } from "./bill-rows.ts";
import {
  appendEvents,
  CommandRefused,
  iso,
  loadSettings,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import { loadCorrectionsOf } from "./correction-rows.ts";
import { loadCounterSale } from "./counter-sale-rows.ts";
import { loadBillOfSession, loadOrder, loadOrdersOf } from "./order-rows.ts";
import {
  insertLineOverride,
  insertOrderOverride,
  loadLineOverridesOf,
  loadOrderOverridesOf,
} from "./override-rows.ts";
import { closeBill, loadPaidBill } from "./payment-rows.ts";
import {
  loadSegmentsOf,
  loadSession,
  loadTableName,
  loadTableTimePricing,
  loadVersionsOf,
  pricedSegments,
} from "./session-rows.ts";
import type { StoredSession } from "./session-rows.ts";
import { envelopeOf } from "./table-commands.ts";

/**
 * The Bill can't be shown, or its discount changed, or an Override made.
 *
 * - `session-not-found`: the Venue has no Session with this id.
 * - `counter-sale-not-found`: the Venue has no open Counter sale with this
 *   id. It may be cancelled.
 * - `bill-not-found`: the Venue has no Bill with this id, or it is a
 *   cancelled Counter sale.
 * - `discount-unchanged`: the Bill already has this discount, or has none
 *   to take off.
 * - `order-not-found`: the Venue has no Order with this id on a Bill that
 *   isn't cancelled.
 * - The `OverrideProblem`s of `packages/domain`: `line-not-found`,
 *   `not-priced`, `order-voided` and `unchanged`.
 * - `already-paid`: the Bill is paid, so it can't be paid again.
 * - `session-running`: the Session still plays, so its Bill can't be paid.
 * - `total-changed`: the Bill's total isn't the one the Member saw.
 * - The `PaymentProblem`s of `packages/domain`: `method-not-accepted`,
 *   `short`, `not-short` and `tip-too-large`.
 */
export class BillRejected extends Schema.TaggedError<BillRejected>()(
  "BillRejected",
  {
    problem: Schema.Literals([
      "session-not-found",
      "counter-sale-not-found",
      "bill-not-found",
      "discount-unchanged",
      "order-not-found",
      "line-not-found",
      "not-priced",
      "order-voided",
      "unchanged",
      "already-paid",
      "session-running",
      "total-changed",
      "method-not-accepted",
      "short",
      "not-short",
      "tip-too-large",
    ]),
  }
) {}

/**
 * Read the Bill of a Session, Playing, Time's up or awaiting payment, for
 * any Member who may see the Board.
 */
export class ReadSessionBill extends Schema.Class<ReadSessionBill>(
  "ReadSessionBill"
)({
  venueId: VenueId,
  actorId: UserId,
  sessionId: SessionId,
}) {}

/** Read the Bill of an open Counter sale, for any Member who may see the Board. */
export class ReadCounterSaleBill extends Schema.Class<ReadCounterSaleBill>(
  "ReadCounterSaleBill"
)({
  venueId: VenueId,
  actorId: UserId,
  billId: BillId,
}) {}

/**
 * Apply Discount: give, change or take off the discount on an unpaid Bill,
 * a Session's or a Counter sale's, with a reason. `discount` is none to
 * take it off.
 */
export class ApplyDiscount extends Schema.Class<ApplyDiscount>("ApplyDiscount")(
  {
    venueId: VenueId,
    actorId: UserId,
    correlationId: CorrelationId,
    billId: BillId,
    discount: Schema.OptionFromNullOr(Discount),
    reason: DiscountReason,
  }
) {}

/**
 * Override Order: change an Order's price or quantity on an unpaid Bill,
 * with a reason.
 */
export class OverrideOrder extends Schema.Class<OverrideOrder>("OverrideOrder")(
  {
    venueId: VenueId,
    actorId: UserId,
    correlationId: CorrelationId,
    orderId: OrderId,
    unitPrice: MenuItemPrice,
    quantity: OrderQuantity,
    reason: OverrideReason,
  }
) {}

/**
 * Override Line: change the amount of a Line of a stopped Session's unpaid
 * Bill, such as 0 to skip the Minimum charge, with a reason.
 */
export class OverrideLine extends Schema.Class<OverrideLine>("OverrideLine")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  billId: BillId,
  line: LineRef,
  amount: LineAmount,
  reason: OverrideReason,
}) {}

/**
 * Pay Bill: record the Payments for an unpaid Bill, a stopped Session's or
 * a Counter sale's, and close it. `total` is the total the Member saw.
 * When the Payments come to more, `tip` is the part left as a Tip and the
 * rest is change. When they come to less, `shortfall` keeps the rest as a
 * Balance owed or gives it up as a Write-off.
 */
export class PayBill extends Schema.Class<PayBill>("PayBill")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  billId: BillId,
  total: Rupiah,
  payments: Schema.Array(PaymentInput),
  tip: Rupiah,
  shortfall: Schema.OptionFromNullOr(Shortfall),
}) {}

/** Names the call in the logs, resolves the actor and checks `can()`. */
const allowedToSee = Effect.fn("VenueObject.billAllowed")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  annotations: Readonly<Record<string, string>>
) {
  yield* Effect.annotateLogsScoped({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, viewBoard, yield* loadVenueFacts()));
});

/** What a Bill is priced from, and what names its Lines. */
interface BillParts {
  readonly id: BillIdType;
  readonly sessionId: Option.Option<SessionId>;
  readonly billFor: BillFor;
  /** The Table of each Segment, in time order. */
  readonly tableNames: readonly TableName[];
  /** Each Segment, in time order. */
  readonly segmentIds: readonly SegmentId[];
}

/**
 * Prices a Bill with `showBill`, from what the Venue keeps and its pricing
 * settings now, at the server's `now`: each Order at its price in force,
 * the discount, and the Line Overrides in force.
 */
const priceBill = Effect.fn("VenueObject.priceBill")(function* (
  bill: BillParts
) {
  const now = yield* DateTime.now;
  const settings = yield* loadSettings();
  const orders = yield* loadOrdersOf(bill.id);
  const lineOverrides = yield* loadLineOverridesOf(bill.id);

  const discount: Option.Option<BillDiscount> = Option.flatMap(
    yield* loadBillDiscount(bill.id),
    (stored) => stored.discount
  );

  const priced = showBill({
    settings: Struct.pick(settings, pricingSettingKeys),
    billFor: bill.billFor,
    orders: orders.map(pricedOrder),
    discount: Option.map(discount, (given) => given.discount),
    until: now,
    lineAmounts: lineAmountsOf(
      lineOverrides.map((override) => ({
        line: override.line,
        amount: override.amount,
        dropped: Option.isSome(override.droppedAt),
      })),
      bill.segmentIds
    ),
  });

  return { now, settings, orders, discount, lineOverrides, priced };
});

/**
 * Every Override made on a Bill, of its Lines and of its Orders, oldest
 * first, by their Events' ids. The actor's name is left empty: only the
 * Worker can read it, from D1.
 */
const overridesOf = Effect.fn("VenueObject.overridesOf")(function* (
  billId: BillIdType,
  lineOverrides: Effect.Success<ReturnType<typeof loadLineOverridesOf>>
) {
  const orderOverrides = yield* loadOrderOverridesOf(billId);

  const lines = lineOverrides.map((override) => ({
    eventId: override.eventId,
    view: {
      kind: "line" as const,
      line: override.line,
      recorded: override.recorded,
      previous: override.previous,
      amount: override.amount,
      droppedAt: override.droppedAt,
      overriddenAt: override.overriddenAt,
      actorId: override.overriddenBy,
      actorName: Option.none(),
      reason: override.reason,
    } satisfies BillOverride,
  }));

  const orders = orderOverrides.map((override) => ({
    eventId: override.eventId,
    view: {
      kind: "order" as const,
      orderId: override.orderId,
      name: override.name,
      recorded: override.recorded,
      previous: override.previous,
      unitPrice: override.unitPrice,
      quantity: override.quantity,
      overriddenAt: override.overriddenAt,
      actorId: override.overriddenBy,
      actorName: Option.none(),
      reason: override.reason,
    } satisfies BillOverride,
  }));

  return [...lines, ...orders]
    .toSorted((a, b) => a.eventId.localeCompare(b.eventId))
    .map((entry): BillOverride => entry.view);
});

/** The Bill as the API shows it, priced now. */
const billViewOf = Effect.fn("VenueObject.billViewOf")(function* (
  bill: BillParts
) {
  const { now, settings, orders, discount, lineOverrides, priced } =
    yield* priceBill(bill);

  return BillView.make({
    billId: bill.id,
    sessionId: bill.sessionId,
    estimate:
      bill.billFor.kind === "session" && Option.isNone(bill.billFor.pricedWith),
    pricedAt: now,
    discount,
    lines: billLineViews(priced, {
      tableNames: bill.tableNames,
      segmentIds: bill.segmentIds,
      orders,
    }),
    tableTime: priced.tableTime,
    orders: priced.orders,
    total: priced.total,
    overrides: yield* overridesOf(bill.id, lineOverrides),
    paymentMethods: settings.paymentMethods,
    paid: Option.none(),
  });
});

/**
 * Where a paid Bill stands: the Lines and Payments kept when it closed, its
 * Balance owed with its history, each Correction since, oldest first, the
 * total and what it took in after them, and each Payment it took with its
 * Payment method in force.
 */
export const paidBillState = Effect.fn("VenueObject.paidBillState")(function* (
  billId: BillIdType
) {
  // Only a paid Bill is read this way, so a missing one is a bug.
  const stored = Option.getOrThrow(yield* loadPaidBill(billId));
  const money = billMoneyOf(stored.lines);
  const balanceOwed = yield* loadBalanceOwedOfBill(billId);
  const corrections = yield* loadCorrectionsOf(billId);
  const made = corrections.map((view) => view.correction);

  const collected = Option.match(balanceOwed, {
    onNone: () => [],
    onSome: (owed) => owed.collections,
  });

  const corrected = correctedMoneyOf({
    total: money.total,
    payments: stored.payments,
    change: stored.change,
    collected,
    corrections: made,
  });

  const payments = paymentsInForce(
    [
      ...stored.payments.map((payment) => ({
        paymentId: payment.id,
        method: payment.method,
        amount: payment.amount,
      })),
      ...collected.map((collection) => ({
        paymentId: collection.paymentId,
        method: collection.method,
        amount: collection.amount,
      })),
    ],
    made
  );

  return { stored, money, balanceOwed, corrections, corrected, payments };
});

/**
 * A paid Bill as the API shows it: the Lines kept when it closed, so
 * nothing reprices them, how it was paid, and each Correction since. The
 * discount and the Overrides stay as they were made.
 */
export const paidBillView = Effect.fn("VenueObject.paidBillView")(function* (
  billId: BillIdType,
  sessionId: Option.Option<SessionId>
) {
  const { stored, money, balanceOwed, corrections, corrected, payments } =
    yield* paidBillState(billId);

  const discount: Option.Option<BillDiscount> = Option.flatMap(
    yield* loadBillDiscount(billId),
    (bill) => bill.discount
  );

  return BillView.make({
    billId,
    sessionId,
    estimate: false,
    pricedAt: stored.paidAt,
    discount,
    lines: stored.lines,
    tableTime: money.tableTime,
    orders: money.orders,
    total: money.total,
    overrides: yield* overridesOf(billId, yield* loadLineOverridesOf(billId)),
    paymentMethods: (yield* loadSettings()).paymentMethods,
    paid: Option.some({
      paidAt: stored.paidAt,
      paidBy: stored.paidBy,
      paidByName: Option.none(),
      businessDay: stored.businessDay,
      payments: stored.payments.map((payment) => ({
        paymentId: payment.id,
        method: payment.method,
        amount: payment.amount,
      })),
      change: stored.change,
      tip: stored.tip,
      balanceOwed,
      writeOff: stored.writeOff,
      corrections,
      correctedTotal: corrected.total,
      takenIn: corrected.takenIn,
      paymentsInForce: payments,
      receiptToken: stored.receiptToken,
    }),
  });
});

/**
 * What a Session's Bill is priced from: its Segments with their effective
 * times, and the pricing stored at its stop, if it stopped.
 */
const sessionPartsOf = Effect.fn("VenueObject.sessionPartsOf")(function* (
  session: StoredSession,
  billId: BillIdType
) {
  const segments = yield* loadSegmentsOf(session.id);
  const stored = yield* loadTableTimePricing(session.id);

  const parts: BillParts = {
    id: billId,
    sessionId: Option.some(session.id),
    billFor: {
      kind: "session",
      session: session.kind,
      segments: pricedSegments(segments, yield* loadVersionsOf(segments)),
      pricedWith: Option.map(stored, (price) => price.pricingSettings),
    },
    // A table time Line prices one Segment, by its place in time order:
    // Segments follow each other, so that is their position.
    tableNames: yield* Effect.forEach(segments, (segment) =>
      loadTableName(segment.tableId)
    ),
    segmentIds: segments.map((segment) => segment.id),
  };

  return { parts, stored };
});

/** What a Counter sale's Bill is priced from: only its Orders. */
const counterSaleParts = (billId: BillIdType): BillParts => ({
  id: billId,
  sessionId: Option.none(),
  billFor: { kind: "counter-sale" },
  tableNames: [],
  segmentIds: [],
});

/**
 * The Bill of a Session, from its Segments and the pricing stored at its
 * stop. While it runs, its table time is an estimate up to now, priced with
 * the Venue's settings now. Once it stops, its table time is priced with
 * the settings stored at the stop, or at an Override of its times, and each
 * Segment's own Rate rules version, so it is the one priced then.
 */
const sessionBillView = Effect.fn("VenueObject.sessionBillView")(function* (
  session: StoredSession,
  billId: BillIdType
) {
  const { parts, stored } = yield* sessionPartsOf(session, billId);
  const view = yield* billViewOf(parts);

  // A Line Override puts its own amount in place of the one priced.
  const asPriced = view.lines.every(
    (line) => !("recordedAmount" in line) || Option.isNone(line.recordedAmount)
  );

  // The stored settings and Rate rules versions reproduce the price of the
  // stop. A difference means the pricing engine changed since.
  if (
    asPriced &&
    Option.exists(stored, (price) => price.tableTime !== view.tableTime)
  ) {
    yield* Effect.logWarning("Bill table time differs from the stop's");
  }

  return view;
});

/**
 * The Bill of a Counter sale: its Orders, then discount, service charge,
 * tax and total rounding with the Venue's settings now.
 */
const counterSaleBillView = (billId: BillIdType) =>
  billViewOf(counterSaleParts(billId));

/** The Bill of a Session's or a Counter sale's, as the API shows it. */
const billViewOfBill = Effect.fn("VenueObject.billViewOfBill")(function* (
  billId: BillIdType,
  sessionId: Option.Option<SessionId>
) {
  if (Option.isNone(sessionId)) {
    return yield* counterSaleBillView(billId);
  }

  const session = yield* loadSession(sessionId.value);

  // A Session's Bill always has its Session: the foreign key keeps it.
  return yield* sessionBillView(Option.getOrThrow(session), billId);
});

/**
 * The Bill of a Session, Playing, Time's up, awaiting payment or paid. Its
 * Orders, discount, service charge, tax and total rounding follow the
 * Venue's settings now, until it is paid. A paid Bill shows the Lines kept
 * when it closed. Any Member who may see the Board may see it.
 */
export const readSessionBill = Effect.fn("VenueObject.readSessionBill")(
  function* (request: ReadSessionBill) {
    yield* allowedToSee(request, { session_id: request.sessionId });

    const session = yield* loadSession(request.sessionId);
    const bill = yield* loadBillOfSession(request.sessionId);

    if (Option.isNone(session) || Option.isNone(bill)) {
      return yield* new BillRejected({ problem: "session-not-found" });
    }

    return yield* bill.value.paid
      ? paidBillView(bill.value.id, Option.some(session.value.id))
      : sessionBillView(session.value, bill.value.id);
  },
  Effect.scoped
);

/**
 * The Bill of a Counter sale, open or paid. A cancelled one is gone. Any
 * Member who may see the Board may see it.
 */
export const readCounterSaleBill = Effect.fn("VenueObject.readCounterSaleBill")(
  function* (request: ReadCounterSaleBill) {
    yield* allowedToSee(request, { bill_id: request.billId });

    const sale = yield* loadCounterSale(request.billId);

    if (Option.isNone(sale) || sale.value.cancelled) {
      return yield* new BillRejected({ problem: "counter-sale-not-found" });
    }

    return yield* sale.value.paid
      ? paidBillView(sale.value.id, Option.none())
      : counterSaleBillView(sale.value.id);
  },
  Effect.scoped
);

/**
 * Apply Discount. In one transaction: the Bill must exist, and not be a
 * cancelled Counter sale, and must not be paid, checked by `can()` with the
 * Permission. A discount the Bill already has, or taking off one it doesn't
 * have, changes nothing and is refused. Stores the discount as given, with
 * why, who and when, or clears it, and writes `DiscountApplied.v1` or
 * `DiscountRemoved.v1` with the discount before. Answers the Bill priced
 * with it: an amount stops at the subtotal (P9), and the service charge and
 * tax follow the discount (P11).
 */
export const applyDiscount = Effect.fn("VenueObject.applyDiscount")(function* (
  command: ApplyDiscount
) {
  const sql = yield* SqlClient.SqlClient;

  yield* Effect.annotateLogsScoped({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "ApplyDiscount",
    bill_id: command.billId,
  });

  const actor = yield* actorOf(command.actorId);
  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const bill = yield* loadBillDiscount(command.billId);

      if (Option.isNone(bill) || bill.value.cancelled) {
        return yield* new BillRejected({ problem: "bill-not-found" });
      }

      const { id, sessionId, paid } = bill.value;

      yield* refuseUnless(
        can(actor, applyDiscountAction(paid), yield* loadVenueFacts())
      );

      const previous = Option.map(
        bill.value.discount,
        (given) => given.discount
      );

      if (sameDiscount(previous, command.discount)) {
        return yield* new BillRejected({ problem: "discount-unchanged" });
      }

      yield* setBillDiscount(
        id,
        Option.map(command.discount, (discount) => ({
          discount,
          reason: command.reason,
          givenAt: now,
          givenBy: command.actorId,
        }))
      );

      yield* appendEvents([
        Option.isSome(command.discount)
          ? DiscountApplied.make({
              ...envelope,
              payload: {
                billId: id,
                sessionId,
                discount: command.discount.value,
                previous,
                reason: command.reason,
              },
            })
          : DiscountRemoved.make({
              ...envelope,
              payload: {
                billId: id,
                sessionId,
                // Not the same as none, so there was one.
                previous: Option.getOrThrow(previous),
                reason: command.reason,
              },
            }),
      ]);

      yield* Effect.annotateLogsScoped({ event_id: envelope.id });
      yield* Effect.logInfo(
        Option.isSome(command.discount)
          ? "Discount applied"
          : "Discount removed"
      );

      return yield* billViewOfBill(id, sessionId);
    })
  );
}, Effect.scoped);

/** An Override the domain refused, as the VenueObject answers it. */
const overrideRejected = (problem: OverrideProblem) =>
  new BillRejected({ problem });

/**
 * Override Order. In one transaction: the Order must exist, on a Bill that
 * isn't a cancelled Counter sale, and the Bill must not be paid, checked by
 * `can()` with the Permission. A voided Order, or the price and quantity it
 * already has, is refused. Keeps the Override in `order_overrides`, and the
 * Order keeps the price and quantity it copied. Writes `OrderOverridden.v1`
 * with the recorded, previous and new price and quantity, which changes
 * the Board's food and drinks. Answers the Bill, which charges the new ones.
 */
export const overrideOrder = Effect.fn("VenueObject.overrideOrder")(function* (
  command: OverrideOrder
) {
  const sql = yield* SqlClient.SqlClient;

  yield* Effect.annotateLogsScoped({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "OverrideOrder",
    order_id: command.orderId,
  });

  const actor = yield* actorOf(command.actorId);
  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const order = yield* loadOrder(command.orderId);

      const bill = yield* Option.match(order, {
        onNone: () => Effect.succeedNone,
        onSome: (found) => loadBillDiscount(found.billId),
      });

      if (Option.isNone(order) || Option.isNone(bill) || bill.value.cancelled) {
        return yield* new BillRejected({ problem: "order-not-found" });
      }

      const { id, sessionId, paid } = bill.value;

      yield* refuseUnless(
        can(actor, overrideOrderAction(paid), yield* loadVenueFacts())
      );

      const next = { unitPrice: command.unitPrice, quantity: command.quantity };

      const outcome = checkOrderOverride({
        order: { ...order.value, voided: Option.isSome(order.value.voided) },
        next,
      });

      if (Result.isFailure(outcome)) {
        return yield* overrideRejected(outcome.failure);
      }

      yield* insertOrderOverride({
        eventId: envelope.id,
        orderId: order.value.orderId,
        billId: id,
        previous: outcome.success.previous,
        next,
        reason: command.reason,
        overriddenBy: command.actorId,
        overriddenAt: iso(now),
      });

      yield* appendEvents([
        OrderOverridden.make({
          ...envelope,
          payload: {
            orderId: order.value.orderId,
            billId: id,
            sessionId,
            menuItemId: order.value.menuItemId,
            name: order.value.name,
            recorded: outcome.success.recorded,
            previous: outcome.success.previous,
            unitPrice: next.unitPrice,
            quantity: next.quantity,
            reason: command.reason,
          },
        }),
      ]);

      yield* Effect.annotateLogsScoped({ event_id: envelope.id });
      yield* Effect.logInfo("Order overridden");

      return yield* billViewOfBill(id, sessionId);
    })
  );
}, Effect.scoped);

/**
 * Override Line. In one transaction: the Bill must exist, and not be a
 * cancelled Counter sale, and must not be paid, checked by `can()` with the
 * Permission. Only a stopped Session's Bill has Lines to change: a Counter
 * sale has no table time, and a running Session's is an estimate. The Line
 * must be on the Bill, priced with the Overrides in force, and the amount
 * must change. Keeps the Override in `line_overrides`, with what pricing
 * worked out for the Line, and writes `LineOverridden.v1`. Answers the
 * Bill, with the Minimum charge, discount, service charge, tax and total
 * rounding worked out from the amounts in force.
 */
export const overrideLine = Effect.fn("VenueObject.overrideLine")(function* (
  command: OverrideLine
) {
  const sql = yield* SqlClient.SqlClient;

  yield* Effect.annotateLogsScoped({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "OverrideLine",
    bill_id: command.billId,
    line: command.line.kind,
  });

  const actor = yield* actorOf(command.actorId);
  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const bill = yield* loadBillDiscount(command.billId);

      if (Option.isNone(bill) || bill.value.cancelled) {
        return yield* new BillRejected({ problem: "bill-not-found" });
      }

      const { id, sessionId, paid } = bill.value;

      yield* refuseUnless(
        can(actor, overrideLineAction(paid), yield* loadVenueFacts())
      );

      // A Counter sale has no table time, Package or Minimum charge.
      if (Option.isNone(sessionId)) {
        return yield* new BillRejected({ problem: "line-not-found" });
      }

      const session = Option.getOrThrow(yield* loadSession(sessionId.value));
      const { parts } = yield* sessionPartsOf(session, id);
      const { priced } = yield* priceBill(parts);

      const outcome = checkLineOverride({
        bill: priced,
        segmentIds: parts.segmentIds,
        priced: Option.isSome(session.stoppedAt),
        line: command.line,
        amount: command.amount,
      });

      if (Result.isFailure(outcome)) {
        return yield* overrideRejected(outcome.failure);
      }

      yield* insertLineOverride({
        eventId: envelope.id,
        billId: id,
        sessionId: session.id,
        line: command.line,
        recorded: outcome.success.recorded,
        previous: outcome.success.previous,
        amount: command.amount,
        reason: command.reason,
        overriddenBy: command.actorId,
        overriddenAt: iso(now),
      });

      yield* appendEvents([
        LineOverridden.make({
          ...envelope,
          payload: {
            billId: id,
            sessionId: session.id,
            line: command.line,
            recorded: outcome.success.recorded,
            previous: outcome.success.previous,
            amount: command.amount,
            reason: command.reason,
          },
        }),
      ]);

      yield* Effect.annotateLogsScoped({ event_id: envelope.id });
      yield* Effect.logInfo("Line overridden");

      return yield* sessionBillView(session, id);
    })
  );
}, Effect.scoped);

/**
 * Pay Bill. In one transaction, so a half-paid Bill never sits on record:
 * the Bill must exist, and not be a cancelled Counter sale, and must not be
 * paid yet. Commands run one at a time, so of two tablets paying the same
 * Bill, the second is refused. `can()` checks `record-payments`. A
 * Session's Bill is paid only once the Session stops, when its table time
 * is priced. The Bill is priced now, as it is shown, and its total must be
 * the one the Member saw. `settle` checks the Payments against it, with
 * the Payment methods the Venue accepts now, and a Balance owed or a
 * Write-off needs its own Permission.
 *
 * Keeps the Lines as they were paid, records each Payment with its method's
 * name, the change and the Tip, any Balance owed or Write-off, the
 * Business day by the Venue's time zone and cutoff now, and a new
 * Receipt's token, and sets `paid_at`, which locks the Bill. Writes
 * `BillPaid.v2`, which takes the Bill off the Board's "Awaiting payment"
 * and carries the Receipt: its token, the Venue's Receipt details now and
 * the paid Lines. Answers the paid Bill, with the Receipt's token.
 */
export const payBill = Effect.fn("VenueObject.payBill")(function* (
  command: PayBill
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  yield* Effect.annotateLogsScoped({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "PayBill",
    bill_id: command.billId,
  });

  const actor = yield* actorOf(command.actorId);
  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  const paymentIds = yield* Effect.forEach(command.payments, () =>
    Effect.map(random.uuidV7(), (id) => PaymentId.make(id))
  );

  const shortfallId = yield* random.uuidV7();

  const receiptToken = ReceiptToken.make(
    Base64Url.encode(yield* random.randomBytes(receiptTokenBytes))
  );

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const bill = yield* loadBillDiscount(command.billId);

      if (Option.isNone(bill) || bill.value.cancelled) {
        return yield* new BillRejected({ problem: "bill-not-found" });
      }

      const { id, sessionId, paid } = bill.value;

      if (paid) {
        return yield* new BillRejected({ problem: "already-paid" });
      }

      const facts = yield* loadVenueFacts();

      yield* refuseUnless(can(actor, recordPayment(paid), facts));

      const session = yield* Option.match(sessionId, {
        onNone: () => Effect.succeedNone,
        onSome: loadSession,
      });

      if (Option.exists(session, (found) => Option.isNone(found.stoppedAt))) {
        return yield* new BillRejected({ problem: "session-running" });
      }

      const parts = Option.isSome(session)
        ? (yield* sessionPartsOf(session.value, id)).parts
        : counterSaleParts(id);

      const { settings, orders, priced } = yield* priceBill(parts);

      if (priced.total !== command.total) {
        return yield* new BillRejected({ problem: "total-changed" });
      }

      const settled = settle({
        total: priced.total,
        payments: command.payments,
        tip: command.tip,
        shortfall: command.shortfall,
        accepted: settings.paymentMethods,
      });

      if (Result.isFailure(settled)) {
        return yield* new BillRejected({ problem: settled.failure });
      }

      if (Option.isSome(command.shortfall)) {
        yield* refuseUnless(
          can(actor, shortfallAction(command.shortfall.value, paid), facts)
        );
      }

      const { payments, change, tip, shortfall } = settled.success;

      const lines = billLineViews(priced, {
        tableNames: parts.tableNames,
        segmentIds: parts.segmentIds,
        orders,
      });

      const money = billMoneyOf(lines);

      const businessDay = businessDayOf(now, {
        timeZone: settings.timeZone,
        cutoff: settings.businessDayCutoff,
      });

      const recorded = payments.map((payment, index) => ({
        // One id was made for each Payment sent, and settle keeps them all.
        id: Option.getOrThrow(Option.fromUndefinedOr(paymentIds[index])),
        ...payment,
      }));

      yield* closeBill({
        billId: id,
        lines,
        payments: recorded,
        change,
        tip,
        shortfall: Option.map(shortfall, (rest) => ({
          ...rest,
          id: shortfallId,
        })),
        businessDay,
        paidAt: iso(now),
        paidBy: command.actorId,
        receiptToken,
      });

      const venue = yield* SqlSchema.findOne({
        Request: Schema.Void,
        Result: Schema.Struct({ name: VenueName }),
        execute: () => sql`SELECT name FROM venue`,
      })(undefined);

      yield* appendEvents([
        BillPaid.make({
          ...envelope,
          payload: {
            billId: id,
            sessionId,
            businessDay,
            sales: money.sales,
            discount: money.discount,
            serviceCharge: money.serviceCharge,
            tax: money.tax,
            taxIncluded: money.taxIncluded,
            rounding: money.rounding,
            total: money.total,
            orders: orders
              .filter((order) => Option.isNone(order.voided))
              .map((order) => ({
                orderId: order.orderId,
                menuItemId: order.menuItemId,
                name: order.name,
                unitPrice: order.unitPrice,
                quantity: order.quantity,
              })),
            payments: recorded.map((payment) => ({
              paymentId: payment.id,
              method: payment.method,
              amount: payment.amount,
            })),
            change,
            tip,
            balanceOwed: Option.flatMap(shortfall, (rest) =>
              rest.kind === "balance-owed"
                ? Option.some({
                    balanceOwedId: BalanceOwedId.make(shortfallId),
                    customerName: rest.customerName,
                    note: rest.note,
                    amount: rest.amount,
                  })
                : Option.none()
            ),
            writeOff: Option.flatMap(shortfall, (rest) =>
              rest.kind === "write-off"
                ? Option.some({ amount: rest.amount, reason: rest.reason })
                : Option.none()
            ),
            receipt: {
              token: receiptToken,
              venue: receiptVenueOf(venue.name, settings),
              timeZone: settings.timeZone,
              lines: receiptLinesOf(lines),
            },
          },
        }),
      ]);

      yield* Effect.annotateLogsScoped({
        event_id: envelope.id,
        business_day: businessDay,
        total: money.total,
      });
      yield* Effect.logInfo("Bill paid");

      return yield* paidBillView(id, sessionId);
    })
  );
}, Effect.scoped);

/** Any refusal a Bill call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | BillRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof BillRejected;

/**
 * What a Bill call answers across the VenueObject's RPC boundary: the Bill,
 * or why it was refused. `to` runs inside the VenueObject, where any other
 * failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    BillRejected,
  ]);

  const encode = Schema.encodeEffect(schema);
  const decode = Schema.decodeEffect(schema);

  return {
    to: <E, R>(effect: Effect.Effect<A, Refusal | E, R>) =>
      requireVenue().pipe(
        Effect.andThen(effect),
        Effect.map((done) => ({ _tag: "Done" as const, value: done })),
        Effect.catchIf(
          (failure): failure is Refusal => isRefusal(failure),
          Effect.succeed
        ),
        Effect.flatMap(encode),
        Effect.orDie
      ),
    from: (encoded: typeof schema.Encoded) =>
      decode(encoded).pipe(
        Effect.orDie,
        Effect.flatMap((decoded) =>
          decoded._tag === "Done"
            ? Effect.succeed(decoded.value)
            : Effect.fail(decoded)
        )
      ),
  };
};

export const BillViewOutcome = outcomeOf(BillView);
