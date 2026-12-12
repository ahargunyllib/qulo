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
  BillId,
  billLineViews,
  can,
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
  pricedOrder,
  sameDiscount,
  SessionId,
  showBill,
  UserId,
  VenueId,
  viewBoard,
} from "@qulo/domain";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { actorOf } from "./actors.ts";
import { loadBillDiscount, setBillDiscount } from "./bill-rows.ts";
import {
  appendEvents,
  CommandRefused,
  iso,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import { loadCounterSale } from "./counter-sale-rows.ts";
import { loadBillOfSession, loadOrder, loadOrdersOf } from "./order-rows.ts";
import {
  insertLineOverride,
  insertOrderOverride,
  loadLineOverridesOf,
  loadOrderOverridesOf,
} from "./override-rows.ts";
import { loadPricingSettings } from "./session-commands.ts";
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
  const orders = yield* loadOrdersOf(bill.id);
  const lineOverrides = yield* loadLineOverridesOf(bill.id);

  const discount: Option.Option<BillDiscount> = Option.flatMap(
    yield* loadBillDiscount(bill.id),
    (stored) => stored.discount
  );

  const priced = showBill({
    settings: yield* loadPricingSettings(),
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

  return { now, orders, discount, lineOverrides, priced };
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
  const { now, orders, discount, lineOverrides, priced } =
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
 * The Bill of a Session, Playing, Time's up or awaiting payment. Its
 * Orders, discount, service charge, tax and total rounding follow the
 * Venue's settings now, until it is paid. Any Member who may see the Board
 * may see it.
 */
export const readSessionBill = Effect.fn("VenueObject.readSessionBill")(
  function* (request: ReadSessionBill) {
    yield* allowedToSee(request, { session_id: request.sessionId });

    const session = yield* loadSession(request.sessionId);
    const bill = yield* loadBillOfSession(request.sessionId);

    if (Option.isNone(session) || Option.isNone(bill)) {
      return yield* new BillRejected({ problem: "session-not-found" });
    }

    return yield* sessionBillView(session.value, bill.value.id);
  },
  Effect.scoped
);

/**
 * The Bill of an open Counter sale. A cancelled one is gone. Any Member who
 * may see the Board may see it.
 */
export const readCounterSaleBill = Effect.fn("VenueObject.readCounterSaleBill")(
  function* (request: ReadCounterSaleBill) {
    yield* allowedToSee(request, { bill_id: request.billId });

    const sale = yield* loadCounterSale(request.billId);

    if (Option.isNone(sale) || sale.value.cancelled) {
      return yield* new BillRejected({ problem: "counter-sale-not-found" });
    }

    return yield* counterSaleBillView(sale.value.id);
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
