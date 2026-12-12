import { VenueMenu } from "@qulo/api";
import type { Action } from "@qulo/domain";
import {
  can,
  CorrelationId,
  isOrderOf,
  manageMenu,
  MenuCategoriesReordered,
  MenuCategory,
  MenuCategoryArchived,
  MenuCategoryId,
  MenuCategoryName,
  MenuCategorySaved,
  MenuItem,
  MenuItemArchived,
  MenuItemAvailabilityChanged,
  MenuItemId,
  MenuItemInput,
  MenuItemName,
  MenuItemSaved,
  MenuItemsReordered,
  menuNameTaken,
  setMenuAvailability,
  UserId,
  VenueId,
  viewMenu,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

import { actorOf } from "./actors.ts";
import {
  appendEvents,
  CommandRefused,
  iso,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import {
  insertMenuCategory,
  insertMenuItem,
  loadMenuCategories,
  loadMenuItems,
  menuCategoryPositions,
  menuItemPositions,
  updateMenuItem,
} from "./menu-rows.ts";
import { envelopeOf } from "./table-commands.ts";

/**
 * The Menu category or Menu item can't be saved, archived, reordered or
 * marked.
 *
 * - `menu-category-not-found`: no active Menu category has this id.
 * - `menu-item-not-found`: no active Menu item has this id.
 * - `menu-category-name-taken`: another active Menu category has the name.
 * - `menu-item-name-taken`: another active Menu item has the name.
 * - `order-stale`: the new order doesn't list exactly the active Menu
 *   categories, or Menu items, so someone added or archived one since the
 *   list was read.
 */
export class MenuRejected extends Schema.TaggedError<MenuRejected>()(
  "MenuRejected",
  {
    problem: Schema.Literals([
      "menu-category-not-found",
      "menu-item-not-found",
      "menu-category-name-taken",
      "menu-item-name-taken",
      "order-stale",
    ]),
  }
) {}

/**
 * Active Menu items are still in the Menu category, so it can't be
 * archived. Names them, so the page can ask to move or archive them first.
 */
export class MenuCategoryInUse extends Schema.TaggedError<MenuCategoryInUse>()(
  "MenuCategoryInUse",
  { items: Schema.Array(MenuItemName) }
) {}

/** The active Menu categories and Menu items, for any Member. */
export class ListMenu extends Schema.Class<ListMenu>("ListMenu")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/**
 * Save Menu category: add one, last in the order, or rename one when
 * `menuCategoryId` is set.
 */
export class SaveMenuCategory extends Schema.Class<SaveMenuCategory>(
  "SaveMenuCategory"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  menuCategoryId: Schema.OptionFromNullOr(MenuCategoryId),
  name: MenuCategoryName,
}) {}

/** Archive Menu category: only one that no active Menu item is in. */
export class ArchiveMenuCategory extends Schema.Class<ArchiveMenuCategory>(
  "ArchiveMenuCategory"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  menuCategoryId: MenuCategoryId,
}) {}

/** Reorder Menu categories: every active one, once each, first to last. */
export class ReorderMenuCategories extends Schema.Class<ReorderMenuCategories>(
  "ReorderMenuCategories"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  menuCategoryIds: Schema.Array(MenuCategoryId),
}) {}

/**
 * Save Menu item: add one, available and last in the order, or edit one when
 * `menuItemId` is set. The actor sends its name, Menu category and price.
 */
export class SaveMenuItem extends Schema.Class<SaveMenuItem>("SaveMenuItem")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  menuItemId: Schema.OptionFromNullOr(MenuItemId),
  input: MenuItemInput,
}) {}

/** Archive Menu item: it leaves the Menu, and past Orders keep naming it. */
export class ArchiveMenuItem extends Schema.Class<ArchiveMenuItem>(
  "ArchiveMenuItem"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  menuItemId: MenuItemId,
}) {}

/** Reorder Menu items: every active one, once each, first to last. */
export class ReorderMenuItems extends Schema.Class<ReorderMenuItems>(
  "ReorderMenuItems"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  menuItemIds: Schema.Array(MenuItemId),
}) {}

