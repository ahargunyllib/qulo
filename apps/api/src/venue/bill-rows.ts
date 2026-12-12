import type { BillDiscount, Discount } from "@qulo/domain";
import {
  BasisPoints,
  BillId,
  DiscountReason,
  Rupiah,
  SessionId,
  Timestamp,
  UserId,
} from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { iso } from "./commands.ts";

const DiscountColumns = {
  discountPercent: Schema.NullOr(BasisPoints),
  discountAmount: Schema.NullOr(Rupiah),
  discountReason: Schema.NullOr(DiscountReason),
  discountedAt: Schema.NullOr(Timestamp),
  discountedBy: Schema.NullOr(UserId),
};

const BillDiscountRow = Schema.Struct({
  id: BillId,
  sessionId: Schema.NullOr(SessionId),
  paidAt: Schema.NullOr(Timestamp),
  cancelledAt: Schema.NullOr(Timestamp),
  ...DiscountColumns,
});

type DiscountRow = Schema.Struct.Type<typeof DiscountColumns>;

/** The discount a row keeps, as given, if it has one. */
const discountOf = (row: DiscountRow): Option.Option<Discount> => {
  if (row.discountPercent !== null) {
    return Option.some({ percent: row.discountPercent });
  }

  return row.discountAmount === null
    ? Option.none()
    : Option.some({ amount: row.discountAmount });
};

/** The discount a row keeps, with why, who gave it and when. */
const billDiscountOf = (row: DiscountRow): Option.Option<BillDiscount> =>
  Option.flatMap(discountOf(row), (discount) =>
    row.discountReason === null ||
    row.discountedAt === null ||
    row.discountedBy === null
      ? Option.none()
      : Option.some({
          discount,
          reason: row.discountReason,
          givenAt: row.discountedAt,
          givenBy: row.discountedBy,
        })
  );

/** A Bill with the discount on it, as its row keeps them. */
export interface StoredBillDiscount {
  readonly id: BillId;
  /** None for a Counter sale. */
  readonly sessionId: Option.Option<SessionId>;
  readonly paid: boolean;
  /** Only a Counter sale can be cancelled. */
  readonly cancelled: boolean;
  readonly discount: Option.Option<BillDiscount>;
}

/** A Bill and its discount, if the Venue has a Bill with this id. */
export const loadBillDiscount = Effect.fn("VenueObject.loadBillDiscount")(
  function* (billId: BillId) {
    const sql = yield* SqlClient.SqlClient;

    const row = yield* SqlSchema.findOneOption({
      Request: BillId,
      Result: BillDiscountRow,
      execute: (id) => sql`
        SELECT id, session_id, paid_at, cancelled_at, discount_percent,
               discount_amount, discount_reason, discounted_at, discounted_by
        FROM bills WHERE id = ${id}`,
    })(billId);

    return Option.map(row, (found): StoredBillDiscount => ({
      id: found.id,
      sessionId: Option.fromNullishOr(found.sessionId),
      paid: found.paidAt !== null,
      cancelled: found.cancelledAt !== null,
      discount: billDiscountOf(found),
    }));
  }
);

/**
 * Sets the discount on a Bill, with why, who and when, or takes it off.
 * Call it inside the Command's transaction.
 */
export const setBillDiscount = Effect.fn("VenueObject.setBillDiscount")(
  function* (billId: BillId, discount: Option.Option<BillDiscount>) {
    const sql = yield* SqlClient.SqlClient;

    const given = Option.getOrUndefined(discount);

    yield* sql`UPDATE bills SET ${sql.update({
      discountPercent:
        given !== undefined && "percent" in given.discount
          ? given.discount.percent
          : null,
      discountAmount:
        given !== undefined && "amount" in given.discount
          ? given.discount.amount
          : null,
      discountReason: given?.reason ?? null,
      discountedAt: given === undefined ? null : iso(given.givenAt),
      discountedBy: given?.givenBy ?? null,
    })} WHERE id = ${billId}`;
  }
);

/**
 * The discount on the Bill of each of these Sessions, as given, by
 * Session. A Session with none is left out.
 */
export const loadSessionDiscounts = Effect.fn(
  "VenueObject.loadSessionDiscounts"
)(function* (sessionIds: readonly SessionId[]) {
  const sql = yield* SqlClient.SqlClient;

  if (sessionIds.length === 0) {
    return new Map<SessionId, Discount>();
  }

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Array(SessionId),
    Result: Schema.Struct({
      sessionId: SessionId,
      discountPercent: DiscountColumns.discountPercent,
      discountAmount: DiscountColumns.discountAmount,
    }),
    execute: (ids) => sql`
      SELECT session_id, discount_percent, discount_amount FROM bills
      WHERE session_id IN ${sql.in(ids)}
        AND (discount_percent IS NOT NULL OR discount_amount IS NOT NULL)`,
  })(sessionIds);

  return new Map(
    rows.flatMap((row) =>
      Option.match(
        discountOf({
          ...row,
          discountReason: null,
          discountedAt: null,
          discountedBy: null,
        }),
        {
          onNone: () => [],
          onSome: (discount) => [[row.sessionId, discount] as const],
        }
      )
    )
  );
});
