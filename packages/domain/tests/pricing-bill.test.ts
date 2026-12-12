import { DateTime, Option } from "effect";
import { describe, expect, it, test } from "vite-plus/test";

import type { BillInput, PackageTerms, RateRules } from "../src/index.ts";
import {
  BusinessDayCutoff,
  weekdays,
  wholeWeekRateRules,
} from "../src/index.ts";
import {
  hm,
  local,
  order,
  play,
  price,
  regular,
  regularRules,
  settingsWith,
  summary,
  vip,
} from "./pricing-fixtures.ts";

interface Row {
  readonly name: string;
  readonly input: Partial<BillInput>;
  readonly lines: readonly string[];
  readonly total: number;
}

const checkRows = (table: readonly Row[]) => {
  test.each(table)("$name", ({ input, lines, total }) => {
    expect(summary(price(input))).toStrictEqual({ lines, total });
  });
};

describe("the worked example in docs/product.md", () => {
  it("costs Rp55,000", () => {
    expect(price().total).toBe(55_000);
  });

  it("bills the 13 extra minutes on the last piece", () => {
    const [line] = price().lines;
    expect(line?.kind === "table-time" ? line.pieces : []).toStrictEqual([
      {
        startedAt: local("2026-12-11 17:30"),
        endedAt: local("2026-12-11 18:00"),
        minutes: 30,
        billedMinutes: 30,
        hourlyRate: 30_000,
        amount: 15_000,
      },
      {
        startedAt: local("2026-12-11 18:00"),
        endedAt: local("2026-12-11 18:47"),
        minutes: 47,
        billedMinutes: 60,
        hourlyRate: 40_000,
        amount: 40_000,
      },
    ]);
  });
});

/** Each piece of the first Line as `minutes@rate`. */
const pieces = (input: Partial<BillInput>) =>
  price(input).lines.flatMap((line) =>
    line.kind === "table-time"
      ? line.pieces.map((piece) => `${piece.minutes}@${piece.hourlyRate}`)
      : []
  );

const midnightRules: RateRules = {
  weekly: [
    { days: weekdays, start: hm("10:00"), end: 0, hourlyRate: 30_000 },
    { days: weekdays, start: 0, end: hm("10:00"), hourlyRate: 40_000 },
  ],
  specialDates: [],
};

const weekendRules: RateRules = {
  weekly: [
    {
      days: ["monday", "tuesday", "wednesday", "thursday", "friday"],
      start: 0,
      end: 0,
      hourlyRate: 30_000,
    },
    { days: ["saturday", "sunday"], start: 0, end: 0, hourlyRate: 50_000 },
  ],
  specialDates: [],
};

/** Sunday 22:00 to Monday 02:00 crosses the end of the week. */
const sundayNightRules: RateRules = {
  weekly: [
    {
      days: ["tuesday", "wednesday", "thursday", "friday", "saturday"],
      start: 0,
      end: 0,
      hourlyRate: 30_000,
    },
    { days: ["monday"], start: hm("02:00"), end: 0, hourlyRate: 30_000 },
    { days: ["sunday"], start: 0, end: hm("22:00"), hourlyRate: 30_000 },
    {
      days: ["sunday"],
      start: hm("22:00"),
      end: hm("02:00"),
      hourlyRate: 70_000,
    },
  ],
  specialDates: [],
};

const christmas: RateRules = {
  ...regularRules,
  specialDates: [
    { date: "2026-12-25", windows: [{ start: 0, end: 0, hourlyRate: 50_000 }] },
  ],
};

/** On the date, 18:00 to 10:00 wraps to cover 00:00 to 10:00 as well. */
const christmasNights: RateRules = {
  ...regularRules,
  specialDates: [
    {
      date: "2026-12-25",
      windows: [
        { start: hm("10:00"), end: hm("18:00"), hourlyRate: 35_000 },
        { start: hm("18:00"), end: hm("10:00"), hourlyRate: 45_000 },
      ],
    },
  ],
};