/** Set Menu item availability: sold out (false) or available again (true). */
export class SetMenuItemAvailability extends Schema.Class<SetMenuItemAvailability>(
  "SetMenuItemAvailability"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  menuItemId: MenuItemId,
  available: Schema.Boolean,
}) {}

/**
 * Every call here starts the same way: it names itself in the logs,
 * resolves the actor from the VenueObject's own tables and checks the action
 * through `can()`.
 */
const allowed = Effect.fn("VenueObject.menuAllowed")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  action: Action,
  annotations: Readonly<Record<string, string>>
) {
  yield* Effect.annotateLogsScoped({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, action, yield* loadVenueFacts()));
});

/**
 * Writes the positions of a new order: each id's place, first to last. Only
 * the rows whose stored position differs, so a small move writes few rows.
 */
const writeOrder = Effect.fn("VenueObject.writeMenuOrder")(function* (
  table: "menu_categories" | "menu_items",
  order: readonly string[],
  positions: ReadonlyMap<string, number>
) {
  const sql = yield* SqlClient.SqlClient;

  for (const [position, id] of order.entries()) {
    if (positions.get(id) !== position) {
      yield* sql`UPDATE ${sql(table)} SET position = ${position}
                 WHERE id = ${id}`;
    }
  }
});

/** The active Menu categories and Menu items. Any Member may read them. */
export const listMenu = Effect.fn("VenueObject.listMenu")(function* (
  request: ListMenu
) {
  yield* allowed(request, viewMenu, {});

  return {
    categories: yield* loadMenuCategories(),
    items: yield* loadMenuItems(),
  };
}, Effect.scoped);

/**
 * Save Menu category. Writes the Menu category and `MenuCategorySaved.v1` in
 * one transaction. A new one goes last in the order. The name must be free
 * among the other active Menu categories. A rename to the same name writes
 * nothing.
 */
export const saveMenuCategory = Effect.fn("VenueObject.saveMenuCategory")(
  function* (command: SaveMenuCategory) {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;

    yield* allowed(command, manageMenu, {
      correlation_id: command.correlationId,
      command: "SaveMenuCategory",
      menu_category_id: Option.getOrElse(command.menuCategoryId, () => "new"),
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);
    const newId = MenuCategoryId.make(yield* random.uuidV7());

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const categories = yield* loadMenuCategories();

        const previous = Option.match(command.menuCategoryId, {
          onNone: () => Option.some(Option.none<MenuCategory>()),
          onSome: (id) =>
            Option.map(
              Option.fromNullishOr(
                categories.find((category) => category.id === id)
              ),
              Option.some
            ),
        });

        if (Option.isNone(previous)) {
          return yield* new MenuRejected({
            problem: "menu-category-not-found",
          });
        }

        const id = Option.getOrElse(command.menuCategoryId, () => newId);
        const saved = new MenuCategory({ id, name: command.name });

        if (
          menuNameTaken(
            saved.name,
            categories.filter((category) => category.id !== id)
          )
        ) {
          return yield* new MenuRejected({
            problem: "menu-category-name-taken",
          });
        }

        if (
          Option.exists(previous.value, (before) => before.name === saved.name)
        ) {
          yield* Effect.logInfo("Menu category unchanged");

          return saved;
        }

        yield* Option.match(previous.value, {
          onNone: () => insertMenuCategory(saved, iso(now)),
          onSome: () =>
            sql`UPDATE menu_categories SET name = ${saved.name}
                WHERE id = ${id}`,
        });

        yield* appendEvents([
          MenuCategorySaved.make({
            ...envelope,
            payload: {
              menuCategoryId: id,
              name: saved.name,
              previous: Option.map(previous.value, (before) => ({
                name: before.name,
              })),
            },
          }),
        ]);

        yield* Effect.annotateLogsScoped({
          event_id: envelope.id,
          menu_category_id: id,
        });
        yield* Effect.logInfo("Menu category saved");

        return saved;
      })
    );
  },
  Effect.scoped
);

