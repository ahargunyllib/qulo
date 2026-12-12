import { Option, Schema } from "effect";
import { describe, expect, it, test } from "vite-plus/test";

import type {
  BillFor,
  PricingSettings,
  SessionSegment,
  ShowBillInput,
  TaxLine,
} from "../src/index.ts";
import {
  BillLineView,
  billLineViews,
  computeBill,
  OrderId,
  SegmentId,
  showBill,
  TableName,
  TotalRounding,
  wholeWeekRateRules,
} from "../src/index.ts";
import {
  local,
  order,
  regular,
  regularRules,
  settingsWith,
  summary,
  vip,
} from "./pricing-fixtures.ts";

const vipRules = wholeWeekRateRules(60_000);

/** A Segment between two Jakarta local times, or still running. */
const segment = (
  tableTypeId: typeof regular,
  from: string,
  to: string | null
): SessionSegment => ({
  tableTypeId,
  startedAt: local(from),
  endedAt: to === null ? Option.none() : Option.some(local(to)),
  rateRules: tableTypeId === regular ? regularRules : vipRules,
});

/**
 * A Session that moved: Regular from 17:30 to 18:20, then VIP until 19:05,
 * on Friday 11 December 2026. 95 minutes round up to 105, so the VIP Segment
 * bills 55 minutes at Rp60,000. Regular bills 30 minutes at Rp30,000 and 20
 * at Rp40,000.
 */
const moved = [
  segment(regular, "2026-12-11 17:30", "2026-12-11 18:20"),
  segment(vip, "2026-12-11 18:20", "2026-12-11 19:05"),
];

/** Food and drinks: Rp41,000 billed, and a voided coffee. */
const food = [
  order("Iced tea", 2, 8000),
  order("Fried noodles", 1, 25_000),
  order("Coffee", 1, 12_000, true),
];

const stopped = (pricedWith: PricingSettings): BillFor => ({
  kind: "session",
  session: { kind: "open" },
  segments: moved,
  pricedWith: Option.some(pricedWith),
});

/** The moved Session with food, stopped, shown with `settings` in force. */
const shown = (
  settings: Partial<PricingSettings>,
  input: Partial<ShowBillInput> = {}
) =>
  showBill({
    settings: settingsWith(settings),
    billFor: stopped(settingsWith()),
    orders: food,
    discount: Option.none(),
    until: local("2026-12-11 19:05"),
    ...input,
  });

/** The Lines before any charge: two Segments, then each Order. */
const played = [
  "table-time 28333",
  "table-time 55000",
  "order 16000",
  "order 25000",
  "order 0",
];

interface Row {
  readonly name: string;
  readonly settings: Partial<PricingSettings>;
  readonly lines: readonly string[];
  readonly total: number;
}

const checkRows = (rows: readonly Row[]) => {
  test.each(rows)("$name", ({ settings, lines, total }) => {
    expect(summary(shown(settings))).toStrictEqual({
      lines: [...played, ...lines],
      total,
    });
  });
};

