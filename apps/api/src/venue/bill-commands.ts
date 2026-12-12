import { BillView } from "@qulo/api";
import type {
  BillDiscount,
  BillFor,
  BillId as BillIdType,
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
  pricedOrder,
  sameDiscount,
  SessionId,
  showBill,
  UserId,
  VenueId,
  viewBoard,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";

import { actorOf } from "./actors.ts";
import { loadBillDiscount, setBillDiscount } from "./bill-rows.ts";
import {
  appendEvents,
  CommandRefused,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import { loadCounterSale } from "./counter-sale-rows.ts";
import { loadBillOfSession, loadOrdersOf } from "./order-rows.ts";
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
 * The Bill can't be shown, or its discount changed.
 *
 * - `session-not-found`: the Venue has no Session with this id.
 * - `counter-sale-not-found`: the Venue has no open Counter sale with this
 *   id. It may be cancelled.
 * - `bill-not-found`: the Venue has no Bill with this id, or it is a
 *   cancelled Counter sale.
 * - `discount-unchanged`: the Bill already has this discount, or has none
 *   to take off.
 */
export class BillRejected extends Schema.TaggedError<BillRejected>()(
  "BillRejected",
  {
    problem: Schema.Literals([
      "session-not-found",
      "counter-sale-not-found",
      "bill-not-found",
      "discount-unchanged",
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

/**
 * Prices a Bill with `showBill`, from what the Venue keeps and its pricing
 * settings now, at the server's `now`. `tableNames` names the Table of
 * each Segment, in time order.
 */
const billViewOf = Effect.fn("VenueObject.billViewOf")(function* (bill: {
  readonly id: BillIdType;
  readonly sessionId: Option.Option<SessionId>;
  readonly billFor: BillFor;
  readonly tableNames: readonly TableName[];
}) {
  const now = yield* DateTime.now;
  const orders = yield* loadOrdersOf(bill.id);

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
  });

  return BillView.make({
    billId: bill.id,
    sessionId: bill.sessionId,
    estimate:
      bill.billFor.kind === "session" && Option.isNone(bill.billFor.pricedWith),
    pricedAt: now,
    discount,
    lines: billLineViews(priced, bill.tableNames),
    tableTime: priced.tableTime,
    orders: priced.orders,
    total: priced.total,
  });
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
  const segments = yield* loadSegmentsOf(session.id);
  const stored = yield* loadTableTimePricing(session.id);

  const view = yield* billViewOf({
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
  });

  // The stored settings and Rate rules versions reproduce the price of the
  // stop. A difference means the pricing engine changed since.
  if (Option.exists(stored, (price) => price.tableTime !== view.tableTime)) {
    yield* Effect.logWarning("Bill table time differs from the stop's");
  }

  return view;
});

/**
 * The Bill of a Counter sale: its Orders, then discount, service charge,
 * tax and total rounding with the Venue's settings now.
 */
const counterSaleBillView = (billId: BillIdType) =>
  billViewOf({
    id: billId,
    sessionId: Option.none(),
    billFor: { kind: "counter-sale" },
    tableNames: [],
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

      if (Option.isNone(sessionId)) {
        return yield* counterSaleBillView(id);
      }

      const session = yield* loadSession(sessionId.value);

      // A Session's Bill always has its Session: the foreign key keeps it.
      return yield* sessionBillView(Option.getOrThrow(session), id);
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
