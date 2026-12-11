import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";
import { ListRates } from "./rates.ts";

/**
 * The active Table types and Tables, for a Member with `manage-tables`.
 * Fails with `VenueNotFound` or `NotAllowed`.
 */
export class ListTables extends UiHttpApi.QueryService<ListTables>()(
  "web/api/ListTables",
  {
    api: Api,
    client: ApiClient,
    group: "tables",
    endpoint: "list",
    staleTime: "1 minute",
  }
) {}

/** Adds a Table type, and its first Rate rules when it has a rate. */
export class AddTableType extends UiHttpApi.CommandService<AddTableType>()(
  "web/api/AddTableType",
  {
    api: Api,
    client: ApiClient,
    group: "tables",
    endpoint: "addTableType",
    invalidates: () => [ListTables, ListRates],
  }
) {}

/** Renames a Table type. */
export class RenameTableType extends UiHttpApi.CommandService<RenameTableType>()(
  "web/api/RenameTableType",
  {
    api: Api,
    client: ApiClient,
    group: "tables",
    endpoint: "renameTableType",
    invalidates: () => [ListTables, ListRates],
  }
) {}

/** Archives a Table type that no active Table uses. */
export class ArchiveTableType extends UiHttpApi.CommandService<ArchiveTableType>()(
  "web/api/ArchiveTableType",
  {
    api: Api,
    client: ApiClient,
    group: "tables",
    endpoint: "archiveTableType",
    invalidates: () => [ListTables, ListRates],
  }
) {}

/** Adds a Table, last in the order. */
export class AddTable extends UiHttpApi.CommandService<AddTable>()(
  "web/api/AddTable",
  {
    api: Api,
    client: ApiClient,
    group: "tables",
    endpoint: "addTable",
    invalidates: () => [ListTables],
  }
) {}

/** Renames a Table or moves it to another Table type. */
export class EditTable extends UiHttpApi.CommandService<EditTable>()(
  "web/api/EditTable",
  {
    api: Api,
    client: ApiClient,
    group: "tables",
    endpoint: "editTable",
    invalidates: () => [ListTables],
  }
) {}

/** Archives a Table with no running Session. */
export class ArchiveTable extends UiHttpApi.CommandService<ArchiveTable>()(
  "web/api/ArchiveTable",
  {
    api: Api,
    client: ApiClient,
    group: "tables",
    endpoint: "archiveTable",
    invalidates: () => [ListTables],
  }
) {}

/** Puts the active Tables in a new order. */
export class ReorderTables extends UiHttpApi.CommandService<ReorderTables>()(
  "web/api/ReorderTables",
  {
    api: Api,
    client: ApiClient,
    group: "tables",
    endpoint: "reorderTables",
    invalidates: () => [ListTables],
  }
) {}
