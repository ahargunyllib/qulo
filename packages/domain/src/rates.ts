import { Schema, SchemaTransformation } from "effect";

import { Rupiah } from "./pricing/money.ts";
import type { RateRules } from "./pricing/rate-rules.ts";
import {
  LocalDate,
  MinuteOfDay,
  SpecialDateWindow,
  TableTypeId,
  TimeWindow,
  Weekday,
} from "./pricing/rate-rules.ts";
import { Timestamp } from "./user.ts";

/** One Special date entry of a Table type. */
export const SpecialDateId = Schema.String.pipe(Schema.brand("SpecialDateId"));

export type SpecialDateId = typeof SpecialDateId.Type;

/** What a Special date is for, such as Christmas, as the list shows it. */
export const SpecialDateName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(40)
).pipe(Schema.brand("SpecialDateName"));

export type SpecialDateName = typeof SpecialDateName.Type;

/** A Special date's name as a person types it: trimmed on decode. */
export const SpecialDateNameInput = Schema.String.pipe(
  Schema.decodeTo(SpecialDateName, SchemaTransformation.trim())
);

/**
 * The most a Venue saves, so one save stays a small transaction inside the
 * Free plan's CPU budget: Time windows in a week, Time windows on one Special
 * date, and Special dates per Table type. A rate goes up to Rp10,000,000 an
 * hour, so no price of a Session comes near the largest safe integer.
 */
export const rateLimits = {
  weeklyWindows: 50,
  dateWindows: 24,
  specialDates: 100,
  hourlyRate: 10_000_000,
};

/** An hourly rate as a Member saves it: whole rupiah, up to the limit. */
export const HourlyRate = Rupiah.check(
  Schema.isLessThanOrEqualTo(rateLimits.hourlyRate)
);

/** A weekly Time window as a Member saves it. It names at least one day, each once. */
export const TimeWindowInput = Schema.Struct({
  days: Schema.Array(Weekday).check(Schema.isMinLength(1), Schema.isUnique()),
  start: MinuteOfDay,
  end: MinuteOfDay,
  hourlyRate: HourlyRate,
});

/**
 * The weekly Time windows of a Table type as a Member saves them. Whether
 * they cover the week exactly once is checked by the VenueObject, which
 * names each gap and overlap.
 */
export const WeeklyInput = Schema.Array(TimeWindowInput).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(rateLimits.weeklyWindows)
);

/** A Special date's Time windows as a Member saves them. */
export const DateWindowsInput = Schema.Array(
  Schema.Struct({
    start: MinuteOfDay,
    end: MinuteOfDay,
    hourlyRate: HourlyRate,
  })
).check(Schema.isMinLength(1), Schema.isMaxLength(rateLimits.dateWindows));

/** A version of a Table type's Rate rules, from 1. Each save adds one. */
export const RateRulesVersion = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1)
);

/** A Special date of a Table type, with its own Time windows. */
export class SavedSpecialDate extends Schema.Class<SavedSpecialDate>(
  "SavedSpecialDate"
)({
  id: SpecialDateId,
  date: LocalDate,
  name: Schema.OptionFromNullOr(SpecialDateName),
  windows: Schema.Array(SpecialDateWindow),
}) {}

/**
 * The Rate rules of one Table type, as last saved. Every save writes a new
 * `version`, from 1, in force from `savedAt`. Older versions are kept, so a
 * Session can be priced by the version it was played under. Special dates
 * are listed by date.
 */
export class TableTypeRates extends Schema.Class<TableTypeRates>(
  "TableTypeRates"
)({
  tableTypeId: TableTypeId,
  version: RateRulesVersion,
  savedAt: Timestamp,
  weekly: Schema.Array(TimeWindow),
  specialDates: Schema.Array(SavedSpecialDate),
}) {}

/** The Rate rules that pricing reads, from what a Table type saved. */
export const rateRulesOf = (rates: {
  readonly weekly: readonly TimeWindow[];
  readonly specialDates: readonly SavedSpecialDate[];
}): RateRules => ({
  weekly: rates.weekly,
  specialDates: rates.specialDates.map((special) => ({
    date: special.date,
    windows: special.windows,
  })),
});

/** Special dates in the order the list shows them: by date, then by id. */
export const byDate = (
  specialDates: readonly SavedSpecialDate[]
): readonly SavedSpecialDate[] =>
  specialDates.toSorted(
    (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)
  );

/**
 * The hourly rate setup suggests for each Table type, for the whole week.
 * Proposed: the owner hasn't confirmed the amount.
 */
export const suggestedHourlyRate = 30_000;
