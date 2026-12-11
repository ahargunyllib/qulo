import { describe, expect, it } from "vite-plus/test";

import {
  containedTax,
  divideHalfUp,
  formatPercent,
  percentOf,
  priceOfMinutes,
  roundBillableMinutes,
} from "../src/index.ts";
import type { RoundingDirection } from "../src/index.ts";

describe("half-up rounding", () => {
  it.each([
    ["an exact quotient", divideHalfUp(120, 60), 2],
    ["below a half rounds down", divideHalfUp(89, 60), 1],
    ["a half rounds up", divideHalfUp(90, 60), 2],
    ["above a half rounds up", divideHalfUp(91, 60), 2],
    ["0.5 rupiah of table time rounds up", priceOfMinutes(30, 1), 1],
    ["2.5 rupiah of table time rounds up", priceOfMinutes(150, 1), 3],
    ["7 minutes at Rp25,000 is Rp2,916.67", priceOfMinutes(25_000, 7), 2917],
    [
      "47 minutes at Rp40,000 is Rp31,333.33",
      priceOfMinutes(40_000, 47),
      31_333,
    ],
    ["10% of Rp15,005 is Rp1,500.50", percentOf(15_005, 1000), 1501],
    ["11% of Rp64,350 is Rp7,078.50", percentOf(64_350, 1100), 7079],
    ["tax inside Rp111 at 11% is exactly Rp11", containedTax(111, 1100), 11],
    ["tax inside Rp3 at 100% is Rp1.50", containedTax(3, 10_000), 2],
    [
      "tax inside Rp65,000 at 11% is Rp6,441.44",
      containedTax(65_000, 1100),
      6441,
    ],
  ])("%s", (_, actual, expected) => {
    expect(actual).toBe(expected);
  });
});

describe(formatPercent, () => {
  it.each([
    [0, "0%"],
    [1100, "11%"],
    [1050, "10.5%"],
    [1005, "10.05%"],
    [10_000, "100%"],
  ])("%i basis points is %s", (rate, expected) => {
    expect(formatPercent(rate)).toBe(expected);
  });
});

interface RoundingRow {
  readonly minutes: number;
  readonly step: number;
  readonly direction: RoundingDirection;
  readonly grace: number;
  readonly expected: number;
}

describe(roundBillableMinutes, () => {
  it.each<RoundingRow>([
    { minutes: 77, step: 15, direction: "up", grace: 0, expected: 90 },
    { minutes: 75, step: 15, direction: "up", grace: 0, expected: 75 },
    { minutes: 0, step: 15, direction: "up", grace: 0, expected: 0 },
    { minutes: 1, step: 15, direction: "up", grace: 0, expected: 15 },
    { minutes: 77, step: 15, direction: "down", grace: 0, expected: 75 },
    { minutes: 89, step: 15, direction: "down", grace: 0, expected: 75 },
    { minutes: 82, step: 15, direction: "nearest", grace: 0, expected: 75 },
    { minutes: 83, step: 15, direction: "nearest", grace: 0, expected: 90 },
    { minutes: 75, step: 10, direction: "nearest", grace: 0, expected: 80 },
    { minutes: 74, step: 10, direction: "nearest", grace: 0, expected: 70 },
    { minutes: 77, step: 1, direction: "up", grace: 0, expected: 77 },
    { minutes: 77, step: 60, direction: "up", grace: 0, expected: 120 },
    { minutes: 80, step: 15, direction: "up", grace: 5, expected: 75 },
    { minutes: 81, step: 15, direction: "up", grace: 5, expected: 90 },
    { minutes: 81, step: 15, direction: "nearest", grace: 5, expected: 75 },
    { minutes: 74, step: 15, direction: "up", grace: 14, expected: 60 },
    { minutes: 5, step: 15, direction: "up", grace: 5, expected: 0 },
  ])(
    "$minutes minutes, step $step, $direction, grace $grace: $expected",
    ({ minutes, step, direction, grace, expected }) => {
      expect(
        roundBillableMinutes(minutes, {
          roundingStep: step,
          roundingDirection: direction,
          graceMinutes: grace,
        })
      ).toBe(expected);
    }
  );
});