/**
 * Archive Menu category. Refused while an active Menu item is in it, naming
 * them. Otherwise sets `archived_at` and writes `MenuCategoryArchived.v1` in
 * one transaction. The row stays.
 */
export const archiveMenuCategory = Effect.fn("VenueObject.archiveMenuCategory")(
  function* (command: ArchiveMenuCategory) {
    const sql = yield* SqlClient.SqlClient;

    yield* allowed(command, manageMenu, {
      correlation_id: command.correlationId,
      command: "ArchiveMenuCategory",
      menu_category_id: command.menuCategoryId,
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const category = (yield* loadMenuCategories()).find(
          (candidate) => candidate.id === command.menuCategoryId
        );

        if (category === undefined) {
          return yield* new MenuRejected({
            problem: "menu-category-not-found",
          });
        }

        const inIt = (yield* loadMenuItems()).filter(
          (item) => item.menuCategoryId === category.id
        );

        if (inIt.length > 0) {
          return yield* new MenuCategoryInUse({
            items: inIt.map((item) => item.name),
          });
        }

        yield* sql`UPDATE menu_categories SET archived_at = ${iso(now)}
                   WHERE id = ${category.id}`;
        yield* appendEvents([
          MenuCategoryArchived.make({
            ...envelope,
            payload: { menuCategoryId: category.id, name: category.name },
          }),
        ]);

        yield* Effect.annotateLogsScoped({ event_id: envelope.id });
        yield* Effect.logInfo("Menu category archived");

        return category.id;
      })
    );
  },
  Effect.scoped
);

/**
 * Reorder Menu categories. The new order must list every active Menu
 * category once, or it is stale and refused. Writes the positions and
 * `MenuCategoriesReordered.v1` in one transaction. The same order writes
 * nothing.
 */
export const reorderMenuCategories = Effect.fn(
  "VenueObject.reorderMenuCategories"
)(function* (command: ReorderMenuCategories) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(command, manageMenu, {
    correlation_id: command.correlationId,
    command: "ReorderMenuCategories",
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const categories = yield* loadMenuCategories();
      const previous = categories.map((category) => category.id);

      if (!isOrderOf(command.menuCategoryIds, previous)) {
        return yield* new MenuRejected({ problem: "order-stale" });
      }

      if (command.menuCategoryIds.join(",") === previous.join(",")) {
        yield* Effect.logInfo("Menu category order unchanged");

        return categories;
      }

      yield* writeOrder(
        "menu_categories",
        command.menuCategoryIds,
        yield* menuCategoryPositions()
      );
      yield* appendEvents([
        MenuCategoriesReordered.make({
          ...envelope,
          payload: { menuCategoryIds: command.menuCategoryIds, previous },
        }),
      ]);

      yield* Effect.annotateLogsScoped({ event_id: envelope.id });
      yield* Effect.logInfo("Menu categories reordered");

      return yield* loadMenuCategories();
    })
  );
}, Effect.scoped);

/**
 * Save Menu item. Writes the Menu item and `MenuItemSaved.v1` in one
 * transaction. A new one is available and goes last in the order, and so
 * does one moved to another Menu category, so it ends that category. Its
 * Menu category must be active, and its name free among the other active
 * Menu items of the Venue. An edit that changes nothing writes nothing. An
 * Order copies the price when it is added, so a new price never changes one.
 */
