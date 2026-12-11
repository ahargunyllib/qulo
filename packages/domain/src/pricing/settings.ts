import { Struct } from "effect";

import {
  graceBelowStep,
  suggestedVenueSettings,
  VenueSettings,
} from "../venue-settings.ts";

/** The Venue settings that pricing reads. Each one is defined once, in `VenueSettings`. */
export const pricingSettingKeys = [
  "timeZone",
  "businessDayCutoff",
  "roundingStep",
  "roundingDirection",
  "graceMinutes",
  "minimumCharge",
  "minimumChargeAppliesTo",
  "packageOvertime",
  "packageOnMove",
  "serviceCharge",
  "serviceChargeAppliesTo",
  "tax",
  "pricesIncludeTax",
  "taxIncludesServiceCharge",
  "totalRounding",
] as const;

/**
 * Every Venue setting that pricing reads (ADR 0008): a part of
 * `VenueSettings`, so a Venue's settings price a Bill as they are.
 */
export const PricingSettings = VenueSettings.mapFields(
  Struct.pick(pricingSettingKeys)
).check(graceBelowStep);

export type PricingSettings = typeof PricingSettings.Type;

/** The suggested answers of the settings that pricing reads. */
export const suggestedPricingSettings: PricingSettings = Struct.pick(
  suggestedVenueSettings,
  pricingSettingKeys
);