/** 18:00 to 02:00 runs from New Year's Eve into New Year's Day. */
const newYearsEve: RateRules = {
  ...regularRules,
  specialDates: [
    {
      date: "2026-12-31",
      windows: [
        { start: hm("18:00"), end: hm("02:00"), hourlyRate: 100_000 },
        { start: hm("02:00"), end: hm("18:00"), hourlyRate: 30_000 },
      ],
    },
  ],
};

const rulesFor = (rules: RateRules) => new Map([[regular, rules]]);

interface SplitRow {
  readonly name: string;
  readonly input: Partial<BillInput>;
  readonly pieces: readonly string[];
}

describe("splitting a Segment by Time window", () => {
  it.each<SplitRow>([
    {
      name: "a window that crosses midnight is one piece",
      input: {
        segments: [play(regular, "2026-12-11 23:00", "2026-12-12 01:00")],
      },
      pieces: ["120@40000"],
    },
    {
      name: "a window that ends at midnight splits there",
      input: {
        rateRules: rulesFor(midnightRules),
        segments: [play(regular, "2026-12-11 23:00", "2026-12-12 01:00")],
      },
      pieces: ["60@30000", "60@40000"],
    },
    {
      name: "a window boundary splits the Segment",
      input: {
        segments: [play(regular, "2026-12-11 09:30", "2026-12-11 10:30")],
      },
      pieces: ["30@40000", "30@30000"],
    },
    {
      name: "a long Segment splits at every boundary",
      input: {
        segments: [play(regular, "2026-12-11 09:00", "2026-12-11 19:00")],
      },
      pieces: ["60@40000", "480@30000", "60@40000"],
    },
    {
      name: "Friday night into Saturday changes the day's rate",
      input: {
        rateRules: rulesFor(weekendRules),
        segments: [play(regular, "2026-12-11 23:00", "2026-12-12 01:00")],
      },
      pieces: ["60@30000", "60@50000"],
    },
    {
      name: "Sunday night into Monday wraps the week",
      input: {
        rateRules: rulesFor(sundayNightRules),
        segments: [play(regular, "2026-12-13 21:00", "2026-12-14 03:00")],
      },
      pieces: ["60@30000", "240@70000", "60@30000"],
    },
    {
      name: "a Special date replaces the weekly windows",
      input: {
        rateRules: rulesFor(christmas),
        segments: [play(regular, "2026-12-25 17:30", "2026-12-25 18:30")],
      },
      pieces: ["60@50000"],
    },
    {
      name: "a Special date starts at the Business day cutoff",
      input: {
        rateRules: rulesFor(christmas),
        segments: [play(regular, "2026-12-25 05:00", "2026-12-25 07:00")],
      },
      pieces: ["60@40000", "60@50000"],
    },
    {
      name: "a Special date covers the night after its date",
      input: {
        rateRules: rulesFor(christmas),
        segments: [play(regular, "2026-12-25 23:00", "2026-12-26 01:00")],
      },
      pieces: ["120@50000"],
    },
    {
      name: "the weekly windows return at the next Business day cutoff",
      input: {
        rateRules: rulesFor(christmas),
        segments: [play(regular, "2026-12-26 05:00", "2026-12-26 07:00")],
      },
      pieces: ["60@50000", "60@40000"],
    },
    {
      name: "a Special date window that crosses midnight runs into the next date",
      input: {
        rateRules: rulesFor(newYearsEve),
        segments: [play(regular, "2026-12-31 23:00", "2027-01-01 02:00")],
      },
      pieces: ["180@100000"],
    },
    {
      name: "the early hours of a Special date belong to the Business day before",
      input: {
        rateRules: rulesFor(newYearsEve),
        segments: [play(regular, "2026-12-31 00:00", "2026-12-31 02:00")],
      },
      pieces: ["120@40000"],
    },
    {
      name: "a Business day cutoff of 00:00 keeps a Special date to its date",
      input: {
        settings: settingsWith({
          businessDayCutoff: BusinessDayCutoff.make(0),
        }),
        rateRules: rulesFor(newYearsEve),
        segments: [play(regular, "2026-12-31 23:00", "2027-01-01 02:00")],
      },
      pieces: ["60@100000", "120@40000"],
    },
    {
      name: "a Special date window that crosses the cutoff wraps within its day",
      input: {
        rateRules: rulesFor(christmasNights),
        segments: [play(regular, "2026-12-25 09:00", "2026-12-25 11:00")],
      },
      pieces: ["60@45000", "60@35000"],
    },
    {
      name: "a move between Table types prices each Segment by its own rules",
      input: {
        segments: [
          play(regular, "2026-12-11 17:30", "2026-12-11 18:00"),
          play(vip, "2026-12-11 18:00", "2026-12-11 18:47"),
        ],
      },
      pieces: ["30@30000", "47@60000"],
    },
    {
      name: "seconds are dropped from each start and end",
      input: {
        segments: [
          {
            tableTypeId: regular,
            startedAt: DateTime.makeUnsafe("2026-12-11T10:30:59Z"),
            endedAt: DateTime.makeUnsafe("2026-12-11T11:47:01Z"),
          },
        ],
      },
      pieces: ["30@30000", "47@40000"],
    },
  ])("$name", ({ input, pieces: expected }) => {
    expect(pieces(input)).toStrictEqual(expected);
  });
});

