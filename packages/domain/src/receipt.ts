import { Option, Schema } from "effect";

import type { BillLineView } from "./bill.ts";
import { BusinessDay } from "./business-day.ts";
import { PaymentAmount } from "./checkout.ts";
import type {
  BalanceOwedCollected,
  BalanceOwedWrittenOff,
  BillCorrected,
  BillPaid,
} from "./event.ts";
import { Rupiah } from "./pricing/money.ts";
import { TableName } from "./table.ts";
import { Timestamp } from "./user.ts";
import type { VenueSettings } from "./venue-settings.ts";
import { PaymentMethodName, receiptLimits } from "./venue-settings.ts";
import type { VenueName } from "./venue.ts";

/** How many random bytes a Receipt's token holds: 128 bits. */
export const receiptTokenBytes = 16;

/**
 * What a Receipt's link ends in: 128 random bits as 22 base64url
 * characters, made when the Bill closes and kept on it, so the same Bill
 * always has the same token. It is the only key to the Receipt, so it is
 * hard to guess, and it never expires (the owner decided so on 12 December
 * 2026).
 */
export const ReceiptToken = Schema.String.check(
  Schema.isPattern(/^[\w-]{22}$/u)
).pipe(Schema.brand("ReceiptToken"));

export type ReceiptToken = typeof ReceiptToken.Type;

const receiptText = (maxLength: number) =>
  Schema.String.check(
    Schema.isTrimmed(),
    Schema.isMinLength(1),
    Schema.isMaxLength(maxLength)
  );

/**
 * The Venue as its Receipts print it, from the Receipt Venue settings when
 * the Bill closed: the name (the Venue's own without one), and the address,
 * tax ID and footer note, each only if the Venue set it.
 */
export const ReceiptVenue = Schema.Struct({
  name: receiptText(receiptLimits.receiptName),
  address: Schema.OptionFromNullOr(receiptText(receiptLimits.receiptAddress)),
  taxId: Schema.OptionFromNullOr(receiptText(receiptLimits.receiptTaxId)),
  footer: Schema.OptionFromNullOr(receiptText(receiptLimits.receiptFooter)),
});

export type ReceiptVenue = typeof ReceiptVenue.Type;

/** The Receipt details of a Venue called `venueName`, from its settings now. */
export const receiptVenueOf = (
  venueName: VenueName,
  settings: Pick<
    VenueSettings,
    "receiptName" | "receiptAddress" | "receiptTaxId" | "receiptFooter"
  >
): ReceiptVenue => ({
  name: Option.getOrElse(settings.receiptName, () => venueName),
  address: settings.receiptAddress,
  taxId: settings.receiptTaxId,
  footer: settings.receiptFooter,
});

const Minutes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * One paid Line as a Receipt prints it, with its plain label (P13) and its
 * amount in force when the Bill closed. Only what a customer needs: no
 * Override, Segment or Order id, and no Member.
 *
 * - `table-time`: one Segment's table time, on `tableName`, from the first
 *   priced minute to the last, `minutes` played and `billedMinutes` billed.
 * - `package` and `minimum-charge`: the Session's Package and Minimum charge.
 * - `order`: a billed Order. Voided Orders aren't billed, so never printed.
 * - `discount` and `total-rounding` may take money off, as a negative amount.
 * - `tax` is already inside the total when `included`, and adds nothing.
 */
export const ReceiptLine = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("table-time"),
    label: Schema.String,
    tableName: Schema.OptionFromNullOr(TableName),
    startedAt: Schema.OptionFromNullOr(Timestamp),
    endedAt: Schema.OptionFromNullOr(Timestamp),
    minutes: Minutes,
    billedMinutes: Minutes,
    amount: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("package"),
    label: Schema.String,
    minutes: Minutes,
    amount: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("minimum-charge"),
    label: Schema.String,
    amount: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("order"),
    label: Schema.String,
    quantity: Schema.Int,
    unitPrice: Rupiah,
    amount: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("discount"),
    label: Schema.String,
    amount: Schema.Int,
  }),
  Schema.Struct({
    kind: Schema.Literal("service-charge"),
    label: Schema.String,
    amount: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("tax"),
    label: Schema.String,
    included: Schema.Boolean,
    amount: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("total-rounding"),
    label: Schema.String,
    amount: Schema.Int,
  }),
]);

