import { DateTime, Option, Result, Schema, SchemaTransformation } from "effect";

import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { toEpochMinute } from "./pricing/time-pieces.ts";
import { SegmentId } from "./session.ts";
import { Timestamp } from "./user.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/**
 * The most characters an Override's reason holds (Proposed). Enough for a
 * sentence such as "Started late: the cashier forgot to press Start at 19:00".
 */
export const overrideReasonMaxLength = 200;

/** Why a Member made an Override, in their own words. */
export const OverrideReason = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(overrideReasonMaxLength)
).pipe(Schema.brand("OverrideReason"));

export type OverrideReason = typeof OverrideReason.Type;

/** An Override's reason as a person types it: trimmed on decode. */
export const OverrideReasonInput = Schema.String.pipe(
  Schema.decodeTo(OverrideReason, SchemaTransformation.trim())
);

/**
 * How far an Override may move a time from the one Qulo recorded, in hours
 * (Proposed). A typo such as last year's date would otherwise make a
 * Session a year long, which pricing can't split inside the CPU limit.
 */
export const overrideMaxHours = 24;

/**
 * Which end of a Segment a time is. A Segment's start after the first is
 * the instant of a move, which is also the end of the Segment before it.
 */
export const TimeEdge = Schema.Literals(["start", "end"]);

export type TimeEdge = typeof TimeEdge.Type;

/** One time a Member wants to change: a Segment's start or end, to `at`. */
export const SessionTimeChange = Schema.Struct({
  segmentId: SegmentId,
  edge: TimeEdge,
  at: Timestamp,
});

export type SessionTimeChange = typeof SessionTimeChange.Type;

/**
 * One time an Override changed: `previous` is the time in force before it,
 * as recorded or as an earlier Override left it, and `at` the new one. A
 * move is always named as the start of the Segment after it, and a stop as
 * the end of the last Segment.
 */
export const OverriddenTime = Schema.Struct({
  segmentId: SegmentId,
  edge: TimeEdge,
  previous: Timestamp,
  at: Timestamp,
});

export type OverriddenTime = typeof OverriddenTime.Type;

/** A Segment's times as Qulo recorded them, from the server clock. */
export interface RecordedTimes {
  readonly id: SegmentId;
  readonly startedAt: DateTime.Utc;
  /** None while the Segment runs. */
  readonly endedAt: Option.Option<DateTime.Utc>;
}

/** One time an Override replaced, as stored, in the order they were made. */
export interface TimeOverride {
  readonly segmentId: SegmentId;
  readonly edge: TimeEdge;
  readonly at: DateTime.Utc;
}

/**
 * A Segment's effective times, which pricing and the Board use: the
 * recorded time, unless an Override replaced it. The recorded times stay.
 */
export interface EffectiveTimes {
  readonly id: SegmentId;
  readonly startedAt: DateTime.Utc;
  readonly endedAt: Option.Option<DateTime.Utc>;
  readonly recordedStartedAt: DateTime.Utc;
  readonly recordedEndedAt: Option.Option<DateTime.Utc>;
  /** Whether an Override replaced the start, or the end. */
  readonly startOverridden: boolean;
  readonly endOverridden: boolean;
}

const keyOf = (segmentId: SegmentId, edge: TimeEdge) => `${segmentId}:${edge}`;

/** The newest Override of each time, by `keyOf`. Later ones win. */
const latestOf = (overrides: readonly TimeOverride[]) =>
  new Map(
    overrides.map((override) => [
      keyOf(override.segmentId, override.edge),
      override.at,
    ])
  );

/**
 * The effective times of a Session's Segments, in order: each recorded time,
 * unless an Override replaced it, with the newest Override winning. The
 * Segments follow each other, so a Segment's end before the last is the
 * next Segment's start, and overriding that move moves both together.
 */
export const effectiveTimes = (
  segments: readonly RecordedTimes[],
  overrides: readonly TimeOverride[]
): readonly EffectiveTimes[] => {
  const latest = latestOf(overrides);

  const starts = segments.map((segment) =>
    Option.fromUndefinedOr(latest.get(keyOf(segment.id, "start")))
  );

  return segments.map((segment, index) => {
    const start = starts[index] ?? Option.none();
    const next = segments[index + 1];
    const nextStart = starts[index + 1] ?? Option.none();

    const end =
      next === undefined
        ? Option.fromUndefinedOr(latest.get(keyOf(segment.id, "end")))
        : nextStart;

    return {
      id: segment.id,
      startedAt: Option.getOrElse(start, () => segment.startedAt),
      endedAt:
        next === undefined
          ? Option.orElse(end, () => segment.endedAt)
          : Option.some(Option.getOrElse(end, () => next.startedAt)),
      recordedStartedAt: segment.startedAt,
      recordedEndedAt: segment.endedAt,
      startOverridden: Option.isSome(start),
      endOverridden: Option.isSome(end),
    };
  });
};

