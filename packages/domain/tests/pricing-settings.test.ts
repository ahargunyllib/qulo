import { DateTime, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { PackageOnMove, PlayedSegment } from "../src/index.ts";
import {
  Order,
  PricingSettings,
  packageRunsOutAt,
  suggestedPricingSettings,
} from "../src/index.ts";
import { local, regular, vip } from "./pricing-fixtures.ts";

const encoded = Schema.encodeSync(PricingSettings)(suggestedPricingSettings);

describe("the PricingSettings schema", () => {
  it("stores the time zone by its IANA name", () => {
    expect(encoded.timeZone).toBe("Asia/Jakarta");
  });

  it.each([
    ["the suggested answers", {}, true],
    ["grace one minute below the step", { graceMinutes: 14 }, true],
    ["grace as long as the step", { graceMinutes: 15 }, false],
    ["a step of 61 minutes", { roundingStep: 61 }, false],
    ["a step of 0 minutes", { roundingStep: 0 }, false],
    ["an unknown time zone", { timeZone: "Mars/Olympus" }, false],
    ["a Business day cutoff of 00:00", { businessDayCutoff: 0 }, true],
    ["a Business day cutoff of 24:00", { businessDayCutoff: 1440 }, false],
    ["a fractional tax", { tax: 10.5 }, false],
    ["a total rounding of Rp200", { totalRounding: 200 }, false],
  ])("%s", (_, overrides, accepted) => {
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(PricingSettings)({
          ...encoded,
          ...overrides,
        })
      )
    ).toBe(accepted);
  });
});

const running = (from: string, tableTypeId = regular): PlayedSegment => ({
  tableTypeId,
  startedAt: local(from),
  endedAt: Option.none(),
});

const ended = (
  from: string,
  to: string,
  tableTypeId = regular
): PlayedSegment => ({
  tableTypeId,
  startedAt: local(from),
  endedAt: Option.some(local(to)),
});

const twoHours = { minutes: 120 };

describe(packageRunsOutAt, () => {
  it.each<
    readonly [
      string,
      readonly PlayedSegment[],
      PackageOnMove,
      string | undefined,
    ]
  >([
    [
      "one running Segment",
      [running("2026-12-11 17:00")],
      "keeps-counting",
      "2026-12-11 19:00",
    ],
    [
      "keeps counting after a move",
      [
        ended("2026-12-11 17:00", "2026-12-11 18:00"),
        running("2026-12-11 18:00"),
      ],
      "keeps-counting",
      "2026-12-11 19:00",
    ],
    [
      "same Table type only, after a move",
      [
        ended("2026-12-11 17:00", "2026-12-11 18:00"),
        running("2026-12-11 18:00"),
      ],
      "same-type-only",
      "2026-12-11 19:00",
    ],
    [
      "time between Segments does not count",
      [
        ended("2026-12-11 17:00", "2026-12-11 18:00"),
        running("2026-12-11 18:30"),
      ],
      "keeps-counting",
      "2026-12-11 19:30",
    ],
    [
      "ends at a move to another Table type",
      [
        ended("2026-12-11 17:00", "2026-12-11 18:00"),
        running("2026-12-11 18:00", vip),
      ],
      "ends-at-move",
      "2026-12-11 18:00",
    ],
    [
      "keeps counting after a move within the Table type",
      [
        ended("2026-12-11 17:00", "2026-12-11 18:00"),
        running("2026-12-11 18:00"),
      ],
      "ends-at-move",
      "2026-12-11 19:00",
    ],
    [
      "ends at the move, after it already ran out",
      [
        ended("2026-12-11 17:00", "2026-12-11 19:30"),
        running("2026-12-11 19:30", vip),
      ],
      "ends-at-move",
      "2026-12-11 19:00",
    ],
    [
      "puts Segments in time order first",
      [
        running("2026-12-11 18:00", vip),
        ended("2026-12-11 17:00", "2026-12-11 18:00"),
      ],
      "ends-at-move",
      "2026-12-11 18:00",
    ],
    [
      "none when the Session stopped first",
      [ended("2026-12-11 17:00", "2026-12-11 18:00")],
      "ends-at-move",
      undefined,
    ],
  ])("%s", (_, segments, onMove, expected) => {
    expect(
      Option.getOrUndefined(packageRunsOutAt(segments, twoHours, onMove))
    ).toStrictEqual(expected === undefined ? undefined : local(expected));
  });

  it("counts whole minutes, dropping seconds", () => {
    expect(
      packageRunsOutAt(
        [
          {
            tableTypeId: regular,
            startedAt: DateTime.makeUnsafe("2026-12-11T10:00:42Z"),
            endedAt: Option.none(),
          },
        ],
        twoHours,
        "keeps-counting"
      )
    ).toStrictEqual(Option.some(DateTime.makeUnsafe("2026-12-11T12:00:00Z")));
  });
});

describe("the Order schema", () => {
  const tea = {
    label: "Iced tea",
    quantity: 2,
    unitPrice: 5000,
    voided: false,
  };

  it.each([
    ["an Order", {}, true],
    ["a quantity of 0", { quantity: 0 }, false],
    ["a fractional quantity", { quantity: 1.5 }, false],
    ["a negative unit price", { unitPrice: -5000 }, false],
    ["a fractional unit price", { unitPrice: 5000.5 }, false],
  ])("%s", (_, overrides, accepted) => {
    expect(
      Result.isSuccess(
        Schema.decodeUnknownResult(Order)({ ...tea, ...overrides })
      )
    ).toBe(accepted);
  });
});