export type ReceiptLine = typeof ReceiptLine.Type;

const receiptLineOf = (line: BillLineView): ReceiptLine => {
  switch (line.kind) {
    case "table-time": {
      return {
        kind: line.kind,
        label: line.label,
        tableName: line.tableName,
        startedAt: Option.fromUndefinedOr(line.pieces[0]?.startedAt),
        endedAt: Option.fromUndefinedOr(line.pieces.at(-1)?.endedAt),
        minutes: line.minutes,
        billedMinutes: line.billedMinutes,
        amount: line.amount,
      };
    }

    case "package": {
      return {
        kind: line.kind,
        label: line.label,
        minutes: line.minutes,
        amount: line.amount,
      };
    }

    case "minimum-charge":
    case "service-charge":
    case "discount":
    case "total-rounding": {
      return { kind: line.kind, label: line.label, amount: line.amount };
    }

    case "order": {
      return {
        kind: line.kind,
        label: line.label,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        amount: line.amount,
      };
    }

    case "tax": {
      return {
        kind: line.kind,
        label: line.label,
        included: line.included,
        amount: line.amount,
      };
    }

    default: {
      return line satisfies never;
    }
  }
};

/** A paid Bill's Lines, in its order, as its Receipt prints them. */
export const receiptLinesOf = (
  lines: readonly BillLineView[]
): readonly ReceiptLine[] => lines.map(receiptLineOf);

/**
 * A paid Bill as its Receipt froze it when the Bill closed: the Venue's
 * Receipt details, its time zone for showing times, when it was paid and
 * the Business day it counts toward, the paid Lines and total, each
 * Payment with its method, the change, the Tip, and any part left as a
 * Balance owed or written off. It never changes: later collections and
 * Corrections add to the Receipt's history.
 *
 * It names no Member, and a Balance owed shows only its amount, not the
 * customer's name or note: anyone with the link can open the Receipt.
 */
export const ReceiptSnapshot = Schema.Struct({
  venue: ReceiptVenue,
  timeZone: Schema.TimeZoneNamedFromString,
  paidAt: Timestamp,
  businessDay: BusinessDay,
  lines: Schema.Array(ReceiptLine),
  total: Rupiah,
  payments: Schema.Array(
    Schema.Struct({ method: PaymentMethodName, amount: PaymentAmount })
  ),
  change: Rupiah,
  tip: Rupiah,
  balanceOwed: Schema.OptionFromNullOr(Rupiah),
  writeOff: Schema.OptionFromNullOr(Rupiah),
});

export type ReceiptSnapshot = typeof ReceiptSnapshot.Type;

/** The snapshot a closed Bill's Receipt keeps, from `BillPaid.v2` alone. */
export const receiptSnapshotOf = ({
  occurredAt,
  payload,
}: BillPaid): ReceiptSnapshot => ({
  venue: payload.receipt.venue,
  timeZone: payload.receipt.timeZone,
  paidAt: occurredAt,
  businessDay: payload.businessDay,
  lines: payload.receipt.lines,
  total: payload.total,
  payments: payload.payments.map(({ method, amount }) => ({ method, amount })),
  change: payload.change,
  tip: payload.tip,
  balanceOwed: Option.map(payload.balanceOwed, (owed) => owed.amount),
  writeOff: Option.map(payload.writeOff, (written) => written.amount),
});

