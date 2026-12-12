import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";
import { billTag } from "./bills.ts";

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
 * The Orders on an open Counter sale, voided ones too, for any Member. Fails
 * with `VenueNotFound`, `NotAllowed` or `CounterSaleNotFound`.
 */
export class GetCounterSaleOrders extends UiHttpApi.QueryService<GetCounterSaleOrders>()(
  "web/api/GetCounterSaleOrders",
  {
    api: Api,
    client: ApiClient,
    group: "orders",
    endpoint: "counterSaleOrders",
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
    invalidates: () => [GetSessionOrders, billTag],
  }
) {}

/** Adds an Order to an open Counter sale, as to a Session's Bill. */
export class AddCounterSaleOrder extends UiHttpApi.CommandService<AddCounterSaleOrder>()(
  "web/api/AddCounterSaleOrder",
  {
    api: Api,
    client: ApiClient,
    group: "orders",
    endpoint: "addCounterSaleOrder",
    invalidates: () => [GetCounterSaleOrders, billTag],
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
    invalidates: () => [GetSessionOrders, GetCounterSaleOrders, billTag],
  }
) {}

/**
 * Changes an Order's price or quantity on an unpaid Bill, with a reason,
 * for a Member with `override-orders`. The Orders and every Bill read
 * reload, and the live Board pushes the new food and drinks total. Fails
 * with `VenueNotFound`, `NotAllowed`, `OrderNotFound`, `OrderAlreadyVoided`
 * or `OverrideUnchanged`.
 */
export class OverrideOrder extends UiHttpApi.CommandService<OverrideOrder>()(
  "web/api/OverrideOrder",
  {
    api: Api,
    client: ApiClient,
    group: "bills",
    endpoint: "overrideOrder",
    invalidates: () => [GetSessionOrders, GetCounterSaleOrders, billTag],
  }
) {}
