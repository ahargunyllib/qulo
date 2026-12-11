import { Option, Schema } from "effect";
import type { DateTime } from "effect";

import type { PackageOnMove } from "../venue-settings.ts";
import { Rupiah } from "./money.ts";
import { TableTypeId } from "./rate-rules.ts";
import { fromEpochMinute, toEpochMinute } from "./time-pieces.ts";

/** The terms of a Package, copied into a Package session when it starts. */
export const PackageTerms = Schema.Struct({
  tableTypeId: TableTypeId,
  /** Prepaid play time. */
  minutes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** The fixed price of the prepaid time. */
  price: Rupiah,
  /** The rate for time after the Package, when the Venue prices it so. */
  hourlyRate: Rupiah,
});

export type PackageTerms = typeof PackageTerms.Type;

/** A Segment as the Board sees it: the last one may still be running. */
export interface PlayedSegment {
  readonly tableTypeId: TableTypeId;
  readonly startedAt: DateTime.Utc;
  readonly endedAt: Option.Option<DateTime.Utc>;
}

/**
 * When a Package session's Package runs out, so the Board can show "Time's
 * up". Package minutes count played time across Segments in time order. With
 * `ends-at-move`, the Package runs out at the first move to another Table type
 * if its minutes have not already. None when the Session stopped before the
 * Package ran out.
 */
export const packageRunsOutAt = (
  segments: readonly PlayedSegment[],
  terms: Pick<PackageTerms, "minutes">,
  packageOnMove: PackageOnMove
): Option.Option<DateTime.Utc> => {
  const ordered = segments.toSorted(
    (a, b) => toEpochMinute(a.startedAt) - toEpochMinute(b.startedAt)
  );

  const firstType = ordered[0]?.tableTypeId;
  let remaining = terms.minutes;
  let lastEnd = 0;

  for (const segment of ordered) {
    if (packageOnMove === "ends-at-move" && segment.tableTypeId !== firstType) {
      return Option.some(fromEpochMinute(lastEnd));
    }

    const start = toEpochMinute(segment.startedAt);

    if (Option.isNone(segment.endedAt)) {
      return Option.some(fromEpochMinute(start + remaining));
    }

    const end = toEpochMinute(segment.endedAt.value);

    if (remaining <= end - start) {
      return Option.some(fromEpochMinute(start + remaining));
    }

    remaining -= end - start;
    lastEnd = end;
  }

  return Option.none();
};