const newYork = DateTime.zoneMakeNamedUnsafe("America/New_York");

/** From 00:00 to 02:00 at Rp60,000, then Rp30,000. */
const earlyRules = rulesFor({
  weekly: [
    { days: weekdays, start: 0, end: hm("02:00"), hourlyRate: 60_000 },
    { days: weekdays, start: hm("02:00"), end: 0, hourlyRate: 30_000 },
  ],
  specialDates: [],
});

const utcPlay = (from: string, to: string) => ({
  tableTypeId: regular,
  startedAt: DateTime.makeUnsafe(from),
  endedAt: DateTime.makeUnsafe(to),
});

/** From 10:00 to 01:30 at Rp60,000, then free: an edge in the repeated hour. */
const lateRules = rulesFor({
  weekly: [
    {
      days: weekdays,
      start: hm("10:00"),
      end: hm("01:30"),
      hourlyRate: 60_000,
    },
    { days: weekdays, start: hm("01:30"), end: hm("10:00"), hourlyRate: 0 },
  ],
  specialDates: [],
});

describe("New Year's Eve", () => {
  checkRows([
    {
      name: "23:00 to 02:00 is all at the Special date's night rate",
      input: {
        rateRules: rulesFor(newYearsEve),
        segments: [play(regular, "2026-12-31 23:00", "2027-01-01 02:00")],
      },
      lines: ["table-time 300000"],
      total: 300_000,
    },
  ]);
});

describe("daylight saving time", () => {
  checkRows([
    {
      // 06:00Z to 06:30Z is 01:00 to 01:30 EST, the second pass through it.
      name: "a window edge inside the repeated hour holds on its second pass",
      input: {
        settings: settingsWith({ timeZone: newYork, roundingStep: 1 }),
        rateRules: lateRules,
        segments: [utcPlay("2026-11-01T06:00:00Z", "2026-11-01T06:30:00Z")],
      },
      lines: ["table-time 30000"],
      total: 30_000,
    },
    {
      // 01:00 to 01:30 EDT at Rp60,000, 01:30 EDT to 01:00 EST free, then
      // 01:00 to 01:30 EST at Rp60,000 again, then free.
      name: "the wall clock prices both passes through the repeated hour",
      input: {
        settings: settingsWith({ timeZone: newYork, roundingStep: 1 }),
        rateRules: lateRules,
        segments: [utcPlay("2026-11-01T05:00:00Z", "2026-11-01T07:00:00Z")],
      },
      lines: ["table-time 60000"],
      total: 60_000,
    },
    {
      // 00:30 EDT to 02:30 EST is three hours: 01:00 to 02:00 happens twice.
      name: "the repeated hour counts, at the wall-clock window",
      input: {
        settings: settingsWith({ timeZone: newYork }),
        rateRules: earlyRules,
        segments: [utcPlay("2026-11-01T04:30:00Z", "2026-11-01T07:30:00Z")],
      },
      lines: ["table-time 165000"],
      total: 165_000,
    },
    {
      // 01:30 EST to 03:30 EDT is one hour: 02:00 to 03:00 never happens.
      name: "the skipped hour is not billed",
      input: {
        settings: settingsWith({ timeZone: newYork }),
        rateRules: earlyRules,
        segments: [utcPlay("2026-03-08T06:30:00Z", "2026-03-08T07:30:00Z")],
      },
      lines: ["table-time 45000"],
      total: 45_000,
    },
  ]);
});

