import { BillView } from "@qulo/api";
import type { BillFor, BillId as BillIdType, TableName } from "@qulo/domain";
import {
  BillId,
  billLineViews,
  can,
  pricedOrder,
  SessionId,
  showBill,
  UserId,
  VenueId,
  viewBoard,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";

import { actorOf } from "./actors.ts";
import {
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

/**
 * The Bill can't be shown.
 *
 * - `session-not-found`: the Venue has no Session with this id.
 * - `counter-sale-not-found`: the Venue has no open Counter sale with this
 *   id. It may be cancelled.
 */
export class BillRejected extends Schema.TaggedError<BillRejected>()(
  "BillRejected",
  {
    problem: Schema.Literals(["session-not-found", "counter-sale-not-found"]),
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

  const priced = showBill({
    settings: yield* loadPricingSettings(),
    billFor: bill.billFor,
    orders: orders.map(pricedOrder),
    until: now,
  });

  return BillView.make({
    billId: bill.id,
    sessionId: bill.sessionId,
    estimate:
      bill.billFor.kind === "session" && Option.isNone(bill.billFor.pricedWith),
    pricedAt: now,
    lines: billLineViews(priced, bill.tableNames),
    tableTime: priced.tableTime,
    orders: priced.orders,
    total: priced.total,
  });
});

/**
 * The Bill of a Session. While it runs, its table time is an estimate up to
 * now, priced with the Venue's settings now. Once it stops, its table time
 * is priced with the settings stored at the stop, or at an Override of its
 * times, and each Segment's own Rate rules version, so it is the one priced
 * then. Its Orders, service charge, tax and total rounding follow the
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

    const segments = yield* loadSegmentsOf(session.value.id);
    const stored = yield* loadTableTimePricing(session.value.id);

    const view = yield* billViewOf({
      id: bill.value.id,
      sessionId: Option.some(session.value.id),
      billFor: {
        kind: "session",
        session: session.value.kind,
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
  },
  Effect.scoped
);

/**
 * The Bill of an open Counter sale: its Orders, then service charge, tax
 * and total rounding with the Venue's settings now. A cancelled one is gone.
 * Any Member who may see the Board may see it.
 */
export const readCounterSaleBill = Effect.fn("VenueObject.readCounterSaleBill")(
  function* (request: ReadCounterSaleBill) {
    yield* allowedToSee(request, { bill_id: request.billId });

    const sale = yield* loadCounterSale(request.billId);

    if (Option.isNone(sale) || sale.value.cancelled) {
      return yield* new BillRejected({ problem: "counter-sale-not-found" });
    }

    return yield* billViewOf({
      id: sale.value.id,
      sessionId: Option.none(),
      billFor: { kind: "counter-sale" },
      tableNames: [],
    });
  },
  Effect.scoped
);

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
