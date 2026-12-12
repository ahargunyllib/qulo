import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Discount, Permission } from "../src/index.ts";
import {
  amountFromText,
  applyDiscount,
  can,
  canApplyDiscounts,
  DiscountInput,
  DiscountReasonInput,
  Membership,
  ownerRoleId,
  ownerRoleName,
  percentFromText,
  permissions,
  RoleId,
  RoleName,
  sameDiscount,
  starterRoles,
  Venue,
  VenueEvent,
  VenueId,
  VenueName,
} from "../src/index.ts";

const envelope = {
  venueId: "venue-1",
  actorId: "user-ana",
  correlationId: "correlation-1",
  occurredAt: "2026-12-12T09:00:00.000Z",
};

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

const eventId = (n: number) =>
  `01960000-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;

describe("the discount Events", () => {
  it.each([
    {
      type: "DiscountApplied.v1",
      id: eventId(70),
      ...envelope,
      payload: {
        billId: "bill-1",
        sessionId: "session-1",
        discount: { percent: 1250 },
        previous: null,
        reason: "Regular customer",
      },
    },
    {
      type: "DiscountApplied.v1",
      id: eventId(71),
      ...envelope,
      payload: {
        billId: "bill-2",
        sessionId: null,
        discount: { amount: 5000 },
        previous: { percent: 1000 },
        reason: "The Owner's friend",
      },
    },
    {
      type: "DiscountRemoved.v1",
      id: eventId(72),
      ...envelope,
      payload: {
        billId: "bill-1",
        sessionId: "session-1",
        previous: { amount: 5000 },
        reason: "Given on the wrong Bill",
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("a discount as a Member gives it", () => {
  const decodeInput = Schema.decodeUnknownOption(DiscountInput);

  it("keeps a percentage in basis points and trims the reason", () => {
    expect(
      decodeInput({ discount: { percent: 1250 }, reason: " Regular " })
    ).toStrictEqual(
      Option.some({
        discount: Option.some({ percent: 1250 }),
        reason: "Regular",
      })
    );
  });

  it("keeps an amount in rupiah", () => {
    expect(
      Option.map(
        decodeInput({ discount: { amount: 5000 }, reason: "Regular" }),
        (input) => input.discount
      )
    ).toStrictEqual(Option.some(Option.some({ amount: 5000 })));
  });

  it("takes none as taking the discount off", () => {
    expect(
      Option.map(
        decodeInput({ discount: null, reason: "Wrong Bill" }),
        (input) => input.discount
      )
    ).toStrictEqual(Option.some(Option.none()));
  });

  it.each([
    { why: "0%", discount: { percent: 0 } },
    { why: "100%", discount: { percent: 10_000 } },
    { why: "12.34%", discount: { percent: 1234 } },
    { why: "Rp0", discount: { amount: 0 } },
    { why: "any amount, which pricing caps", discount: { amount: 9_999_999 } },
  ])("takes $why", ({ discount }) => {
    expect(
      Option.isSome(decodeInput({ discount, reason: "Regular" }))
    ).toBeTruthy();
  });

  it.each([
    { why: "more than 100%", discount: { percent: 10_001 } },
    { why: "a negative percentage", discount: { percent: -100 } },
    { why: "three decimals of a percent", discount: { percent: 1234.5 } },
    { why: "a negative amount", discount: { amount: -1 } },
    { why: "part of a rupiah", discount: { amount: 0.5 } },
    { why: "an amount as text", discount: { amount: "5000" } },
    { why: "neither", discount: {} },
  ])("refuses $why", ({ discount }) => {
    expect(
      Option.isNone(decodeInput({ discount, reason: "Regular" }))
    ).toBeTruthy();
  });
});

describe("a discount's reason", () => {
  const decodeReason = Schema.decodeUnknownOption(DiscountReasonInput);

  it("is trimmed", () => {
    expect(decodeReason("  Regular ")).toStrictEqual(Option.some("Regular"));
  });

  it("holds up to 200 characters", () => {
    expect(Option.isSome(decodeReason("x".repeat(200)))).toBeTruthy();
    expect(Option.isNone(decodeReason("x".repeat(201)))).toBeTruthy();
  });

  it("is required", () => {
    expect(Option.isNone(decodeReason("   "))).toBeTruthy();
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(DiscountInput)({
          discount: { percent: 1000 },
        })
      )
    ).toBeTruthy();
  });
});

describe(sameDiscount, () => {
  const ten: Option.Option<Discount> = Option.some({ percent: 1000 });

  it.each([
    { a: ten, b: ten, same: true },
    { a: Option.none(), b: Option.none(), same: true },
    {
      a: Option.some({ amount: 1000 }),
      b: Option.some({ amount: 1000 }),
      same: true,
    },
    { a: ten, b: Option.some({ percent: 1500 }), same: false },
    { a: ten, b: Option.some({ amount: 1000 }), same: false },
    { a: ten, b: Option.none(), same: false },
    { a: Option.none(), b: ten, same: false },
  ] satisfies readonly {
    readonly a: Option.Option<Discount>;
    readonly b: Option.Option<Discount>;
    readonly same: boolean;
  }[])("is $same for $a and $b", ({ a, b, same }) => {
    expect(sameDiscount(a, b)).toBe(same);
  });
});

describe(percentFromText, () => {
  it.each([
    ["10", 1000],
    ["12.5", 1250],
    ["12,5", 1250],
    ["0.01", 1],
    [" 7.25 ", 725],
    ["0", 0],
    ["100", 10_000],
  ])("reads %j as %i basis points", (typed, rate) => {
    expect(percentFromText(typed)).toStrictEqual(Option.some(rate));
  });

  it.each(["", "abc", "100.01", "101", "12.345", "-5", "5%"])(
    "refuses %j",
    (typed) => {
      expect(percentFromText(typed)).toStrictEqual(Option.none());
    }
  );
});

describe(amountFromText, () => {
  it.each([
    ["5000", 5000],
    ["25.000", 25_000],
    ["25,000", 25_000],
    ["1.250.000", 1_250_000],
    ["0", 0],
  ])("reads %j as Rp%i", (typed, amount) => {
    expect(amountFromText(typed)).toStrictEqual(Option.some(amount));
  });

  it.each(["", "Rp5000", "5000.5", "-1", "25.00"])("refuses %j", (typed) => {
    expect(amountFromText(typed)).toStrictEqual(Option.none());
  });
});

describe("giving discounts", () => {
  const venue = new Venue({
    id: VenueId.make("venue-1"),
    name: VenueName.make("Rack & Roll"),
    createdAt: DateTime.makeUnsafe("2026-12-12T00:00:00Z"),
  });

  const memberWith = (...held: readonly Permission[]) =>
    new Membership({
      venue,
      role: { id: RoleId.make("role-1"), name: RoleName.make("Floor lead") },
      permissions: held,
    });

  const owner = new Membership({
    venue,
    role: { id: ownerRoleId, name: ownerRoleName },
    permissions,
  });

  const starter = (name: string) =>
    memberWith(
      ...(starterRoles.find((found) => found.name === name)?.permissions ?? [])
    );

  it.each([
    { who: "the Owner", membership: owner, allowed: true },
    { who: "an Admin", membership: starter("Admin"), allowed: true },
    { who: "a Cashier", membership: starter("Cashier"), allowed: false },
    {
      who: "a Member with apply-discounts",
      membership: memberWith("apply-discounts"),
      allowed: true,
    },
  ])("lets $who give discounts: $allowed", ({ membership, allowed }) => {
    expect(canApplyDiscounts(membership)).toBe(allowed);
  });

  it("refuses a discount once the Bill is paid, even for the Owner", () => {
    expect(
      can({ role: "owner" }, applyDiscount(true), { demo: false })
    ).toStrictEqual({ allowed: false, reason: "bill-paid" });
  });
});
