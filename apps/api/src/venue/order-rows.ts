import type { OrderView } from "@qulo/domain";
import {
  BillId,
  orderPriceInForce,
  MenuItemId,
  MenuItemName,
  OrderId,
  OrderNote,
  OrderQuantity,
  Rupiah,
  SessionId,
  Timestamp,
  UserId,
  VoidReason,
} from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const BillRow = Schema.Struct({
  id: BillId,
  sessionId: Schema.NullOr(SessionId),
  paidAt: Schema.NullOr(Timestamp),
});

/** A Bill as its row keeps it. */
export interface StoredBill {
  readonly id: BillId;
  /** None for a Counter sale. */
  readonly sessionId: Option.Option<SessionId>;
  readonly paid: boolean;
}

const billOf = (row: typeof BillRow.Type): StoredBill => ({
  id: row.id,
  sessionId: Option.fromNullishOr(row.sessionId),
  paid: row.paidAt !== null,
});

const OrderRow = Schema.Struct({
  id: OrderId,
  billId: BillId,
  menuItemId: MenuItemId,
  name: MenuItemName,
  unitPrice: Rupiah,
  quantity: OrderQuantity,
  note: Schema.NullOr(OrderNote),
  addedAt: Timestamp,
  addedBy: UserId,
  voidedAt: Schema.NullOr(Timestamp),
  voidedBy: Schema.NullOr(UserId),
  voidReason: Schema.NullOr(VoidReason),
  overrideUnitPrice: Schema.NullOr(Rupiah),
  overrideQuantity: Schema.NullOr(OrderQuantity),
});

/** An Order as its row keeps it, with the Bill it is on. */
export interface StoredOrder extends OrderView {
  readonly billId: BillId;
}

const orderOf = (row: typeof OrderRow.Type): OrderView => {
  const price = orderPriceInForce(
    { unitPrice: row.unitPrice, quantity: row.quantity },
    row.overrideUnitPrice === null || row.overrideQuantity === null
      ? Option.none()
      : Option.some({
          unitPrice: row.overrideUnitPrice,
          quantity: row.overrideQuantity,
        })
  );

  return {
    orderId: row.id,
    menuItemId: row.menuItemId,
    name: row.name,
    unitPrice: price.unitPrice,
    quantity: price.quantity,
    recorded: price.recorded,
    amount: price.quantity * price.unitPrice,
    note: Option.fromNullishOr(row.note),
    addedAt: row.addedAt,
    addedBy: row.addedBy,
    voided:
      row.voidedAt === null || row.voidedBy === null || row.voidReason === null
        ? Option.none()
        : Option.some({
            voidedAt: row.voidedAt,
            voidedBy: row.voidedBy,
            reason: row.voidReason,
          }),
  };
};

/**
 * Joins each Order `o` to its newest Override `v`, if it has one: the
 * price and quantity in force (ADR 0009).
 */
export const newestOverride = (sql: SqlClient.SqlClient) => sql`
  LEFT JOIN order_overrides v ON v.event_id = (
    SELECT event_id FROM order_overrides
    WHERE order_id = o.id ORDER BY event_id DESC LIMIT 1
  )`;

/** What an Order `o` joined by `newestOverride` costs, at its price in force. */
export const amountInForce = (sql: SqlClient.SqlClient) =>
  sql`COALESCE(v.quantity * v.unit_price, o.quantity * o.unit_price)`;

/**
 * Opens a Session's Bill. Start Session calls it inside its transaction, so
 * every Session has exactly one Bill from its start.
 */
