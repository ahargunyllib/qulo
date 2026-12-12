import {
  MenuCategory,
  MenuCategoryId,
  MenuCategoryInput,
  MenuItem,
  MenuItemId,
  MenuItemInput,
  MenuItemName,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi, HttpApiSchema } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/** The Venue has no active Menu category with this id. It may be archived. */
export class MenuCategoryNotFound extends Schema.TaggedError<MenuCategoryNotFound>()(
  "MenuCategoryNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** The Venue has no active Menu item with this id. It may be archived. */
export class MenuItemNotFound extends Schema.TaggedError<MenuItemNotFound>()(
  "MenuItemNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** Another active Menu category already has this name, compared without case. */
export class MenuCategoryNameTaken extends Schema.TaggedError<MenuCategoryNameTaken>()(
  "MenuCategoryNameTaken",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * Another active Menu item of the Venue, in any Menu category, already has
 * this name, compared without case.
 */
export class MenuItemNameTaken extends Schema.TaggedError<MenuItemNameTaken>()(
  "MenuItemNameTaken",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * Active Menu items are still in the Menu category, so it can't be archived
 * until they move to another Menu category or are archived. Names them.
 */
export class MenuCategoryInUse extends Schema.TaggedError<MenuCategoryInUse>()(
  "MenuCategoryInUse",
  { items: Schema.Array(MenuItemName) },
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The new order doesn't list exactly the active Menu categories, or exactly
 * the active Menu items: someone added or archived one since the list was
 * read. Read it again.
 */
export class MenuOrderStale extends Schema.TaggedError<MenuOrderStale>()(
  "MenuOrderStale",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The active Menu categories and Menu items, each in the Venue's order. */
export const VenueMenu = Schema.Struct({
  categories: Schema.Array(MenuCategory),
  items: Schema.Array(MenuItem),
});

export type VenueMenu = typeof VenueMenu.Type;

/** The most ids a new order takes, far above any real Menu. */
const maxOrder = 500;

/**
 * A Venue's Menu. Any Member reads it. Changing it needs `manage-menu`, and
 * marking a Menu item sold out or available needs `set-menu-availability`.
 */
export class MenuApiGroup extends HttpApiGroup.make("menu")
  .add(
    // The active Menu categories and Menu items.
    HttpApiEndpoint.get("list", "/:venueId/menu", {
      params: { venueId: VenueId },
      success: VenueMenu,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Adds a Menu category, last in the order.
    HttpApiEndpoint.post("addCategory", "/:venueId/menu-categories", {
      params: { venueId: VenueId },
      payload: MenuCategoryInput,
      success: MenuCategory,
      error: [VenueNotFound, NotAllowed, MenuCategoryNameTaken],
    })
  )
  .add(
    // Renames a Menu category.
    HttpApiEndpoint.put(
      "renameCategory",
      "/:venueId/menu-categories/:menuCategoryId",
      {
        params: { venueId: VenueId, menuCategoryId: MenuCategoryId },
        payload: MenuCategoryInput,
        success: MenuCategory,
        error: [
          VenueNotFound,
          NotAllowed,
          MenuCategoryNotFound,
          MenuCategoryNameTaken,
        ],
      }
    )
  )
  .add(
    // Archives a Menu category that no active Menu item is in.
    HttpApiEndpoint.post(
      "archiveCategory",
      "/:venueId/menu-categories/:menuCategoryId/archive",
      {
        params: { venueId: VenueId, menuCategoryId: MenuCategoryId },
        success: HttpApiSchema.NoContent,
        error: [
          VenueNotFound,
          NotAllowed,
          MenuCategoryNotFound,
          MenuCategoryInUse,
        ],
      }
    )
  )
  .add(
    // Puts the active Menu categories in a new order: every one, once.
    HttpApiEndpoint.put("reorderCategories", "/:venueId/menu-category-order", {
      params: { venueId: VenueId },
      payload: Schema.Struct({
        menuCategoryIds: Schema.Array(MenuCategoryId).check(
          Schema.isMaxLength(maxOrder)
        ),
      }),
      success: Schema.Array(MenuCategory),
      error: [VenueNotFound, NotAllowed, MenuOrderStale],
    })
  )
  .add(
    // Adds a Menu item, available, last in the order.
    HttpApiEndpoint.post("addItem", "/:venueId/menu-items", {
      params: { venueId: VenueId },
      payload: MenuItemInput,
      success: MenuItem,
      error: [
        VenueNotFound,
        NotAllowed,
        MenuCategoryNotFound,
        MenuItemNameTaken,
      ],
    })
  )
  .add(
    // Edits a Menu item's name, Menu category or price. Orders keep theirs.
    HttpApiEndpoint.put("editItem", "/:venueId/menu-items/:menuItemId", {
      params: { venueId: VenueId, menuItemId: MenuItemId },
      payload: MenuItemInput,
      success: MenuItem,
      error: [
        VenueNotFound,
        NotAllowed,
        MenuItemNotFound,
        MenuCategoryNotFound,
        MenuItemNameTaken,
      ],
    })
  )
  .add(
    // Archives a Menu item, so it can't be ordered. Past Orders keep it.
    HttpApiEndpoint.post(
      "archiveItem",
      "/:venueId/menu-items/:menuItemId/archive",
      {
        params: { venueId: VenueId, menuItemId: MenuItemId },
        success: HttpApiSchema.NoContent,
        error: [VenueNotFound, NotAllowed, MenuItemNotFound],
      }
    )
  )
  .add(
    // Marks a Menu item sold out (false) or available again (true).
    HttpApiEndpoint.put(
      "setItemAvailability",
      "/:venueId/menu-items/:menuItemId/availability",
      {
        params: { venueId: VenueId, menuItemId: MenuItemId },
        payload: Schema.Struct({ available: Schema.Boolean }),
        success: MenuItem,
        error: [VenueNotFound, NotAllowed, MenuItemNotFound],
      }
    )
  )
  .add(
    // Puts the active Menu items in a new order: every one, once.
    HttpApiEndpoint.put("reorderItems", "/:venueId/menu-item-order", {
      params: { venueId: VenueId },
      payload: Schema.Struct({
        menuItemIds: Schema.Array(MenuItemId).check(
          Schema.isMaxLength(maxOrder)
        ),
      }),
      success: Schema.Array(MenuItem),
      error: [VenueNotFound, NotAllowed, MenuOrderStale],
    })
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