describe("time zone and billable time settings", () => {
  checkRows([
    {
      // The same instants are 18:30 to 19:47 in Makassar, all at Rp40,000.
      name: "time zone Asia/Makassar",
      input: {
        settings: settingsWith({
          timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Makassar"),
        }),
      },
      lines: ["table-time 60000"],
      total: 60_000,
    },
    {
      name: "Rounding step 1 bills each minute",
      input: { settings: settingsWith({ roundingStep: 1 }) },
      lines: ["table-time 46333"],
      total: 46_333,
    },
    {
      name: "Rounding step 60 rounds 77 minutes up to 120",
      input: { settings: settingsWith({ roundingStep: 60 }) },
      lines: ["table-time 75000"],
      total: 75_000,
    },
    {
      name: "rounding to the nearest step takes 2 minutes off the last piece",
      input: { settings: settingsWith({ roundingDirection: "nearest" }) },
      lines: ["table-time 45000"],
      total: 45_000,
    },
    {
      name: "rounding down takes 2 minutes off the last piece",
      input: { settings: settingsWith({ roundingDirection: "down" }) },
      lines: ["table-time 45000"],
      total: 45_000,
    },
    {
      name: "2 minutes within 5 grace minutes are not billed",
      input: { settings: settingsWith({ graceMinutes: 5 }) },
      lines: ["table-time 45000"],
      total: 45_000,
    },
    {
      name: "2 minutes past 1 grace minute round up",
      input: { settings: settingsWith({ graceMinutes: 1 }) },
      lines: ["table-time 55000"],
      total: 55_000,
    },
    {
      // 40 minutes round down to none, so both pieces bill zero minutes.
      name: "removed minutes come off earlier pieces too",
      input: {
        settings: settingsWith({
          roundingStep: 60,
          roundingDirection: "down",
        }),
        segments: [play(regular, "2026-12-11 17:30", "2026-12-11 18:10")],
      },
      lines: ["table-time 0"],
      total: 0,
    },
    {
      name: "rounding covers the whole Session, not each Segment",
      input: {
        segments: [
          play(regular, "2026-12-11 17:30", "2026-12-11 18:00"),
          play(vip, "2026-12-11 18:00", "2026-12-11 18:47"),
        ],
      },
      lines: ["table-time 15000", "table-time 60000"],
      total: 75_000,
    },
  ]);
});

/** Two hours for Rp50,000, then Rp25,000 an hour at the Package rate. */
const twoHours: PackageTerms = {
  tableTypeId: regular,
  minutes: 120,
  price: 50_000,
  hourlyRate: 25_000,
};

const withPackage = { kind: "package", package: twoHours } as const;

const movedAt18 = [
  play(regular, "2026-12-11 17:00", "2026-12-11 18:00"),
  play(vip, "2026-12-11 18:00", "2026-12-11 19:30"),
];

const movedWithinRegular = [
  play(regular, "2026-12-11 17:00", "2026-12-11 18:00"),
  play(regular, "2026-12-11 18:00", "2026-12-11 19:00"),
];

const movedAt1930 = [
  play(regular, "2026-12-11 17:00", "2026-12-11 19:30"),
  play(vip, "2026-12-11 19:30", "2026-12-11 20:00"),
];

