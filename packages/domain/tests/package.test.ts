import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission } from "../src/index.ts";
import {
  canManageRates,
  Membership,
  ownerRoleId,
  ownerRoleName,
  Package,
  PackageId,
  PackageInput,
  PackageName,
  packageNameTaken,
  permissions,
  pricePerHour,
  RoleId,
  RoleName,
  sameTerms,
  TableTypeId,
  termsOf,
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

const twoHours = {
  tableTypeId: "type-regular",
  minutes: 120,
  price: 50_000,
  hourlyRate: 25_000,
};

describe("the Package Events", () => {
  it.each([
    {
      type: "PackageSaved.v1",
      id: "01960000-0000-7000-8000-000000000040",
      ...envelope,
      payload: {
        packageId: "package-1",
        name: "2 hours",
        terms: twoHours,
        previous: null,
      },
    },
    {
      type: "PackageSaved.v1",
      id: "01960000-0000-7000-8000-000000000041",
      ...envelope,
      payload: {
        packageId: "package-1",
        name: "2 hours VIP",
        terms: { ...twoHours, tableTypeId: "type-vip", price: 80_000 },
        previous: { name: "2 hours", terms: twoHours },
      },
    },
    {
      type: "PackageArchived.v1",
      id: "01960000-0000-7000-8000-000000000042",
      ...envelope,
      payload: {
        packageId: "package-1",
        name: "2 hours VIP",
        tableTypeId: "type-vip",
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("a Package as a Member saves it", () => {
  const decodeInput = Schema.decodeUnknownOption(PackageInput);
  const valid = { name: " 2 hours ", ...twoHours };

  it("trims the name and keeps the terms", () => {
    expect(decodeInput(valid)).toStrictEqual(
      Option.some({ ...valid, name: "2 hours" })
    );
  });

  it.each([
    { why: "a free Package", change: { price: 0 } },
    { why: "no rate after the Package", change: { hourlyRate: 0 } },
    { why: "one minute", change: { minutes: 1 } },
    { why: "a whole day", change: { minutes: 1440 } },
    { why: "Rp100,000,000", change: { price: 100_000_000 } },
    { why: "a 40-character name", change: { name: "x".repeat(40) } },
  ])("takes $why", ({ change }) => {
    expect(Option.isSome(decodeInput({ ...valid, ...change }))).toBeTruthy();
  });

  it.each([
    { why: "no name", change: { name: "  " } },
    { why: "a 41-character name", change: { name: "x".repeat(41) } },
    { why: "0 minutes", change: { minutes: 0 } },
    { why: "negative minutes", change: { minutes: -30 } },
    { why: "part of a minute", change: { minutes: 90.5 } },
    { why: "more than a day", change: { minutes: 1441 } },
    { why: "a negative price", change: { price: -1 } },
    { why: "part of a rupiah", change: { price: 50_000.5 } },
    { why: "a price over Rp100,000,000", change: { price: 100_000_001 } },
    { why: "a negative hourly rate", change: { hourlyRate: -1 } },
    { why: "no hourly rate", change: { hourlyRate: undefined } },
  ])("refuses $why", ({ change }) => {
    expect(Option.isNone(decodeInput({ ...valid, ...change }))).toBeTruthy();
  });

  it("copies the terms a Package session starts with", () => {
    const input = Schema.decodeUnknownSync(PackageInput)(valid);

    expect(termsOf(input)).toStrictEqual(twoHours);
  });
});

describe(sameTerms, () => {
  const terms = { ...twoHours, tableTypeId: TableTypeId.make("type-regular") };

  it.each([
    { why: "the same terms", other: terms, same: true },
    { why: "other minutes", other: { ...terms, minutes: 90 }, same: false },
    { why: "another price", other: { ...terms, price: 45_000 }, same: false },
    {
      why: "another hourly rate",
      other: { ...terms, hourlyRate: 30_000 },
      same: false,
    },
    {
      why: "another Table type",
      other: { ...terms, tableTypeId: TableTypeId.make("type-vip") },
      same: false,
    },
  ])("finds $why the same: $same", ({ other, same }) => {
    expect(sameTerms(terms, other)).toStrictEqual(same);
  });
});

describe(pricePerHour, () => {
  it.each([
    { minutes: 120, price: 50_000, perHour: 25_000 },
    { minutes: 60, price: 30_000, perHour: 30_000 },
    // 50,000 × 60 ÷ 90 is 33,333.33…, so it rounds down.
    { minutes: 90, price: 50_000, perHour: 33_333 },
    // 20,000 × 60 ÷ 45 is 26,666.66…, so it rounds up.
    { minutes: 45, price: 20_000, perHour: 26_667 },
    // 1 × 60 ÷ 120 = 0.5 rounds half up.
    { minutes: 120, price: 1, perHour: 1 },
    { minutes: 30, price: 0, perHour: 0 },
  ])(
    "prices $minutes minutes for Rp$price at Rp$perHour an hour",
    ({ minutes, price, perHour }) => {
      expect(pricePerHour({ minutes, price })).toBe(perHour);
    }
  );
});

const packageOf = (name: string, tableTypeId: TableTypeId) =>
  new Package({
    id: PackageId.make(`package-${name}`),
    name: PackageName.make(name),
    terms: { ...twoHours, tableTypeId },
  });

describe(packageNameTaken, () => {
  const regular = TableTypeId.make("type-regular");
  const vip = TableTypeId.make("type-vip");

  const others = [packageOf("2 hours", regular), packageOf("Night", vip)];

  it.each([
    { name: "2 hours", tableTypeId: regular, taken: true },
    { name: " 2 HOURS ", tableTypeId: regular, taken: true },
    { name: "2 hours", tableTypeId: vip, taken: false },
    { name: "night", tableTypeId: vip, taken: true },
    { name: "3 hours", tableTypeId: regular, taken: false },
  ])(
    "finds $name taken in $tableTypeId: $taken",
    ({ name, tableTypeId, taken }) => {
      expect(packageNameTaken(name, tableTypeId, others)).toStrictEqual(taken);
    }
  );
});

describe(canManageRates, () => {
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

  it("lets the Owner manage Packages", () => {
    expect(
      canManageRates(
        new Membership({
          venue,
          role: { id: ownerRoleId, name: ownerRoleName },
          permissions,
        })
      )
    ).toBeTruthy();
  });

  it("lets a Member whose Role holds manage-rates manage them", () => {
    expect(canManageRates(memberWith("manage-rates"))).toBeTruthy();
  });

  it("keeps the Packages page from a Member without manage-rates", () => {
    expect(canManageRates(memberWith("manage-tables"))).toBeFalsy();
  });
});