export const insertBill = Effect.fn("VenueObject.insertBill")(function* (bill: {
  readonly id: BillId;
  readonly sessionId: SessionId;
  readonly openedAt: string;
}) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO bills ${sql.insert({
    id: bill.id,
    sessionId: bill.sessionId,
    openedAt: bill.openedAt,
  })}`;
});

/** A Session's Bill. Every Session has one, from its start. */
export const loadBillOfSession = Effect.fn("VenueObject.loadBillOfSession")(
  function* (sessionId: SessionId) {
    const sql = yield* SqlClient.SqlClient;

    const row = yield* SqlSchema.findOneOption({
      Request: SessionId,
      Result: BillRow,
      execute: (id) => sql`
        SELECT id, session_id, paid_at FROM bills WHERE session_id = ${id}`,
    })(sessionId);

    return Option.map(row, billOf);
  }
);

/** One Bill, by its id. */
export const loadBill = Effect.fn("VenueObject.loadBill")(function* (
  billId: BillId
) {
  const sql = yield* SqlClient.SqlClient;

  const row = yield* SqlSchema.findOne({
    Request: BillId,
    Result: BillRow,
    execute: (id) => sql`
      SELECT id, session_id, paid_at FROM bills WHERE id = ${id}`,
  })(billId);

  return billOf(row);
});

/**
 * A Bill's Orders, voided ones too, in the order they were added, each at
 * its price in force.
 */
export const loadOrdersOf = Effect.fn("VenueObject.loadOrdersOf")(function* (
  billId: BillId
) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: BillId,
    Result: OrderRow,
    execute: (id) => sql`
      SELECT o.id, o.bill_id, o.menu_item_id, o.name, o.unit_price,
             o.quantity, o.note, o.added_at, o.added_by, o.voided_at,
             o.voided_by, o.void_reason, v.unit_price AS override_unit_price,
             v.quantity AS override_quantity
      FROM orders o ${newestOverride(sql)}
      WHERE o.bill_id = ${id}
      ORDER BY o.id`,
  })(billId);

  return rows.map(orderOf);
});

/** One Order, voided or not, at its price in force, if the Venue has it. */
export const loadOrder = Effect.fn("VenueObject.loadOrder")(function* (
  orderId: OrderId
) {
  const sql = yield* SqlClient.SqlClient;

  const row = yield* SqlSchema.findOneOption({
    Request: OrderId,
    Result: OrderRow,
    execute: (id) => sql`
      SELECT o.id, o.bill_id, o.menu_item_id, o.name, o.unit_price,
             o.quantity, o.note, o.added_at, o.added_by, o.voided_at,
             o.voided_by, o.void_reason, v.unit_price AS override_unit_price,
             v.quantity AS override_quantity
      FROM orders o ${newestOverride(sql)}
      WHERE o.id = ${id}`,
  })(orderId);

  return Option.map(row, (found): StoredOrder => ({
    ...orderOf(found),
    billId: found.billId,
  }));
});

/**
 * Food and drinks of each of these Sessions: what their Orders that aren't
 * voided cost at their prices in force, by Session. A Session with none is
 * left out.
 */
export const loadOrdersTotals = Effect.fn("VenueObject.loadOrdersTotals")(
  function* (sessionIds: readonly SessionId[]) {
    const sql = yield* SqlClient.SqlClient;

    if (sessionIds.length === 0) {
      return new Map<SessionId, number>();
    }

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Array(SessionId),
      Result: Schema.Struct({ sessionId: SessionId, total: Rupiah }),
      execute: (ids) => sql`
        SELECT b.session_id, SUM(${amountInForce(sql)}) AS total
        FROM orders o JOIN bills b ON b.id = o.bill_id ${newestOverride(sql)}
        WHERE b.session_id IN ${sql.in(ids)} AND o.voided_at IS NULL
        GROUP BY b.session_id`,
    })(sessionIds);

    return new Map(rows.map((row) => [row.sessionId, row.total]));
  }
);

/** Adds an Order. Call it inside the Command's transaction. */
export const insertOrder = Effect.fn("VenueObject.insertOrder")(function* (
  order: Pick<
    StoredOrder,
    | "orderId"
    | "billId"
    | "menuItemId"
    | "name"
    | "unitPrice"
    | "quantity"
    | "note"
  >,
  added: { readonly at: string; readonly by: string }
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO orders ${sql.insert({
    id: order.orderId,
    billId: order.billId,
    menuItemId: order.menuItemId,
    name: order.name,
    unitPrice: order.unitPrice,
    quantity: order.quantity,
    note: Option.getOrNull(order.note),
    addedAt: added.at,
    addedBy: added.by,
  })}`;
});

/**
 * Voids an Order: it stays on record, with who voided it, when and why.
 * Call it inside the Command's transaction.
 */
export const voidOrderRow = Effect.fn("VenueObject.voidOrderRow")(function* (
  orderId: OrderId,
  voided: { readonly at: string; readonly by: string; readonly reason: string }
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE orders SET ${sql.update({
    voidedAt: voided.at,
    voidedBy: voided.by,
    voidReason: voided.reason,
  })} WHERE id = ${orderId} AND voided_at IS NULL`;
});
