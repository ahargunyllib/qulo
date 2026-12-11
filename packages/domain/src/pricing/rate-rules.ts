import { Array as Arr, Schema } from "effect";

import { coverage, joinTouching, onCycle } from "./coverage.ts";
import type { Interval } from "./coverage.ts";
import { Rupiah } from "./money.ts";

/** A group of Tables priced the same way, such as Regular or VIP. */
export const TableTypeId = Schema.String.pipe(Schema.brand("TableTypeId"));

export type TableTypeId = typeof TableTypeId.Type;

/** The days of the week, Monday first. */
export const weekdays = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export const Weekday = Schema.Literals(weekdays);

export type Weekday = typeof Weekday.Type;

/** Minutes after local midnight, from 00:00 (0) to 23:59 (1439). */
export const MinuteOfDay = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 1439 })
);

export type MinuteOfDay = typeof MinuteOfDay.Type;

const isRealDate = (date: string) =>
  new Date(`${date}T00:00:00Z`).toISOString().startsWith(date);

/** A calendar date in the Venue's time zone, such as `2026-12-25`. */
export const LocalDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
  Schema.makeFilter((date: string) => isRealDate(date) || "Not a real date")
);

export type LocalDate = typeof LocalDate.Type;

const dayFields = {
  /** Local start. */
  start: MinuteOfDay,
  /** Local end. An end at or before the start crosses midnight. */
  end: MinuteOfDay,
  hourlyRate: Rupiah,
};

/** A weekly Time window and its Rate rule. */
export const TimeWindow = Schema.Struct({
  days: Schema.Array(Weekday),
  ...dayFields,
});

export type TimeWindow = typeof TimeWindow.Type;

/**
 * A Time window on a Special date. The date's Business day is a cycle of its
 * own: a window that crosses midnight runs into the next date, and a window
 * that crosses the Business day cutoff wraps to the start of the Business day.
 */
export const SpecialDateWindow = Schema.Struct(dayFields);

export type SpecialDateWindow = typeof SpecialDateWindow.Type;

/** A date whose Time windows replace the weekly ones for its Business day. */
export const SpecialDate = Schema.Struct({
  date: LocalDate,
  windows: Schema.Array(SpecialDateWindow),
});

export type SpecialDate = typeof SpecialDate.Type;

const minutesPerDay = 24 * 60;

const minutesPerWeek = 7 * minutesPerDay;

/** How long a window lasts. An end at or before the start crosses midnight. */
const windowMinutes = (window: {
  readonly start: number;
  readonly end: number;
}) =>
  window.end > window.start
    ? window.end - window.start
    : window.end - window.start + minutesPerDay;

/** The weekly windows on the week's cycle, Monday 00:00 first. */
export const weeklyIntervals = (
  windows: readonly TimeWindow[]
): readonly Interval<number>[] =>
  windows.flatMap((window) =>
    window.days.flatMap((day) =>
      onCycle(
        weekdays.indexOf(day) * minutesPerDay + window.start,
        windowMinutes(window),
        minutesPerWeek,
        window.hourlyRate
      )
    )
  );

/**
 * A Special date's windows on the date's own cycle, which starts `dayStart`
 * minutes after local midnight. Positions count from that start.
 */
export const specialDateIntervals = (
  windows: readonly SpecialDateWindow[],
  dayStart = 0
): readonly Interval<number>[] =>
  windows.flatMap((window) =>
    onCycle(
      (window.start - dayStart + minutesPerDay) % minutesPerDay,
      windowMinutes(window),
      minutesPerDay,
      window.hourlyRate
    )
  );

/** Every window of a date, from each Special date entry with that date. */
export const windowsOn = (
  specialDates: readonly SpecialDate[],
  date: LocalDate
): readonly SpecialDateWindow[] =>
  specialDates
    .filter((special) => special.date === date)
    .flatMap((special) => special.windows);

/** Where a gap or an overlap was found: in the week, or on a Special date. */
export type RateRuleScope =
  | { readonly scope: "week"; readonly day: Weekday }
  | { readonly scope: "special-date"; readonly date: LocalDate };

