import { DateTime } from "effect";

import { coverage, joinTouching } from "./coverage.ts";
import type { Covered } from "./coverage.ts";
import {
  specialDateIntervals,
  weekdays,
  weeklyIntervals,
  windowsOn,
} from "./rate-rules.ts";
import type { RateRules } from "./rate-rules.ts";

/** Whole minutes since the Unix epoch. Pricing counts time in these. */
export type EpochMinute = number;

const millisPerMinute = 60_000;

const minutesPerDay = 24 * 60;

const minutesPerWeek = 7 * minutesPerDay;

/** An instant, with any seconds dropped. */
export const toEpochMinute = (instant: DateTime.DateTime): EpochMinute =>
  Math.floor(DateTime.toEpochMillis(instant) / millisPerMinute);

export const fromEpochMinute = (minute: EpochMinute): DateTime.Utc =>
  DateTime.makeUnsafe(minute * millisPerMinute);

/** A stretch of play at one hourly rate. */
export interface TimePiece {
  readonly start: EpochMinute;
  readonly end: EpochMinute;
  readonly hourlyRate: number;
}

/**
 * Wall-clock minutes since 1970-01-01 00:00 in the Venue's time zone. A local
 * minute divided by a day gives the local date, with no time zone lookup.
 */
type LocalMinute = number;

/** 1970-01-05, the first Monday of the local minute count. */
const firstMonday: LocalMinute = 4 * minutesPerDay;

/** `value` modulo `cycle`, never negative. */
const modulo = (value: number, cycle: number) =>
  ((value % cycle) + cycle) % cycle;

const isoDateOfDay = (day: number) =>
  new Date(day * minutesPerDay * millisPerMinute).toISOString().slice(0, 10);

/**
 * A Table type's Rate rules laid out once for pricing: the weekly windows on
 * the week from Monday 00:00, and each Special date's windows on its own day,
 * from `dayStart` minutes after local midnight.
 */
interface LaidOutRules {
  readonly week: readonly Covered<number>[];
  readonly dayStart: number;
  readonly specialDates: ReadonlySet<string>;
  readonly specialDays: Map<string, readonly Covered<number>[]>;
  readonly rules: RateRules;
}

const laidOutCache = new WeakMap<RateRules, Map<number, LaidOutRules>>();

const layOut = (rules: RateRules, dayStart: number): LaidOutRules => {
  const byDayStart = laidOutCache.get(rules) ?? new Map<number, LaidOutRules>();
  laidOutCache.set(rules, byDayStart);

  const cached = byDayStart.get(dayStart);

  if (cached !== undefined) {
    return cached;
  }

  const laidOut: LaidOutRules = {
    week: coverage(weeklyIntervals(rules.weekly), minutesPerWeek),
    dayStart,
    specialDates: new Set(rules.specialDates.map((special) => special.date)),
    specialDays: new Map(),
    rules,
  };

  byDayStart.set(dayStart, laidOut);

  return laidOut;
};

const specialDay = (laidOut: LaidOutRules, date: string) => {
  const cached = laidOut.specialDays.get(date);

  if (cached !== undefined) {
    return cached;
  }

  const pieces = coverage(
    specialDateIntervals(
      windowsOn(laidOut.rules.specialDates, date),
      laidOut.dayStart
    ),
    minutesPerDay
  );

  laidOut.specialDays.set(date, pieces);

  return pieces;
};

/** The piece that holds `position`, which must have exactly one rate. */
const rateAt = (
  pieces: readonly Covered<number>[],
  position: number,
  at: () => string
) => {
  let low = 0;
  let high = pieces.length - 1;

  while (low < high) {
    const middle = Math.ceil((low + high) / 2);

    if ((pieces[middle]?.start ?? 0) <= position) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }

  const piece = pieces[low];
  const [hourlyRate] = piece?.keys ?? [];

  if (
    piece === undefined ||
    piece.keys.length !== 1 ||
    hourlyRate === undefined
  ) {
    throw new Error(
      `Rate rules must cover ${at()} exactly once. Validate them before pricing.`
    );
  }

  return { end: piece.end, hourlyRate };
};