describe("Package sessions", () => {
  checkRows([
    {
      name: "a Session that uses exactly the Package",
      input: {
        session: withPackage,
        segments: [play(regular, "2026-12-11 17:00", "2026-12-11 19:00")],
      },
      lines: ["package 50000"],
      total: 50_000,
    },
    {
      name: "a Session that stops before the Package runs out",
      input: {
        session: withPackage,
        segments: [play(regular, "2026-12-11 17:00", "2026-12-11 18:00")],
      },
      lines: ["package 50000"],
      total: 50_000,
    },
    {
      // Only the 47 minutes after the Package round, up to 60.
      name: "overtime by Rate rules",
      input: {
        session: withPackage,
        segments: [play(regular, "2026-12-11 17:00", "2026-12-11 19:47")],
      },
      lines: ["package 50000", "table-time 40000"],
      total: 90_000,
    },
    {
      name: "overtime at the Package rate",
      input: {
        settings: settingsWith({ packageOvertime: "package-rate" }),
        session: withPackage,
        segments: [play(regular, "2026-12-11 17:00", "2026-12-11 19:47")],
      },
      lines: ["package 50000", "table-time 25000"],
      total: 75_000,
    },
    {
      // 17:30 to 18:00 at Rp30,000, then 18:00 to 18:20 rounded to 30 minutes.
      name: "overtime by Rate rules splits at a window",
      input: {
        session: withPackage,
        segments: [play(regular, "2026-12-11 15:30", "2026-12-11 18:20")],
      },
      lines: ["package 50000", "table-time 35000"],
      total: 85_000,
    },
    {
      name: "overtime at the Package rate does not split",
      input: {
        settings: settingsWith({ packageOvertime: "package-rate" }),
        session: withPackage,
        segments: [play(regular, "2026-12-11 15:30", "2026-12-11 18:20")],
      },
      lines: ["package 50000", "table-time 25000"],
      total: 75_000,
    },
    {
      name: "keeps counting after a move: 30 VIP minutes are overtime",
      input: { session: withPackage, segments: movedAt18 },
      lines: ["package 50000", "table-time 30000"],
      total: 80_000,
    },
    {
      name: "same Table type only prices like keeps counting",
      input: {
        settings: settingsWith({ packageOnMove: "same-type-only" }),
        session: withPackage,
        segments: movedAt18,
      },
      lines: ["package 50000", "table-time 30000"],
      total: 80_000,
    },
    {
      name: "ends at the move: all 90 VIP minutes are overtime",
      input: {
        settings: settingsWith({ packageOnMove: "ends-at-move" }),
        session: withPackage,
        segments: movedAt18,
      },
      lines: ["package 50000", "table-time 90000"],
      total: 140_000,
    },
    {
      // The Package covers nothing: its Table type played less than a minute.
      name: "ends at a move within the first minute: all VIP minutes are overtime",
      input: {
        settings: settingsWith({ packageOnMove: "ends-at-move" }),
        session: withPackage,
        segments: [
          play(regular, "2026-12-11 17:00", "2026-12-11 17:00"),
          play(vip, "2026-12-11 17:00", "2026-12-11 18:30"),
        ],
      },
      lines: ["package 50000", "table-time 90000"],
      total: 140_000,
    },
    {
      name: "ends at the move: a move within the Table type keeps counting",
      input: {
        settings: settingsWith({ packageOnMove: "ends-at-move" }),
        session: withPackage,
        segments: movedWithinRegular,
      },
      lines: ["package 50000"],
      total: 50_000,
    },
    {
      // The 90 VIP minutes after the move are priced by VIP Rate rules.
      name: "ends at the move, Package rate overtime: VIP time by Rate rules",
      input: {
        settings: settingsWith({
          packageOnMove: "ends-at-move",
          packageOvertime: "package-rate",
        }),
        session: withPackage,
        segments: movedAt18,
      },
      lines: ["package 50000", "table-time 90000"],
      total: 140_000,
    },
    {
      // 19:00 to 19:30 at the Package rate, then 30 VIP minutes by Rate rules.
      name: "ends at the move after it ran out, Package rate overtime",
      input: {
        settings: settingsWith({
          packageOnMove: "ends-at-move",
          packageOvertime: "package-rate",
        }),
        session: withPackage,
        segments: movedAt1930,
      },
      lines: ["package 50000", "table-time 12500", "table-time 30000"],
      total: 92_500,
    },
    {
      name: "ends at the move, after the Package already ran out",
      input: {
        settings: settingsWith({ packageOnMove: "ends-at-move" }),
        session: withPackage,
        segments: movedAt1930,
      },
      lines: ["package 50000", "table-time 20000", "table-time 30000"],
      total: 100_000,
    },
    {
      name: "overtime at the Package rate on each Segment after a move",
      input: {
        settings: settingsWith({ packageOvertime: "package-rate" }),
        session: withPackage,
        segments: movedAt1930,
      },
      lines: ["package 50000", "table-time 12500", "table-time 12500"],
      total: 75_000,
    },
  ]);

  it("records the minutes the Package covered", () => {
    const [line] = price({
      settings: settingsWith({ packageOnMove: "ends-at-move" }),
      session: withPackage,
      segments: movedAt18,
    }).lines;

    expect(line).toStrictEqual({
      kind: "package",
      label: "Package",
      amount: 50_000,
      minutes: 60,
      packageMinutes: 120,
      recordedAmount: Option.none(),
    });
  });
});