export const saveMenuItem = Effect.fn("VenueObject.saveMenuItem")(function* (
  command: SaveMenuItem
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  yield* allowed(command, manageMenu, {
    correlation_id: command.correlationId,
    command: "SaveMenuItem",
    menu_item_id: Option.getOrElse(command.menuItemId, () => "new"),
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);
  const newId = MenuItemId.make(yield* random.uuidV7());

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const items = yield* loadMenuItems();

      const previous = Option.match(command.menuItemId, {
        onNone: () => Option.some(Option.none<MenuItem>()),
        onSome: (id) =>
          Option.map(
            Option.fromNullishOr(items.find((item) => item.id === id)),
            Option.some
          ),
      });

      if (Option.isNone(previous)) {
        return yield* new MenuRejected({ problem: "menu-item-not-found" });
      }

      const categories = yield* loadMenuCategories();

      if (
        !categories.some(
          (category) => category.id === command.input.menuCategoryId
        )
      ) {
        return yield* new MenuRejected({
          problem: "menu-category-not-found",
        });
      }

      const before = previous.value;
      const id = Option.getOrElse(command.menuItemId, () => newId);

      const saved = new MenuItem({
        id,
        name: command.input.name,
        menuCategoryId: command.input.menuCategoryId,
        price: command.input.price,
        // Availability is set apart, with set-menu-availability.
        available: Option.match(before, {
          onNone: () => true,
          onSome: (item) => item.available,
        }),
      });

      if (
        menuNameTaken(
          saved.name,
          items.filter((item) => item.id !== id)
        )
      ) {
        return yield* new MenuRejected({ problem: "menu-item-name-taken" });
      }

      if (
        Option.exists(
          before,
          (item) =>
            item.name === saved.name &&
            item.menuCategoryId === saved.menuCategoryId &&
            item.price === saved.price
        )
      ) {
        yield* Effect.logInfo("Menu item unchanged");

        return saved;
      }

      yield* Option.match(before, {
        onNone: () => insertMenuItem(saved, iso(now)),
        onSome: (item) =>
          updateMenuItem(saved, item.menuCategoryId !== saved.menuCategoryId),
      });

      yield* appendEvents([
        MenuItemSaved.make({
          ...envelope,
          payload: {
            menuItemId: id,
            name: saved.name,
            menuCategoryId: saved.menuCategoryId,
            price: saved.price,
            previous: Option.map(before, (item) => ({
              name: item.name,
              menuCategoryId: item.menuCategoryId,
              price: item.price,
            })),
          },
        }),
      ]);

      yield* Effect.annotateLogsScoped({
        event_id: envelope.id,
        menu_item_id: id,
      });
      yield* Effect.logInfo("Menu item saved");

      return saved;
    })
  );
}, Effect.scoped);

/**
 * Archive Menu item. Sets `archived_at` and writes `MenuItemArchived.v1` in
 * one transaction. It leaves the Menu and can't be ordered. The row stays,
 * so past Orders still name it.
 */
export const archiveMenuItem = Effect.fn("VenueObject.archiveMenuItem")(
  function* (command: ArchiveMenuItem) {
    const sql = yield* SqlClient.SqlClient;

    yield* allowed(command, manageMenu, {
      correlation_id: command.correlationId,
      command: "ArchiveMenuItem",
      menu_item_id: command.menuItemId,
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const item = (yield* loadMenuItems()).find(
          (candidate) => candidate.id === command.menuItemId
        );

        if (item === undefined) {
          return yield* new MenuRejected({ problem: "menu-item-not-found" });
        }

        yield* sql`UPDATE menu_items SET archived_at = ${iso(now)}
                   WHERE id = ${item.id}`;
        yield* appendEvents([
          MenuItemArchived.make({
            ...envelope,
            payload: {
              menuItemId: item.id,
              name: item.name,
              menuCategoryId: item.menuCategoryId,
            },
          }),
        ]);

        yield* Effect.annotateLogsScoped({ event_id: envelope.id });
        yield* Effect.logInfo("Menu item archived");

        return item.id;
      })
    );
  },
  Effect.scoped
);

/**
 * Reorder Menu items. The new order must list every active Menu item once,
 * or it is stale and refused. Writes the positions and
 * `MenuItemsReordered.v1` in one transaction. The same order writes nothing.
 */