/**
 * Why times can't change. Each one keeps the times in order:
 *
 * - `segment-not-found`: the Session has no Segment with this id.
 * - `not-stopped`: the Session still runs, so it has no stop to change.
 * - `same-time-twice`: two changes name the same time.
 * - `unchanged`: every time is already in force.
 * - `start-in-future`, `move-in-future`, `stop-in-future`: a time after now,
 *   by the server clock.
 * - `too-far`: a time more than `overrideMaxHours` from the one recorded.
 * - `start-after-stop`: a Segment would start at or after it stops.
 * - `move-out-of-order`: a move would not fall between the start of the
 *   Segment before it and the stop of the Segment after it.
 * - `too-short`: a Segment would last 0 whole minutes, as pricing counts them.
 */
export const SessionTimesProblem = Schema.Literals([
  "segment-not-found",
  "not-stopped",
  "same-time-twice",
  "unchanged",
  "start-in-future",
  "move-in-future",
  "stop-in-future",
  "too-far",
  "start-after-stop",
  "move-out-of-order",
  "too-short",
]);

export type SessionTimesProblem = typeof SessionTimesProblem.Type;

/** A refusal, and the Segment it is about when there is one. */
export interface SessionTimesRefusal {
  readonly problem: SessionTimesProblem;
  readonly segmentId: Option.Option<SegmentId>;
}

/** Each refusal in plain words, for the person who typed the times. */
export const sessionTimesProblemText = (
  problem: SessionTimesProblem
): string => {
  switch (problem) {
    case "segment-not-found": {
      return "This Session has no such Table. Reload the Board and try again.";
    }

    case "not-stopped": {
      return "This Session is still playing, so it has no stop time to fix.";
    }

    case "same-time-twice": {
      return "The same time was changed twice. Change each time once.";
    }

    case "unchanged": {
      return "These times are already in force. Change a time first.";
    }

    case "start-in-future": {
      return "A start can’t be in the future.";
    }

    case "move-in-future": {
      return "A move can’t be in the future.";
    }

    case "stop-in-future": {
      return "A stop can’t be in the future.";
    }

    case "too-far": {
      return `A time can move at most ${overrideMaxHours} hours from the time Qulo recorded.`;
    }

    case "start-after-stop": {
      return "A start must come before its stop, or before the move to the next Table.";
    }

    case "move-out-of-order": {
      return "A move must come after the start before it and before the stop after it.";
    }

    case "too-short": {
      return "Each Table must be played for at least 1 minute.";
    }

    default: {
      return problem satisfies never;
    }
  }
};

/** What a valid Override changes, and the Segments' effective times after it. */
export interface OverrideOutcome {
  readonly changes: readonly OverriddenTime[];
  readonly segments: readonly EffectiveTimes[];
}

const refuse = (
  problem: SessionTimesProblem,
  segmentId: Option.Option<SegmentId> = Option.none()
) => Result.fail<SessionTimesRefusal>({ problem, segmentId });

/**
 * Names a change by the time it is: a Segment's end before the last is the
 * next Segment's start, the move. None for a Segment the Session hasn't got.
 */
const normalize = (
  segments: readonly RecordedTimes[],
  change: SessionTimeChange
): Option.Option<TimeOverride> => {
  const index = segments.findIndex(
    (segment) => segment.id === change.segmentId
  );

  const next = segments[index + 1];

  if (index === -1) {
    return Option.none();
  }

  return Option.some(
    change.edge === "end" && next !== undefined
      ? { segmentId: next.id, edge: "start", at: change.at }
      : { segmentId: change.segmentId, edge: change.edge, at: change.at }
  );
};

/** What kind of time it is, to word a refusal. */
const kindOf = (
  segments: readonly RecordedTimes[],
  override: TimeOverride
): "start" | "move" | "stop" => {
  if (override.edge === "end") {
    return "stop";
  }

  return segments[0]?.id === override.segmentId ? "start" : "move";
};

/**
 * Names every change by the time it is, refusing a Segment the Session
 * hasn't got, a stop while it runs, and the same time twice.
 */
const normalizeAll = (
  segments: readonly RecordedTimes[],
  changes: readonly SessionTimeChange[]
): Result.Result<readonly TimeOverride[], SessionTimesRefusal> => {
  const running = Option.isNone(segments.at(-1)?.endedAt ?? Option.none());
  const normalized: TimeOverride[] = [];

  for (const change of changes) {
    const found = normalize(segments, change);

    if (Option.isNone(found)) {
      return refuse("segment-not-found", Option.some(change.segmentId));
    }

    const { segmentId, edge } = found.value;

    if (edge === "end" && running) {
      return refuse("not-stopped");
    }

    if (
      normalized.some(
        (other) => other.segmentId === segmentId && other.edge === edge
      )
    ) {
      return refuse("same-time-twice", Option.some(segmentId));
    }

    normalized.push(found.value);
  }

  return Result.succeed(normalized);
};