const halfHour = [play(regular, "2026-12-11 17:00", "2026-12-11 17:30")];

const oneHourPackage = {
  kind: "package",
  package: { ...twoHours, minutes: 60, price: 20_000 },
} as const;

describe("the Minimum charge", () => {
  checkRows([
    {
      name: "tops up an Open session",
      input: {
        settings: settingsWith({ minimumCharge: 25_000 }),
        segments: halfHour,
      },
      lines: ["table-time 15000", "minimum-charge 10000"],
      total: 25_000,
    },
    {
      name: "adds nothing when table time is above it",
      input: { settings: settingsWith({ minimumCharge: 25_000 }) },
      lines: ["table-time 55000"],
      total: 55_000,
    },
    {
      name: "skips a Package session when it applies to Open sessions only",
      input: {
        settings: settingsWith({ minimumCharge: 25_000 }),
        session: oneHourPackage,
        segments: halfHour,
      },
      lines: ["package 20000"],
      total: 20_000,
    },
    {
      name: "counts the Package price when it applies to every Session",
      input: {
        settings: settingsWith({
          minimumCharge: 25_000,
          minimumChargeAppliesTo: "all-sessions",
        }),
        session: oneHourPackage,
        segments: halfHour,
      },
      lines: ["package 20000", "minimum-charge 5000"],
      total: 25_000,
    },
    {
      name: "tops up an Open session when it applies to every Session",
      input: {
        settings: settingsWith({
          minimumCharge: 25_000,
          minimumChargeAppliesTo: "all-sessions",
        }),
        segments: halfHour,
      },
      lines: ["table-time 15000", "minimum-charge 10000"],
      total: 25_000,
    },
  ]);
});

const tea = order("Iced tea", 2, 5000);

const voidedNoodles = order("Fried noodles", 1, 15_000, true);

const withTea = { orders: [tea] };

