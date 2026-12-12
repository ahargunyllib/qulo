import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { MinimumChargeScope, ServiceChargeScope } from "../src/index.ts";
import {
  can,
  cancelCounterSale,
  computeBill,
  counterSaleCancellable,
  CounterSaleInput,
  startCounterSale,
  VenueEvent,
} from "../src/index.ts";
import {
  example,
  order,
  rateRules,
  settingsWith,
  summary,
} from "./pricing-fixtures.ts";

const envelope = {
  venueId: "venue-1",
  actorId: "user-ana",
  correlationId: "correlation-1",
  occurredAt: "2026-12-12T09:00:00.000Z",
};

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

describe("the Counter sale Events", () => {
  it.each([
    {
      type: "CounterSaleStarted.v1",
      id: "01960000-0000-7000-8000-000000000070",
      ...envelope,
      payload: { billId: "bill-1", label: "Bar, Budi" },
    },
    {
      type: "CounterSaleStarted.v1",
      id: "01960000-0000-7000-8000-000000000071",
      ...envelope,
      payload: { billId: "bill-2", label: null },
    },
    {
      type: "CounterSaleCancelled.v1",
      id: "01960000-0000-7000-8000-000000000072",
      ...envelope,
      payload: { billId: "bill-1", label: "Bar, Budi" },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("a Counter sale as a Member starts it", () => {
  const decodeInput = Schema.decodeUnknownOption(CounterSaleInput);

  it("trims the label", () => {
    expect(decodeInput({ label: "  Bar, Budi " })).toStrictEqual(
      Option.some({ label: Option.some("Bar, Budi") })
    );
  });

  it.each([
    { why: "no label", input: { label: null } },
    { why: "a label left out", input: {} },
  ])("takes $why as no label", ({ input }) => {
    expect(decodeInput(input)).toStrictEqual(
      Option.some({ label: Option.none() })
    );
  });

  it("takes a 40-character label", () => {
    expect(Option.isSome(decodeInput({ label: "x".repeat(40) }))).toBeTruthy();
  });

  it.each([
    { why: "a 41-character label", label: "x".repeat(41) },
    { why: "a blank label", label: "   " },
    { why: "a label that isn't text", label: 40 },
  ])("refuses $why", ({ label }) => {
    expect(Option.isNone(decodeInput({ label }))).toBeTruthy();
  });
});

describe(counterSaleCancellable, () => {
  it.each([
    { why: "no Orders", orders: [], cancellable: true },
    {
      why: "only voided Orders",
      orders: [{ voided: true }, { voided: true }],
      cancellable: true,
    },
    {
      why: "an Order that isn't voided",
      orders: [{ voided: true }, { voided: false }],
      cancellable: false,
    },
  ])("is $cancellable with $why", ({ orders, cancellable }) => {
    expect(counterSaleCancellable(orders)).toBe(cancellable);
  });
});

describe("starting and cancelling a Counter sale", () => {
  it.each([
    { action: startCounterSale, name: "starting" },
    { action: cancelCounterSale(false), name: "cancelling" },
  ])("needs add-orders for $name", ({ action }) => {
    expect(
      can({ role: "member", permissions: new Set(["void-orders"]) }, action, {
        demo: false,
      })
    ).toStrictEqual({
      allowed: false,
      reason: "missing-permission",
      permission: "add-orders",
    });
  });

  it("refuses cancelling once the Bill is paid, even for the Owner", () => {
    expect(
      can({ role: "owner" }, cancelCounterSale(true), { demo: false })
    ).toStrictEqual({ allowed: false, reason: "bill-paid" });
  });
});

describe("a Counter sale's Bill", () => {
  const orders = [order("Iced tea", 2, 8000), order("Coffee", 1, 12_000, true)];

  /** A Counter sale priced with these settings, with the worked example's play given anyway. */
  const priced = (settings: Parameters<typeof settingsWith>[0]) =>
    computeBill({
      settings: settingsWith(settings),
      tableTimeSettings: Option.none(),
      rateRules,
      session: { kind: "counter-sale" },
      segments: [example],
      orders,
      discount: Option.none(),
    });

  it.each(["open-sessions", "all-sessions"] satisfies MinimumChargeScope[])(
    "has no table time and no Minimum charge, when it applies to %s",
    (appliesTo) => {
      const bill = priced({
        minimumCharge: 50_000,
        minimumChargeAppliesTo: appliesTo,
      });

      expect({ ...summary(bill), tableTime: bill.tableTime }).toStrictEqual({
        lines: ["order 16000", "order 0"],
        total: 16_000,
        tableTime: 0,
      });
    }
  );

  it.each([
    { appliesTo: "table-and-orders", serviceCharge: 1600 },
    { appliesTo: "orders", serviceCharge: 1600 },
    { appliesTo: "table", serviceCharge: 0 },
  ] satisfies {
    readonly appliesTo: ServiceChargeScope;
    readonly serviceCharge: number;
  }[])(
    "charges service on food and drinks only, when it applies to $appliesTo",
    ({ appliesTo, serviceCharge }) => {
      const bill = priced({
        serviceCharge: 1000,
        serviceChargeAppliesTo: appliesTo,
      });

      expect(bill.total).toBe(16_000 + serviceCharge);
    }
  );

  it("takes a discount, service charge and tax like any Bill", () => {
    const bill = computeBill({
      settings: settingsWith({ serviceCharge: 1000, tax: 1100 }),
      tableTimeSettings: Option.none(),
      rateRules: new Map(),
      session: { kind: "counter-sale" },
      segments: [],
      orders,
      discount: Option.some({ amount: 6000 }),
    });

    expect(summary(bill)).toStrictEqual({
      lines: [
        "order 16000",
        "order 0",
        "discount -6000",
        "service-charge 1000",
        "tax 1210",
      ],
      total: 12_210,
    });
  });
});
