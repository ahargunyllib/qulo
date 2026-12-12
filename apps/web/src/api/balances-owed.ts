import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";
import { balancesOwedTag, billTag } from "./bills.ts";

/**
 * The open Balances owed, newest first, for any Member. Fails with
 * `VenueNotFound` or `NotAllowed`.
 */
export class ListBalancesOwed extends UiHttpApi.QueryService<ListBalancesOwed>()(
  "web/api/ListBalancesOwed",
  {
    api: Api,
    client: ApiClient,
    group: "balancesOwed",
    endpoint: "list",
    staleTime: "10 seconds",
    tags: [balancesOwedTag],
  }
) {}

/**
 * Records a Payment for a Balance owed, in full or in part, for a Member
 * with `collect-balances-owed`. The list and every Bill read reload. Fails
 * with `VenueNotFound`, `NotAllowed`, `BalanceOwedNotFound`,
 * `BalanceOwedSettled`, `BalanceOwedChanged` or `CollectionRefused`.
 */
export class CollectBalanceOwed extends UiHttpApi.CommandService<CollectBalanceOwed>()(
  "web/api/CollectBalanceOwed",
  {
    api: Api,
    client: ApiClient,
    group: "balancesOwed",
    endpoint: "collect",
    invalidates: () => [balancesOwedTag, billTag],
  }
) {}

/**
 * Gives up what is left of a Balance owed, with a reason, for a Member with
 * `record-write-offs`. The list and every Bill read reload. Fails with
 * `VenueNotFound`, `NotAllowed`, `BalanceOwedNotFound`, `BalanceOwedSettled`
 * or `BalanceOwedChanged`.
 */
export class WriteOffBalanceOwed extends UiHttpApi.CommandService<WriteOffBalanceOwed>()(
  "web/api/WriteOffBalanceOwed",
  {
    api: Api,
    client: ApiClient,
    group: "balancesOwed",
    endpoint: "writeOff",
    invalidates: () => [balancesOwedTag, billTag],
  }
) {}
