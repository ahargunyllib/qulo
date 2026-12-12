import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/**
 * The Orders on a Session's Bill, voided ones too, for any Member. Fails
 * with `VenueNotFound`, `NotAllowed` or `SessionNotFound`.
 */
export class GetSessionOrders extends UiHttpApi.QueryService<GetSessionOrders>()(
  "web/api/GetSessionOrders",
  {
    api: Api,
    client: ApiClient,
    group: "orders",
    endpoint: "sessionOrders",
    staleTime: "10 seconds",
  }
) {}

/**
 * Adds an Order to a Session's Bill. The live Board pushes the new food and
 * drinks total to every tablet; the Orders shown here reload.
 */
export class AddOrder extends UiHttpApi.CommandService<AddOrder>()(
  "web/api/AddOrder",
  {
    api: Api,
    client: ApiClient,
    group: "orders",
    endpoint: "addOrder",
    invalidates: () => [GetSessionOrders],
  }
) {}

/** Voids an Order, with a reason. It stays on record, struck through. */
export class VoidOrder extends UiHttpApi.CommandService<VoidOrder>()(
  "web/api/VoidOrder",
  {
    api: Api,
    client: ApiClient,
    group: "orders",
    endpoint: "voidOrder",
    invalidates: () => [GetSessionOrders],
  }
) {}
