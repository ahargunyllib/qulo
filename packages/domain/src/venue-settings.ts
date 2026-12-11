import { DateTime, Option, Schema, Struct } from "effect";

import { BusinessDayCutoff, defaultBusinessDayCutoff } from "./business-day.ts";
import { BasisPoints, Rupiah } from "./pricing/money.ts";

// Every Venue setting (ADR 0008), grouped like the table in
// docs/product.md#venue-settings. Each one has a suggested answer, which setup
// selects for a new Venue.

/** Which way billable time rounds to the Rounding step. */
export const RoundingDirection = Schema.Literals(["up", "nearest", "down"]);

export type RoundingDirection = typeof RoundingDirection.Type;

/** Minutes that billable time rounds to, from 1 to 60. */
export const RoundingStep = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 60 })
);

/**
 * Minutes past the last whole step that are not billed. Always fewer than the
 * Rounding step, which the whole settings check.
 */
export const GraceMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 59 })
);

/**
 * Which Sessions the Minimum charge applies to. For `all-sessions`, the
 * Package price counts toward table time.
 */
export const MinimumChargeScope = Schema.Literals([
  "open-sessions",
  "all-sessions",
]);

export type MinimumChargeScope = typeof MinimumChargeScope.Type;

/**
 * How time after a Package is priced: by the Rate rules, split by Time window,
 * or at the Package's own hourly rate with no split. When the Package ends at
 * a move to another Table type, the time after the move is always priced by
 * that Table type's Rate rules.
 */
export const PackageOvertime = Schema.Literals(["rate-rules", "package-rate"]);

export type PackageOvertime = typeof PackageOvertime.Type;

/**
 * What a move to another Table type does to a Package.
 *
 * - `keeps-counting`: the Package minutes are used up across Segments in time
 *   order, whatever the Table type.
 * - `same-type-only`: the move Command refuses another Table type, so pricing
 *   behaves like `keeps-counting`.
 * - `ends-at-move`: the Package covers time only until the first move to
 *   another Table type. A move within the Table type keeps counting.
 */
export const PackageOnMove = Schema.Literals([
  "keeps-counting",
  "same-type-only",
  "ends-at-move",
]);

export type PackageOnMove = typeof PackageOnMove.Type;

/** How many minutes before a Package runs out the Board warns. 0 is no warning. */
export const PackageWarningMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 60 })
);

/** What the service charge applies to. */
export const ServiceChargeScope = Schema.Literals([
  "table-and-orders",
  "table",
  "orders",
]);

export type ServiceChargeScope = typeof ServiceChargeScope.Type;

/** The total rounded to the nearest Rp100, Rp500 or Rp1,000, or not at all. */
export const TotalRounding = Schema.Literals(["none", 100, 500, 1000]);

export type TotalRounding = typeof TotalRounding.Type;

/** A way to pay that a Venue accepts, by the name its cashiers see. */
export const PaymentMethodName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(30)
).pipe(Schema.brand("PaymentMethodName"));

export type PaymentMethodName = typeof PaymentMethodName.Type;

/** At most this many Payment methods, so the checkout buttons fit. */
export const maxPaymentMethods = 12;

/**
 * The Payment methods a Venue accepts, in the order checkout shows them. At
 * least one, and no two with the same name, ignoring case.
 */
export const PaymentMethods = Schema.Array(PaymentMethodName).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(maxPaymentMethods),
  Schema.makeFilter(
    (names: readonly string[]) =>
      new Set(names.map((name) => name.toLowerCase())).size === names.length,
    { expected: "Payment methods with different names" }
  )
);

/**
 * Which Business day a Correction counts toward in reports: the day the
 * Correction was made, or the day of the Bill it corrects.
 */
export const CorrectionReportDay = Schema.Literals([
  "correction-day",
  "bill-day",
]);

export type CorrectionReportDay = typeof CorrectionReportDay.Type;

/** One line of text a Receipt shows, or none. */
const receiptText = (maxLength: number) =>
  Schema.OptionFromNullOr(
    Schema.String.check(
      Schema.isTrimmed(),
      Schema.isMinLength(1),
      Schema.isMaxLength(maxLength)
    )
  );

/** The longest Receipt detail of each kind, in characters. */
export const receiptLimits = {
  receiptName: 80,
  receiptAddress: 200,
  receiptTaxId: 40,
  receiptFooter: 200,
} as const;

/**
 * Every Venue setting, one field each. Money is whole rupiah and every
 * percentage is whole basis points: 11% is 1100, so a rate has at most two
 * decimal places, such as 10.25%.
 */
