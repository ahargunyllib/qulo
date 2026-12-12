import { BillId, CounterSaleLabel, Rupiah, Timestamp } from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { amountInForce, newestOverride } from "./order-rows.ts";

const CounterSaleRow = Schema.Struct({
  id: BillId,
  label: Schema.NullOr(CounterSaleLabel),
  openedAt: Timestamp,
  paidAt: Schema.NullOr(Timestamp),
  cancelledAt: Schema.NullOr(Timestamp),
});

/** A Counter sale as its Bill's row keeps it. */
export interface StoredCounterSale {
  readonly id: BillId;
  readonly label: Option.Option<CounterSaleLabel>;
  readonly openedAt: typeof Timestamp.Type;
  readonly paid: boolean;
  readonly cancelled: boolean;
}

/**
 * Opens a Counter sale: a Bill with no Session. Call it inside the
 * Command's transaction.
 */
export const insertCounterSale = Effect.fn("VenueObject.insertCounterSale")(
  function* (sale: {
    readonly id: BillId;
    readonly label: Option.Option<CounterSaleLabel>;
    readonly openedAt: string;
  }) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`INSERT INTO bills ${sql.insert({
      id: sale.id,
      openedAt: sale.openedAt,
      label: Option.getOrNull(sale.label),
    })}`;
  }
);

/**
 * A Counter sale, open or not, if the Venue has one with this id. A
 * Session's Bill isn't one.
 */
export const loadCounterSale = Effect.fn("VenueObject.loadCounterSale")(
  function* (billId: BillId) {
    const sql = yield* SqlClient.SqlClient;

    const row = yield* SqlSchema.findOneOption({
      Request: BillId,
      Result: CounterSaleRow,
      execute: (id) => sql`
        SELECT id, label, opened_at, paid_at, cancelled_at FROM bills
        WHERE id = ${id} AND session_id IS NULL`,
    })(billId);

    return Option.map(row, (found): StoredCounterSale => ({
      id: found.id,
      label: Option.fromNullishOr(found.label),
      openedAt: found.openedAt,
      paid: found.paidAt !== null,
      cancelled: found.cancelledAt !== null,
    }));
  }
);

/**
 * Cancels a Counter sale: its row stays, with who cancelled it and when.
 * Call it inside the Command's transaction.
 */
export const cancelCounterSaleRow = Effect.fn(
  "VenueObject.cancelCounterSaleRow"
)(function* (
  billId: BillId,
  cancelled: { readonly at: string; readonly by: string }
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE bills SET ${sql.update({
    cancelledAt: cancelled.at,
    cancelledBy: cancelled.by,
  })} WHERE id = ${billId} AND session_id IS NULL AND cancelled_at IS NULL`;
});

const OpenCounterSaleRow = Schema.Struct({
  id: BillId,
  label: Schema.NullOr(CounterSaleLabel),
  openedAt: Timestamp,
  ordersTotal: Rupiah,
  billedOrders: Schema.Int,
});

/**
 * The newest `limit` open Counter sales, newest first: not paid and not
 * cancelled. Each comes with what its Orders that aren't voided cost, at
 * their prices in force, and how many there are, in one grouped read over the partial index.
 */
export const loadOpenCounterSales = Effect.fn(
  "VenueObject.loadOpenCounterSales"
)(function* (limit: number) {
  const sql = yield* SqlClient.SqlClient;

  return yield* SqlSchema.findAll({
    Request: Schema.Int,
    Result: OpenCounterSaleRow,
    execute: (count) => sql`
      SELECT b.id, b.label, b.opened_at,
             COALESCE(SUM(${amountInForce(sql)}), 0) AS orders_total,
             COUNT(o.id) AS billed_orders
      FROM (
        SELECT id, label, opened_at FROM bills
        WHERE session_id IS NULL AND paid_at IS NULL AND cancelled_at IS NULL
        ORDER BY id DESC LIMIT ${count}
      ) b
      LEFT JOIN orders o ON o.bill_id = b.id AND o.voided_at IS NULL
      ${newestOverride(sql)}
      GROUP BY b.id, b.label, b.opened_at
      ORDER BY b.id DESC`,
  })(limit);
});
