import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/**
 * Starts a Counter sale with an optional label. The live Board pushes it
 * into the "Awaiting payment" list, so no query is invalidated.
 */
export class StartCounterSale extends UiHttpApi.CommandService<StartCounterSale>()(
  "web/api/StartCounterSale",
  {
    api: Api,
    client: ApiClient,
    group: "counterSales",
    endpoint: "startCounterSale",
  }
) {}

/** Cancels a Counter sale that owes nothing. The live Board drops it. */
export class CancelCounterSale extends UiHttpApi.CommandService<CancelCounterSale>()(
  "web/api/CancelCounterSale",
  {
    api: Api,
    client: ApiClient,
    group: "counterSales",
    endpoint: "cancelCounterSale",
  }
) {}
