import { DateTime } from "effect";

import { coverage, joinTouching } from "./coverage.ts";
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

interface CalendarDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

const pad = (value: number, length: number) =>
  String(value).padStart(length, "0");

const isoDate = (date: CalendarDate) =>
  `${pad(date.year, 4)}-${pad(date.month, 2)}-${pad(date.day, 2)}`;

const asUtcDate = (date: CalendarDate) =>
  new Date(Date.UTC(date.year, date.month - 1, date.day));

const addDays = (date: CalendarDate, days: number): CalendarDate => {
  const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days));

  return {
    year: moved.getUTCFullYear(),
    month: moved.getUTCMonth() + 1,
    day: moved.getUTCDate(),
  };
};

const localDateOf = (
  minute: EpochMinute,
  timeZone: DateTime.TimeZone
): CalendarDate => {
  const parts = DateTime.toParts(
    DateTime.setZone(fromEpochMinute(minute), timeZone)
  );

  return { year: parts.year, month: parts.month, day: parts.day };
};

/**
 * The instant of a local wall-clock time. In a daylight saving gap it takes
 * the later instant, and in a repeated hour the earlier one, so local times in
 * order stay in order.
 */
const instantOf = (
  date: CalendarDate,
  minuteOfDay: number,
  timeZone: DateTime.TimeZone
): EpochMinute => {
  const day = minuteOfDay === minutesPerDay ? addDays(date, 1) : date;
  const minute = minuteOfDay % minutesPerDay;

  return toEpochMinute(
    DateTime.makeZonedUnsafe(
      {
        ...day,
        hour: Math.floor(minute / 60),
        minute: minute % 60,
      },
      { timeZone, adjustForTimeZone: true, disambiguation: "compatible" }
    )
  );
};

/** Monday is 0. */
const weekdayIndex = (date: CalendarDate) =>
  (asUtcDate(date).getUTCDay() + 6) % 7;

interface DayWindow {
  readonly start: number;
  readonly end: number;
  readonly hourlyRate: number;
}

const onlyRate = (keys: readonly number[], at: string) => {
  const [rate] = keys;

  if (keys.length !== 1 || rate === undefined) {
    throw new Error(
      `Rate rules must cover ${at} exactly once. Validate them before pricing.`
    );
  }

  return rate;
};

/**
 * The windows that price one local date, from 00:00 to 24:00. A Special date
 * replaces the weekly windows for its date only.
 */
const windowsForDate = (
  rules: RateRules,
  date: CalendarDate
): readonly DayWindow[] => {
  const special = windowsOn(rules.specialDates, isoDate(date));

  if (special.length > 0) {
    return coverage(specialDateIntervals(special), minutesPerDay).map(
      (piece) => ({
        start: piece.start,
        end: piece.end,
        hourlyRate: onlyRate(piece.keys, isoDate(date)),
      })
    );
  }

  const dayStart = weekdayIndex(date) * minutesPerDay;

  return coverage(weeklyIntervals(rules.weekly), 7 * minutesPerDay)
    .filter(
      (piece) => piece.end > dayStart && piece.start < dayStart + minutesPerDay
    )
    .map((piece) => ({
      start: Math.max(piece.start, dayStart) - dayStart,
      end: Math.min(piece.end, dayStart + minutesPerDay) - dayStart,
      hourlyRate: onlyRate(piece.keys, weekdays[weekdayIndex(date)] ?? ""),
    }));
};

const localDatesBetween = (
  first: CalendarDate,
  last: CalendarDate
): readonly CalendarDate[] => {
  const days = Math.round(
    (asUtcDate(last).getTime() - asUtcDate(first).getTime()) /
      (minutesPerDay * millisPerMinute)
  );

  return Array.from({ length: days + 1 }, (_, offset) =>
    addDays(first, offset)
  );
};

/**
 * Splits `[start, end)` wherever a Time window begins or ends, in the Venue's
 * local time, and gives each piece its hourly rate. Daylight saving changes
 * count real elapsed minutes.
 */
export const splitByTimeWindows = (
  start: EpochMinute,
  end: EpochMinute,
  rules: RateRules,
  timeZone: DateTime.TimeZone
): readonly TimePiece[] => {
  if (end <= start) {
    return [];
  }

  const dates = localDatesBetween(
    localDateOf(start, timeZone),
    localDateOf(end - 1, timeZone)
  );

  const pieces = dates.flatMap((date) =>
    windowsForDate(rules, date).map((window) => ({
      start: Math.max(start, instantOf(date, window.start, timeZone)),
      end: Math.min(end, instantOf(date, window.end, timeZone)),
      hourlyRate: window.hourlyRate,
    }))
  );

  return joinTouching(
    pieces.filter((piece) => piece.end > piece.start),
    (last, next) => last.hourlyRate === next.hourlyRate
  );
};
