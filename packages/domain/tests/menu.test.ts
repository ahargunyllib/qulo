import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission } from "../src/index.ts";
import {
  canManageMenu,
  canSetMenuAvailability,
  MenuCategoryInput,
  MenuItemInput,
  menuNameTaken,
  Membership,
  ownerRoleId,
  ownerRoleName,
  permissions,
  RoleId,
  RoleName,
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

describe("the Menu Events", () => {
  it.each([
    {
      type: "MenuCategorySaved.v1",
      id: eventId(50),
      ...envelope,
      payload: { menuCategoryId: "category-1", name: "Drinks", previous: null },
    },
    {
      type: "MenuCategorySaved.v1",
      id: eventId(51),
      ...envelope,
      payload: {
        menuCategoryId: "category-1",
        name: "Cold drinks",
        previous: { name: "Drinks" },
      },
    },
    {
      type: "MenuCategoryArchived.v1",
      id: eventId(52),
      ...envelope,
      payload: { menuCategoryId: "category-1", name: "Cold drinks" },
    },
    {
      type: "MenuCategoriesReordered.v1",
      id: eventId(53),
      ...envelope,
      payload: {
        menuCategoryIds: ["category-2", "category-1"],
        previous: ["category-1", "category-2"],
      },
    },
    {
      type: "MenuItemSaved.v1",
      id: eventId(54),
      ...envelope,
      payload: {
        menuItemId: "item-1",
        name: "Iced tea",
        menuCategoryId: "category-1",
        price: 8000,
        previous: null,
      },
    },
    {
      type: "MenuItemSaved.v1",
      id: eventId(55),
      ...envelope,
      payload: {
        menuItemId: "item-1",
        name: "Iced lemon tea",
        menuCategoryId: "category-2",
        price: 10_000,
        previous: {
          name: "Iced tea",
          menuCategoryId: "category-1",
          price: 8000,
        },
      },
    },
    {
      type: "MenuItemArchived.v1",
      id: eventId(56),
      ...envelope,
      payload: {
        menuItemId: "item-1",
        name: "Iced lemon tea",
        menuCategoryId: "category-2",
      },
    },
    {
      type: "MenuItemsReordered.v1",
      id: eventId(57),
      ...envelope,
      payload: {
        menuItemIds: ["item-2", "item-1"],
        previous: ["item-1", "item-2"],
      },
    },
    {
      type: "MenuItemAvailabilityChanged.v1",
      id: eventId(58),
      ...envelope,
      payload: { menuItemId: "item-1", available: false },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );
});

describe("a Menu category as a Member saves it", () => {
  const decodeInput = Schema.decodeUnknownOption(MenuCategoryInput);

  it("trims the name", () => {
    expect(decodeInput({ name: "  Drinks " })).toStrictEqual(
      Option.some({ name: "Drinks" })
    );
  });

  it.each([
    { why: "no name", name: "   " },
    { why: "a 41-character name", name: "x".repeat(41) },
  ])("refuses $why", ({ name }) => {
    expect(Option.isNone(decodeInput({ name }))).toBeTruthy();
  });

  it("takes a 40-character name", () => {
    expect(Option.isSome(decodeInput({ name: "x".repeat(40) }))).toBeTruthy();
  });
});

describe("a Menu item as a Member saves it", () => {
  const decodeInput = Schema.decodeUnknownOption(MenuItemInput);

  const valid = {
    name: " Iced tea ",
    menuCategoryId: "category-1",
    price: 8000,
  };

  it("trims the name and keeps the Menu category and price", () => {
    expect(decodeInput(valid)).toStrictEqual(
      Option.some({ ...valid, name: "Iced tea" })
    );
  });

  it.each([
    { why: "a free Menu item", change: { price: 0 } },
    { why: "Rp100,000,000", change: { price: 100_000_000 } },
    { why: "a 40-character name", change: { name: "x".repeat(40) } },
  ])("takes $why", ({ change }) => {
    expect(Option.isSome(decodeInput({ ...valid, ...change }))).toBeTruthy();
  });

  it.each([
    { why: "no name", change: { name: "  " } },
    { why: "a 41-character name", change: { name: "x".repeat(41) } },
    { why: "a negative price", change: { price: -1 } },
    { why: "part of a rupiah", change: { price: 8000.5 } },
    { why: "a price over Rp100,000,000", change: { price: 100_000_001 } },
    { why: "a price as text", change: { price: "8000" } },
    { why: "no Menu category", change: { menuCategoryId: undefined } },
  ])("refuses $why", ({ change }) => {
    expect(Option.isNone(decodeInput({ ...valid, ...change }))).toBeTruthy();
  });

  it("leaves availability out: it is set apart", () => {
    expect(
      Option.map(decodeInput({ ...valid, available: false }), (input) =>
        Object.keys(input).toSorted()
      )
    ).toStrictEqual(Option.some(["menuCategoryId", "name", "price"]));
  });
});

describe(menuNameTaken, () => {
  const others = [{ name: "Iced tea" }, { name: "Coffee" }];

  it.each([
    { name: "Iced tea", taken: true },
    { name: " ICED TEA ", taken: true },
    { name: "coffee", taken: true },
    { name: "Iced coffee", taken: false },
  ])("finds $name taken: $taken", ({ name, taken }) => {
    expect(menuNameTaken(name, others)).toStrictEqual(taken);
  });

  it("finds nothing taken in an empty Menu", () => {
    expect(menuNameTaken("Iced tea", [])).toBeFalsy();
  });
});

describe("who sees the Menu controls", () => {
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

  const cashier = memberWith(
    ...(starterRoles.find((found) => found.name === "Cashier")?.permissions ??
      [])
  );

  it.each([
    { who: "the Owner", membership: owner, manage: true, availability: true },
    {
      who: "a Member with manage-menu",
      membership: memberWith("manage-menu"),
      manage: true,
      availability: false,
    },
    {
      who: "a Member with set-menu-availability",
      membership: memberWith("set-menu-availability"),
      manage: false,
      availability: true,
    },
    {
      who: "a Cashier",
      membership: cashier,
      manage: false,
      availability: true,
    },
    {
      who: "a Member with neither",
      membership: memberWith("start-sessions"),
      manage: false,
      availability: false,
    },
  ])(
    "lets $who manage the Menu: $manage, set availability: $availability",
    ({ membership, manage, availability }) => {
      expect({
        manage: canManageMenu(membership),
        availability: canSetMenuAvailability(membership),
      }).toStrictEqual({ manage, availability });
    }
  );
});