describe("Orders, discount, service charge and tax", () => {
  checkRows([
    {
      name: "Orders at their copied prices, voided ones for zero",
      input: { orders: [tea, voidedNoodles] },
      lines: ["table-time 55000", "order 10000", "order 0"],
      total: 65_000,
    },
    {
      name: "a discount by percent",
      input: { ...withTea, discount: Option.some({ percent: 1000 }) },
      lines: ["table-time 55000", "order 10000", "discount -6500"],
      total: 58_500,
    },
    {
      name: "a discount by amount",
      input: { ...withTea, discount: Option.some({ amount: 5000 }) },
      lines: ["table-time 55000", "order 10000", "discount -5000"],
      total: 60_000,
    },
    {
      name: "a discount amount stops at the subtotal",
      input: { ...withTea, discount: Option.some({ amount: 100_000 }) },
      lines: ["table-time 55000", "order 10000", "discount -65000"],
      total: 0,
    },
    {
      name: "a discount by percent rounds half up",
      input: {
        segments: [],
        orders: [order("Snooker cue", 1, 15_005)],
        discount: Option.some({ percent: 1000 }),
      },
      lines: ["order 15005", "discount -1501"],
      total: 13_504,
    },
    {
      name: "service charge on table time and Orders",
      input: { ...withTea, settings: settingsWith({ serviceCharge: 1000 }) },
      lines: ["table-time 55000", "order 10000", "service-charge 6500"],
      total: 71_500,
    },
    {
      name: "service charge on table time",
      input: {
        ...withTea,
        settings: settingsWith({
          serviceCharge: 1000,
          serviceChargeAppliesTo: "table",
        }),
      },
      lines: ["table-time 55000", "order 10000", "service-charge 5500"],
      total: 70_500,
    },
    {
      name: "service charge on Orders",
      input: {
        ...withTea,
        settings: settingsWith({
          serviceCharge: 1000,
          serviceChargeAppliesTo: "orders",
        }),
      },
      lines: ["table-time 55000", "order 10000", "service-charge 1000"],
      total: 66_000,
    },
    {
      name: "service charge on everything after a discount",
      input: {
        ...withTea,
        settings: settingsWith({ serviceCharge: 1000 }),
        discount: Option.some({ percent: 1000 }),
      },
      lines: [
        "table-time 55000",
        "order 10000",
        "discount -6500",
        "service-charge 5850",
      ],
      total: 64_350,
    },
    {
      name: "service charge on table time after its share of the discount",
      input: {
        ...withTea,
        settings: settingsWith({
          serviceCharge: 1000,
          serviceChargeAppliesTo: "table",
        }),
        discount: Option.some({ amount: 5000 }),
      },
      lines: [
        "table-time 55000",
        "order 10000",
        "discount -5000",
        "service-charge 5077",
      ],
      total: 65_077,
    },
    {
      name: "service charge on Orders after their share of the discount",
      input: {
        ...withTea,
        settings: settingsWith({
          serviceCharge: 1000,
          serviceChargeAppliesTo: "orders",
        }),
        discount: Option.some({ percent: 1000 }),
      },
      lines: [
        "table-time 55000",
        "order 10000",
        "discount -6500",
        "service-charge 900",
      ],
      total: 59_400,
    },
    {
      name: "tax added on top, without service charge",
      input: { ...withTea, settings: settingsWith({ tax: 1100 }) },
      lines: ["table-time 55000", "order 10000", "tax 7150"],
      total: 72_150,
    },
    {
      name: "tax added on top, counting the service charge",
      input: {
        ...withTea,
        settings: settingsWith({ tax: 1100, serviceCharge: 1000 }),
      },
      lines: [
        "table-time 55000",
        "order 10000",
        "service-charge 6500",
        "tax 7865",
      ],
      total: 79_365,
    },
    {
      name: "tax added on top, not counting the service charge",
      input: {
        ...withTea,
        settings: settingsWith({
          tax: 1100,
          serviceCharge: 1000,
          taxIncludesServiceCharge: false,
        }),
      },
      lines: [
        "table-time 55000",
        "order 10000",
        "service-charge 6500",
        "tax 7150",
      ],
      total: 78_650,
    },
    {
      name: "tax included in prices, without service charge",
      input: {
        ...withTea,
        settings: settingsWith({ tax: 1100, pricesIncludeTax: true }),
      },
      lines: ["table-time 55000", "order 10000", "tax 6441"],
      total: 65_000,
    },
    {
      name: "tax included in prices, counting the service charge",
      input: {
        ...withTea,
        settings: settingsWith({
          tax: 1100,
          serviceCharge: 1000,
          pricesIncludeTax: true,
        }),
      },
      lines: [
        "table-time 55000",
        "order 10000",
        "service-charge 6500",
        "tax 7086",
      ],
      total: 71_500,
    },
    {
      name: "tax included in prices, not counting the service charge",
      input: {
        ...withTea,
        settings: settingsWith({
          tax: 1100,
          serviceCharge: 1000,
          pricesIncludeTax: true,
          taxIncludesServiceCharge: false,
        }),
      },
      lines: [
        "table-time 55000",
        "order 10000",
        "service-charge 6500",
        "tax 6441",
      ],
      total: 71_500,
    },
    {
      // Tax on Rp64,350 is Rp7,078.50, which rounds up.
      name: "every step, with half-up tax and total rounding",
      input: {
        ...withTea,
        settings: settingsWith({
          serviceCharge: 1000,
          tax: 1100,
          totalRounding: 1000,
        }),
        discount: Option.some({ percent: 1000 }),
      },
      lines: [
        "table-time 55000",
        "order 10000",
        "discount -6500",
        "service-charge 5850",
        "tax 7079",
        "total-rounding -429",
      ],
      total: 71_000,
    },
  ]);

  it("splits a discount between table time and Orders", () => {
    const discount = price({
      ...withTea,
      discount: Option.some({ amount: 5000 }),
    }).lines.find((line) => line.kind === "discount");

    expect(discount).toStrictEqual({
      kind: "discount",
      label: "Discount",
      amount: -5000,
      onTableTime: 4231,
      onOrders: 769,
    });
  });

  it("rounds the table time share half up, leaving the rest on Orders", () => {
    const discount = price({
      segments: [play(regular, "2026-12-11 17:00", "2026-12-11 17:30")],
      orders: [order("Iced tea", 3, 5000)],
      discount: Option.some({ amount: 1 }),
    }).lines.find((line) => line.kind === "discount");

    expect(discount).toMatchObject({ onTableTime: 1, onOrders: 0 });
  });

  it("gives a zero discount a Line of 0, not -0", () => {
    const discount = price({ discount: Option.some({ amount: 0 }) }).lines.find(
      (line) => line.kind === "discount"
    );

    expect(discount?.amount).toBe(0);
  });

  it("labels included tax and does not add it", () => {
    const bill = price({
      settings: settingsWith({ tax: 1100, pricesIncludeTax: true }),
    });

    expect(bill.lines.at(-1)).toStrictEqual({
      kind: "tax",
      label: "Tax 11% (included)",
      amount: 5450,
      base: 55_000,
      rate: 1100,
      included: true,
    });
  });
});