export const reorderMenuItems = Effect.fn("VenueObject.reorderMenuItems")(
  function* (command: ReorderMenuItems) {
    const sql = yield* SqlClient.SqlClient;

    yield* allowed(command, manageMenu, {
      correlation_id: command.correlationId,
      command: "ReorderMenuItems",
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const items = yield* loadMenuItems();
        const previous = items.map((item) => item.id);

        if (!isOrderOf(command.menuItemIds, previous)) {
          return yield* new MenuRejected({ problem: "order-stale" });
        }

        if (command.menuItemIds.join(",") === previous.join(",")) {
          yield* Effect.logInfo("Menu item order unchanged");

          return items;
        }

        yield* writeOrder(
          "menu_items",
          command.menuItemIds,
          yield* menuItemPositions()
        );
        yield* appendEvents([
          MenuItemsReordered.make({
            ...envelope,
            payload: { menuItemIds: command.menuItemIds, previous },
          }),
        ]);

        yield* Effect.annotateLogsScoped({ event_id: envelope.id });
        yield* Effect.logInfo("Menu items reordered");

        return yield* loadMenuItems();
      })
    );
  },
  Effect.scoped
);

/**
 * Set Menu item availability. Writes the flag and
 * `MenuItemAvailabilityChanged.v1` in one transaction. Marking it the way it
 * already is writes nothing.
 */
export const setMenuItemAvailability = Effect.fn(
  "VenueObject.setMenuItemAvailability"
)(function* (command: SetMenuItemAvailability) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(command, setMenuAvailability, {
    correlation_id: command.correlationId,
    command: "SetMenuItemAvailability",
    menu_item_id: command.menuItemId,
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const item = (yield* loadMenuItems()).find(
        (candidate) => candidate.id === command.menuItemId
      );

      if (item === undefined) {
        return yield* new MenuRejected({ problem: "menu-item-not-found" });
      }

      const saved = new MenuItem({
        id: item.id,
        name: item.name,
        menuCategoryId: item.menuCategoryId,
        price: item.price,
        available: command.available,
      });

      if (item.available === saved.available) {
        yield* Effect.logInfo("Menu item availability unchanged");

        return saved;
      }

      yield* sql`UPDATE menu_items SET available = ${saved.available ? 1 : 0}
                 WHERE id = ${item.id}`;
      yield* appendEvents([
        MenuItemAvailabilityChanged.make({
          ...envelope,
          payload: { menuItemId: item.id, available: saved.available },
        }),
      ]);

      yield* Effect.annotateLogsScoped({ event_id: envelope.id });
      yield* Effect.logInfo(
        saved.available ? "Menu item available" : "Menu item sold out"
      );

      return saved;
    })
  );
}, Effect.scoped);

/** Any refusal a Menu call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | MenuRejected | MenuCategoryInUse;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof MenuRejected ||
  failure instanceof MenuCategoryInUse;

/**
 * What a Menu call answers across the VenueObject's RPC boundary: its value,
 * or why it was refused. `to` runs inside the VenueObject, where any other
 * failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    MenuRejected,
    MenuCategoryInUse,
  ]);

  const encode = Schema.encodeEffect(schema);
  const decode = Schema.decodeEffect(schema);

  return {
    to: <E, R>(effect: Effect.Effect<A, Refusal | E, R>) =>
      requireVenue().pipe(
        Effect.andThen(effect),
        Effect.map((done) => ({ _tag: "Done" as const, value: done })),
        Effect.catchIf(
          (failure): failure is Refusal => isRefusal(failure),
          Effect.succeed
        ),
        Effect.flatMap(encode),
        Effect.orDie
      ),
    from: (encoded: typeof schema.Encoded) =>
      decode(encoded).pipe(
        Effect.orDie,
        Effect.flatMap((decoded) =>
          decoded._tag === "Done"
            ? Effect.succeed(decoded.value)
            : Effect.fail(decoded)
        )
      ),
  };
};

export const MenuOutcome = outcomeOf(VenueMenu);

export const SavedMenuCategoryOutcome = outcomeOf(MenuCategory);

export const ArchivedMenuCategoryOutcome = outcomeOf(MenuCategoryId);

export const OrderedMenuCategoriesOutcome = outcomeOf(
  Schema.Array(MenuCategory)
);

export const SavedMenuItemOutcome = outcomeOf(MenuItem);

export const ArchivedMenuItemOutcome = outcomeOf(MenuItemId);

export const OrderedMenuItemsOutcome = outcomeOf(Schema.Array(MenuItem));
