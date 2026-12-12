import { Option, Schema } from "effect";
import type { DateTime } from "effect";

import { computeBill } from "./pricing/bill.ts";
import type { Bill, Discount, Line, Order } from "./pricing/bill.ts";
import { BasisPoints, Rupiah } from "./pricing/money.ts";
import type { PricingSettings } from "./pricing/settings.ts";
import { lineView, TableTimeLineView } from "./session.ts";
import type { SessionKind, SessionSegment } from "./session.ts";
import type { TableName } from "./table.ts";

/**
 * What a Bill is for, as the Venue keeps it: a Counter sale, which has only
 * Orders, or a Session with its Segments. A stopped Session keeps the
 * pricing settings its table time was priced with, at the stop or at an
 * Override of its times. A running Session has none yet: its table time is
 * an estimate.
 */
export type BillFor =
  | { readonly kind: "counter-sale" }
  | {
      readonly kind: "session";
      readonly session: SessionKind;
      /** Each Segment, with its effective times. The last may still run. */
      readonly segments: readonly SessionSegment[];
      /** None while the Session runs. */
      readonly pricedWith: Option.Option<PricingSettings>;
    };

/** Everything an unpaid Bill is shown from. */
export interface ShowBillInput {
  /** The Venue's pricing settings in force when the Bill is shown. */
  readonly settings: PricingSettings;
  readonly billFor: BillFor;
  /** Every Order on the Bill, voided ones too. */
  readonly orders: readonly Order[];
  /** The discount on the Bill, as given: a percentage or an amount. */
  readonly discount: Option.Option<Discount>;
  /** When a running Session's table time counts until: the server's now. */
  readonly until: DateTime.Utc;
}

/**
 * An unpaid Bill as Qulo shows it: a pure function of what the Venue keeps
 * and the Venue settings in force. A stopped Session's table time, its
 * Package and its Minimum charge are priced with the settings stored at the
 * stop (or at an Override of its times), so a later change never reprices
 * them. A running Session's are an estimate up to `until`, with the settings
 * in force, as the Board's estimate is. The Orders, discount, service
 * charge, tax and total rounding follow the settings in force until the Bill
 * is paid. An amount of discount stops at the subtotal (P9).
 */
export const showBill = (input: ShowBillInput): Bill => {
  const { billFor } = input;

  return computeBill({
    settings: input.settings,
    tableTimeSettings:
      billFor.kind === "session" ? billFor.pricedWith : Option.none(),
    rateRules: new Map(),
    session:
      billFor.kind === "session" ? billFor.session : { kind: "counter-sale" },
    segments:
      billFor.kind === "session"
        ? billFor.segments.map((segment) => ({
            tableTypeId: segment.tableTypeId,
            startedAt: segment.startedAt,
            endedAt: Option.getOrElse(segment.endedAt, () => input.until),
            rateRules: segment.rateRules,
          }))
        : [],
    orders: input.orders,
    discount: input.discount,
  });
};

/** An Order the Bill charges for: its name, quantity and copied price. */
export const OrderLineView = Schema.Struct({
  kind: Schema.Literal("order"),
  label: Schema.String,
  amount: Rupiah,
  quantity: Schema.Int,
  unitPrice: Rupiah,
});

/**
 * A discount, as a negative amount, with its split between table time and
 * food and drinks (P9).
 */
export const DiscountLineView = Schema.Struct({
  kind: Schema.Literal("discount"),
  label: Schema.String,
  amount: Schema.Int,
  onTableTime: Rupiah,
  onOrders: Rupiah,
});

/** The service charge: its rate and what it was charged on. */
export const ServiceChargeLineView = Schema.Struct({
  kind: Schema.Literal("service-charge"),
  label: Schema.String,
  amount: Rupiah,
  base: Rupiah,
  rate: BasisPoints,
});

/**
 * Tax: its rate and what it was charged on. When prices include tax, it is
 * the tax already inside the total, and adds nothing (P10).
 */
export const TaxLineView = Schema.Struct({
  kind: Schema.Literal("tax"),
  label: Schema.String,
  amount: Rupiah,
  base: Rupiah,
  rate: BasisPoints,
  included: Schema.Boolean,
});

/** What rounding the total adds, or takes away as a negative amount. */
export const TotalRoundingLineView = Schema.Struct({
  kind: Schema.Literal("total-rounding"),
  label: Schema.String,
  amount: Schema.Int,
});

/**
 * One Line of a Bill as the API sends it. `kind` tells them apart: table
 * time, the Package and the Minimum charge (see `TableTimeLineView`), each
 * Order, then the discount, service charge, tax and total rounding. Labels
 * are plain (P13), and the UI builds richer text from the details.
 */
export const BillLineView = Schema.Union([
  TableTimeLineView,
  OrderLineView,
  DiscountLineView,
  ServiceChargeLineView,
  TaxLineView,
  TotalRoundingLineView,
]);

export type BillLineView = typeof BillLineView.Type;

/**
 * A Line in the shape the API sends, or none for a voided Order: it stays
 * in the Orders, struck through, and the Bill doesn't charge for it. A
 * table time Line prices one Segment, and `tableNames` names the Table of
 * each Segment, in time order.
 */
const billLineView = (
  line: Line,
  tableNames: readonly TableName[]
): readonly BillLineView[] => {
  switch (line.kind) {
    case "table-time": {
      return [
        {
          ...lineView(line),
          tableName: Option.fromNullishOr(tableNames[line.segment]),
        },
      ];
    }

    case "package":
    case "minimum-charge": {
      return [lineView(line)];
    }

    case "order": {
      return line.voided
        ? []
        : [
            {
              kind: line.kind,
              label: line.label,
              amount: line.amount,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
            },
          ];
    }

    case "discount": {
      return [
        {
          kind: line.kind,
          label: line.label,
          amount: line.amount,
          onTableTime: line.onTableTime,
          onOrders: line.onOrders,
        },
      ];
    }

    case "service-charge": {
      return [
        {
          kind: line.kind,
          label: line.label,
          amount: line.amount,
          base: line.base,
          rate: line.rate,
        },
      ];
    }

    case "tax": {
      return [
        {
          kind: line.kind,
          label: line.label,
          amount: line.amount,
          base: line.base,
          rate: line.rate,
          included: line.included,
        },
      ];
    }

    case "total-rounding": {
      return [{ kind: line.kind, label: line.label, amount: line.amount }];
    }

    default: {
      return line satisfies never;
    }
  }
};

/**
 * A Bill's Lines in the shape the API sends, in the Bill's order, without
 * voided Orders. `tableNames` names the Table of each Segment, in time
 * order, so a Session that moved names the Table of each table time Line.
 */
export const billLineViews = (
  bill: Pick<Bill, "lines">,
  tableNames: readonly TableName[]
): readonly BillLineView[] =>
  bill.lines.flatMap((line) => billLineView(line, tableNames));