describe("a Session with a table move and food Orders", () => {
  it("bills each Segment by its own Table, then each Order", () => {
    const bill = shown({});

    expect(summary(bill)).toStrictEqual({ lines: played, total: 124_333 });
    expect({ tableTime: bill.tableTime, orders: bill.orders }).toStrictEqual({
      tableTime: 83_333,
      orders: 41_000,
    });
  });

  describe("for every answer of the service charge", () => {
    checkRows([
      { name: "none", settings: {}, lines: [], total: 124_333 },
      {
        name: "10% on table time and food and drinks",
        settings: { serviceCharge: 1000 },
        lines: ["service-charge 12433"],
        total: 136_766,
      },
      {
        name: "10% on table time only",
        settings: { serviceCharge: 1000, serviceChargeAppliesTo: "table" },
        lines: ["service-charge 8333"],
        total: 132_666,
      },
      {
        name: "10% on food and drinks only",
        settings: { serviceCharge: 1000, serviceChargeAppliesTo: "orders" },
        lines: ["service-charge 4100"],
        total: 128_433,
      },
    ]);
  });

  describe("for every answer of the tax, with a 10% service charge", () => {
    const service = { serviceCharge: 1000 } as const;

    checkRows([
      {
        name: "none",
        settings: service,
        lines: ["service-charge 12433"],
        total: 136_766,
      },
      {
        name: "11% on top, counting the service charge",
        settings: { ...service, tax: 1100 },
        lines: ["service-charge 12433", "tax 15044"],
        total: 151_810,
      },
      {
        name: "11% on top, not counting the service charge",
        settings: { ...service, tax: 1100, taxIncludesServiceCharge: false },
        lines: ["service-charge 12433", "tax 13677"],
        total: 150_443,
      },
      {
        name: "11% included, counting the service charge",
        settings: { ...service, tax: 1100, pricesIncludeTax: true },
        lines: ["service-charge 12433", "tax 13553"],
        total: 136_766,
      },
      {
        name: "11% included, not counting the service charge",
        settings: {
          ...service,
          tax: 1100,
          pricesIncludeTax: true,
          taxIncludesServiceCharge: false,
        },
        lines: ["service-charge 12433", "tax 12321"],
        total: 136_766,
      },
    ]);
  });

  describe("for every answer of the total rounding, with service and tax", () => {
    const charged = { serviceCharge: 1000, tax: 1100 } as const;
    const chargeLines = ["service-charge 12433", "tax 15044"];

    checkRows([
      {
        name: "not rounded",
        settings: charged,
        lines: chargeLines,
        total: 151_810,
      },
      {
        name: "to the nearest Rp100",
        settings: { ...charged, totalRounding: 100 },
        lines: [...chargeLines, "total-rounding -10"],
        total: 151_800,
      },
      {
        name: "to the nearest Rp500",
        settings: { ...charged, totalRounding: 500 },
        lines: [...chargeLines, "total-rounding 190"],
        total: 152_000,
      },
      {
        name: "to the nearest Rp1,000",
        settings: { ...charged, totalRounding: 1000 },
        lines: [...chargeLines, "total-rounding 190"],
        total: 152_000,
      },
    ]);
  });

  const answers = {
    serviceChargeAppliesTo: ["table-and-orders", "table", "orders"],
    pricesIncludeTax: [false, true],
    taxIncludesServiceCharge: [false, true],
    totalRounding: TotalRounding.literals,
  } as const;

  const everyAnswer = answers.serviceChargeAppliesTo.flatMap(
    (serviceChargeAppliesTo) =>
      answers.pricesIncludeTax.flatMap((pricesIncludeTax) =>
        answers.taxIncludesServiceCharge.flatMap((taxIncludesServiceCharge) =>
          answers.totalRounding.map((totalRounding) => ({
            serviceCharge: 1000,
            serviceChargeAppliesTo,
            tax: 1100,
            pricesIncludeTax,
            taxIncludesServiceCharge,
            totalRounding,
          }))
        )
      )
  );

  it.each(everyAnswer)(
    "adds up with service on $serviceChargeAppliesTo, tax included $pricesIncludeTax, tax on service $taxIncludesServiceCharge, rounding $totalRounding",
    (settings) => {
      const bill = shown(settings);

      // Every Line counts toward the total, except tax that prices include.
      const counted = bill.lines.filter(
        (line) => !(line.kind === "tax" && line.included)
      );

      expect(bill.total).toBe(
        counted.reduce((total, line) => total + line.amount, 0)
      );
      expect(
        bill.lines.slice(0, played.length).map((line) => line.kind)
      ).toStrictEqual(["table-time", "table-time", "order", "order", "order"]);

      const tax = bill.lines.find(
        (line): line is TaxLine => line.kind === "tax"
      );

      expect(tax?.included).toBe(settings.pricesIncludeTax);

      // A rounded total is a whole number of the rounding unit.
      const unit =
        settings.totalRounding === "none" ? 1 : settings.totalRounding;

      expect(bill.total % unit).toBe(0);
    }
  );
});

