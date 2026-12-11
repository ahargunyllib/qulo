import { DateTime, Schema } from "effect";

import {
  BusinessDayCutoff,
  defaultBusinessDayCutoff,
} from "../business-day.ts";
import { BasisPoints, Rupiah } from "./money.ts";

/** Which way billable time rounds to the Rounding step. */
export const RoundingDirection = Schema.Literals(["up", "nearest", "down"]);

export type RoundingDirection = typeof RoundingDirection.Type;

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

/** Minutes that billable time rounds to, from 1 to 60. */
export const RoundingStep = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 60 })
);

/** Every Venue setting that pricing reads (ADR 0008). */
export const PricingSettings = Schema.Struct({
  timeZone: Schema.TimeZoneNamedFromString,
  /** Where a Business day starts, and so where a Special date starts. */
  businessDayCutoff: BusinessDayCutoff,
  roundingStep: RoundingStep,
  roundingDirection: RoundingDirection,
  /** Minutes past the last whole step that are not billed, below the step. */
  graceMinutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  minimumCharge: Rupiah,
  minimumChargeAppliesTo: MinimumChargeScope,
  packageOvertime: PackageOvertime,
  packageOnMove: PackageOnMove,
  serviceCharge: BasisPoints,
  serviceChargeAppliesTo: ServiceChargeScope,
  tax: BasisPoints,
  pricesIncludeTax: Schema.Boolean,
  taxIncludesServiceCharge: Schema.Boolean,
  totalRounding: TotalRounding,
}).check(
  Schema.makeFilter((settings) =>
    settings.graceMinutes < settings.roundingStep
      ? undefined
      : {
          path: ["graceMinutes"],
          issue: "Grace minutes must be fewer than the Rounding step",
        }
  )
);

export type PricingSettings = typeof PricingSettings.Type;

/** The answers that setup selects for a new Venue (docs/product.md). */
export const suggestedPricingSettings: PricingSettings = {
  timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Jakarta"),
  businessDayCutoff: defaultBusinessDayCutoff,
  roundingStep: 15,
  roundingDirection: "up",
  graceMinutes: 0,
  minimumCharge: 0,
  minimumChargeAppliesTo: "open-sessions",
  packageOvertime: "rate-rules",
  packageOnMove: "keeps-counting",
  serviceCharge: 0,
  serviceChargeAppliesTo: "table-and-orders",
  tax: 0,
  pricesIncludeTax: false,
  taxIncludesServiceCharge: true,
  totalRounding: "none",
};
