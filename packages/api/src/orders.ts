import {
  BillId,
  OrderId,
  OrderInput,
  OrderView,
  Rupiah,
  SessionId,
  VenueId,
  VoidReasonInput,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { SessionNotFound } from "./board.ts";
import { CounterSaleNotFound } from "./counter-sales.ts";
import { MenuItemNotFound } from "./menu.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * The Menu item is sold out, so it can't be ordered until a Member marks it
 * available again.
 */
export class MenuItemSoldOut extends Schema.TaggedError<MenuItemSoldOut>()(
  "MenuItemSoldOut",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The Venue has no Order with this id. */
export class OrderNotFound extends Schema.TaggedError<OrderNotFound>()(
  "OrderNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** The Order is already voided: someone else voided it first. */
export class OrderAlreadyVoided extends Schema.TaggedError<OrderAlreadyVoided>()(
  "OrderAlreadyVoided",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * A Bill's Orders, voided ones too, in the order they were added, and food
 * and drinks: what the Orders that aren't voided cost. `sessionId` is the
 * Session the Bill is for, and empty for a Counter sale.
 */
export const BillOrders = Schema.Struct({
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  orders: Schema.Array(OrderView),
  total: Rupiah,
});

export type BillOrders = typeof BillOrders.Type;

/** What a Member sends to void an Order: why, in up to 200 characters. */
export const VoidOrderInput = Schema.Struct({ reason: VoidReasonInput });

/**
 * Orders on a Bill: a Session's, or a Counter sale's. Any Member reads them,
 * as they read the Board. Adding needs `add-orders`, and voiding needs
 * `void-orders`, both only while the Bill is unpaid.
 */
export class OrdersApiGroup extends HttpApiGroup.make("orders")
  .add(
    // The Orders on a Session's Bill.
    HttpApiEndpoint.get(
      "sessionOrders",
      "/:venueId/sessions/:sessionId/orders",
      {
        params: { venueId: VenueId, sessionId: SessionId },
        success: BillOrders,
        error: [VenueNotFound, NotAllowed, SessionNotFound],
      }
    )
  )
  .add(
    // Adds an Order to a Session's Bill, copying the Menu item's name and
    // price. Playing, Time's up or awaiting payment, until it is paid.
    HttpApiEndpoint.post("addOrder", "/:venueId/sessions/:sessionId/orders", {
      params: { venueId: VenueId, sessionId: SessionId },
      payload: OrderInput,
      success: BillOrders,
      error: [
        VenueNotFound,
        NotAllowed,
        SessionNotFound,
        MenuItemNotFound,
        MenuItemSoldOut,
      ],
    })
  )
  .add(
    // The Orders on an open Counter sale.
    HttpApiEndpoint.get(
      "counterSaleOrders",
      "/:venueId/counter-sales/:billId/orders",
      {
        params: { venueId: VenueId, billId: BillId },
        success: BillOrders,
        error: [VenueNotFound, NotAllowed, CounterSaleNotFound],
      }
    )
  )
  .add(
    // Adds an Order to an open Counter sale, as to a Session's Bill.
    HttpApiEndpoint.post(
      "addCounterSaleOrder",
      "/:venueId/counter-sales/:billId/orders",
      {
        params: { venueId: VenueId, billId: BillId },
        payload: OrderInput,
        success: BillOrders,
        error: [
          VenueNotFound,
          NotAllowed,
          CounterSaleNotFound,
          MenuItemNotFound,
          MenuItemSoldOut,
        ],
      }
    )
  )
  .add(
    // Voids an Order on an unpaid Bill, with a reason. It stays on record.
    HttpApiEndpoint.post("voidOrder", "/:venueId/orders/:orderId/void", {
      params: { venueId: VenueId, orderId: OrderId },
      payload: VoidOrderInput,
      success: BillOrders,
      error: [VenueNotFound, NotAllowed, OrderNotFound, OrderAlreadyVoided],
    })
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