describe(showBill, () => {
  it("prices table time with the settings stored at the stop, and the rest with those in force", () => {
    // Priced at the stop by the minute, with a Minimum charge. The Venue
    // has since changed to 60-minute steps and no Minimum charge.
    const pricedWith = settingsWith({
      roundingStep: 1,
      minimumCharge: 100_000,
    });

    const bill = showBill({
      settings: settingsWith({ roundingStep: 60, serviceCharge: 1000 }),
      billFor: stopped(pricedWith),
      orders: food,
      discount: Option.none(),
      until: local("2026-12-11 23:00"),
    });

    // 30 at Rp30,000, 20 at Rp40,000 and 45 at Rp60,000, minute by minute,
    // then the Minimum charge tops it up to Rp100,000.
    expect(summary(bill)).toStrictEqual({
      lines: [
        "table-time 28333",
        "table-time 45000",
        "minimum-charge 26667",
        "order 16000",
        "order 25000",
        "order 0",
        "service-charge 14100",
      ],
      total: 155_100,
    });
  });

  it("estimates a running Session's table time up to `until`, with the settings in force", () => {
    const running: BillFor = {
      kind: "session",
      session: { kind: "open" },
      segments: [
        moved[0] ?? segment(regular, "2026-12-11 17:30", "2026-12-11 18:20"),
        segment(vip, "2026-12-11 18:20", null),
      ],
      pricedWith: Option.none(),
    };

    const bill = showBill({
      settings: settingsWith({ tax: 1100 }),
      billFor: running,
      orders: food,
      discount: Option.none(),
      until: local("2026-12-11 19:05"),
    });

    expect(summary(bill)).toStrictEqual({
      lines: [...played, "tax 13677"],
      total: 138_010,
    });
  });

  it("is what computeBill prices for the same Session", () => {
    const settings = settingsWith({ serviceCharge: 500, totalRounding: 500 });

    expect(
      showBill({
        settings,
        billFor: stopped(settings),
        orders: food,
        discount: Option.some({ percent: 1000 }),
        until: local("2026-12-12 01:00"),
      })
    ).toStrictEqual(
      computeBill({
        settings,
        tableTimeSettings: Option.some(settings),
        rateRules: new Map(),
        session: { kind: "open" },
        segments: moved.map((one) => ({
          tableTypeId: one.tableTypeId,
          startedAt: one.startedAt,
          endedAt: Option.getOrThrow(one.endedAt),
          rateRules: one.rateRules,
        })),
        orders: food,
        discount: Option.some({ percent: 1000 }),
      })
    );
  });

  it("prices a Counter sale's Orders only, with the settings in force", () => {
    const bill = showBill({
      settings: settingsWith({
        minimumCharge: 50_000,
        serviceCharge: 1000,
        totalRounding: 1000,
      }),
      billFor: { kind: "counter-sale" },
      orders: food,
      discount: Option.none(),
      until: local("2026-12-11 19:05"),
    });

    expect(summary(bill)).toStrictEqual({
      lines: [
        "order 16000",
        "order 25000",
        "order 0",
        "service-charge 4100",
        "total-rounding -100",
      ],
      total: 45_000,
    });
  });
});

describe("showBill with a discount", () => {
  // Table time Rp83,333 and food and drinks Rp41,000: Rp124,333. 10% is
  // Rp12,433, split Rp8,333 on table time and Rp4,100 on Orders (P9), so
  // Rp75,000 and Rp36,900 are left.
  const tenPercent = { discount: Option.some({ percent: 1000 }) };

  it.each([
    {
      name: "service charge on table time and Orders, tax counting it",
      settings: { serviceCharge: 1000, tax: 1100 },
      charges: ["service-charge 11190", "tax 13540"],
      total: 136_630,
    },
    {
      name: "service charge on table time only",
      settings: { serviceCharge: 1000, serviceChargeAppliesTo: "table" },
      charges: ["service-charge 7500"],
      total: 119_400,
    },
    {
      name: "service charge on Orders only",
      settings: { serviceCharge: 1000, serviceChargeAppliesTo: "orders" },
      charges: ["service-charge 3690"],
      total: 115_590,
    },
    {
      name: "tax that doesn't count the service charge",
      settings: {
        serviceCharge: 1000,
        tax: 1100,
        taxIncludesServiceCharge: false,
      },
      charges: ["service-charge 11190", "tax 12309"],
      total: 135_399,
    },
    {
      name: "tax included in prices",
      settings: { serviceCharge: 1000, tax: 1100, pricesIncludeTax: true },
      charges: ["service-charge 11190", "tax 12198"],
      total: 123_090,
    },
    {
      name: "the total rounded to Rp1,000",
      settings: { serviceCharge: 1000, tax: 1100, totalRounding: 1000 },
      charges: ["service-charge 11190", "tax 13540", "total-rounding 370"],
      total: 137_000,
    },
  ] satisfies readonly {
    readonly name: string;
    readonly settings: Partial<PricingSettings>;
    readonly charges: readonly string[];
    readonly total: number;
  }[])("takes it off before the $name", ({ settings, charges, total }) => {
    expect(summary(shown(settings, tenPercent))).toStrictEqual({
      lines: [...played, "discount -12433", ...charges],
      total,
    });
  });

  it("splits it between table time and Orders", () => {
    expect(
      shown({}, tenPercent).lines.find((line) => line.kind === "discount")
    ).toStrictEqual({
      kind: "discount",
      label: "Discount 10%",
      amount: -12_433,
      onTableTime: 8333,
      onOrders: 4100,
    });
  });

  it("stops an amount at the subtotal, so nothing is left to charge", () => {
    expect(
      summary(
        shown(
          { serviceCharge: 1000, tax: 1100 },
          { discount: Option.some({ amount: 200_000 }) }
        )
      )
    ).toStrictEqual({
      lines: [...played, "discount -124333", "service-charge 0", "tax 0"],
      total: 0,
    });
  });

  it("shows a zero discount as a Line of 0", () => {
    expect(
      summary(shown({}, { discount: Option.some({ percent: 0 }) }))
    ).toStrictEqual({ lines: [...played, "discount 0"], total: 124_333 });
  });

  it("takes it off a running Session's estimate and a Counter sale", () => {
    const running = showBill({
      settings: settingsWith(),
      billFor: {
        kind: "session",
        session: { kind: "open" },
        segments: [segment(regular, "2026-12-11 17:30", null)],
        pricedWith: Option.none(),
      },
      orders: [],
      discount: Option.some({ amount: 5000 }),
      until: local("2026-12-11 18:00"),
    });

    const sale = showBill({
      settings: settingsWith(),
      billFor: { kind: "counter-sale" },
      orders: food,
      discount: Option.some({ percent: 5000 }),
      until: local("2026-12-11 18:00"),
    });

    expect(summary(running)).toStrictEqual({
      lines: ["table-time 15000", "discount -5000"],
      total: 10_000,
    });
    expect(summary(sale)).toStrictEqual({
      lines: ["order 16000", "order 25000", "order 0", "discount -20500"],
      total: 20_500,
    });
  });
});

