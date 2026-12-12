import {
  MenuCategory,
  MenuCategoryId,
  MenuCategoryName,
  MenuItem,
  MenuItemId,
  MenuItemName,
  MenuItemPrice,
} from "@qulo/domain";
import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const MenuCategoryRow = Schema.Struct({
  id: MenuCategoryId,
  name: MenuCategoryName,
});

const MenuItemRow = Schema.Struct({
  id: MenuItemId,
  name: MenuItemName,
  menuCategoryId: MenuCategoryId,
  price: MenuItemPrice,
  available: Schema.BooleanFromBit,
});

/** One active row's place in the Menu's order. */
const PositionRow = Schema.Struct({ id: Schema.String, position: Schema.Int });

/**
 * The active Menu categories in the Venue's order. Archived ones are left
 * out.
 */
export const loadMenuCategories = Effect.fn("VenueObject.loadMenuCategories")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: MenuCategoryRow,
      execute: () => sql`
        SELECT id, name FROM menu_categories
        WHERE archived_at IS NULL
        ORDER BY position, id`,
    })(undefined);

    return rows.map((row) => new MenuCategory(row));
  }
);

/**
 * The active Menu items in the Venue's order. Archived ones are left out.
 * Every one belongs to an active Menu category, since a Menu category with
 * active items can't be archived.
 */
export const loadMenuItems = Effect.fn("VenueObject.loadMenuItems")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: MenuItemRow,
      execute: () => sql`
        SELECT id, name, menu_category_id, price, available FROM menu_items
        WHERE archived_at IS NULL
        ORDER BY position, id`,
    })(undefined);

    return rows.map((row) => new MenuItem(row));
  }
);

/** Each active Menu category's position, by id. */
export const menuCategoryPositions = Effect.fn(
  "VenueObject.menuCategoryPositions"
)(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: PositionRow,
    execute: () => sql`
      SELECT id, position FROM menu_categories WHERE archived_at IS NULL`,
  })(undefined);

  return new Map(rows.map((row) => [row.id, row.position]));
});

/** Each active Menu item's position, by id. */
export const menuItemPositions = Effect.fn("VenueObject.menuItemPositions")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: PositionRow,
      execute: () => sql`
        SELECT id, position FROM menu_items WHERE archived_at IS NULL`,
    })(undefined);

    return new Map(rows.map((row) => [row.id, row.position]));
  }
);

/**
 * Adds a Menu category after every other, archived ones too, so it is last
 * in the order. Call it inside the Command's transaction.
 */
export const insertMenuCategory = Effect.fn("VenueObject.insertMenuCategory")(
  function* (category: MenuCategory, createdAt: string) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`INSERT INTO menu_categories (id, name, position, created_at)
               SELECT ${category.id}, ${category.name},
                      COALESCE(MAX(position) + 1, 0), ${createdAt}
               FROM menu_categories`;
  }
);

/**
 * Adds a Menu item, available, after every other, archived ones too, so it
 * is last in the order. Call it inside the Command's transaction.
 */
export const insertMenuItem = Effect.fn("VenueObject.insertMenuItem")(
  function* (item: MenuItem, createdAt: string) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`INSERT INTO menu_items
                 (id, name, menu_category_id, price, available, position,
                  created_at)
               SELECT ${item.id}, ${item.name}, ${item.menuCategoryId},
                      ${item.price}, 1, COALESCE(MAX(position) + 1, 0),
                      ${createdAt}
               FROM menu_items`;
  }
);

/**
 * Writes an edited Menu item's name, Menu category and price. One moved to
 * another Menu category goes last in the order, so it ends its new Menu
 * category. Call it inside the Command's transaction.
 */
export const updateMenuItem = Effect.fn("VenueObject.updateMenuItem")(
  function* (item: MenuItem, movesCategory: boolean) {
    const sql = yield* SqlClient.SqlClient;

    yield* movesCategory
      ? sql`UPDATE menu_items
            SET name = ${item.name},
                menu_category_id = ${item.menuCategoryId},
                price = ${item.price},
                position = (SELECT MAX(position) + 1 FROM menu_items)
            WHERE id = ${item.id}`
      : sql`UPDATE menu_items
            SET name = ${item.name}, price = ${item.price}
            WHERE id = ${item.id}`;
  }
);
