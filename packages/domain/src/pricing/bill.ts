import { Option, Schema } from "effect";
import type { DateTime } from "effect";

import { roundBillableMinutes } from "./billable-time.ts";
import {
  BasisPoints,
  Rupiah,
  containedTax,
  divideHalfUp,
  formatPercent,
  percentOf,
  priceOfMinutes,
} from "./money.ts";
import type { PackageTerms } from "./package.ts";
import type { RateRules, TableTypeId } from "./rate-rules.ts";
import type { PricingSettings } from "./settings.ts";
import {
  fromEpochMinute,
  splitByTimeWindows,
  toEpochMinute,
} from "./time-pieces.ts";
import type { EpochMinute } from "./time-pieces.ts";

/** The part of a Session played on one Table. */
export interface Segment {
  readonly tableTypeId: TableTypeId;
  readonly startedAt: DateTime.Utc;
  readonly endedAt: DateTime.Utc;
  /**
   * The Rate rules this Segment is priced by, such as the version in force
   * when it started. Without them, its Table type's entry in
   * `BillInput.rateRules` prices it.
   */
  readonly rateRules?: RateRules;
}

/** An Open session, or a Package session with its Package's terms. */
export type SessionTerms =
  | { readonly kind: "open" }
  | { readonly kind: "package"; readonly package: PackageTerms };

/**
 * A Counter sale: a Bill with Orders and no Session, so no table time, no
 * Package and no Minimum charge.
 */
export interface CounterSaleTerms {
  readonly kind: "counter-sale";
}

/** An Order with the price copied when it was added. */
export const Order = Schema.Struct({
  label: Schema.String,
  quantity: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  unitPrice: Rupiah,
  voided: Schema.Boolean,
});

export type Order = typeof Order.Type;

/** A discount on the subtotal, as a percentage or an amount. */
export const Discount = Schema.Union([
  Schema.Struct({ percent: BasisPoints }),
  Schema.Struct({ amount: Rupiah }),
]);

export type Discount = typeof Discount.Type;

/**
 * Amounts that Overrides put on Lines in place of the ones pricing works
 * out (ADR 0009). The Minimum charge is worked out from the table time in
 * force, and the discount, service charge, tax and total rounding from
 * every amount in force.
 */
export interface LineAmounts {
  /** By the table time Line's Segment: its place in time order, from 0. */
  readonly tableTime: ReadonlyMap<number, number>;
  readonly package: Option.Option<number>;
  readonly minimumCharge: Option.Option<number>;
}

/** No Line Overrides: every Line at the amount pricing works out. */
export const noLineAmounts: LineAmounts = {
  tableTime: new Map(),
  package: Option.none(),
  minimumCharge: Option.none(),
};

/** Everything a Bill is priced from. */
export interface BillInput {
  /**
   * The Venue's pricing settings in force when the Bill is priced. They
   * price the Orders, discount, service charge, tax and total rounding until
   * the Bill is paid, and the table time unless `tableTimeSettings` has some.
   */
  readonly settings: PricingSettings;
  /**
   * The pricing settings a stopped Session's table time was priced with, at
   * the stop or at an Override of its times. They price the table time, the
   * Package and the Minimum charge (steps 1 to 5), so a later change to the
   * Venue settings never reprices them. None prices them with `settings`, as
   * the estimate of a running Session does.
   */
  readonly tableTimeSettings: Option.Option<PricingSettings>;
  readonly rateRules: ReadonlyMap<TableTypeId, RateRules>;
  /** The Session's terms, or a Counter sale's, which has no Session. */
  readonly session: SessionTerms | CounterSaleTerms;
  /**
   * Each Segment of the Session. Pricing puts them in time order. A Counter
   * sale has none, and any given are ignored.
   */
  readonly segments: readonly Segment[];
  readonly orders: readonly Order[];
  readonly discount: Option.Option<Discount>;
  /**
   * Line Overrides in force. None prices every Line as worked out, as the
   * stop and the Board's estimate do.
   */
  readonly lineAmounts?: LineAmounts;
}

/** A Bill with a Session, the only kind that has table time. */
type SessionBillInput = BillInput & { readonly session: SessionTerms };

const isSessionBill = (input: BillInput): input is SessionBillInput =>
  input.session.kind !== "counter-sale";

/** A stretch of billed play at one hourly rate. */
export interface PricedPiece {
  readonly startedAt: DateTime.Utc;
  readonly endedAt: DateTime.Utc;
  /** Minutes played. */
  readonly minutes: number;
  /** Minutes billed, after the Session's rounding. */
  readonly billedMinutes: number;
  readonly hourlyRate: Rupiah;
  readonly amount: number;
}

