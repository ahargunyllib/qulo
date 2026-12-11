import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/**
 * The active Table types and their Rate rules, for a Member with
 * `manage-rates`. Fails with `VenueNotFound` or `NotAllowed`.
 */
export class ListRates extends UiHttpApi.QueryService<ListRates>()(
  "web/api/ListRates",
  {
    api: Api,
    client: ApiClient,
    group: "rates",
    endpoint: "list",
    staleTime: "1 minute",
  }
) {}

/** Sets a Table type's weekly Time windows. */
export class SaveRateRules extends UiHttpApi.CommandService<SaveRateRules>()(
  "web/api/SaveRateRules",
  {
    api: Api,
    client: ApiClient,
    group: "rates",
    endpoint: "saveRateRules",
    invalidates: () => [ListRates],
  }
) {}

/** Adds a Special date to a Table type. */
export class AddSpecialDate extends UiHttpApi.CommandService<AddSpecialDate>()(
  "web/api/AddSpecialDate",
  {
    api: Api,
    client: ApiClient,
    group: "rates",
    endpoint: "addSpecialDate",
    invalidates: () => [ListRates],
  }
) {}

/** Changes a Special date's date, name or Time windows. */
export class EditSpecialDate extends UiHttpApi.CommandService<EditSpecialDate>()(
  "web/api/EditSpecialDate",
  {
    api: Api,
    client: ApiClient,
    group: "rates",
    endpoint: "editSpecialDate",
    invalidates: () => [ListRates],
  }
) {}

/** Removes a Special date from a Table type. */
export class RemoveSpecialDate extends UiHttpApi.CommandService<RemoveSpecialDate>()(
  "web/api/RemoveSpecialDate",
  {
    api: Api,
    client: ApiClient,
    group: "rates",
    endpoint: "removeSpecialDate",
    invalidates: () => [ListRates],
  }
) {}
