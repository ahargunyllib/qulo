import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { SessionSegment } from "../src/index.ts";
import {
  computeBill,
  lineView,
  packageClockOf,
  PackageId,
  PackageName,
  packagePhaseAt,
  priceTableTime,
  runningTableStatus,
  suggestedPricingSettings,
  wholeWeekRateRules,
} from "../src/index.ts";
import {
  local,
  regular,
  regularRules,
  settingsWith,
  vip,
} from "./pricing-fixtures.ts";

/** A Segment between two Jakarta local times, or still running. */
const segment = (
  from: string,
  to: string | null,
  rateRules = regularRules,
  tableTypeId = regular
): SessionSegment => ({
  tableTypeId,
  startedAt: local(from),
  endedAt: to === null ? Option.none() : Option.some(local(to)),
  rateRules,
});

const open = { kind: "open" } as const;

describe(priceTableTime, () => {
  it("prices the worked example in docs/product.md at Rp55,000", () => {
    const priced = priceTableTime({
      settings: suggestedPricingSettings,
      kind: open,
      segments: [segment("2026-12-11 17:30", "2026-12-11 18:47")],
      until: local("2026-12-11 18:47"),
    });

    expect(priced).toMatchObject({
      amount: 55_000,
      minutes: 77,
      billedMinutes: 90,
    });
    expect(priced.lines.map(lineView)).toStrictEqual([
      {
        kind: "table-time",
        label: "Table time",
        tableName: Option.none(),
        amount: 55_000,
        minutes: 77,
        billedMinutes: 90,
        pieces: [
          {
            startedAt: local("2026-12-11 17:30"),
            endedAt: local("2026-12-11 18:00"),
            minutes: 30,
            billedMinutes: 30,
            hourlyRate: 30_000,
            amount: 15_000,
          },
          {
            startedAt: local("2026-12-11 18:00"),
            endedAt: local("2026-12-11 18:47"),
            minutes: 47,
            billedMinutes: 60,
            hourlyRate: 40_000,
            amount: 40_000,
          },
        ],
      },
    ]);
  });

  it("estimates a running Segment up to `until`, as the Board does", () => {
    const running = [segment("2026-12-11 17:30", null)];

    const at = (time: string) =>
      priceTableTime({
        settings: suggestedPricingSettings,
        kind: open,
        segments: running,
        until: local(time),
      }).amount;

    expect([
      at("2026-12-11 17:30"),
      at("2026-12-11 17:31"),
      at("2026-12-11 18:47"),
    ]).toStrictEqual([0, 7500, 55_000]);
  });

  it("prices each Segment by the Rate rules it carries, not the current ones", () => {
    const before = wholeWeekRateRules(30_000);
    const after = wholeWeekRateRules(90_000);

    const priced = priceTableTime({
      settings: settingsWith({ roundingStep: 1 }),
      kind: open,
      segments: [
        segment("2026-12-11 10:00", "2026-12-11 11:00", before),
        segment("2026-12-11 11:00", "2026-12-11 12:00", after),
      ],
      until: local("2026-12-11 12:00"),
    });

    expect(priced.lines.map((line) => line.amount)).toStrictEqual([
      30_000, 90_000,
    ]);
    expect(priced.amount).toBe(120_000);
  });

  it("adds the Minimum charge to an Open session's table time", () => {
    const priced = priceTableTime({
      settings: settingsWith({ minimumCharge: 20_000 }),
      kind: open,
      segments: [segment("2026-12-11 10:00", "2026-12-11 10:10")],
      until: local("2026-12-11 10:10"),
    });

    expect(priced.lines.map(lineView)).toMatchObject([
      { kind: "table-time", amount: 7500 },
      { kind: "minimum-charge", amount: 12_500, minutes: 0, pieces: [] },
    ]);
    expect(priced.amount).toBe(20_000);
  });

  it("leaves out service charge and tax, which the Bill adds at checkout", () => {
    const priced = priceTableTime({
      settings: settingsWith({ serviceCharge: 500, tax: 1100 }),
      kind: open,
      segments: [segment("2026-12-11 17:30", "2026-12-11 18:47")],
      until: local("2026-12-11 18:47"),
    });

    expect(priced.lines.map((line) => line.kind)).toStrictEqual(["table-time"]);
    expect(priced.amount).toBe(55_000);
  });

  it("counts a Package's minutes as played and shows its Line", () => {
    const priced = priceTableTime({
      settings: suggestedPricingSettings,
      kind: {
        kind: "package",
        packageId: PackageId.make("happy-hour"),
        packageName: PackageName.make("Happy hour"),
        package: {
          tableTypeId: vip,
          minutes: 60,
          price: 50_000,
          hourlyRate: 60_000,
        },
      },
      segments: [
        segment(
          "2026-12-11 10:00",
          "2026-12-11 11:10",
          wholeWeekRateRules(60_000),
          vip
        ),
      ],
      until: local("2026-12-11 11:10"),
    });

    expect(priced).toMatchObject({
      amount: 50_000 + 15_000,
      minutes: 70,
      billedMinutes: 15,
    });
    expect(priced.lines.map(lineView)).toMatchObject([
      { kind: "package", amount: 50_000, minutes: 60, billedMinutes: 60 },
      { kind: "table-time", label: "Overtime", amount: 15_000 },
    ]);
  });
});