/** Table time billed for one Segment: all of it, or the part after a Package. */
export interface TableTimeLine {
  readonly kind: "table-time";
  readonly label: string;
  readonly amount: number;
  /** The Segment's place in time order, from 0. */
  readonly segment: number;
  readonly tableTypeId: TableTypeId;
  readonly minutes: number;
  readonly billedMinutes: number;
  readonly pieces: readonly PricedPiece[];
  /**
   * What pricing worked out, when a Line Override put `amount` in its
   * place. None without one.
   */
  readonly recordedAmount: Option.Option<number>;
}

export interface PackageLine {
  readonly kind: "package";
  readonly label: string;
  readonly amount: number;
  /** Minutes the Package covered. */
  readonly minutes: number;
  /** Minutes the Package holds. */
  readonly packageMinutes: number;
  /** The Package's price, when a Line Override put `amount` in its place. */
  readonly recordedAmount: Option.Option<number>;
}

/** What the Minimum charge adds on top of table time. */
export interface MinimumChargeLine {
  readonly kind: "minimum-charge";
  readonly label: string;
  readonly amount: number;
  readonly minimumCharge: Rupiah;
  /** Table time before the Minimum charge, as in force. */
  readonly tableTime: number;
  /**
   * The top-up pricing worked out, when a Line Override put `amount` in its
   * place, such as 0 to skip the Minimum charge.
   */
  readonly recordedAmount: Option.Option<number>;
}

export interface OrderLine {
  readonly kind: "order";
  readonly label: string;
  /** Zero for a voided Order. */
  readonly amount: number;
  readonly quantity: number;
  readonly unitPrice: Rupiah;
  readonly voided: boolean;
}

/** A negative amount, split between table time and Orders. */
export interface DiscountLine {
  readonly kind: "discount";
  readonly label: string;
  readonly amount: number;
  readonly onTableTime: number;
  readonly onOrders: number;
}

export interface ServiceChargeLine {
  readonly kind: "service-charge";
  readonly label: string;
  readonly amount: number;
  readonly base: number;
  readonly rate: BasisPoints;
}

/** Tax added on top, or, when prices include it, shown but not added. */
export interface TaxLine {
  readonly kind: "tax";
  readonly label: string;
  readonly amount: number;
  readonly base: number;
  readonly rate: BasisPoints;
  readonly included: boolean;
}

/** What rounding the total adds or takes away. */
export interface TotalRoundingLine {
  readonly kind: "total-rounding";
  readonly label: string;
  readonly amount: number;
}

/** One row of a Bill. */
export type Line =
  | TableTimeLine
  | PackageLine
  | MinimumChargeLine
  | OrderLine
  | DiscountLine
  | ServiceChargeLine
  | TaxLine
  | TotalRoundingLine;

/**
 * A priced Session or Counter sale. The total is the sum of every Line's amount, except tax
 * that prices already include.
 */
export interface Bill {
  readonly lines: readonly Line[];
  /** Table time with the Package and the Minimum charge, before discount. */
  readonly tableTime: number;
  /** Orders that are not voided, before discount. */
  readonly orders: number;
  readonly total: number;
}

/** A piece of play, with where it came from. */
interface Span {
  readonly segment: number;
  readonly tableTypeId: TableTypeId;
  readonly start: EpochMinute;
  readonly end: EpochMinute;
  readonly minutes: number;
  readonly hourlyRate: number;
}

interface BilledSpan extends Span {
  readonly billedMinutes: number;
}

const sum = (values: readonly number[]) =>
  values.reduce((total, value) => total + value, 0);

const minutesOf = (spans: readonly Span[]) =>
  sum(spans.map((span) => span.minutes));

const rulesFor = (
  rateRules: ReadonlyMap<TableTypeId, RateRules>,
  tableTypeId: TableTypeId
) => {
  const rules = rateRules.get(tableTypeId);

  if (rules === undefined) {
    throw new Error(`No Rate rules for Table type ${tableTypeId}`);
  }

  return rules;
};

/** Step 1: every Segment split by Time window, in time order. */
const playedSpans = (input: SessionBillInput): readonly Span[] =>
  input.segments
    .toSorted((a, b) => toEpochMinute(a.startedAt) - toEpochMinute(b.startedAt))
    .flatMap((segment, index) =>
      splitByTimeWindows(
        toEpochMinute(segment.startedAt),
        toEpochMinute(segment.endedAt),
        segment.rateRules ?? rulesFor(input.rateRules, segment.tableTypeId),
        input.settings
      ).map((piece) => ({
        ...piece,
        segment: index,
        tableTypeId: segment.tableTypeId,
        minutes: piece.end - piece.start,
      }))
    );

