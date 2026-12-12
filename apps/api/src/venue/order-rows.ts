import type { OrderView } from "@qulo/domain";
import {
  BillId,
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
});

/** An Order as its row keeps it, with the Bill it is on. */
export interface StoredOrder extends OrderView {
  readonly billId: BillId;
}

const orderOf = (row: typeof OrderRow.Type): OrderView => ({
  orderId: row.id,
  menuItemId: row.menuItemId,
  name: row.name,
  unitPrice: row.unitPrice,
  quantity: row.quantity,
  amount: row.quantity * row.unitPrice,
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
});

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

/** A Bill's Orders, voided ones too, in the order they were added. */
export const loadOrdersOf = Effect.fn("VenueObject.loadOrdersOf")(function* (
  billId: BillId
) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: BillId,
    Result: OrderRow,
    execute: (id) => sql`
      SELECT id, bill_id, menu_item_id, name, unit_price, quantity, note,
             added_at, added_by, voided_at, voided_by, void_reason
      FROM orders WHERE bill_id = ${id}
      ORDER BY id`,
  })(billId);

  return rows.map(orderOf);
});

/** One Order, voided or not, if the Venue has it. */
export const loadOrder = Effect.fn("VenueObject.loadOrder")(function* (
  orderId: OrderId
) {
  const sql = yield* SqlClient.SqlClient;

  const row = yield* SqlSchema.findOneOption({
    Request: OrderId,
    Result: OrderRow,
    execute: (id) => sql`
      SELECT id, bill_id, menu_item_id, name, unit_price, quantity, note,
             added_at, added_by, voided_at, voided_by, void_reason
      FROM orders WHERE id = ${id}`,
  })(orderId);

  return Option.map(row, (found): StoredOrder => ({
    ...orderOf(found),
    billId: found.billId,
  }));
});

/**
 * Food and drinks of each of these Sessions: what their Orders that aren't
 * voided cost, by Session. A Session with none is left out.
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
        SELECT b.session_id, SUM(o.quantity * o.unit_price) AS total
        FROM orders o JOIN bills b ON b.id = o.bill_id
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
