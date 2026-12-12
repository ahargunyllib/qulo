import { Schema, SchemaTransformation } from "effect";

import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { Rupiah } from "./pricing/money.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/** A named group of Menu items, such as Drinks or Food. */
export const MenuCategoryId = Schema.String.pipe(
  Schema.brand("MenuCategoryId")
);

export type MenuCategoryId = typeof MenuCategoryId.Type;

/** Something sold besides table time, such as Iced tea. */
export const MenuItemId = Schema.String.pipe(Schema.brand("MenuItemId"));

export type MenuItemId = typeof MenuItemId.Type;

/** A Menu category's name, such as Drinks, as the Menu page shows it. */
export const MenuCategoryName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(40)
).pipe(Schema.brand("MenuCategoryName"));

export type MenuCategoryName = typeof MenuCategoryName.Type;

/** A Menu category's name as a person types it: trimmed on decode. */
export const MenuCategoryNameInput = Schema.String.pipe(
  Schema.decodeTo(MenuCategoryName, SchemaTransformation.trim())
);

/**
 * A Menu item's name, such as Iced tea, as Orders and Bills show it. An
 * Order keeps naming its Menu item after the item is renamed or archived.
 */
export const MenuItemName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(40)
).pipe(Schema.brand("MenuItemName"));

export type MenuItemName = typeof MenuItemName.Type;

/** A Menu item's name as a person types it: trimmed on decode. */
export const MenuItemNameInput = Schema.String.pipe(
  Schema.decodeTo(MenuItemName, SchemaTransformation.trim())
);

/**
 * The most a Menu item's price can be when a Member saves one:
 * Rp100,000,000, as for a Package. It keeps a typing mistake out of the
 * Bills, and every amount far inside a safe integer.
 */
export const menuLimits = { price: 100_000_000 };

/** A Menu item's price in whole rupiah: Rp0 to Rp100,000,000. */
export const MenuItemPrice = Rupiah.check(
  Schema.isLessThanOrEqualTo(menuLimits.price)
);

/**
 * A named group of Menu items. Only an active one is listed, in the order
 * the Venue set.
 */
export class MenuCategory extends Schema.Class<MenuCategory>("MenuCategory")({
  id: MenuCategoryId,
  name: MenuCategoryName,
}) {}

/**
 * Something sold besides table time: a name, one Menu category, a price in
 * whole rupiah, and whether it can be ordered now. An Order copies the price
 * when it is added, so a new price never changes an Order. Only an active one
 * is listed, in the order the Venue set.
 */
export class MenuItem extends Schema.Class<MenuItem>("MenuItem")({
  id: MenuItemId,
  name: MenuItemName,
  menuCategoryId: MenuCategoryId,
  price: MenuItemPrice,
  /** False while it is sold out: it can't be ordered until it is back. */
  available: Schema.Boolean,
}) {}

/** What a Member sends to add or rename a Menu category. */
export const MenuCategoryInput = Schema.Struct({ name: MenuCategoryNameInput });

export type MenuCategoryInput = typeof MenuCategoryInput.Type;

/**
 * What a Member sends to add or edit a Menu item. Whether it is available
 * is set apart, with `set-menu-availability`. A new one is available.
 */
export const MenuItemInput = Schema.Struct({
  name: MenuItemNameInput,
  menuCategoryId: MenuCategoryId,
  price: MenuItemPrice,
});

export type MenuItemInput = typeof MenuItemInput.Type;

/**
 * How a Menu category's or Menu item's name is compared for uniqueness:
 * trimmed and without case, so "iced tea " and "Iced Tea" are the same name.
 */
const nameKey = (name: string) => name.trim().toLocaleLowerCase("en");

/**
 * Whether a name is taken by one of `others`. Pass only the active Menu
 * categories, or only the active Menu items, besides the one being saved:
 * an archived one's name is free again. Item names are unique in the whole
 * Venue, not only in their Menu category.
 */
export const menuNameTaken = (
  name: string,
  others: readonly { readonly name: string }[]
) => others.some((other) => nameKey(other.name) === nameKey(name));

/** The `can()` action for adding, editing, archiving and ordering the Menu. */
export const manageMenu: ActionOf<"ManageMenu"> = { _tag: "ManageMenu" };

/** The `can()` action for marking a Menu item sold out or available. */
export const setMenuAvailability: ActionOf<"SetMenuAvailability"> = {
  _tag: "SetMenuAvailability",
};

/** The `can()` action for reading the Menu. Any Member may. */
export const viewMenu: ActionOf<"ViewMenu"> = { _tag: "ViewMenu" };

/**
 * Whether a Membership may change the Menu. The web app uses it only to
 * choose what to show. The VenueObject checks again.
 */
export const canManageMenu = (membership: Membership) =>
  can(actorOfMembership(membership), manageMenu, { demo: false }).allowed;

/**
 * Whether a Membership may mark Menu items sold out or available. The web
 * app uses it only to choose what to show. The VenueObject checks again.
 */
export const canSetMenuAvailability = (membership: Membership) =>
  can(actorOfMembership(membership), setMenuAvailability, { demo: false })
    .allowed;
