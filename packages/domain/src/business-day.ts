import { DateTime, Schema } from "effect";

/**
 * Minutes after local midnight when a new Business day starts. 360 is 06:00.
 * Anything earlier belongs to the previous day.
 */
export const BusinessDayCutoff = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 1439 })
).pipe(Schema.brand("BusinessDayCutoff"));

export type BusinessDayCutoff = typeof BusinessDayCutoff.Type;

/** A Business day as an ISO date, such as `2026-12-11`. */
export const BusinessDay = Schema.String.pipe(Schema.brand("BusinessDay"));

export type BusinessDay = typeof BusinessDay.Type;

/** 06:00, the default cutoff for a new Venue. */
export const defaultBusinessDayCutoff = BusinessDayCutoff.make(6 * 60);

const pad = (value: number, length: number) =>
  String(value).padStart(length, "0");

/**
 * The Business day an instant counts toward in a Venue's time zone.
 *
 * It uses the local wall-clock time, so a Bill paid at 02:00 on Saturday with
 * a 06:00 cutoff counts toward Friday.
 */
export const businessDayOf = (
  instant: DateTime.DateTime,
  options: {
    readonly timeZone: DateTime.TimeZone;
    readonly cutoff: BusinessDayCutoff;
  }
): BusinessDay => {
  const local = DateTime.toParts(DateTime.setZone(instant, options.timeZone));
  const minuteOfDay = local.hour * 60 + local.minute;
  const daysBack = minuteOfDay < options.cutoff ? 1 : 0;

  // Date.UTC rolls day 0 back into the previous month and year.
  const day = new Date(
    Date.UTC(local.year, local.month - 1, local.day - daysBack)
  );

  return BusinessDay.make(
    `${pad(day.getUTCFullYear(), 4)}-${pad(day.getUTCMonth() + 1, 2)}-${pad(day.getUTCDate(), 2)}`
  );
};