/**
 * A gap or an overlap in a Table type's Time windows, within one day. The end
 * runs to 1440 when it reaches midnight.
 */
export type RateRuleProblem = {
  readonly kind: "gap" | "overlap";
  readonly start: number;
  readonly end: number;
  /** For people, such as "Gap on Monday 06:00–10:00". */
  readonly message: string;
} & RateRuleScope;

const pad = (value: number) => String(value).padStart(2, "0");

/** A minute of the day as `HH:MM`. 1440 is `24:00`. */
export const formatMinuteOfDay = (minute: number) =>
  `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;

const capitalize = (word: string) =>
  `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

const scopeName = (where: RateRuleScope) =>
  where.scope === "week" ? capitalize(where.day) : where.date;

const problem = (
  kind: RateRuleProblem["kind"],
  where: RateRuleScope,
  start: number,
  end: number
): RateRuleProblem => ({
  kind,
  ...where,
  start,
  end,
  message: `${kind === "gap" ? "Gap" : "Overlap"} on ${scopeName(where)} ${formatMinuteOfDay(start)}–${formatMinuteOfDay(end)}`,
});

interface Stretch {
  readonly kind: RateRuleProblem["kind"];
  readonly start: number;
  readonly end: number;
}

/** The gaps and overlaps on a cycle, each as long as it runs. */
const stretches = (
  intervals: readonly Interval<number>[],
  length: number
): readonly Stretch[] =>
  joinTouching(
    coverage(intervals, length).flatMap((piece): readonly Stretch[] => {
      if (piece.keys.length === 1) {
        return [];
      }

      const kind = piece.keys.length === 0 ? "gap" : "overlap";

      return [{ kind, start: piece.start, end: piece.end }];
    }),
    (last, next) => last.kind === next.kind
  );

/** Cuts a stretch of the week at each midnight, so each names one day. */
const byDay = (stretch: Stretch): readonly RateRuleProblem[] =>
  weekdays.flatMap((day, index) => {
    const dayStart = index * minutesPerDay;
    const start = Math.max(stretch.start, dayStart);
    const end = Math.min(stretch.end, dayStart + minutesPerDay);

    return start < end
      ? [
          problem(
            stretch.kind,
            { scope: "week", day },
            start - dayStart,
            end - dayStart
          ),
        ]
      : [];
  });

/** The weekly windows and Special dates of one Table type. */
export interface RateRulesFields {
  readonly weekly: readonly TimeWindow[];
  readonly specialDates: readonly SpecialDate[];
}

/**
 * Every gap and overlap in a Table type's weekly windows, then on each Special
 * date. Saving is refused while any remains, because the windows must cover
 * every minute exactly once.
 */
export const validateRateRules = (
  rules: RateRulesFields
): readonly RateRuleProblem[] => [
  ...stretches(weeklyIntervals(rules.weekly), minutesPerWeek).flatMap(byDay),
  ...Arr.dedupe(rules.specialDates.map((special) => special.date)).flatMap(
    (date) =>
      stretches(
        specialDateIntervals(windowsOn(rules.specialDates, date)),
        minutesPerDay
      ).map((stretch) =>
        problem(
          stretch.kind,
          { scope: "special-date", date },
          stretch.start,
          stretch.end
        )
      )
  ),
];

/**
 * The Rate rules of one Table type: weekly Time windows that cover the week
 * exactly once, and Special dates whose windows cover their date exactly once.
 */
export const RateRules = Schema.Struct({
  weekly: Schema.Array(TimeWindow),
  specialDates: Schema.Array(SpecialDate),
}).check(
  Schema.makeFilter((rules) =>
    validateRateRules(rules).map((found) => found.message)
  )
);

export type RateRules = typeof RateRules.Type;

/** The Rate rules a new Table type starts with: one rate for the whole week. */
export const wholeWeekRateRules = (hourlyRate: Rupiah): RateRules => ({
  weekly: [{ days: weekdays, start: 0, end: 0, hourlyRate }],
  specialDates: [],
});
