import { Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { RateRulesFields, SpecialDate, TimeWindow } from "../src/index.ts";
import {
  RateRules,
  validateRateRules,
  weekdays,
  wholeWeekRateRules,
} from "../src/index.ts";
import { hm, regularRules } from "./pricing-fixtures.ts";

const daily = (
  start: string,
  end: string,
  hourlyRate = 30_000
): TimeWindow => ({
  days: weekdays,
  start: hm(start),
  end: hm(end),
  hourlyRate,
});

const week = (...weekly: readonly TimeWindow[]): RateRulesFields => ({
  weekly,
  specialDates: [],
});

const onDate = (
  date: string,
  ...windows: readonly (readonly [string, string])[]
): SpecialDate => ({
  date,
  windows: windows.map(([start, end]) => ({
    start: hm(start),
    end: hm(end),
    hourlyRate: 50_000,
  })),
});

const withDates = (
  ...specialDates: readonly SpecialDate[]
): RateRulesFields => ({
  ...regularRules,
  specialDates,
});

const everyDay = (text: string) =>
  [
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
    "Sunday",
  ].map((day) => text.replace("DAY", day));

describe(validateRateRules, () => {
  it.each<readonly [string, RateRulesFields, readonly string[]]>([
    ["day and night windows cover the week", regularRules, []],
    ["a new Table type covers the week", wholeWeekRateRules(30_000), []],
    [
      "a gap every morning",
      week(daily("10:00", "18:00"), daily("18:00", "06:00")),
      everyDay("Gap on DAY 06:00–10:00"),
    ],
    [
      "an overlap every evening",
      week(daily("10:00", "18:00"), daily("17:00", "10:00")),
      everyDay("Overlap on DAY 17:00–18:00"),
    ],
    ["no windows at all", week(), everyDay("Gap on DAY 00:00–24:00")],
    [
      "a missing Sunday",
      week({ ...daily("00:00", "00:00"), days: weekdays.slice(0, 6) }),
      ["Gap on Sunday 00:00–24:00"],
    ],
    [
      "a gap from Sunday night into Monday morning",
      week(daily("06:00", "22:00"), {
        ...daily("22:00", "06:00"),
        days: weekdays.slice(0, 6),
      }),
      ["Gap on Monday 00:00–06:00", "Gap on Sunday 22:00–24:00"],
    ],
    [
      "a Special date that covers its date",
      withDates(onDate("2026-12-25", ["00:00", "00:00"])),
      [],
    ],
    [
      "a Special date window that wraps within its date",
      withDates(onDate("2026-12-25", ["10:00", "18:00"], ["18:00", "10:00"])),
      [],
    ],
    [
      "a Special date with gaps",
      withDates(onDate("2026-12-25", ["10:00", "18:00"])),
      ["Gap on 2026-12-25 00:00–10:00", "Gap on 2026-12-25 18:00–24:00"],
    ],
    [
      "a Special date entered twice",
      withDates(
        onDate("2026-12-25", ["00:00", "00:00"]),
        onDate("2026-12-25", ["12:00", "13:00"])
      ),
      ["Overlap on 2026-12-25 12:00–13:00"],
    ],
    [
      "a Special date split across two entries",
      withDates(
        onDate("2026-12-31", ["00:00", "12:00"]),
        onDate("2026-12-31", ["12:00", "00:00"])
      ),
      [],
    ],
  ])("%s", (_, rules, expected) => {
    expect(
      validateRateRules(rules).map((found) => found.message)
    ).toStrictEqual(expected);
  });

  it("gives each problem its day and minutes", () => {
    expect(validateRateRules(week(daily("00:00", "23:00")))[0]).toStrictEqual({
      kind: "gap",
      scope: "week",
      day: "monday",
      start: hm("23:00"),
      end: 24 * 60,
      message: "Gap on Monday 23:00–24:00",
    });
  });
});

const decode = Schema.decodeUnknownResult(RateRules);

describe("the RateRules schema", () => {
  it.each([
    ["accepts rules that cover the week", regularRules, true],
    ["refuses a gap", week(daily("10:00", "18:00")), false],
    [
      "refuses an overlap",
      week(daily("00:00", "00:00"), daily("10:00", "11:00")),
      false,
    ],
    [
      "refuses a date that does not exist",
      withDates(onDate("2026-02-30", ["00:00", "00:00"])),
      false,
    ],
    [
      "refuses a minute past 23:59",
      week({ ...daily("00:00", "00:00"), end: 1440 }),
      false,
    ],
  ])("%s", (_, rules, accepted) => {
    expect(Result.isSuccess(decode(rules))).toBe(accepted);
  });
});