/** A time as it is in force, and as Qulo recorded it, if the Segment has it. */
const timeOf = (before: readonly EffectiveTimes[], override: TimeOverride) => {
  const segment = before.find((one) => one.id === override.segmentId);

  if (segment === undefined) {
    return Option.none();
  }

  return override.edge === "start"
    ? Option.some({
        now: segment.startedAt,
        recorded: segment.recordedStartedAt,
      })
    : Option.all({
        now: segment.endedAt,
        recorded: segment.recordedEndedAt,
      });
};

/**
 * Refuses a changed time in the future, by the server clock, or more than
 * `overrideMaxHours` from the one recorded.
 */
const checkEachTime = (
  segments: readonly RecordedTimes[],
  before: readonly EffectiveTimes[],
  changes: readonly OverriddenTime[],
  now: DateTime.Utc
): Result.Result<void, SessionTimesRefusal> => {
  for (const change of changes) {
    const segmentId = Option.some(change.segmentId);

    if (DateTime.isGreaterThan(change.at, now)) {
      return refuse(`${kindOf(segments, change)}-in-future`, segmentId);
    }

    const recorded = Option.match(timeOf(before, change), {
      onNone: () => change.at,
      onSome: (time) => time.recorded,
    });

    const moved = Math.abs(
      DateTime.toEpochMillis(change.at) - DateTime.toEpochMillis(recorded)
    );

    if (moved > overrideMaxHours * 3_600_000) {
      return refuse("too-far", segmentId);
    }
  }

  return Result.succeed(undefined);
};

/**
 * Refuses times out of order, and a Segment under one whole minute (P1).
 * Only the Segments the changes touch are checked, so a quick move recorded
 * long ago never blocks fixing another time.
 */
const checkOrder = (
  after: readonly EffectiveTimes[],
  changes: readonly OverriddenTime[],
  now: DateTime.Utc
): Result.Result<void, SessionTimesRefusal> => {
  const changed = (segmentId: SegmentId | undefined, edge: TimeEdge) =>
    changes.some(
      (change) => change.segmentId === segmentId && change.edge === edge
    );

  for (const [index, segment] of after.entries()) {
    const end = Option.getOrElse(segment.endedAt, () => now);
    const startIsMove = index > 0 && changed(segment.id, "start");
    const endIsMove = changed(after[index + 1]?.id, "start");

    if (
      !changed(segment.id, "start") &&
      !endIsMove &&
      !changed(segment.id, "end")
    ) {
      continue;
    }

    if (DateTime.isGreaterThanOrEqualTo(segment.startedAt, end)) {
      return refuse(
        startIsMove || endIsMove ? "move-out-of-order" : "start-after-stop",
        Option.some(segment.id)
      );
    }

    if (toEpochMinute(end) - toEpochMinute(segment.startedAt) <= 0) {
      return refuse("too-short", Option.some(segment.id));
    }
  }

  return Result.succeed(undefined);
};

/**
 * Checks an Override of a Session's times and works out what it changes.
 * `segments` are the recorded times in order, `overrides` the ones already
 * made, and `now` the server clock. A running Session's last Segment counts
 * until `now`. The times must stay in order, each Segment must last at least
 * one whole minute (P1), and no time may be in the future or more than
 * `overrideMaxHours` from the one recorded. Changes to a time already in
 * force are dropped.
 */
export const overrideTimes = (input: {
  readonly segments: readonly RecordedTimes[];
  readonly overrides: readonly TimeOverride[];
  readonly changes: readonly SessionTimeChange[];
  readonly now: DateTime.Utc;
}): Result.Result<OverrideOutcome, SessionTimesRefusal> =>
  Result.gen(function* () {
    const { segments, now } = input;
    const before = effectiveTimes(segments, input.overrides);
    const normalized = yield* normalizeAll(segments, input.changes);

    const changes = normalized.flatMap((override): OverriddenTime[] =>
      Option.match(timeOf(before, override), {
        onNone: () => [],
        onSome: (time) =>
          DateTime.Equivalence(time.now, override.at)
            ? []
            : [{ ...override, previous: time.now }],
      })
    );

    if (changes.length === 0) {
      return yield* refuse("unchanged");
    }

    yield* checkEachTime(segments, before, changes, now);

    const after = effectiveTimes(segments, [...input.overrides, ...changes]);

    yield* checkOrder(after, changes, now);

    return { changes, segments: after };
  });

/** The `can()` action for an Override of a Session's times. */
export const overrideSessionTimes = (
  billPaid: boolean
): ActionOf<"OverrideSessionTimes"> => ({
  _tag: "OverrideSessionTimes",
  billPaid,
});

/**
 * Whether a Membership may fix Sessions' times. The web app uses it only to
 * choose what to show. The VenueObject checks again, with the Bill.
 */
export const canOverrideSessionTimes = (membership: Membership) =>
  can(actorOfMembership(membership), overrideSessionTimes(false), {
    demo: false,
  }).allowed;