/**
 * The Table type of the Session's first Segment. A Segment shorter than a
 * minute has no spans, so it comes from the Segments, not the spans.
 */
const firstTableType = (input: SessionBillInput) =>
  input.segments.toSorted(
    (a, b) => toEpochMinute(a.startedAt) - toEpochMinute(b.startedAt)
  )[0]?.tableTypeId;

/**
 * The spans a Package can cover, and the spans after a move to another Table
 * type when the Package ends at that move. A move to another Table type
 * within the first minute leaves the Package nothing to cover.
 */
const splitAtPackageEnd = (spans: readonly Span[], input: SessionBillInput) => {
  const firstType = firstTableType(input);

  const moved =
    input.settings.packageOnMove === "ends-at-move"
      ? spans.findIndex((span) => span.tableTypeId !== firstType)
      : -1;

  return moved === -1
    ? { withPackage: spans, afterMove: [] }
    : { withPackage: spans.slice(0, moved), afterMove: spans.slice(moved) };
};

/** Step 2: the minutes a Package covers, from the start of play. */
const packageCovers = (
  spans: readonly Span[],
  terms: PackageTerms,
  input: SessionBillInput
) =>
  Math.min(
    terms.minutes,
    minutesOf(splitAtPackageEnd(spans, input).withPackage)
  );

/** The spans left after the first `minutes` of play. */
const afterFirst = (
  spans: readonly Span[],
  minutes: number
): readonly Span[] => {
  const kept: Span[] = [];
  let skip = minutes;

  for (const span of spans) {
    if (skip >= span.minutes) {
      skip -= span.minutes;
    } else {
      kept.push({
        ...span,
        start: span.start + skip,
        minutes: span.minutes - skip,
      });
      skip = 0;
    }
  }

  return kept;
};

/** Groups spans that follow each other by Segment. */
const bySegment = <S extends Span>(
  spans: readonly S[]
): readonly (readonly [S, ...S[]])[] => {
  const groups: [S, ...S[]][] = [];

  for (const span of spans) {
    const last = groups.at(-1);

    if (last?.[0].segment === span.segment) {
      last.push(span);
    } else {
      groups.push([span]);
    }
  }

  return groups;
};

/** One span per Segment at the Package's own rate, with no window split. */
const atPackageRate = (
  spans: readonly Span[],
  hourlyRate: number
): readonly Span[] =>
  bySegment(spans).map((group) => ({
    ...group[0],
    end: group.at(-1)?.end ?? group[0].end,
    minutes: minutesOf(group),
    hourlyRate,
  }));

/**
 * The time that the Bill prices by the minute. Overtime on the Package's Table
 * type follows the Package overtime setting. Time after the Package ends at a
 * move to another Table type is priced by that Table type's Rate rules.
 */
const billableSpans = (
  input: SessionBillInput,
  spans: readonly Span[]
): readonly Span[] => {
  if (input.session.kind === "open") {
    return spans;
  }

  const terms = input.session.package;
  const { withPackage, afterMove } = splitAtPackageEnd(spans, input);

  const overtime = afterFirst(withPackage, packageCovers(spans, terms, input));

  return [
    ...(input.settings.packageOvertime === "package-rate"
      ? atPackageRate(overtime, terms.hourlyRate)
      : overtime),
    ...afterMove,
  ];
};

/**
 * Step 3: rounds the billable minutes of the whole Session. Extra minutes go
 * to the last piece. Removed minutes come off the last pieces, so a piece
 * never bills fewer than zero minutes.
 */
const roundSpans = (
  spans: readonly Span[],
  settings: PricingSettings
): readonly BilledSpan[] => {
  const played = minutesOf(spans);
  const extra = roundBillableMinutes(played, settings) - played;
  const lastIndex = spans.length - 1;

  if (extra >= 0) {
    return spans.map((span, index) => ({
      ...span,
      billedMinutes: span.minutes + (index === lastIndex ? extra : 0),
    }));
  }

  const billed: BilledSpan[] = [];
  let remove = -extra;

  for (const span of spans.toReversed()) {
    const removed = Math.min(remove, span.minutes);
    remove -= removed;
    billed.unshift({ ...span, billedMinutes: span.minutes - removed });
  }

  return billed;
};

