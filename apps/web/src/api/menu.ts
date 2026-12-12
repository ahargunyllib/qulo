import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/**
 * The active Menu categories and Menu items, for any Member. Fails with
 * `VenueNotFound` or `NotAllowed`.
 */
export class ListMenu extends UiHttpApi.QueryService<ListMenu>()(
  "web/api/ListMenu",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "list",
    staleTime: "1 minute",
  }
) {}

/** Adds a Menu category, last in the order. */
export class AddMenuCategory extends UiHttpApi.CommandService<AddMenuCategory>()(
  "web/api/AddMenuCategory",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "addCategory",
    invalidates: () => [ListMenu],
  }
) {}

/** Renames a Menu category. */
export class RenameMenuCategory extends UiHttpApi.CommandService<RenameMenuCategory>()(
  "web/api/RenameMenuCategory",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "renameCategory",
    invalidates: () => [ListMenu],
  }
) {}

/** Archives a Menu category that no active Menu item is in. */
export class ArchiveMenuCategory extends UiHttpApi.CommandService<ArchiveMenuCategory>()(
  "web/api/ArchiveMenuCategory",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "archiveCategory",
    invalidates: () => [ListMenu],
  }
) {}

/** Puts the active Menu categories in a new order. */
export class ReorderMenuCategories extends UiHttpApi.CommandService<ReorderMenuCategories>()(
  "web/api/ReorderMenuCategories",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "reorderCategories",
    invalidates: () => [ListMenu],
  }
) {}

/** Adds a Menu item, available, last in the order. */
export class AddMenuItem extends UiHttpApi.CommandService<AddMenuItem>()(
  "web/api/AddMenuItem",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "addItem",
    invalidates: () => [ListMenu],
  }
) {}

/** Edits a Menu item's name, Menu category or price. Orders keep theirs. */
export class EditMenuItem extends UiHttpApi.CommandService<EditMenuItem>()(
  "web/api/EditMenuItem",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "editItem",
    invalidates: () => [ListMenu],
  }
) {}

/** Archives a Menu item, so it can't be ordered. */
export class ArchiveMenuItem extends UiHttpApi.CommandService<ArchiveMenuItem>()(
  "web/api/ArchiveMenuItem",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "archiveItem",
    invalidates: () => [ListMenu],
  }
) {}

/** Marks a Menu item sold out or available again. */
export class SetMenuItemAvailability extends UiHttpApi.CommandService<SetMenuItemAvailability>()(
  "web/api/SetMenuItemAvailability",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "setItemAvailability",
    invalidates: () => [ListMenu],
  }
) {}

/** Puts the active Menu items in a new order. */
export class ReorderMenuItems extends UiHttpApi.CommandService<ReorderMenuItems>()(
  "web/api/ReorderMenuItems",
  {
    api: Api,
    client: ApiClient,
    group: "menu",
    endpoint: "reorderItems",
    invalidates: () => [ListMenu],
  }
) {}