const ordersOnly = (total: number) => ({
  segments: [],
  orders: [order("Tournament fee", 1, total)],
});

describe("total rounding", () => {
  checkRows([
    {
      name: "not rounded",
      input: ordersOnly(79_250),
      lines: ["order 79250"],
      total: 79_250,
    },
    {
      name: "to the nearest Rp100, half up",
      input: {
        ...ordersOnly(79_250),
        settings: settingsWith({ totalRounding: 100 }),
      },
      lines: ["order 79250", "total-rounding 50"],
      total: 79_300,
    },
    {
      name: "to the nearest Rp500, half up",
      input: {
        ...ordersOnly(79_250),
        settings: settingsWith({ totalRounding: 500 }),
      },
      lines: ["order 79250", "total-rounding 250"],
      total: 79_500,
    },
    {
      name: "to the nearest Rp1,000, down",
      input: {
        ...ordersOnly(79_250),
        settings: settingsWith({ totalRounding: 1000 }),
      },
      lines: ["order 79250", "total-rounding -250"],
      total: 79_000,
    },
    {
      name: "no Line when the total is already round",
      input: {
        ...ordersOnly(79_000),
        settings: settingsWith({ totalRounding: 1000 }),
      },
      lines: ["order 79000"],
      total: 79_000,
    },
  ]);
});

describe("Rate rules that pricing can't use", () => {
  it("throws for a Table type with no Rate rules", () => {
    expect(() =>
      price({ rateRules: new Map([[vip, wholeWeekRateRules(1)]]) })
    ).toThrow("No Rate rules for Table type regular");
  });

  it("throws for Rate rules with a gap", () => {
    expect(() =>
      price({
        rateRules: rulesFor({
          weekly: regularRules.weekly.slice(0, 1),
          specialDates: [],
        }),
      })
    ).toThrow("exactly once");
  });
});