describe(billLineViews, () => {
  /** What names the moved Session's Lines, and each Order of `food`. */
  const names = {
    tableNames: [TableName.make("3"), TableName.make("VIP 1")],
    segmentIds: [SegmentId.make("segment-3"), SegmentId.make("segment-v1")],
    orders: ["tea", "noodles", "coffee"].map((id) => ({
      orderId: OrderId.make(id),
      recorded: Option.none(),
    })),
  };

  it("names each Segment's Table and leaves voided Orders out", () => {
    const views = billLineViews(
      shown({ serviceCharge: 1000, tax: 1100, pricesIncludeTax: true }),
      names
    );

    expect(
      views.map((line) => [line.kind, line.label, line.amount])
    ).toStrictEqual([
      ["table-time", "Table time", 28_333],
      ["table-time", "Table time", 55_000],
      ["order", "Iced tea", 16_000],
      ["order", "Fried noodles", 25_000],
      ["service-charge", "Service charge 10%", 12_433],
      ["tax", "Tax 11% (included)", 13_553],
    ]);
    expect(
      views.flatMap((line) =>
        line.kind === "table-time" ? [Option.getOrNull(line.tableName)] : []
      )
    ).toStrictEqual(["3", "VIP 1"]);
    expect(views.find((line) => line.kind === "order")).toStrictEqual({
      kind: "order",
      orderId: "tea",
      label: "Iced tea",
      amount: 16_000,
      quantity: 2,
      unitPrice: 8000,
      recorded: Option.none(),
    });
  });

  it("names each table time Line's Segment and each Order, for an Override", () => {
    const views = billLineViews(
      shown(
        {},
        {
          lineAmounts: {
            tableTime: new Map([[1, 50_000]]),
            package: Option.none(),
            minimumCharge: Option.none(),
          },
        }
      ),
      {
        ...names,
        orders: names.orders.map((named) =>
          named.orderId === "noodles"
            ? {
                ...named,
                recorded: Option.some({ unitPrice: 30_000, quantity: 1 }),
              }
            : named
        ),
      }
    );

    const changes = (line: (typeof views)[number]) => {
      if (line.kind === "table-time") {
        return [
          line.kind,
          Option.getOrNull(line.segmentId),
          line.amount,
          Option.getOrNull(line.recordedAmount),
        ];
      }

      if (line.kind === "order") {
        return [
          line.kind,
          line.orderId,
          line.amount,
          Option.getOrNull(line.recorded),
        ];
      }

      return [line.kind];
    };

    expect(views.map(changes)).toStrictEqual([
      ["table-time", "segment-3", 28_333, null],
      ["table-time", "segment-v1", 50_000, 55_000],
      ["order", "tea", 16_000, null],
      ["order", "noodles", 25_000, { unitPrice: 30_000, quantity: 1 }],
    ]);
  });

  it("keeps a discount and the rounding as negative amounts", () => {
    const bill = computeBill({
      settings: settingsWith({ totalRounding: 1000 }),
      tableTimeSettings: Option.none(),
      rateRules: new Map(),
      session: { kind: "counter-sale" },
      segments: [],
      orders: food,
      discount: Option.some({ amount: 1200 }),
    });

    const views = billLineViews(bill, {
      tableNames: [],
      segmentIds: [],
      orders: food.map((_, index) => ({
        orderId: OrderId.make(`order-${index}`),
        recorded: Option.none(),
      })),
    });

    expect(views.slice(2)).toStrictEqual([
      {
        kind: "discount",
        label: "Discount",
        amount: -1200,
        onTableTime: 0,
        onOrders: 1200,
      },
      { kind: "total-rounding", label: "Rounding", amount: 200 },
    ]);
  });

  it("round-trips every Line through JSON", () => {
    const views = billLineViews(
      shown({ serviceCharge: 1000, tax: 1100, totalRounding: 1000 }),
      names
    );

    const codec = Schema.fromJsonString(Schema.Array(BillLineView));

    expect(
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(views))
    ).toStrictEqual(views);
  });
});
