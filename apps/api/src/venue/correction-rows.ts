import type { CorrectionView, PaidBillSummary } from "@qulo/api";
import {
  BillId,
  BusinessDay,
  CounterSaleLabel,
  Correction,
  CorrectionId,
  CorrectionReason,
  Rupiah,
  SessionId,
  TableName,
  Timestamp,
  UserId,
} from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const CorrectionRow = Schema.Struct({
  id: CorrectionId,
  kind: Schema.String,
  method: Schema.NullOr(Schema.String),
  previousMethod: Schema.NullOr(Schema.String),
  paymentId: Schema.NullOr(Schema.String),
  amount: Schema.Int,
  reason: CorrectionReason,
  businessDay: BusinessDay,
  correctedAt: Timestamp,
  correctedBy: UserId,
});

// Every row is written from a decoded Correction, so a failure is a bug.
const decodeCorrection = Schema.decodeUnknownEffect(Correction);

/**
 * A paid Bill's Corrections, oldest first, as the API shows them. The
 * actors' names are left empty: only the Worker can read them, from D1.
 */
export const loadCorrectionsOf = Effect.fn("VenueObject.loadCorrectionsOf")(
  function* (billId: BillId) {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: BillId,
      Result: CorrectionRow,
      execute: (id) => sql`
        SELECT id, kind, method, previous_method, payment_id, amount, reason,
               business_day, corrected_at, corrected_by
        FROM corrections WHERE bill_id = ${id} ORDER BY id`,
    })(billId);

    return yield* Effect.forEach(rows, (row) =>
      decodeCorrection({
        kind: row.kind,
        method: row.method,
        previous: row.previousMethod,
        paymentId: row.paymentId,
        amount: row.amount,
      }).pipe(
        Effect.orDie,
        Effect.map((correction): CorrectionView => ({
          correctionId: row.id,
          correction,
          reason: row.reason,
          businessDay: row.businessDay,
          correctedAt: row.correctedAt,
          correctedBy: row.correctedBy,
          correctedByName: Option.none(),
        }))
      )
    );
  }
);

/** Adds a Correction to a paid Bill. Call it inside the Command's transaction. */
export const insertCorrection = Effect.fn("VenueObject.insertCorrection")(
  function* (made: {
    readonly id: CorrectionId;
    readonly billId: BillId;
    readonly correction: Correction;
    readonly reason: CorrectionReason;
    readonly businessDay: BusinessDay;
    readonly at: string;
    readonly by: UserId;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const { correction } = made;

    yield* sql`INSERT INTO corrections ${sql.insert({
      id: made.id,
      billId: made.billId,
      kind: correction.kind,
      method: correction.kind === "price-fix" ? null : correction.method,
      previousMethod:
        correction.kind === "payment-method" ? correction.previous : null,
      paymentId:
        correction.kind === "extra-payment" ||
        correction.kind === "payment-method"
          ? correction.paymentId
          : null,
      amount: correction.amount,
      reason: made.reason,
      businessDay: made.businessDay,
      correctedAt: made.at,
      correctedBy: made.by,
    })}`;
  }
);

const PaidBillRow = Schema.Struct({
  id: BillId,
  sessionId: Schema.NullOr(SessionId),
  label: Schema.NullOr(CounterSaleLabel),
  tableName: Schema.NullOr(TableName),
  paidAt: Timestamp,
  paidBy: UserId,
  total: Rupiah,
  priceFixes: Schema.Int,
  corrections: Schema.Int,
});

/**
 * The Bills paid on a Business day, newest first, at most `limit`, and
 * whether there are more. The read starts from the index of paid Bills by
 * Business day. Each total adds the Lines kept when it closed, but tax that
 * prices include, as `billMoneyOf` does, in SQL, so no Line is decoded.
 */
export const loadPaidBills = Effect.fn("VenueObject.loadPaidBills")(function* (
  businessDay: BusinessDay,
  limit: number
) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Struct({ businessDay: BusinessDay, most: Schema.Int }),
    Result: PaidBillRow,
    execute: ({ businessDay: day, most }) => sql`
      SELECT b.id, b.session_id, b.label, b.paid_at, b.paid_by,
             (SELECT t.name FROM segments g JOIN tables t ON t.id = g.table_id
              WHERE g.session_id = b.session_id
              ORDER BY g.position DESC LIMIT 1) AS table_name,
             (SELECT COALESCE(SUM(l.amount), 0) FROM bill_lines l
              WHERE l.bill_id = b.id
                AND NOT (l.kind = 'tax'
                         AND json_extract(l.line, '$.included') = 1))
               AS total,
             (SELECT COALESCE(SUM(c.amount), 0) FROM corrections c
              WHERE c.bill_id = b.id AND c.kind = 'price-fix') AS price_fixes,
             (SELECT COUNT(*) FROM corrections c WHERE c.bill_id = b.id)
               AS corrections
      FROM bills b
      WHERE b.business_day = ${day} AND b.paid_at IS NOT NULL
      ORDER BY b.paid_at DESC, b.id DESC
      LIMIT ${most}`,
  })({ businessDay, most: limit + 1 });

  return {
    bills: rows.slice(0, limit).map((row): PaidBillSummary => ({
      billId: row.id,
      for:
        row.sessionId === null
          ? { kind: "counter-sale", label: Option.fromNullishOr(row.label) }
          : {
              kind: "session",
              sessionId: row.sessionId,
              // A Session always has a Segment, so its last Table.
              tableName: Option.getOrThrow(Option.fromNullishOr(row.tableName)),
            },
      paidAt: row.paidAt,
      paidBy: row.paidBy,
      paidByName: Option.none(),
      total: row.total,
      correctedTotal: row.total + row.priceFixes,
      corrections: row.corrections,
    })),
    more: rows.length > limit,
  };
});
