import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { SessionSegment } from "../src/index.ts";
import {
  computeBill,
  lineView,
  PackageId,
  PackageName,
  priceTableTime,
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
