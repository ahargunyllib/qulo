import { Option, Schema } from "effect";
import type { DateTime } from "effect";

import { OrderId, OrderPrice } from "./order.ts";
import { computeBill, noLineAmounts } from "./pricing/bill.ts";
import type {
  Bill,
  Discount,
  Line,
  LineAmounts,
  Order,
} from "./pricing/bill.ts";
import { BasisPoints, Rupiah } from "./pricing/money.ts";
import type { PricingSettings } from "./pricing/settings.ts";
import { lineView, SegmentId, TableTimeLineView } from "./session.ts";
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
  /** Every Order on the Bill, voided ones too, at its price in force. */
  readonly orders: readonly Order[];
  /** The discount on the Bill, as given: a percentage or an amount. */
  readonly discount: Option.Option<Discount>;
  /** When a running Session's table time counts until: the server's now. */
  readonly until: DateTime.Utc;
  /** The Line Overrides in force, from `lineAmountsOf`. None without any. */
  readonly lineAmounts?: LineAmounts;
}

/**
 * An unpaid Bill as Qulo shows it: a pure function of what the Venue keeps
 * and the Venue settings in force. A stopped Session's table time, its
 * Package and its Minimum charge are priced with the settings stored at the
 * stop (or at an Override of its times), so a later change never reprices
 * them. A running Session's are an estimate up to `until`, with the settings
 * in force, as the Board's estimate is. The Orders, discount, service
 * charge, tax and total rounding follow the settings in force until the Bill
 * is paid. An amount of discount stops at the subtotal (P9). Line and
 * Order Overrides put their amounts in place of the recorded ones, and the
 * Minimum charge, discount, service charge, tax and total rounding are
 * worked out from the amounts in force.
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
    lineAmounts: input.lineAmounts ?? noLineAmounts,
  });
};

/**
 * An Order the Bill charges for: its name, and the quantity and price in
 * force. `recorded` is the quantity and price it copied, when an Override
 * changed them, so the Bill marks it as changed.
 */
export const OrderLineView = Schema.Struct({
  kind: Schema.Literal("order"),
  orderId: OrderId,
  label: Schema.String,
  amount: Rupiah,
  quantity: Schema.Int,
  unitPrice: Rupiah,
  recorded: Schema.OptionFromNullOr(OrderPrice),
});

/**
 * Table time, the Package or the Minimum charge, as `TableTimeLineView`
 * shows them, with what names the Line for an Override: a table time
 * Line's Segment. `recordedAmount` is what pricing worked out, when a Line
 * Override put `amount` in its place, so the Bill marks it as changed.
 */
export const BillTableTimeLineView = Schema.Struct({
  ...TableTimeLineView.fields,
  segmentId: Schema.OptionFromNullOr(SegmentId),
  recordedAmount: Schema.OptionFromNullOr(Rupiah),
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
  BillTableTimeLineView,
  OrderLineView,
  DiscountLineView,
  ServiceChargeLineView,
  TaxLineView,
  TotalRoundingLineView,
]);

export type BillLineView = typeof BillLineView.Type;

/**
 * What names a Bill's Lines: the Table and the id of each Segment, in time
 * order, and each Order, in the order the Bill was priced with, voided ones
 * too.
 */
export interface BillLineNames {
  readonly tableNames: readonly TableName[];
  readonly segmentIds: readonly SegmentId[];
  readonly orders: readonly {
    readonly orderId: OrderId;
    readonly recorded: Option.Option<OrderPrice>;
  }[];
}

/**
 * A Line in the shape the API sends, or none for a voided Order: it stays
 * in the Orders, struck through, and the Bill doesn't charge for it. A
 * table time Line prices one Segment, named by its place in time order.
 * An Order Line is the Order at the same place in `names.orders`.
 */
const billLineView = (
  line: Line,
  index: number,
  names: BillLineNames
): readonly BillLineView[] => {
  switch (line.kind) {
    case "table-time": {
      return [
        {
          ...lineView(line),
          tableName: Option.fromNullishOr(names.tableNames[line.segment]),
          segmentId: Option.fromNullishOr(names.segmentIds[line.segment]),
          recordedAmount: line.recordedAmount,
        },
      ];
    }

    case "package":
    case "minimum-charge": {
      return [
        {
          ...lineView(line),
          segmentId: Option.none(),
          recordedAmount: line.recordedAmount,
        },
      ];
    }

    case "order": {
      const order = names.orders[index];

      // The Orders are the ones the Bill was priced with, so this is a bug.
      if (order === undefined) {
        throw new Error(`No Order for Line ${index} of the Bill`);
      }

      return line.voided
        ? []
        : [
            {
              kind: line.kind,
              orderId: order.orderId,
              label: line.label,
              amount: line.amount,
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              recorded: order.recorded,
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
 * voided Orders. `names` names the Table of each Segment, in time order, so
 * a Session that moved names the Table of each table time Line, and the
 * Segment and Order each Line is, for an Override.
 */
export const billLineViews = (
  bill: Pick<Bill, "lines">,
  names: BillLineNames
): readonly BillLineView[] => {
  const orderLines = bill.lines.filter((line) => line.kind === "order");

  return bill.lines.flatMap((line) =>
    billLineView(
      line,
      line.kind === "order" ? orderLines.indexOf(line) : -1,
      names
    )
  );
};
