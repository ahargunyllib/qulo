/** A half-open range `[start, end)` of minutes, tagged with what it carries. */
export interface Interval<Key> {
  readonly start: number;
  readonly end: number;
  readonly key: Key;
}

/** A range of minutes and every Interval that covers all of it. */
export interface Covered<Key> {
  readonly start: number;
  readonly end: number;
  readonly keys: readonly Key[];
}

/**
 * Lays a range that repeats every `cycle` minutes onto the cycle, splitting it
 * where it wraps. A window from Sunday 22:00 to Monday 02:00 becomes Sunday
 * 22:00–24:00 and Monday 00:00–02:00.
 */
export const onCycle = <Key>(
  start: number,
  minutes: number,
  cycle: number,
  key: Key
): readonly Interval<Key>[] => {
  const end = start + minutes;

  return end <= cycle
    ? [{ start, end, key }]
    : [
        { start, end: cycle, key },
        { start: 0, end: end - cycle, key },
      ];
};

/**
 * Cuts `[0, length)` wherever an Interval begins or ends, and lists the
 * Intervals over each piece. A piece with no key is a gap. A piece with two or
 * more is an overlap.
 */
export const coverage = <Key>(
  intervals: readonly Interval<Key>[],
  length: number
): readonly Covered<Key>[] => {
  const cuts = [
    ...new Set([0, length, ...intervals.flatMap((i) => [i.start, i.end])]),
  ]
    .filter((cut) => cut >= 0 && cut <= length)
    .toSorted((a, b) => a - b);

  return cuts.slice(1).map((end, index) => {
    const start = cuts[index] ?? 0;

    return {
      start,
      end,
      keys: intervals.flatMap((i) =>
        i.start <= start && end <= i.end ? [i.key] : []
      ),
    };
  });
};

/**
 * Joins items where one ends as the next starts and `same` says they match.
 * The items must be in order.
 */
export const joinTouching = <
  T extends { readonly start: number; readonly end: number },
>(
  items: Iterable<T>,
  same: (last: T, next: T) => boolean
): readonly T[] => {
  const joined: T[] = [];

  for (const item of items) {
    const last = joined.at(-1);

    if (last !== undefined && last.end === item.start && same(last, item)) {
      joined[joined.length - 1] = { ...last, end: item.end };
    } else {
      joined.push(item);
    }
  }

  return joined;
};
