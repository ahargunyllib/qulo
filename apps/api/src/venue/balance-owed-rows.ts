import type {
  BalanceOwedHistory,
  BalanceOwedView,
  BalanceWriteOffView,
  CollectionView,
} from "@qulo/api";
import {
  BalanceOwedId,
  BalanceOwedNote,
  BillId,
  BusinessDay,
  CounterSaleLabel,
  CustomerName,
  leftOf,
  PaymentAmount,
  PaymentId,
  PaymentMethodName,
  Rupiah,
  SessionId,
  TableName,
  Timestamp,
  UserId,
  WriteOffReason,
} from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const BalanceOwedRow = Schema.Struct({
  id: BalanceOwedId,
  billId: BillId,
  sessionId: Schema.NullOr(SessionId),
  label: Schema.NullOr(CounterSaleLabel),
  tableName: Schema.NullOr(TableName),
  businessDay: BusinessDay,
  customerName: CustomerName,
  note: Schema.NullOr(BalanceOwedNote),
  amount: Rupiah,
  recordedAt: Timestamp,
  recordedBy: UserId,
  settledAt: Schema.NullOr(Timestamp),
});

type BalanceOwedRow = typeof BalanceOwedRow.Type;

const CollectionRow = Schema.Struct({
  id: PaymentId,
  balanceOwedId: BalanceOwedId,
  method: PaymentMethodName,
  amount: PaymentAmount,
  businessDay: BusinessDay,
  collectedAt: Timestamp,
  collectedBy: UserId,
});

const WriteOffRow = Schema.Struct({
  balanceOwedId: BalanceOwedId,
  amount: Rupiah,
  reason: WriteOffReason,
  businessDay: BusinessDay,
  writtenOffAt: Timestamp,
  writtenOffBy: UserId,
});

/**
 * A Balance owed with its Bill: what the Bill was for, by its Session's
 * last Table or its Counter sale's label, and the Business day it closed.
 */
const selectBalancesOwed = (sql: SqlClient.SqlClient) => sql`
  SELECT o.id, o.bill_id, b.session_id, b.label, b.business_day,
         o.customer_name, o.note, o.amount, o.recorded_at, o.recorded_by,
         o.settled_at,
         (SELECT t.name FROM segments g JOIN tables t ON t.id = g.table_id
          WHERE g.session_id = b.session_id
          ORDER BY g.position DESC LIMIT 1) AS table_name
  FROM balances_owed o JOIN bills b ON b.id = o.bill_id`;

/**
 * Each Balance owed's collections, oldest first, and Write-off of the rest,
 * as the API shows them. The actors' names are left empty: only the Worker
 * can read them, from D1.
 */
const historiesOf = Effect.fn("VenueObject.balanceOwedHistories")(function* (
  rows: readonly BalanceOwedRow[]
) {
  const sql = yield* SqlClient.SqlClient;
  const ids = rows.map((row) => row.id);

  const collections =
    ids.length === 0
      ? []
      : yield* SqlSchema.findAll({
          Request: Schema.Array(BalanceOwedId),
          Result: CollectionRow,
          execute: (owed) => sql`
            SELECT id, balance_owed_id, method, amount, business_day,
                   collected_at, collected_by
            FROM balance_owed_collections
            WHERE balance_owed_id IN ${sql.in(owed)}
            ORDER BY id`,
        })(ids);

  const writeOffs =
    ids.length === 0
      ? []
      : yield* SqlSchema.findAll({
          Request: Schema.Array(BalanceOwedId),
          Result: WriteOffRow,
          execute: (owed) => sql`
            SELECT balance_owed_id, amount, reason, business_day,
                   written_off_at, written_off_by
            FROM write_offs WHERE balance_owed_id IN ${sql.in(owed)}`,
        })(ids);

  return rows.map((row): BalanceOwedView => {
    const collected = collections
      .filter((collection) => collection.balanceOwedId === row.id)
      .map((collection): CollectionView => ({
        paymentId: collection.id,
        method: collection.method,
        amount: collection.amount,
        businessDay: collection.businessDay,
        collectedAt: collection.collectedAt,
        collectedBy: collection.collectedBy,
        collectedByName: Option.none(),
      }));

    const writeOff = Option.map(
      Option.fromUndefinedOr(
        writeOffs.find((written) => written.balanceOwedId === row.id)
      ),
      (written): BalanceWriteOffView => ({
        amount: written.amount,
        reason: written.reason,
        businessDay: written.businessDay,
        writtenOffAt: written.writtenOffAt,
        writtenOffBy: written.writtenOffBy,
        writtenOffByName: Option.none(),
      })
    );

    return {
      balanceOwedId: row.id,
      customerName: row.customerName,
      note: Option.fromNullishOr(row.note),
      amount: row.amount,
      left: leftOf({ amount: row.amount, collected, writtenOff: writeOff }),
      collections: collected,
      writeOff,
      settledAt: Option.fromNullishOr(row.settledAt),
      billId: row.billId,
      for:
        row.sessionId === null
          ? { kind: "counter-sale", label: Option.fromNullishOr(row.label) }
          : {
              kind: "session",
              sessionId: row.sessionId,
              // A Session always has a Segment, so its last Table.
              tableName: Option.getOrThrow(Option.fromNullishOr(row.tableName)),
            },
      businessDay: row.businessDay,
      recordedAt: row.recordedAt,
      recordedBy: row.recordedBy,
      recordedByName: Option.none(),
    };
  });
});