/**
 * Something that happened to a paid Bill after it closed, as its Receipt
 * lists it, at `at` by the server clock. The paid part never changes.
 *
 * - `collected`: a Payment toward the Balance owed, and what is `left`.
 * - `written-off`: the Venue gave up the rest of the Balance owed.
 * - A Correction: a `refund`, an `extra-payment`, a `payment-method`
 *   change of one Payment, or a `price-fix`, with the Bill's `total` after
 *   it. No reason: it is a Member's note.
 */
export const ReceiptEntry = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("collected"),
    at: Timestamp,
    method: PaymentMethodName,
    amount: PaymentAmount,
    left: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("written-off"),
    at: Timestamp,
    amount: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("refund"),
    at: Timestamp,
    method: PaymentMethodName,
    amount: PaymentAmount,
    total: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("extra-payment"),
    at: Timestamp,
    method: PaymentMethodName,
    amount: PaymentAmount,
    total: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("payment-method"),
    at: Timestamp,
    previous: PaymentMethodName,
    method: PaymentMethodName,
    amount: PaymentAmount,
    total: Rupiah,
  }),
  Schema.Struct({
    kind: Schema.Literal("price-fix"),
    at: Timestamp,
    amount: Schema.Int,
    total: Rupiah,
  }),
]);

export type ReceiptEntry = typeof ReceiptEntry.Type;

/** A collection of the Balance owed, as the Receipt lists it. */
export const receiptEntryOfCollection = ({
  occurredAt,
  payload,
}: BalanceOwedCollected): ReceiptEntry => ({
  kind: "collected",
  at: occurredAt,
  method: payload.method,
  amount: payload.amount,
  left: payload.left,
});

/** A later Write-off of the Balance owed, as the Receipt lists it. */
export const receiptEntryOfWriteOff = ({
  occurredAt,
  payload,
}: BalanceOwedWrittenOff): ReceiptEntry => ({
  kind: "written-off",
  at: occurredAt,
  amount: payload.amount,
});

/** A Correction, as the Receipt lists it. */
export const receiptEntryOfCorrection = ({
  occurredAt,
  payload,
}: BillCorrected): ReceiptEntry => {
  const { correction, total } = payload;

  switch (correction.kind) {
    case "refund":
    case "extra-payment": {
      return {
        kind: correction.kind,
        at: occurredAt,
        method: correction.method,
        amount: correction.amount,
        total,
      };
    }

    case "payment-method": {
      return {
        kind: correction.kind,
        at: occurredAt,
        previous: correction.previous,
        method: correction.method,
        amount: correction.amount,
        total,
      };
    }

    case "price-fix": {
      return {
        kind: correction.kind,
        at: occurredAt,
        amount: correction.amount,
        total,
      };
    }

    default: {
      return correction satisfies never;
    }
  }
};

/**
 * A Receipt as its page shows it: the snapshot frozen when the Bill closed,
 * then its history, oldest first.
 */
export const Receipt = Schema.Struct({
  ...ReceiptSnapshot.fields,
  history: Schema.Array(ReceiptEntry),
});

export type Receipt = typeof Receipt.Type;

/** Where a Receipt stands after its history. */
interface ReceiptStanding {
  /** The total with every price fix. */
  readonly total: number;
  /** What is still owed of a Balance owed, none without one. */
  readonly owed: Option.Option<number>;
}

/**
 * Where a Receipt stands after its history. The newest collection says
 * what is left, a Write-off leaves nothing, and each Correction carries
 * the total after it.
 */
export const receiptStandingOf = (
  receipt: Pick<Receipt, "total" | "balanceOwed" | "history">
): ReceiptStanding => {
  let { total } = receipt;
  let owed = receipt.balanceOwed;

  for (const entry of receipt.history) {
    switch (entry.kind) {
      case "collected": {
        owed = Option.map(owed, () => entry.left);
        break;
      }

      case "written-off": {
        owed = Option.map(owed, () => 0);
        break;
      }

      case "refund":
      case "extra-payment":
      case "payment-method":
      case "price-fix": {
        ({ total } = entry);
        break;
      }

      default: {
        entry satisfies never;
      }
    }
  }

  return { total, owed };
};