/**
 * The hourly rate at a local minute, and the local minute where that rate's
 * window ends. A Special date replaces the weekly windows for its day.
 */
const windowAt = (laidOut: LaidOutRules, local: LocalMinute) => {
  const day = Math.floor((local - laidOut.dayStart) / minutesPerDay);
  const dayStart = day * minutesPerDay + laidOut.dayStart;
  const date = laidOut.specialDates.size > 0 ? isoDateOfDay(day) : "";

  if (laidOut.specialDates.has(date)) {
    const found = rateAt(
      specialDay(laidOut, date),
      local - dayStart,
      () => date
    );

    return { end: dayStart + found.end, hourlyRate: found.hourlyRate };
  }

  const position = modulo(local - firstMonday, minutesPerWeek);

  const found = rateAt(
    laidOut.week,
    position,
    () => weekdays[Math.floor(position / minutesPerDay)] ?? ""
  );

  const end = local + found.end - position;

  return {
    end:
      laidOut.specialDates.size > 0
        ? Math.min(end, dayStart + minutesPerDay)
        : end,
    hourlyRate: found.hourlyRate,
  };
};

/** The time zone's offset at an instant, in minutes. */
const offsetAt = (minute: EpochMinute, timeZone: DateTime.TimeZone) =>
  Math.round(
    DateTime.zonedOffset(
      DateTime.makeZonedUnsafe(minute * millisPerMinute, { timeZone })
    ) / millisPerMinute
  );

interface OffsetRun {
  readonly start: EpochMinute;
  readonly end: EpochMinute;
  /** Local minute minus epoch minute. */
  readonly offset: number;
}

/**
 * Cuts `[start, end)` wherever the time zone's offset changes. It looks up the
 * offset once a day, and searches for the minute of the change only in a day
 * where the offset changed. It assumes the offset never changes twice in one
 * day.
 */
const offsetRuns = (
  start: EpochMinute,
  end: EpochMinute,
  timeZone: DateTime.TimeZone
): readonly OffsetRun[] => {
  const runs: OffsetRun[] = [];
  let runStart = start;
  let offset = offsetAt(start, timeZone);
  let known = start;

  while (known < end - 1) {
    const probe = Math.min(known + minutesPerDay, end - 1);

    if (offsetAt(probe, timeZone) === offset) {
      known = probe;
    } else {
      let low = known;
      let high = probe;

      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2);

        if (offsetAt(middle, timeZone) === offset) {
          low = middle;
        } else {
          high = middle;
        }
      }

      runs.push({ start: runStart, end: high, offset });
      runStart = high;
      known = high;
      offset = offsetAt(high, timeZone);
    }
  }

  runs.push({ start: runStart, end, offset });

  return runs;
};

/**
 * Splits `[start, end)` wherever a Time window begins or ends, in the Venue's
 * local time, and gives each piece its hourly rate.
 *
 * A Special date replaces the weekly windows for its Business day, from the
 * Business day cutoff on its date to the cutoff on the next date.
 *
 * Each minute is priced by the window that the Venue's wall clock shows then.
 * Daylight saving changes count real elapsed minutes: both passes through a
 * repeated hour are priced by the clock, and a skipped hour is never played.
 */
export const splitByTimeWindows = (
  start: EpochMinute,
  end: EpochMinute,
  rules: RateRules,
  settings: {
    readonly timeZone: DateTime.TimeZone;
    readonly businessDayCutoff: number;
  }
): readonly TimePiece[] => {
  if (end <= start) {
    return [];
  }

  const { timeZone } = settings;
  const laidOut = layOut(rules, settings.businessDayCutoff);
  const pieces: TimePiece[] = [];

  for (const run of offsetRuns(start, end, timeZone)) {
    let local = run.start + run.offset;
    const localEnd = run.end + run.offset;

    while (local < localEnd) {
      const window = windowAt(laidOut, local);
      const next = Math.min(window.end, localEnd);

      pieces.push({
        start: local - run.offset,
        end: next - run.offset,
        hourlyRate: window.hourlyRate,
      });

      local = next;
    }
  }

  return joinTouching(
    pieces,
    (last, next) => last.hourlyRate === next.hourlyRate
  );
};