const pricedPiece = (span: BilledSpan): PricedPiece => ({
  startedAt: fromEpochMinute(span.start),
  endedAt: fromEpochMinute(span.end),
  minutes: span.minutes,
  billedMinutes: span.billedMinutes,
  hourlyRate: span.hourlyRate,
  amount: priceOfMinutes(span.hourlyRate, span.billedMinutes),
});

const tableTimeLines = (
  spans: readonly BilledSpan[],
  label: string
): readonly TableTimeLine[] =>
  bySegment(spans).map((group) => {
    const pieces = group.map(pricedPiece);

    return {
      kind: "table-time",
      label,
      amount: sum(pieces.map((piece) => piece.amount)),
      segment: group[0].segment,
      tableTypeId: group[0].tableTypeId,
      minutes: sum(pieces.map((piece) => piece.minutes)),
      billedMinutes: sum(pieces.map((piece) => piece.billedMinutes)),
      pieces,
      recordedAmount: Option.none(),
    };
  });

const packageLines = (
  input: SessionBillInput,
  spans: readonly Span[]
): readonly PackageLine[] =>
  input.session.kind === "package"
    ? [
        {
          kind: "package",
          label: "Package",
          amount: input.session.package.price,
          minutes: packageCovers(spans, input.session.package, input),
          packageMinutes: input.session.package.minutes,
          recordedAmount: Option.none(),
        },
      ]
    : [];

/** Step 4: tops table time up to the Minimum charge, where it applies. */
const minimumChargeLines = (
  input: SessionBillInput,
  tableTime: number
): readonly MinimumChargeLine[] => {
  const { minimumCharge, minimumChargeAppliesTo } = input.settings;

  const applies =
    minimumChargeAppliesTo === "all-sessions" || input.session.kind === "open";

  return applies && tableTime < minimumCharge
    ? [
        {
          kind: "minimum-charge",
          label: "Minimum charge",
          amount: minimumCharge - tableTime,
          minimumCharge,
          tableTime,
          recordedAmount: Option.none(),
        },
      ]
    : [];
};

/** A Line at the amount an Override put in its place, if there is one. */
const overridden = <L extends TableTimeLine | PackageLine | MinimumChargeLine>(
  line: L,
  amount: Option.Option<number>
): L =>
  Option.match(amount, {
    onNone: () => line,
    onSome: (inForce) => ({
      ...line,
      amount: inForce,
      recordedAmount: Option.some(line.amount),
    }),
  });

/**
 * Steps 1 to 4: the Lines for table time, each at the amount an Override
 * put in its place, if any. The Minimum charge tops up the table time in
 * force.
 */
const tableLines = (input: SessionBillInput): readonly Line[] => {
  const amounts = input.lineAmounts ?? noLineAmounts;
  const spans = playedSpans(input);
  const billed = roundSpans(billableSpans(input, spans), input.settings);

  const timeLines: readonly Line[] = [
    ...packageLines(input, spans).map((line) =>
      overridden(line, amounts.package)
    ),
    ...tableTimeLines(
      billed,
      input.session.kind === "open" ? "Table time" : "Overtime"
    ).map((line) =>
      overridden(
        line,
        Option.fromUndefinedOr(amounts.tableTime.get(line.segment))
      )
    ),
  ];

  return [
    ...timeLines,
    ...minimumChargeLines(input, sum(timeLines.map((line) => line.amount))).map(
      (line) => overridden(line, amounts.minimumCharge)
    ),
  ];
};

/** Step 5: every Order. A voided Order is listed for zero. */
const orderLines = (orders: readonly Order[]): readonly OrderLine[] =>
  orders.map((order) => ({
    kind: "order",
    label: order.label,
    amount: order.voided ? 0 : order.quantity * order.unitPrice,
    quantity: order.quantity,
    unitPrice: order.unitPrice,
    voided: order.voided,
  }));

interface Subtotals {
  readonly tableTime: number;
  readonly orders: number;
}

/**
 * The discount, split between table time and Orders in proportion to them,
 * rounded half up, with the remainder on Orders. An amount never exceeds the
 * subtotal.
 */
const discountOf = (discount: Discount, subtotals: Subtotals) => {
  const subtotal = subtotals.tableTime + subtotals.orders;

  const amount =
    "percent" in discount
      ? percentOf(subtotal, discount.percent)
      : Math.min(discount.amount, subtotal);

  const onTableTime =
    subtotal === 0 ? 0 : divideHalfUp(amount * subtotals.tableTime, subtotal);

  return { amount, onTableTime, onOrders: amount - onTableTime };
};

const discountLabel = (discount: Discount) =>
  "percent" in discount
    ? `Discount ${formatPercent(discount.percent)}`
    : "Discount";