export const venueSettingsFields = {
  // Time
  /** Used only to split Time windows, find the Business day and show times. */
  timeZone: Schema.TimeZoneNamedFromString,
  /** Where a Business day starts, and so where a Special date starts. */
  businessDayCutoff: BusinessDayCutoff,

  // Billable time
  roundingStep: RoundingStep,
  roundingDirection: RoundingDirection,
  graceMinutes: GraceMinutes,

  // Minimum charge
  /** Whole rupiah. 0 is no Minimum charge. */
  minimumCharge: Rupiah,
  minimumChargeAppliesTo: MinimumChargeScope,

  // Packages
  packageOvertime: PackageOvertime,
  packageOnMove: PackageOnMove,
  packageWarningMinutes: PackageWarningMinutes,

  // Service charge
  /** Basis points. 0 is no service charge. */
  serviceCharge: BasisPoints,
  serviceChargeAppliesTo: ServiceChargeScope,

  // Tax
  /** Basis points. 0 is no tax. */
  tax: BasisPoints,
  pricesIncludeTax: Schema.Boolean,
  taxIncludesServiceCharge: Schema.Boolean,

  // Total
  totalRounding: TotalRounding,

  // Payments
  paymentMethods: PaymentMethods,

  // Corrections
  correctionsCountToward: CorrectionReportDay,

  // Receipt. None shows nothing, except the name: none shows the Venue's name.
  receiptName: receiptText(receiptLimits.receiptName),
  receiptAddress: receiptText(receiptLimits.receiptAddress),
  receiptTaxId: receiptText(receiptLimits.receiptTaxId),
  receiptFooter: receiptText(receiptLimits.receiptFooter),
};

export type VenueSettingKey = keyof typeof venueSettingsFields;

/** Grace minutes must stay below the Rounding step, or no step would ever bill. */
export const graceBelowStep = Schema.makeFilter(
  (settings: {
    readonly graceMinutes: number;
    readonly roundingStep: number;
  }) =>
    settings.graceMinutes < settings.roundingStep
      ? undefined
      : {
          path: ["graceMinutes"],
          issue: "Grace minutes must be fewer than the Rounding step",
        }
);

/** Every Venue setting a Venue has chosen (ADR 0008). */
export const VenueSettings =
  Schema.Struct(venueSettingsFields).check(graceBelowStep);

export type VenueSettings = typeof VenueSettings.Type;

/** The answers setup selects for a new Venue (docs/product.md#venue-settings). */
export const suggestedVenueSettings: VenueSettings = {
  timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Jakarta"),
  businessDayCutoff: defaultBusinessDayCutoff,
  roundingStep: 15,
  roundingDirection: "up",
  graceMinutes: 0,
  minimumCharge: 0,
  minimumChargeAppliesTo: "open-sessions",
  packageOvertime: "rate-rules",
  packageOnMove: "keeps-counting",
  packageWarningMinutes: 5,
  serviceCharge: 0,
  serviceChargeAppliesTo: "table-and-orders",
  tax: 0,
  pricesIncludeTax: false,
  taxIncludesServiceCharge: true,
  totalRounding: "none",
  paymentMethods: ["Cash", "QRIS", "E-wallet"].map((name) =>
    PaymentMethodName.make(name)
  ),
  correctionsCountToward: "correction-day",
  receiptName: Option.none(),
  receiptAddress: Option.none(),
  receiptTaxId: Option.none(),
  receiptFooter: Option.none(),
};

/** Some Venue settings: the ones a change touched, with their values. */
export const SomeVenueSettings = Schema.Struct(
  Struct.map(venueSettingsFields, Schema.optionalKey)
);

export type SomeVenueSettings = typeof SomeVenueSettings.Type;

const encodeSettings = Schema.encodeSync(VenueSettings);
const decodeSome = Schema.decodeUnknownSync(SomeVenueSettings);

/**
 * The settings whose values differ between `before` and `after`, with their
 * values on each side. Empty when nothing changed.
 */
export const changedSettings = (
  before: VenueSettings,
  after: VenueSettings
) => {
  const encodedBefore = encodeSettings(before);
  const encodedAfter = encodeSettings(after);

  const keys = Struct.keys(venueSettingsFields).filter(
    (key) =>
      JSON.stringify(encodedBefore[key]) !== JSON.stringify(encodedAfter[key])
  );

  return {
    keys,
    previous: decodeSome(Struct.pick(encodedBefore, keys)),
    changed: decodeSome(Struct.pick(encodedAfter, keys)),
  };
};
