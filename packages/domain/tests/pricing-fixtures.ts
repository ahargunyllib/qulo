import { DateTime, Option } from "effect";

import type {
  Bill,
  BillInput,
  Order,
  PricingSettings,
  RateRules,
  Segment,
} from "../src/index.ts";
import {
  TableTypeId,
  computeBill,
  suggestedPricingSettings,
  weekdays,
  wholeWeekRateRules,
} from "../src/index.ts";

export const jakarta = DateTime.zoneMakeNamedUnsafe("Asia/Jakarta");

/** `HH:MM` as minutes after midnight. */
export const hm = (time: string) => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);

  return hours * 60 + minutes;
};

/** A local time in Jakarta, such as `2026-12-11 17:30`, as a UTC instant. */
export const local = (text: string): DateTime.Utc => {
  const [date = "", time = ""] = text.split(" ");
  const [year = 0, month = 0, day = 0] = date.split("-").map(Number);
  const minute = hm(time);

  return DateTime.toUtc(
    DateTime.makeZonedUnsafe(
      { year, month, day, hour: Math.floor(minute / 60), minute: minute % 60 },
      { timeZone: jakarta, adjustForTimeZone: true }
    )
  );
};

export const regular = TableTypeId.make("regular");

export const vip = TableTypeId.make("vip");

/** The worked example in docs/product.md: Rp30,000 from 10:00 to 18:00, else Rp40,000. */
export const regularRules: RateRules = {
  weekly: [
    {
      days: weekdays,
      start: hm("10:00"),
      end: hm("18:00"),
      hourlyRate: 30_000,
    },
    {
      days: weekdays,
      start: hm("18:00"),
      end: hm("10:00"),
      hourlyRate: 40_000,
    },
  ],
  specialDates: [],
};

export const rateRules: ReadonlyMap<TableTypeId, RateRules> = new Map([
  [regular, regularRules],
  [vip, wholeWeekRateRules(60_000)],
]);

/** A Segment between two Jakarta local times. 2026-12-11 is a Friday. */
export const play = (
  tableTypeId: TableTypeId,
  from: string,
  to: string
): Segment => ({ tableTypeId, startedAt: local(from), endedAt: local(to) });

export const order = (
  label: string,
  quantity: number,
  unitPrice: number,
  voided = false
): Order => ({ label, quantity, unitPrice, voided });

export const settingsWith = (
  overrides: Partial<PricingSettings> = {}
): PricingSettings => ({ ...suggestedPricingSettings, ...overrides });

/** The worked example: 17:30 to 18:47 on a Regular table. */
export const example = play(regular, "2026-12-11 17:30", "2026-12-11 18:47");

export const price = (input: Partial<BillInput> = {}): Bill =>
  computeBill({
    settings: suggestedPricingSettings,
    tableTimeSettings: Option.none(),
    rateRules,
    session: { kind: "open" },
    segments: [example],
    orders: [],
    discount: Option.none(),
    ...input,
  });

/** Each Line as `kind amount`, and the total. */
export const summary = (bill: Bill) => ({
  lines: bill.lines.map((line) => `${line.kind} ${line.amount}`),
  total: bill.total,
});
