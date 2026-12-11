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

/**
 * Whether the date exists. A month past 12 gives no date at all, and a day
 * past the month's end rolls over into the next month.
 */
const isRealDate = (date: string) => {
  const midnight = new Date(`${date}T00:00:00Z`);

  return (
    !Number.isNaN(midnight.getTime()) && midnight.toISOString().startsWith(date)
  );
};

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

const problemFields = {
  kind: Schema.Literals(["gap", "overlap"]),
  /** Minutes after local midnight. */
  start: Schema.Int,
  /** Minutes after local midnight. It is 1440 when the stretch reaches midnight. */
  end: Schema.Int,
  /** For people, such as "No rate on Monday from 06:00 to 10:00." */
  message: Schema.String,
};

/**
 * A gap or an overlap in a Table type's Time windows, within one day: on a
 * weekday of the week, or on a Special date.
 */
export const RateRuleProblem = Schema.Union([
  Schema.Struct({
    ...problemFields,
    scope: Schema.Literal("week"),
    day: Weekday,
  }),
  Schema.Struct({
    ...problemFields,
    scope: Schema.Literal("special-date"),
    date: LocalDate,
  }),
]);

export type RateRuleProblem = typeof RateRuleProblem.Type;

const pad = (value: number) => String(value).padStart(2, "0");

/** A minute of the day as `HH:MM`. 1440 is `24:00`. */
export const formatMinuteOfDay = (minute: number) =>
  `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;

const capitalize = (word: string) =>
  `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

/** A weekday as people write it, such as "Monday". */
export const weekdayName = (day: Weekday) => capitalize(day);

const monthNames = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/** A local date as people write it: `2026-12-25` is "25 December 2026". */
export const formatLocalDate = (date: LocalDate) => {
  const [year = "", month = "", day = ""] = date.split("-");

  return `${Number(day)} ${monthNames[Number(month) - 1] ?? month} ${year}`;
};

/** "from 06:00 to 10:00", "from 22:00 to midnight", or "all day". */
const spanText = (start: number, end: number) => {
  if (start === 0 && end === minutesPerDay) {
    return "all day";
  }

  const until = end === minutesPerDay ? "midnight" : formatMinuteOfDay(end);

  return `from ${formatMinuteOfDay(start)} to ${until}`;
};

/** How a problem starts: "No rate" for a gap, "More than one rate" for an overlap. */
const leadOf = (kind: RateRuleProblem["kind"]) =>
  kind === "gap" ? "No rate" : "More than one rate";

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
  message: `${leadOf(kind)} on ${
    where.scope === "week"
      ? weekdayName(where.day)
      : formatLocalDate(where.date)
  } ${spanText(start, end)}.`,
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

/** "Monday", "Monday and Tuesday", "Monday, Wednesday and Friday". */
const listText = (items: readonly string[]) => {
  const last = items.at(-1) ?? "";
  const rest = items.slice(0, -1);

  return rest.length === 0 ? last : `${rest.join(", ")} and ${last}`;
};

/**
 * Days of the week as people say them: "every day", "on Monday to Friday",
 * "on Saturday and Sunday" or "on Monday, Wednesday and Friday". A run of
 * three or more days in a row reads "Monday to Friday".
 */
export const daysText = (days: readonly Weekday[]) => {
  const indexes = Arr.dedupe(days.map((day) => weekdays.indexOf(day))).toSorted(
    (a, b) => a - b
  );

  if (indexes.length === weekdays.length) {
    return "every day";
  }

  const runs: number[][] = [];

  for (const index of indexes) {
    const run = runs.at(-1);

    if (run !== undefined && run.at(-1) === index - 1) {
      run.push(index);
    } else {
      runs.push([index]);
    }
  }

  const name = (index: number | undefined) =>
    weekdayName(weekdays[index ?? 0] ?? "monday");

  return `on ${listText(
    runs.flatMap((run) =>
      run.length >= 3
        ? [`${name(run[0])} to ${name(run.at(-1))}`]
        : run.map((index) => name(index))
    )
  )}`;
};

/**
 * The problems as short sentences for people. Gaps or overlaps at the same
 * times on several weekdays become one sentence, such as "No rate every day
 * from 06:00 to 10:00.", in the order they were first found. A Special date's
 * problems keep their own sentences.
 */
export const describeRateRuleProblems = (
  problems: readonly RateRuleProblem[]
): readonly string[] => {
  const groups = new Map<
    string,
    { readonly first: RateRuleProblem; readonly days: Weekday[] }
  >();

  for (const found of problems) {
    const key =
      found.scope === "week"
        ? `${found.kind} ${found.start} ${found.end}`
        : `${found.date} ${found.kind} ${found.start} ${found.end}`;

    const group = groups.get(key);

    if (group === undefined) {
      groups.set(key, {
        first: found,
        days: found.scope === "week" ? [found.day] : [],
      });
    } else if (found.scope === "week") {
      group.days.push(found.day);
    }
  }

  return [...groups.values()].map(({ first, days }) =>
    first.scope === "week"
      ? `${leadOf(first.kind)} ${daysText(days)} ${spanText(first.start, first.end)}.`
      : first.message
  );
};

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
