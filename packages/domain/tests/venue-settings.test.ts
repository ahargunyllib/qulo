import { DateTime, Option, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  changedSettings,
  PricingSettings,
  SomeVenueSettings,
  suggestedPricingSettings,
  suggestedVenueSettings,
  VenueSettings,
} from "../src/index.ts";
import { price, settingsWith, summary } from "./pricing-fixtures.ts";

const encode = Schema.encodeSync(VenueSettings);

const suggested = encode(suggestedVenueSettings);

/** A value a browser could send for a setting, valid or not. */
type Sent = string | number | boolean | null | readonly Sent[];

const accepts = (overrides: Readonly<Record<string, Sent>>) =>
  Result.isSuccess(
    Schema.decodeUnknownResult(VenueSettings)({ ...suggested, ...overrides })
  );

describe("the suggested Venue settings", () => {
  it("are the answers in docs/product.md, encoded for JSON", () => {
    expect(suggested).toStrictEqual({
      timeZone: "Asia/Jakarta",
      businessDayCutoff: 360,
      roundingStep: 15,
      roundingDirection: "up",
      graceMinutes: 0,
      minimumCharge: 0,
      minimumChargeAppliesTo: "open-sessions",
      packageOvertime: "rate-rules",
      packageOnMove: "keeps-counting",
      packageWarningMinutes: 5,
      serviceCharge: 0,
      serviceChargeAppliesTo: "table-and-orders",
      tax: 0,
      pricesIncludeTax: false,
      taxIncludesServiceCharge: true,
      totalRounding: "none",
      paymentMethods: ["Cash", "QRIS", "E-wallet"],
      correctionsCountToward: "correction-day",
      receiptName: null,
      receiptAddress: null,
      receiptTaxId: null,
      receiptFooter: null,
    });
  });

  it("decode to themselves", () => {
    expect(accepts({})).toBeTruthy();
  });

  it("hold the one Business day cutoff that pricing reads", () => {
    expect(suggestedPricingSettings.businessDayCutoff).toBe(
      suggestedVenueSettings.businessDayCutoff
    );
    expect(Object.keys(PricingSettings.fields)).not.toContain("paymentMethods");
  });
});

/**
 * Every answer of every setting (ADR 0008): each row is a setting, the
 * answers it takes and values it refuses.
 */
const answers: readonly (readonly [
  setting: string,
  valid: readonly Sent[],
  invalid: readonly Sent[],
])[] = [
  [
    "timeZone",
    ["Asia/Jakarta", "Asia/Makassar", "Asia/Jayapura", "America/New_York"],
    ["Mars/Olympus", "", "Jakarta", 7, null],
  ],
  ["businessDayCutoff", [0, 360, 1439], [-1, 1440, 6.5, "06:00", null]],
  ["roundingStep", [1, 15, 30, 60], [0, 61, 7.5, -15, "15"]],
  ["roundingDirection", ["up", "nearest", "down"], ["ceil", "", null]],
  ["graceMinutes", [0, 5, 14], [-1, 15, 2.5, "0"]],
  ["minimumCharge", [0, 1, 25_000], [-1, 2500.5, "25000", null]],
  [
    "minimumChargeAppliesTo",
    ["open-sessions", "all-sessions"],
    ["package-sessions", ""],
  ],
  ["packageOvertime", ["rate-rules", "package-rate"], ["free", ""]],
  [
    "packageOnMove",
    ["keeps-counting", "same-type-only", "ends-at-move"],
    ["refused", ""],
  ],
  ["packageWarningMinutes", [0, 5, 60], [-1, 61, 2.5]],
  ["serviceCharge", [0, 500, 1025, 10_000], [-1, 10_001, 10.5, "500"]],
  [
    "serviceChargeAppliesTo",
    ["table-and-orders", "table", "orders"],
    ["food", ""],
  ],
  ["tax", [0, 1100, 1200, 10_000], [-1, 10_001, 11.5, "11%"]],
  ["pricesIncludeTax", [true, false], ["yes", 1, null]],
  ["taxIncludesServiceCharge", [true, false], ["no", 0, null]],
  ["totalRounding", ["none", 100, 500, 1000], [200, "100", 0, null]],
  [
    "paymentMethods",
    [
      ["Cash"],
      ["Cash", "QRIS", "E-wallet"],
      ["Cash", "QRIS", "E-wallet", "Debit card", "Bank transfer"],
      Array.from({ length: 12 }, (_, index) => `Method ${index + 1}`),
    ],
    [
      [],
      ["Cash", "cash"],
      ["Cash", ""],
      [" Cash"],
      ["x".repeat(31)],
      Array.from({ length: 13 }, (_, index) => `Method ${index + 1}`),
      "Cash",
    ],
  ],
  ["correctionsCountToward", ["correction-day", "bill-day"], ["today", ""]],
  [
    "receiptName",
    [null, "Rack & Roll", "x".repeat(80)],
    ["", " Rack", "x".repeat(81)],
  ],
  [
    "receiptAddress",
    [null, "Jl. Sudirman 1, Jakarta", "x".repeat(200)],
    ["", "Jl. Sudirman ", "x".repeat(201)],
  ],
  [
    "receiptTaxId",
    [null, "01.234.567.8-901.000", "x".repeat(40)],
    ["", "x".repeat(41)],
  ],
  [
    "receiptFooter",
    [null, "Thank you! Come again.", "x".repeat(200)],
    ["", "x".repeat(201)],
  ],
];

