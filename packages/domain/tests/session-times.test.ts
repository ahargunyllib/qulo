import { DateTime, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type {
  RecordedTimes,
  SessionTimeChange,
  SessionTimesProblem,
  TimeOverride,
} from "../src/index.ts";
import {
  effectiveTimes,
  OverrideReasonInput,
  overrideReasonMaxLength,
  overrideTimes,
  SegmentId,
  sessionTimesProblemText,
  SessionTimesProblem as SessionTimesProblemSchema,
} from "../src/index.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-12-11T${time}:00Z`);

const first = SegmentId.make("segment-1");
const second = SegmentId.make("segment-2");
const third = SegmentId.make("segment-3");

/** A Session that started at 10:00 and still runs on one Table. */
const running: readonly RecordedTimes[] = [
  { id: first, startedAt: at("10:00"), endedAt: Option.none() },
];

/** A Session that played 10:00–11:00 on one Table, then 11:00–12:00 on another, and stopped. */
const moved: readonly RecordedTimes[] = [
  { id: first, startedAt: at("10:00"), endedAt: Option.some(at("11:00")) },
  { id: second, startedAt: at("11:00"), endedAt: Option.some(at("12:00")) },
];

const change = (
  segmentId: SegmentId,
  edge: "start" | "end",
  time: string
): SessionTimeChange => ({ segmentId, edge, at: at(time) });

const times = (segments: ReturnType<typeof effectiveTimes>) =>
  segments.map((segment) => ({
    start: DateTime.formatIso(segment.startedAt).slice(11, 16),
    end: Option.match(segment.endedAt, {
      onNone: () => null,
      onSome: (end) => DateTime.formatIso(end).slice(11, 16),
    }),
    startOverridden: segment.startOverridden,
    endOverridden: segment.endOverridden,
  }));

const problemOf = (
  segments: readonly RecordedTimes[],
  changes: readonly SessionTimeChange[],
  overrides: readonly TimeOverride[] = []
) => {
  const outcome = overrideTimes({
    segments,
    overrides,
    changes,
    now: at("13:00"),
  });

  return Result.isFailure(outcome) ? outcome.failure.problem : null;
};

describe(effectiveTimes, () => {
  it("keeps the recorded times without an Override", () => {
    expect(times(effectiveTimes(moved, []))).toStrictEqual([
      {
        start: "10:00",
        end: "11:00",
        startOverridden: false,
        endOverridden: false,
      },
      {
        start: "11:00",
        end: "12:00",
        startOverridden: false,
        endOverridden: false,
      },
    ]);
  });

  it("replaces a running Session's start and leaves it running", () => {
    expect(
      times(
        effectiveTimes(running, [
          { segmentId: first, edge: "start", at: at("09:30") },
        ])
      )
    ).toStrictEqual([
      {
        start: "09:30",
        end: null,
        startOverridden: true,
        endOverridden: false,
      },
    ]);
  });

  it("moves both sides of a move together", () => {
    expect(
      times(
        effectiveTimes(moved, [
          { segmentId: second, edge: "start", at: at("10:40") },
        ])
      )
    ).toStrictEqual([
      {
        start: "10:00",
        end: "10:40",
        startOverridden: false,
        endOverridden: true,
      },
      {
        start: "10:40",
        end: "12:00",
        startOverridden: true,
        endOverridden: false,
      },
    ]);
  });

  it("lets the newest Override of a time win", () => {
    const segments = effectiveTimes(moved, [
      { segmentId: second, edge: "end", at: at("12:30") },
      { segmentId: second, edge: "end", at: at("11:45") },
    ]);

    expect(times(segments).at(-1)).toMatchObject({
      end: "11:45",
      endOverridden: true,
    });
  });

  it("keeps the recorded times beside the effective ones", () => {
    const [segment] = effectiveTimes(running, [
      { segmentId: first, edge: "start", at: at("09:30") },
    ]);

    expect(segment?.recordedStartedAt).toStrictEqual(at("10:00"));
  });
});

describe(overrideTimes, () => {
  it("names a Segment's end before the last as the next Segment's start", () => {
    const outcome = overrideTimes({
      segments: moved,
      overrides: [],
      changes: [change(first, "end", "10:50")],
      now: at("13:00"),
    });

    expect(Result.getOrThrow(outcome).changes).toStrictEqual([
      {
        segmentId: second,
        edge: "start",
        previous: at("11:00"),
        at: at("10:50"),
      },
    ]);
  });

  it("takes the previous time from an earlier Override", () => {
    const outcome = overrideTimes({
      segments: running,
      overrides: [{ segmentId: first, edge: "start", at: at("09:30") }],
      changes: [change(first, "start", "09:15")],
      now: at("13:00"),
    });

    expect(Result.getOrThrow(outcome).changes).toStrictEqual([
      {
        segmentId: first,
        edge: "start",
        previous: at("09:30"),
        at: at("09:15"),
      },
    ]);
  });

  it("changes a start and a stop at once, and drops a time already in force", () => {
    const outcome = overrideTimes({
      segments: moved,
      overrides: [],
      changes: [
        change(first, "start", "09:50"),
        change(second, "start", "11:00"),
        change(second, "end", "11:40"),
      ],
      now: at("13:00"),
    });

    expect(times(Result.getOrThrow(outcome).segments)).toStrictEqual([
      {
        start: "09:50",
        end: "11:00",
        startOverridden: true,
        endOverridden: false,
      },
      {
        start: "11:00",
        end: "11:40",
        startOverridden: false,
        endOverridden: true,
      },
    ]);
    expect(Result.getOrThrow(outcome).changes).toHaveLength(2);
  });

  it.each<
    [
      string,
      readonly RecordedTimes[],
      readonly SessionTimeChange[],
      SessionTimesProblem,
    ]
  >([
    [
      "a start after the stop",
      moved.slice(0, 1).map((one) => ({ ...one })),
      [change(first, "start", "11:30")],
      "start-after-stop",
    ],
    [
      "a stop before the start",
      [
        {
          id: first,
          startedAt: at("10:00"),
          endedAt: Option.some(at("11:00")),
        },
      ],
      [change(first, "end", "09:59")],
      "start-after-stop",
    ],
    [
      "a first start after the move",
      moved,
      [change(first, "start", "11:10")],
      "start-after-stop",
    ],
    [
      "a move before the start before it",
      moved,
      [change(second, "start", "09:45")],
      "move-out-of-order",
    ],
    [
      "a move after the stop after it",
      moved,
      [change(first, "end", "12:10")],
      "move-out-of-order",
    ],
    [
      "a start in the future",
      running,
      [change(first, "start", "13:05")],
      "start-in-future",
    ],
    [
      "a stop in the future",
      moved,
      [change(second, "end", "13:01")],
      "stop-in-future",
    ],
    [
      "a move in the future",
      moved,
      [change(second, "start", "13:30")],
      "move-in-future",
    ],
    [
      "a stop at its start",
      moved,
      [change(second, "end", "11:00")],
      "start-after-stop",
    ],
    [
      "a move at the start before it",
      moved,
      [change(second, "start", "10:00")],
      "move-out-of-order",
    ],
    [
      "a stop of a running Session",
      running,
      [change(first, "end", "12:00")],
      "not-stopped",
    ],
    [
      "a Segment of another Session",
      running,
      [change(third, "start", "09:00")],
      "segment-not-found",
    ],
    [
      "the same time twice",
      moved,
      [change(first, "end", "10:50"), change(second, "start", "10:55")],
      "same-time-twice",
    ],
    [
      "only times already in force",
      moved,
      [change(first, "start", "10:00")],
      "unchanged",
    ],
    [
      "a time more than 24 hours from the one recorded",
      running,
      [DateTime.subtract(at("10:00"), { hours: 25 })].map((time) => ({
        segmentId: first,
        edge: "start" as const,
        at: time,
      })),
      "too-far",
    ],
  ])("refuses %s", (_name, segments, changes, problem) => {
    expect(problemOf(segments, changes)).toBe(problem);
  });

  it("refuses a Segment shorter than one whole minute", () => {
    const outcome = overrideTimes({
      segments: moved,
      overrides: [],
      changes: [
        {
          segmentId: second,
          edge: "end",
          at: DateTime.makeUnsafe("2026-12-11T11:00:40Z"),
        },
      ],
      now: at("13:00"),
    });

    expect(Result.isFailure(outcome) && outcome.failure.problem).toBe(
      "too-short"
    );
  });

  it("refuses a running Session's start in the minute it is now", () => {
    const outcome = overrideTimes({
      segments: running,
      overrides: [],
      changes: [change(first, "start", "12:59")],
      now: DateTime.makeUnsafe("2026-12-11T12:59:30Z"),
    });

    expect(Result.isFailure(outcome) && outcome.failure.problem).toBe(
      "too-short"
    );
  });

  it("checks only the Segments the change touches", () => {
    // The first Segment lasted under a minute when it was recorded.
    const quickMove: readonly RecordedTimes[] = [
      {
        id: first,
        startedAt: at("10:00"),
        endedAt: Option.some(DateTime.makeUnsafe("2026-12-11T10:00:30Z")),
      },
      {
        id: second,
        startedAt: DateTime.makeUnsafe("2026-12-11T10:00:30Z"),
        endedAt: Option.some(at("12:00")),
      },
    ];

    expect(problemOf(quickMove, [change(second, "end", "11:30")])).toBeNull();
  });
});

describe(sessionTimesProblemText, () => {
  it("words every refusal", () => {
    for (const problem of SessionTimesProblemSchema.literals) {
      expect(sessionTimesProblemText(problem)).not.toBe("");
    }
  });
});

describe("an Override's reason", () => {
  const decode = Schema.decodeUnknownOption(OverrideReasonInput);

  it("trims the reason", () => {
    expect(decode("  Started late  ")).toStrictEqual(
      Option.some("Started late")
    );
  });

  it("refuses an empty reason, or one over the cap", () => {
    expect(decode("   ")).toStrictEqual(Option.none());
    expect(decode("x".repeat(overrideReasonMaxLength + 1))).toStrictEqual(
      Option.none()
    );
  });
});
