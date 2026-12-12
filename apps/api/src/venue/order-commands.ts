import { BillOrders } from "@qulo/api";
import type { Actor } from "@qulo/domain";
import {
  addOrder as addOrderAction,
  BillId,
  can,
  CorrelationId,
  MenuItemId,
  OrderAdded,
  OrderId,
  OrderNote,
  OrderQuantity,
  ordersTotal,
  OrderVoided,
  pricedOrder,
  SessionId,
  UserId,
  VenueId,
  viewBoard,
  voidOrder as voidOrderAction,
  VoidReason,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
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
import { loadMenuItems } from "./menu-rows.ts";
import {
  insertOrder,
  loadBill,
  loadBillOfSession,
  loadOrder,
  loadOrdersOf,
  voidOrderRow,
} from "./order-rows.ts";
import { envelopeOf } from "./table-commands.ts";

/**
 * The Order can't be read, added or voided.
 *
 * - `session-not-found`: the Venue has no Session with this id.
 * - `counter-sale-not-found`: the Venue has no open Counter sale with this
 *   id. It may be cancelled.
 * - `menu-item-not-found`: no active Menu item has this id. It may be
 *   archived.
 * - `menu-item-sold-out`: the Menu item is sold out.
 * - `order-not-found`: the Venue has no Order with this id.
 * - `order-voided`: the Order is already voided.
 */
export class OrderRejected extends Schema.TaggedError<OrderRejected>()(
  "OrderRejected",
  {
    problem: Schema.Literals([
      "session-not-found",
      "counter-sale-not-found",
      "menu-item-not-found",
      "menu-item-sold-out",
      "order-not-found",
      "order-voided",
    ]),
  }
) {}

/** Read the Orders on a Session's Bill, for any Member who may see the Board. */
export class ReadSessionOrders extends Schema.Class<ReadSessionOrders>(
  "ReadSessionOrders"
)({
  venueId: VenueId,
  actorId: UserId,
  sessionId: SessionId,
}) {}

/**
 * Add Order to a Session's Bill: one available Menu item, a quantity and an
 * optional note. The Session may be Playing, Time's up or awaiting payment.
 */
export class AddOrder extends Schema.Class<AddOrder>("AddOrder")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  sessionId: SessionId,
  menuItemId: MenuItemId,
  quantity: OrderQuantity,
  note: Schema.OptionFromNullOr(OrderNote),
}) {}

/** Read the Orders on an open Counter sale, for any Member who may see the Board. */
export class ReadCounterSaleOrders extends Schema.Class<ReadCounterSaleOrders>(
  "ReadCounterSaleOrders"
)({
  venueId: VenueId,
  actorId: UserId,
  billId: BillId,
}) {}

/**
 * Add Order to an open Counter sale: one available Menu item, a quantity and
 * an optional note, as for a Session.
 */
export class AddCounterSaleOrder extends Schema.Class<AddCounterSaleOrder>(
  "AddCounterSaleOrder"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  billId: BillId,
  menuItemId: MenuItemId,
  quantity: OrderQuantity,
  note: Schema.OptionFromNullOr(OrderNote),
}) {}

/**
 * Void Order: by its id, with a reason, while its Bill is unpaid. It stays
 * on record and isn't billed.
 */
export class VoidOrder extends Schema.Class<VoidOrder>("VoidOrder")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  orderId: OrderId,
  reason: VoidReason,
}) {}

/** Names the call in the logs and resolves the actor. */
const actorFor = Effect.fn("VenueObject.orderActor")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  annotations: Readonly<Record<string, string>>
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  return yield* actorOf(request.actorId);
});

/** A Session's Bill. Every Session has one from its start. */
const billOfSession = Effect.fn("VenueObject.billOfSession")(function* (
  sessionId: SessionId
) {
  const bill = yield* loadBillOfSession(sessionId);

  if (Option.isNone(bill)) {
    return yield* new OrderRejected({ problem: "session-not-found" });
  }

  return bill.value;
});