const serviceBase = (settings: PricingSettings, discounted: Subtotals) => {
  const bases = {
    "table-and-orders": discounted.tableTime + discounted.orders,
    table: discounted.tableTime,
    orders: discounted.orders,
  } as const;

  return bases[settings.serviceChargeAppliesTo];
};

/** Step 6: the discount, then the service charge, then tax. */
const chargeLines = (
  input: BillInput,
  subtotals: Subtotals
): readonly Line[] => {
  const { settings } = input;

  const discount = Option.map(input.discount, (given) => ({
    given,
    ...discountOf(given, subtotals),
  }));

  const onTableTime = Option.match(discount, {
    onNone: () => 0,
    onSome: (found) => found.onTableTime,
  });

  const onOrders = Option.match(discount, {
    onNone: () => 0,
    onSome: (found) => found.onOrders,
  });

  const discounted = {
    tableTime: subtotals.tableTime - onTableTime,
    orders: subtotals.orders - onOrders,
  };

  const base = serviceBase(settings, discounted);
  const service = percentOf(base, settings.serviceCharge);

  const taxBase =
    discounted.tableTime +
    discounted.orders +
    (settings.taxIncludesServiceCharge ? service : 0);

  const tax = settings.pricesIncludeTax
    ? containedTax(taxBase, settings.tax)
    : percentOf(taxBase, settings.tax);

  const includedLabel = settings.pricesIncludeTax ? " (included)" : "";

  return [
    ...Option.toArray(discount).map((found): DiscountLine => ({
      kind: "discount",
      label: discountLabel(found.given),
      // 0 - 0 is 0, where -0 would be -0.
      amount: 0 - found.amount,
      onTableTime: found.onTableTime,
      onOrders: found.onOrders,
    })),
    ...(settings.serviceCharge > 0
      ? [
          {
            kind: "service-charge",
            label: `Service charge ${formatPercent(settings.serviceCharge)}`,
            amount: service,
            base,
            rate: settings.serviceCharge,
          } satisfies ServiceChargeLine,
        ]
      : []),
    ...(settings.tax > 0
      ? [
          {
            kind: "tax",
            label: `Tax ${formatPercent(settings.tax)}${includedLabel}`,
            amount: tax,
            base: taxBase,
            rate: settings.tax,
            included: settings.pricesIncludeTax,
          } satisfies TaxLine,
        ]
      : []),
  ];
};

const countsTowardTotal = (line: Line) =>
  !(line.kind === "tax" && line.included);

/** Step 7: rounds the total to the nearest unit, halves up. */
const totalRoundingLines = (
  settings: PricingSettings,
  unrounded: number
): readonly TotalRoundingLine[] => {
  if (settings.totalRounding === "none") {
    return [];
  }

  const unit = settings.totalRounding;
  const rounded = divideHalfUp(unrounded, unit) * unit;

  return rounded === unrounded
    ? []
    : [
        {
          kind: "total-rounding",
          label: "Rounding",
          amount: rounded - unrounded,
        },
      ];
};

const totalOf = (lines: readonly Line[]) =>
  sum(lines.flatMap((line) => (countsTowardTotal(line) ? [line.amount] : [])));

/**
 * Prices a Session or a Counter sale, as in "How pricing works" in
 * docs/product.md. Each step rounds to the nearest rupiah, halves up. A
 * Counter sale skips steps 1 to 5: it has only Orders, then the discount,
 * service charge, tax and total rounding. A stopped Session's table time is
 * priced with `tableTimeSettings`, the settings it was priced with at the
 * stop, and everything after it with `settings`, the ones in force now.
 *
 * It throws when a Segment's Table type has no Rate rules, or Rate rules that
 * leave a gap or overlap. Validate Rate rules before saving them.
 */
export const computeBill = (input: BillInput): Bill => {
  // A Counter sale has no table time, so no Minimum charge either.
  const table = isSessionBill(input)
    ? tableLines({
        ...input,
        settings: Option.getOrElse(
          input.tableTimeSettings,
          () => input.settings
        ),
      })
    : [];

  const orders = orderLines(input.orders);

  const subtotals = {
    tableTime: sum(table.map((line) => line.amount)),
    orders: sum(orders.map((line) => line.amount)),
  };

  const priced = [...table, ...orders, ...chargeLines(input, subtotals)];

  const lines = [
    ...priced,
    ...totalRoundingLines(input.settings, totalOf(priced)),
  ];

  return { lines, ...subtotals, total: totalOf(lines) };
};
