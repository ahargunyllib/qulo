import type { LineRef, OrderPrice, SessionId } from "@qulo/domain";
import {
  BillId,
  MenuItemName,
  OrderId,
  OrderQuantity,
  OverrideReason,
  Rupiah,
  SegmentId,
  Timestamp,
  UserId,
} from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const LineOverrideRow = Schema.Struct({
  eventId: Schema.String,
  line: Schema.Literals(["table-time", "package", "minimum-charge"]),
  segmentId: Schema.NullOr(SegmentId),
  recorded: Rupiah,
  previous: Rupiah,
  amount: Rupiah,
  reason: OverrideReason,
  overriddenBy: UserId,
  overriddenAt: Timestamp,
  droppedAt: Schema.NullOr(Timestamp),
});

/** A Line Override as the Venue keeps it, with when it was dropped. */
export interface StoredLineOverride {
  readonly eventId: string;
  readonly line: LineRef;
  readonly recorded: number;
  readonly previous: number;
  readonly amount: number;
  readonly reason: OverrideReason;
  readonly overriddenBy: UserId;
  readonly overriddenAt: Timestamp;
  /**
   * When an Override of the Session's times priced table time again after
   * it, which drops it. None while it is in force.
   */
  readonly droppedAt: Option.Option<Timestamp>;
}

const lineRefOf = (row: typeof LineOverrideRow.Type): LineRef => {
  if (row.line !== "table-time") {
    return { kind: row.line };
  }

  // The table's CHECK keeps a Segment on every table time row.
  if (row.segmentId === null) {
    throw new Error(`Line Override ${row.eventId} has no Segment`);
  }

  return { kind: "table-time", segmentId: row.segmentId };
};

/**
 * Every Line Override of a Bill, oldest first. An Override of the
 * Session's times made after one prices table time again and drops it:
 * `droppedAt` is the first such Override's time.
 */
export const loadLineOverridesOf = Effect.fn("VenueObject.loadLineOverridesOf")(
  function* (billId: BillId) {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: BillId,
      Result: LineOverrideRow,
      execute: (id) => sql`
        SELECT l.event_id, l.line, l.segment_id, l.recorded, l.previous,
               l.amount, l.reason, l.overridden_by, l.overridden_at,
               (SELECT MIN(t.overridden_at) FROM session_time_overrides t
                WHERE t.session_id = l.session_id AND t.event_id > l.event_id
               ) AS dropped_at
        FROM line_overrides l WHERE l.bill_id = ${id}
        ORDER BY l.event_id`,
    })(billId);

    return rows.map((row): StoredLineOverride => ({
      eventId: row.eventId,
      line: lineRefOf(row),
      recorded: row.recorded,
      previous: row.previous,
      amount: row.amount,
      reason: row.reason,
      overriddenBy: row.overriddenBy,
      overriddenAt: row.overriddenAt,
      droppedAt: Option.fromNullishOr(row.droppedAt),
    }));
  }
);

/** Keeps a Line Override. Call it inside the Command's transaction. */
export const insertLineOverride = Effect.fn("VenueObject.insertLineOverride")(
  function* (override: {
    readonly eventId: string;
    readonly billId: BillId;
    readonly sessionId: SessionId;
    readonly line: LineRef;
    readonly recorded: number;
    readonly previous: number;
    readonly amount: number;
    readonly reason: string;
    readonly overriddenBy: string;
    readonly overriddenAt: string;
  }) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`INSERT INTO line_overrides ${sql.insert({
      eventId: override.eventId,
      billId: override.billId,
      sessionId: override.sessionId,
      line: override.line.kind,
      segmentId:
        override.line.kind === "table-time" ? override.line.segmentId : null,
      recorded: override.recorded,
      previous: override.previous,
      amount: override.amount,
      reason: override.reason,
      overriddenBy: override.overriddenBy,
      overriddenAt: override.overriddenAt,
    })}`;
  }
);

const OrderOverrideRow = Schema.Struct({
  eventId: Schema.String,
  orderId: OrderId,
  name: MenuItemName,
  recordedUnitPrice: Rupiah,
  recordedQuantity: OrderQuantity,
  previousUnitPrice: Rupiah,
  previousQuantity: OrderQuantity,
  unitPrice: Rupiah,
  quantity: OrderQuantity,
  reason: OverrideReason,
  overriddenBy: UserId,
  overriddenAt: Timestamp,
});

/** An Order Override as the Venue keeps it, with the Order's name. */
export interface StoredOrderOverride {
  readonly eventId: string;
  readonly orderId: OrderId;
  readonly name: MenuItemName;
  readonly recorded: OrderPrice;
  readonly previous: OrderPrice;
  readonly unitPrice: number;
  readonly quantity: number;
  readonly reason: OverrideReason;
  readonly overriddenBy: UserId;
  readonly overriddenAt: Timestamp;
}

/** Every Override of a Bill's Orders, oldest first. */
export const loadOrderOverridesOf = Effect.fn(
  "VenueObject.loadOrderOverridesOf"
)(function* (billId: BillId) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: BillId,
    Result: OrderOverrideRow,
    execute: (id) => sql`
      SELECT v.event_id, v.order_id, o.name,
             o.unit_price AS recorded_unit_price,
             o.quantity AS recorded_quantity,
             v.previous_unit_price, v.previous_quantity, v.unit_price,
             v.quantity, v.reason, v.overridden_by, v.overridden_at
      FROM order_overrides v JOIN orders o ON o.id = v.order_id
      WHERE v.bill_id = ${id}
      ORDER BY v.event_id`,
  })(billId);

  return rows.map((row): StoredOrderOverride => ({
    eventId: row.eventId,
    orderId: row.orderId,
    name: row.name,
    recorded: {
      unitPrice: row.recordedUnitPrice,
      quantity: row.recordedQuantity,
    },
    previous: {
      unitPrice: row.previousUnitPrice,
      quantity: row.previousQuantity,
    },
    unitPrice: row.unitPrice,
    quantity: row.quantity,
    reason: row.reason,
    overriddenBy: row.overriddenBy,
    overriddenAt: row.overriddenAt,
  }));
});

/** Keeps an Order Override. Call it inside the Command's transaction. */
export const insertOrderOverride = Effect.fn("VenueObject.insertOrderOverride")(
  function* (override: {
    readonly eventId: string;
    readonly orderId: OrderId;
    readonly billId: BillId;
    readonly previous: OrderPrice;
    readonly next: OrderPrice;
    readonly reason: string;
    readonly overriddenBy: string;
    readonly overriddenAt: string;
  }) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`INSERT INTO order_overrides ${sql.insert({
      eventId: override.eventId,
      orderId: override.orderId,
      billId: override.billId,
      previousUnitPrice: override.previous.unitPrice,
      previousQuantity: override.previous.quantity,
      unitPrice: override.next.unitPrice,
      quantity: override.next.quantity,
      reason: override.reason,
      overriddenBy: override.overriddenBy,
      overriddenAt: override.overriddenAt,
    })}`;
  }
);