describe(computeBill, () => {
  it("prices a Segment by its own Rate rules over the Table type's", () => {
    const bill = computeBill({
      settings: suggestedPricingSettings,
      tableTimeSettings: Option.none(),
      rateRules: new Map([[regular, regularRules]]),
      session: open,
      segments: [
        {
          tableTypeId: regular,
          startedAt: local("2026-12-11 10:00"),
          endedAt: local("2026-12-11 11:00"),
          rateRules: wholeWeekRateRules(10_000),
        },
      ],
      orders: [],
      discount: Option.none(),
    });

    expect(bill.tableTime).toBe(10_000);
  });
});

describe(packageClockOf, () => {
  const twoHours = { minutes: 120 };

  it("runs out after the Package's minutes, and warns before", () => {
    const clock = packageClockOf(
      [segment("2026-12-11 16:00", null)],
      twoHours,
      { packageOnMove: "keeps-counting", packageWarningMinutes: 5 }
    );

    expect(clock).toStrictEqual(
      Option.some({
        runsOutAt: local("2026-12-11 18:00"),
        endedAtMove: false,
        warnsAt: Option.some(local("2026-12-11 17:55")),
      })
    );
  });

  it("doesn't warn when the Venue warns 0 minutes before", () => {
    const clock = packageClockOf(
      [segment("2026-12-11 16:00", null)],
      twoHours,
      { packageOnMove: "keeps-counting", packageWarningMinutes: 0 }
    );

    expect(Option.map(clock, (found) => found.warnsAt)).toStrictEqual(
      Option.some(Option.none())
    );
  });

  it("counts every Segment, and ends at a move when the Venue says so", () => {
    const moved = [
      segment("2026-12-11 16:00", "2026-12-11 16:30"),
      segment("2026-12-11 16:30", null, regularRules, vip),
    ];

    const runsOutAt = (packageOnMove: "keeps-counting" | "ends-at-move") =>
      Option.map(
        packageClockOf(moved, twoHours, {
          packageOnMove,
          packageWarningMinutes: 5,
        }),
        (found) => [found.runsOutAt, found.endedAtMove] as const
      );

    expect([
      runsOutAt("keeps-counting"),
      runsOutAt("ends-at-move"),
    ]).toStrictEqual([
      Option.some([local("2026-12-11 18:00"), false]),
      Option.some([local("2026-12-11 16:30"), true]),
    ]);
  });

  it("doesn't end at a move when the Package ran out before it", () => {
    const late = [
      segment("2026-12-11 16:00", "2026-12-11 18:30"),
      segment("2026-12-11 18:30", null, regularRules, vip),
    ];

    expect(
      Option.map(
        packageClockOf(late, twoHours, {
          packageOnMove: "ends-at-move",
          packageWarningMinutes: 5,
        }),
        (found) => [found.runsOutAt, found.endedAtMove] as const
      )
    ).toStrictEqual(Option.some([local("2026-12-11 18:00"), false]));
  });

  it("keeps counting across a move within the Table type", () => {
    const sameType = [
      segment("2026-12-11 16:00", "2026-12-11 16:30"),
      segment("2026-12-11 16:30", null),
    ];

    expect(
      Option.map(
        packageClockOf(sameType, twoHours, {
          packageOnMove: "ends-at-move",
          packageWarningMinutes: 5,
        }),
        (found) => [found.runsOutAt, found.endedAtMove] as const
      )
    ).toStrictEqual(Option.some([local("2026-12-11 18:00"), false]));
  });

  it("has no clock once every Segment ended before the Package ran out", () => {
    expect(
      packageClockOf(
        [segment("2026-12-11 16:00", "2026-12-11 17:00")],
        twoHours,
        {
          packageOnMove: "keeps-counting",
          packageWarningMinutes: 5,
        }
      )
    ).toStrictEqual(Option.none());
  });
});

describe(packagePhaseAt, () => {
  const clock = {
    runsOutAt: local("2026-12-11 18:00"),
    warnsAt: Option.some(local("2026-12-11 17:55")),
  };

  it("counts, then warns, then shows Time's up, from the exact minute", () => {
    expect(
      [
        "2026-12-11 16:00",
        "2026-12-11 17:54",
        "2026-12-11 17:55",
        "2026-12-11 17:59",
        "2026-12-11 18:00",
        "2026-12-11 23:00",
      ].map((now) => packagePhaseAt(clock, local(now)))
    ).toStrictEqual([
      "counting",
      "counting",
      "warning",
      "warning",
      "times-up",
      "times-up",
    ]);
  });

  it("goes from counting straight to Time's up without a warning", () => {
    const silent = { ...clock, warnsAt: Option.none() };

    expect(
      ["2026-12-11 17:59", "2026-12-11 18:00"].map((now) =>
        packagePhaseAt(silent, local(now))
      )
    ).toStrictEqual(["counting", "times-up"]);
  });
});

describe(runningTableStatus, () => {
  it("is Time's up only once a Package ran out", () => {
    expect([
      runningTableStatus(Option.none()),
      runningTableStatus(Option.some("counting")),
      runningTableStatus(Option.some("warning")),
      runningTableStatus(Option.some("times-up")),
    ]).toStrictEqual(["playing", "playing", "playing", "times-up"]);
  });
});