/**
 * An open Counter sale's Bill. A cancelled one is gone: it takes no more
 * Orders, and the Board no longer lists it.
 */
const billOfCounterSale = Effect.fn("VenueObject.billOfCounterSale")(function* (
  billId: BillId
) {
  const sale = yield* loadCounterSale(billId);

  if (Option.isNone(sale) || sale.value.cancelled) {
    return yield* new OrderRejected({ problem: "counter-sale-not-found" });
  }

  return {
    id: sale.value.id,
    sessionId: Option.none<SessionId>(),
    paid: sale.value.paid,
  };
});

/** The Bill an Order goes on: a Session's, or an open Counter sale. */
type BillTarget =
  | { readonly _tag: "Session"; readonly sessionId: SessionId }
  | { readonly _tag: "CounterSale"; readonly billId: BillId };

/** A Bill's Orders and what the ones that aren't voided cost. */
const billOrdersOf = Effect.fn("VenueObject.billOrdersOf")(function* (bill: {
  readonly id: BillId;
  readonly sessionId: Option.Option<SessionId>;
}) {
  const orders = yield* loadOrdersOf(bill.id);

  return BillOrders.make({
    billId: bill.id,
    sessionId: bill.sessionId,
    orders,
    total: ordersTotal(orders.map(pricedOrder)),
  });
});

/** The Orders on a Session's Bill. Any Member who may see the Board may. */
export const readSessionOrders = Effect.fn("VenueObject.readSessionOrders")(
  function* (request: ReadSessionOrders) {
    const actor = yield* actorFor(request, { session_id: request.sessionId });

    yield* refuseUnless(can(actor, viewBoard, yield* loadVenueFacts()));

    return yield* billOrdersOf(yield* billOfSession(request.sessionId));
  },
  Effect.scoped
);

/** The Orders on an open Counter sale. Any Member who may see the Board may. */
export const readCounterSaleOrders = Effect.fn(
  "VenueObject.readCounterSaleOrders"
)(function* (request: ReadCounterSaleOrders) {
  const actor = yield* actorFor(request, { bill_id: request.billId });

  yield* refuseUnless(can(actor, viewBoard, yield* loadVenueFacts()));

  return yield* billOrdersOf(yield* billOfCounterSale(request.billId));
}, Effect.scoped);

/**
 * Adds an Order to the Bill of `target`, found inside the transaction: the
 * Bill must not be paid, checked by `can()` with the Permission, and
 * the Menu item must be active and available. Copies the Menu item's name
 * and price into the Order, so a later edit or archive never changes it,
 * and writes `OrderAdded.v1`, which changes the Board's food and drinks
 * total.
 */
const addOrderTo = Effect.fn("VenueObject.addOrderTo")(function* (
  command: {
    readonly venueId: VenueId;
    readonly actorId: UserId;
    readonly correlationId: CorrelationId;
    readonly menuItemId: MenuItemId;
    readonly quantity: OrderQuantity;
    readonly note: Option.Option<OrderNote>;
  },
  actor: Actor,
  target: BillTarget
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);
  const orderId = OrderId.make(yield* random.uuidV7());

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const bill =
        target._tag === "Session"
          ? yield* billOfSession(target.sessionId)
          : yield* billOfCounterSale(target.billId);

      yield* refuseUnless(
        can(actor, addOrderAction(bill.paid), yield* loadVenueFacts())
      );

      const item = (yield* loadMenuItems()).find(
        (candidate) => candidate.id === command.menuItemId
      );

      if (item === undefined) {
        return yield* new OrderRejected({ problem: "menu-item-not-found" });
      }

      if (!item.available) {
        return yield* new OrderRejected({ problem: "menu-item-sold-out" });
      }

      const order = {
        orderId,
        billId: bill.id,
        menuItemId: item.id,
        name: item.name,
        unitPrice: item.price,
        quantity: command.quantity,
        note: command.note,
      };

      yield* insertOrder(order, { at: iso(now), by: command.actorId });
      yield* appendEvents([
        OrderAdded.make({
          ...envelope,
          payload: {
            orderId,
            billId: bill.id,
            sessionId: bill.sessionId,
            menuItemId: item.id,
            name: item.name,
            unitPrice: item.price,
            quantity: command.quantity,
            note: command.note,
          },
        }),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        order_id: orderId,
      });
      yield* Effect.logInfo("Order added");

      return yield* billOrdersOf(bill);
    })
  );
});

