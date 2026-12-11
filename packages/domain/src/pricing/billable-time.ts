import type { PricingSettings } from "./settings.ts";

type RoundingSettings = Pick<
  PricingSettings,
  "roundingStep" | "roundingDirection" | "graceMinutes"
>;

/**
 * Rounds played minutes to the Rounding step.
 *
 * Minutes past the last whole step that are within the grace are not billed.
 * Past the grace, the direction applies: up, down, or to the nearest step,
 * where half a step rounds up.
 */
export const roundBillableMinutes = (
  minutes: number,
  settings: RoundingSettings
): number => {
  const step = settings.roundingStep;
  const past = minutes % step;
  const whole = minutes - past;

  if (past === 0 || past <= settings.graceMinutes) {
    return whole;
  }

  const roundsUp =
    settings.roundingDirection === "up" ||
    (settings.roundingDirection === "nearest" && 2 * past >= step);

  return roundsUp ? whole + step : whole;
};
