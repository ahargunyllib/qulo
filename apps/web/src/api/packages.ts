import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/**
 * The active Packages and Table types, for a Member with `manage-rates`.
 * Fails with `VenueNotFound` or `NotAllowed`.
 */
export class ListPackages extends UiHttpApi.QueryService<ListPackages>()(
  "web/api/ListPackages",
  {
    api: Api,
    client: ApiClient,
    group: "packages",
    endpoint: "list",
    staleTime: "1 minute",
  }
) {}

/** Adds a Package to an active Table type. */
export class AddPackage extends UiHttpApi.CommandService<AddPackage>()(
  "web/api/AddPackage",
  {
    api: Api,
    client: ApiClient,
    group: "packages",
    endpoint: "addPackage",
    invalidates: () => [ListPackages],
  }
) {}

/** Edits a Package. Sessions that already started keep their terms. */
export class EditPackage extends UiHttpApi.CommandService<EditPackage>()(
  "web/api/EditPackage",
  {
    api: Api,
    client: ApiClient,
    group: "packages",
    endpoint: "editPackage",
    invalidates: () => [ListPackages],
  }
) {}

/** Archives a Package, so new Sessions can't start with it. */
export class ArchivePackage extends UiHttpApi.CommandService<ArchivePackage>()(
  "web/api/ArchivePackage",
  {
    api: Api,
    client: ApiClient,
    group: "packages",
    endpoint: "archivePackage",
    invalidates: () => [ListPackages],
  }
) {}