/**
 * Add Order. In one transaction: the Session's Bill must not be paid,
 * checked by `can()` with the Permission, and the Menu item must be active
 * and available. Copies the Menu item's name and price into the Order, so a
 * later edit or archive never changes it, and writes `OrderAdded.v1`, which
 * changes the Board's food and drinks total.
 */
export const addOrder = Effect.fn("VenueObject.addOrder")(function* (
  command: AddOrder
) {
  const actor = yield* actorFor(command, {
    correlation_id: command.correlationId,
    command: "AddOrder",
    session_id: command.sessionId,
    menu_item_id: command.menuItemId,
  });

  return yield* addOrderTo(command, actor, {
    _tag: "Session",
    sessionId: command.sessionId,
  });
}, Effect.scoped);

/**
 * Add Order to a Counter sale, as to a Session's Bill. The Counter sale must
 * be open: a cancelled one is refused as not found.
 */
export const addCounterSaleOrder = Effect.fn("VenueObject.addCounterSaleOrder")(
  function* (command: AddCounterSaleOrder) {
    const actor = yield* actorFor(command, {
      correlation_id: command.correlationId,
      command: "AddCounterSaleOrder",
      bill_id: command.billId,
      menu_item_id: command.menuItemId,
    });

    return yield* addOrderTo(command, actor, {
      _tag: "CounterSale",
      billId: command.billId,
    });
  },
  Effect.scoped
);

/**
 * Void Order. In one transaction: the Order must exist and not be voided,
 * and its Bill must not be paid, checked by `can()` with the Permission.
 * Marks it voided with who, when and why, and writes `OrderVoided.v1`,
 * which changes the Board's food and drinks total. The Order stays on
 * record.
 */
export const voidOrder = Effect.fn("VenueObject.voidOrder")(function* (
  command: VoidOrder
) {
  const sql = yield* SqlClient.SqlClient;

  const actor = yield* actorFor(command, {
    correlation_id: command.correlationId,
    command: "VoidOrder",
    order_id: command.orderId,
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const order = yield* loadOrder(command.orderId);

      if (Option.isNone(order)) {
        return yield* new OrderRejected({ problem: "order-not-found" });
      }

      const bill = yield* loadBill(order.value.billId);

      yield* refuseUnless(
        can(actor, voidOrderAction(bill.paid), yield* loadVenueFacts())
      );

      if (Option.isSome(order.value.voided)) {
        return yield* new OrderRejected({ problem: "order-voided" });
      }

      yield* voidOrderRow(order.value.orderId, {
        at: iso(now),
        by: command.actorId,
        reason: command.reason,
      });
      yield* appendEvents([
        OrderVoided.make({
          ...envelope,
          payload: {
            orderId: order.value.orderId,
            billId: bill.id,
            sessionId: bill.sessionId,
            menuItemId: order.value.menuItemId,
            name: order.value.name,
            unitPrice: order.value.unitPrice,
            quantity: order.value.quantity,
            reason: command.reason,
          },
        }),
      ]);

      yield* WideEvent.annotate({ event_id: envelope.id });
      yield* Effect.logInfo("Order voided");

      return yield* billOrdersOf(bill);
    })
  );
}, Effect.scoped);

/** Any refusal an Order call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | OrderRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof OrderRejected;

/**
 * What an Order call answers across the VenueObject's RPC boundary: its
 * value, or why it was refused. `to` runs inside the VenueObject, where any
 * other failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    OrderRejected,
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

export const BillOrdersOutcome = outcomeOf(BillOrders);
