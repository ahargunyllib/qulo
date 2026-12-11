import { Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { RateRulesFields, SpecialDate, TimeWindow } from "../src/index.ts";
import {
  daysText,
  describeRateRuleProblems,
  formatLocalDate,
  LocalDate,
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
      everyDay("No rate on DAY from 06:00 to 10:00."),
    ],
    [
      "an overlap every evening",
      week(daily("10:00", "18:00"), daily("17:00", "10:00")),
      everyDay("More than one rate on DAY from 17:00 to 18:00."),
    ],
    ["no windows at all", week(), everyDay("No rate on DAY all day.")],
    [
      "a missing Sunday",
      week({ ...daily("00:00", "00:00"), days: weekdays.slice(0, 6) }),
      ["No rate on Sunday all day."],
    ],
    [
      "a gap from Sunday night into Monday morning",
      week(daily("06:00", "22:00"), {
        ...daily("22:00", "06:00"),
        days: weekdays.slice(0, 6),
      }),
      [
        "No rate on Monday from 00:00 to 06:00.",
        "No rate on Sunday from 22:00 to midnight.",
      ],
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
      [
        "No rate on 25 December 2026 from 00:00 to 10:00.",
        "No rate on 25 December 2026 from 18:00 to midnight.",
      ],
    ],
    [
      "a Special date entered twice",
      withDates(
        onDate("2026-12-25", ["00:00", "00:00"]),
        onDate("2026-12-25", ["12:00", "13:00"])
      ),
      ["More than one rate on 25 December 2026 from 12:00 to 13:00."],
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
      message: "No rate on Monday from 23:00 to midnight.",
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

describe(describeRateRuleProblems, () => {
  it.each<readonly [string, RateRulesFields, readonly string[]]>([
    ["rules that cover the week", regularRules, []],
    [
      "a gap every morning, as one sentence",
      week(daily("10:00", "18:00"), daily("18:00", "06:00")),
      ["No rate every day from 06:00 to 10:00."],
    ],
    [
      "an overlap on weekdays and a gap at the weekend",
      week(
        { ...daily("00:00", "00:00"), days: weekdays.slice(0, 5) },
        { ...daily("12:00", "14:00"), days: weekdays.slice(0, 5) },
        { ...daily("10:00", "00:00"), days: weekdays.slice(5) }
      ),
      [
        "More than one rate on Monday to Friday from 12:00 to 14:00.",
        "No rate on Saturday and Sunday from 00:00 to 10:00.",
      ],
    ],
    [
      "a missing day in the middle of the week",
      week({
        ...daily("00:00", "00:00"),
        days: weekdays.filter((day) => day !== "wednesday"),
      }),
      ["No rate on Wednesday all day."],
    ],
    [
      "a Special date's gaps, each on its own",
      withDates(onDate("2026-12-25", ["10:00", "18:00"])),
      [
        "No rate on 25 December 2026 from 00:00 to 10:00.",
        "No rate on 25 December 2026 from 18:00 to midnight.",
      ],
    ],
  ])("describes %s", (_, rules, expected) => {
    expect(describeRateRuleProblems(validateRateRules(rules))).toStrictEqual(
      expected
    );
  });
});

describe(daysText, () => {
  it.each<readonly [readonly (typeof weekdays)[number][], string]>([
    [weekdays, "every day"],
    [["monday"], "on Monday"],
    [["saturday", "sunday"], "on Saturday and Sunday"],
    [weekdays.slice(0, 5), "on Monday to Friday"],
    [["friday", "monday", "wednesday"], "on Monday, Wednesday and Friday"],
    [
      ["monday", "tuesday", "wednesday", "saturday"],
      "on Monday to Wednesday and Saturday",
    ],
  ])("names %j as %s", (days, expected) => {
    expect(daysText(days)).toBe(expected);
  });
});

describe(formatLocalDate, () => {
  it.each([
    ["2026-12-25", "25 December 2026"],
    ["2027-01-01", "1 January 2027"],
  ])("writes %s as %s", (date, expected) => {
    expect(formatLocalDate(date)).toBe(expected);
  });
});

describe(LocalDate, () => {
  it.each(["2026-12-25", "2028-02-29"])("takes %s", (date) => {
    expect(Schema.decodeUnknownResult(LocalDate)(date)).toStrictEqual(
      Result.succeed(date)
    );
  });

  it.each(["2026-02-30", "2026-13-01", "2026-00-10", "2026-12-32"])(
    "refuses %s as not a real date",
    (date) => {
      expect(
        Result.isFailure(Schema.decodeUnknownResult(LocalDate)(date))
      ).toBeTruthy();
    }
  );
});