describe("each Venue setting", () => {
  it("has rows for every setting", () => {
    expect(answers.map(([setting]) => setting).toSorted()).toStrictEqual(
      Object.keys(VenueSettings.fields).toSorted()
    );
  });

  describe.each(answers)("%s", (setting, valid, invalid) => {
    it.each(valid.map((value) => [value]))("takes %j", (value) => {
      expect(
        accepts(
          // A step of 60 leaves room for every grace answer.
          setting === "graceMinutes"
            ? { roundingStep: 60, [setting]: value }
            : { [setting]: value }
        )
      ).toBeTruthy();
    });

    it.each(invalid.map((value) => [value]))("refuses %j", (value) => {
      expect(accepts({ [setting]: value })).toBeFalsy();
    });
  });

  it("refuses settings with one missing", () => {
    const { tax: _, ...withoutTax } = suggested;

    expect(
      Result.isSuccess(Schema.decodeUnknownResult(VenueSettings)(withoutTax))
    ).toBeFalsy();
  });

  it.each([
    [14, 15, true],
    [15, 15, false],
    [0, 1, true],
    [1, 1, false],
    [59, 60, true],
  ])(
    "with %i grace minutes and a %i-minute step, takes it: %s",
    (graceMinutes, roundingStep, accepted) => {
      expect(accepts({ graceMinutes, roundingStep })).toBe(accepted);
    }
  );

  it("points the grace error at grace minutes", () => {
    const result = Schema.decodeUnknownResult(VenueSettings)({
      ...suggested,
      graceMinutes: 15,
    });

    expect(Result.isFailure(result)).toBeTruthy();
    expect(String(Result.getFailure(result).pipe(Option.getOrThrow))).toMatch(
      /graceMinutes/u
    );
  });
});

describe(changedSettings, () => {
  it("finds nothing when nothing changed", () => {
    expect(
      changedSettings(suggestedVenueSettings, suggestedVenueSettings).keys
    ).toStrictEqual([]);
  });

  it("gives the new and previous value of each changed setting", () => {
    const after: VenueSettings = {
      ...suggestedVenueSettings,
      tax: 1100,
      receiptFooter: Option.some("Thank you!"),
      timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Makassar"),
    };

    const change = changedSettings(suggestedVenueSettings, after);
    const encodeSome = Schema.encodeSync(SomeVenueSettings);

    expect(change.keys).toStrictEqual(["timeZone", "tax", "receiptFooter"]);
    expect(encodeSome(change.changed)).toStrictEqual({
      timeZone: "Asia/Makassar",
      tax: 1100,
      receiptFooter: "Thank you!",
    });
    expect(encodeSome(change.previous)).toStrictEqual({
      timeZone: "Asia/Jakarta",
      tax: 0,
      receiptFooter: null,
    });
  });
});

describe("Venue settings and pricing", () => {
  it("price a Bill as they are", () => {
    const venueSettings: VenueSettings = {
      ...suggestedVenueSettings,
      tax: 1100,
      totalRounding: 1000,
    };

    expect(summary(price({ settings: venueSettings }))).toStrictEqual(
      summary(
        price({ settings: settingsWith({ tax: 1100, totalRounding: 1000 }) })
      )
    );
    expect(summary(price({ settings: venueSettings })).total).toBe(61_000);
  });
});