/** A Balance owed with its history, if the Venue has one with this id. */
export const loadBalanceOwed = Effect.fn("VenueObject.loadBalanceOwed")(
  function* (balanceOwedId: BalanceOwedId) {
    const sql = yield* SqlClient.SqlClient;

    const row = yield* SqlSchema.findOneOption({
      Request: BalanceOwedId,
      Result: BalanceOwedRow,
      execute: (id) => sql`${selectBalancesOwed(sql)} WHERE o.id = ${id}`,
    })(balanceOwedId);

    if (Option.isNone(row)) {
      return Option.none<BalanceOwedView>();
    }

    const [view] = yield* historiesOf([row.value]);

    return Option.fromUndefinedOr(view);
  }
);

/** The Balance owed of a paid Bill, with its history, if it has one. */
export const loadBalanceOwedOfBill = Effect.fn(
  "VenueObject.loadBalanceOwedOfBill"
)(function* (billId: BillId) {
  const sql = yield* SqlClient.SqlClient;

  const row = yield* SqlSchema.findOneOption({
    Request: BillId,
    Result: BalanceOwedRow,
    execute: (id) => sql`${selectBalancesOwed(sql)} WHERE o.bill_id = ${id}`,
  })(billId);

  if (Option.isNone(row)) {
    return Option.none<BalanceOwedHistory>();
  }

  const [view] = yield* historiesOf([row.value]);

  return Option.map(
    Option.fromUndefinedOr(view),
    (found): BalanceOwedHistory => ({
      balanceOwedId: found.balanceOwedId,
      customerName: found.customerName,
      note: found.note,
      amount: found.amount,
      left: found.left,
      collections: found.collections,
      writeOff: found.writeOff,
      settledAt: found.settledAt,
    })
  );
});

/**
 * The open Balances owed, newest first, at most `limit`, and whether there
 * are more. The read starts from the index of open ones, so it never walks
 * the settled ones.
 */
export const loadOpenBalancesOwed = Effect.fn(
  "VenueObject.loadOpenBalancesOwed"
)(function* (limit: number) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Int,
    Result: BalanceOwedRow,
    execute: (most) => sql`
      ${selectBalancesOwed(sql)}
      WHERE o.settled_at IS NULL
      ORDER BY o.recorded_at DESC, o.id DESC
      LIMIT ${most}`,
  })(limit + 1);

  return {
    balancesOwed: yield* historiesOf(rows.slice(0, limit)),
    more: rows.length > limit,
  };
});

/** Marks a Balance owed as owing nothing more, from `at`. */
const settle = (
  sql: SqlClient.SqlClient,
  balanceOwedId: BalanceOwedId,
  at: string
) =>
  sql`UPDATE balances_owed SET settled_at = ${at} WHERE id = ${balanceOwedId}`;

/**
 * Records a Payment for a Balance owed, and settles it when nothing is
 * left. Call it inside the Command's transaction.
 */
export const insertCollection = Effect.fn("VenueObject.insertCollection")(
  function* (collection: {
    readonly id: PaymentId;
    readonly balanceOwedId: BalanceOwedId;
    readonly method: PaymentMethodName;
    readonly amount: PaymentAmount;
    readonly businessDay: BusinessDay;
    readonly at: string;
    readonly by: UserId;
    readonly left: number;
  }) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`INSERT INTO balance_owed_collections ${sql.insert({
      id: collection.id,
      balanceOwedId: collection.balanceOwedId,
      method: collection.method,
      amount: collection.amount,
      businessDay: collection.businessDay,
      collectedAt: collection.at,
      collectedBy: collection.by,
    })}`;

    if (collection.left === 0) {
      yield* settle(sql, collection.balanceOwedId, collection.at);
    }
  }
);

/**
 * Gives up what is left of a Balance owed, which settles it. Call it inside
 * the Command's transaction.
 */
export const insertBalanceWriteOff = Effect.fn(
  "VenueObject.insertBalanceWriteOff"
)(function* (writeOff: {
  readonly id: string;
  readonly billId: BillId;
  readonly balanceOwedId: BalanceOwedId;
  readonly amount: number;
  readonly reason: WriteOffReason;
  readonly businessDay: BusinessDay;
  readonly at: string;
  readonly by: UserId;
}) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO write_offs ${sql.insert({
    id: writeOff.id,
    billId: writeOff.billId,
    amount: writeOff.amount,
    reason: writeOff.reason,
    writtenOffAt: writeOff.at,
    writtenOffBy: writeOff.by,
    balanceOwedId: writeOff.balanceOwedId,
    businessDay: writeOff.businessDay,
  })}`;

  yield* settle(sql, writeOff.balanceOwedId, writeOff.at);
});
