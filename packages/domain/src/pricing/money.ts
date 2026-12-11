import { Schema } from "effect";

/** An amount of money in whole rupiah, never negative. */
export const Rupiah = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export type Rupiah = typeof Rupiah.Type;

/** A percentage in whole basis points, from 0% to 100%. 11% is 1100. */
export const BasisPoints = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 10_000 })
);

export type BasisPoints = typeof BasisPoints.Type;

const wholeBasis = 10_000;

/**
 * `numerator / denominator` rounded to the nearest whole number, halves up.
 * Both must be whole numbers, the numerator not negative and the denominator
 * positive, so the result is exact.
 */
export const divideHalfUp = (numerator: number, denominator: number) =>
  Math.floor((2 * numerator + denominator) / (2 * denominator));

/** A share of an amount, such as 11% of Rp10,000, rounded half up. */
export const percentOf = (amount: Rupiah, rate: BasisPoints) =>
  divideHalfUp(amount * rate, wholeBasis);

/**
 * The tax already inside a tax-inclusive amount: `amount × rate / (100% +
 * rate)`, rounded half up.
 */
export const containedTax = (amount: Rupiah, rate: BasisPoints) =>
  divideHalfUp(amount * rate, wholeBasis + rate);

/** The price of some minutes at an hourly rate, rounded half up. */
export const priceOfMinutes = (hourlyRate: Rupiah, minutes: number) =>
  divideHalfUp(hourlyRate * minutes, 60);

/** Basis points as a percentage for a label: 1100 is "11%", 1050 "10.5%". */
export const formatPercent = (rate: BasisPoints) => {
  const whole = Math.floor(rate / 100);

  const fraction = String(rate % 100)
    .padStart(2, "0")
    .replace(/0+$/u, "");

  return fraction === "" ? `${whole}%` : `${whole}.${fraction}%`;
};
