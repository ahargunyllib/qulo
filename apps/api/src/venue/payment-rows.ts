import type { Shortfall } from "@qulo/domain";
import {
  BillId,
  BillLineView,
  BusinessDay,
  PaymentAmount,
  PaymentId,
  PaymentMethodName,
  ReceiptToken,
  Rupiah,
  Timestamp,
  UserId,
  WriteOffReason,
} from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/** One Line of a paid Bill, as its row keeps it. */
const BillLineRow = Schema.Struct({
  line: Schema.fromJsonString(BillLineView),
});

const encodeLine = Schema.encodeSync(Schema.fromJsonString(BillLineView));

const PaidBillRow = Schema.Struct({
  paidAt: Timestamp,
  paidBy: UserId,
  businessDay: BusinessDay,
  changeGiven: Rupiah,
  tip: Rupiah,
  receiptToken: Schema.NullOr(ReceiptToken),
});

const PaymentRow = Schema.Struct({
  id: PaymentId,
  method: PaymentMethodName,
  amount: PaymentAmount,
});

const WriteOffRow = Schema.Struct({
  amount: Rupiah,
  reason: WriteOffReason,
});

/** A Payment to record, with the name its Payment method has now. */
export interface PaymentToRecord {
  readonly id: PaymentId;
  readonly method: PaymentMethodName;
  readonly amount: PaymentAmount;
}

/**
 * Closes a Bill: keeps its Lines as they were paid, records its Payments,
 * its Balance owed or Write-off and its Receipt's token, and sets
 * `paid_at`, which locks it. Call it inside the Command's transaction.
 */
export const closeBill = Effect.fn("VenueObject.closeBill")(function* (paid: {
  readonly billId: BillId;
  readonly lines: readonly BillLineView[];
  readonly payments: readonly PaymentToRecord[];
  readonly change: number;
  readonly tip: number;
  readonly shortfall: Option.Option<
    Shortfall & { readonly id: string; readonly amount: number }
  >;
  readonly businessDay: BusinessDay;
  readonly paidAt: string;
  readonly paidBy: UserId;
  readonly receiptToken: ReceiptToken;
}) {
  const sql = yield* SqlClient.SqlClient;

  for (const [position, line] of paid.lines.entries()) {
    yield* sql`INSERT INTO bill_lines ${sql.insert({
      billId: paid.billId,
      position,
      kind: line.kind,
      amount: line.amount,
      line: encodeLine(line),
    })}`;
  }

  for (const payment of paid.payments) {
    yield* sql`INSERT INTO payments ${sql.insert({
      id: payment.id,
      billId: paid.billId,
      method: payment.method,
      amount: payment.amount,
      paidAt: paid.paidAt,
      recordedBy: paid.paidBy,
    })}`;
  }

  if (Option.isSome(paid.shortfall)) {
    const rest = paid.shortfall.value;

    yield* rest.kind === "balance-owed"
      ? sql`INSERT INTO balances_owed ${sql.insert({
          id: rest.id,
          billId: paid.billId,
          customerName: rest.customerName,
          note: Option.getOrNull(rest.note),
          amount: rest.amount,
          recordedAt: paid.paidAt,
          recordedBy: paid.paidBy,
        })}`
      : sql`INSERT INTO write_offs ${sql.insert({
          id: rest.id,
          billId: paid.billId,
          amount: rest.amount,
          reason: rest.reason,
          writtenOffAt: paid.paidAt,
          writtenOffBy: paid.paidBy,
        })}`;
  }

  yield* sql`UPDATE bills SET ${sql.update({
    paidAt: paid.paidAt,
    paidBy: paid.paidBy,
    businessDay: paid.businessDay,
    changeGiven: paid.change,
    tip: paid.tip,
    receiptToken: paid.receiptToken,
  })} WHERE id = ${paid.billId}`;
});

/** A paid Bill as the Venue keeps it: its Lines and how it was paid. */
export interface StoredPaidBill {
  readonly lines: readonly BillLineView[];
  readonly paidAt: Timestamp;
  readonly paidBy: UserId;
  readonly businessDay: BusinessDay;
  readonly payments: readonly (typeof PaymentRow.Type)[];
  readonly change: number;
  readonly tip: number;
  readonly writeOff: Option.Option<typeof WriteOffRow.Type>;
  /** None for a Bill paid before Receipts (#103). */
  readonly receiptToken: Option.Option<ReceiptToken>;
}

/**
 * A paid Bill: the Lines kept when it closed, in their order, its Payments
 * in the order they were given, and the Write-off made when it closed. None
 * if the Bill isn't paid. Its Balance owed, with its history, comes from
 * `loadBalanceOwedOfBill`.
 */
export const loadPaidBill = Effect.fn("VenueObject.loadPaidBill")(function* (
  billId: BillId
) {
  const sql = yield* SqlClient.SqlClient;

  const bill = yield* SqlSchema.findOneOption({
    Request: BillId,
    Result: PaidBillRow,
    execute: (id) => sql`
      SELECT paid_at, paid_by, business_day, change_given, tip, receipt_token
      FROM bills
      WHERE id = ${id} AND paid_at IS NOT NULL`,
  })(billId);

  if (Option.isNone(bill)) {
    return Option.none<StoredPaidBill>();
  }

  const lines = yield* SqlSchema.findAll({
    Request: BillId,
    Result: BillLineRow,
    execute: (id) => sql`
      SELECT line FROM bill_lines WHERE bill_id = ${id} ORDER BY position`,
  })(billId);

  const payments = yield* SqlSchema.findAll({
    Request: BillId,
    Result: PaymentRow,
    execute: (id) => sql`
      SELECT id, method, amount FROM payments WHERE bill_id = ${id}
      ORDER BY id`,
  })(billId);

  const writeOff = yield* SqlSchema.findOneOption({
    Request: BillId,
    Result: WriteOffRow,
    execute: (id) => sql`
      SELECT amount, reason FROM write_offs
      WHERE bill_id = ${id} AND balance_owed_id IS NULL
      ORDER BY id LIMIT 1`,
  })(billId);

  return Option.some<StoredPaidBill>({
    lines: lines.map((row) => row.line),
    paidAt: bill.value.paidAt,
    paidBy: bill.value.paidBy,
    businessDay: bill.value.businessDay,
    payments,
    change: bill.value.changeGiven,
    tip: bill.value.tip,
    writeOff,
    receiptToken: Option.fromNullOr(bill.value.receiptToken),
  });
});
