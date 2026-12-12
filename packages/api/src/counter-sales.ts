import {
  BillId,
  CounterSaleInput,
  CounterSaleLabel,
  Rupiah,
  Timestamp,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * The Venue has no open Counter sale with this id: it never had one, or it
 * was cancelled.
 */
export class CounterSaleNotFound extends Schema.TaggedError<CounterSaleNotFound>()(
  "CounterSaleNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/**
 * The Counter sale still has Orders that aren't voided, so it can't be
 * cancelled. Void them first, or take payment.
 */
export class CounterSaleHasOrders extends Schema.TaggedError<CounterSaleHasOrders>()(
  "CounterSaleHasOrders",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * An open Counter sale, as the "Awaiting payment" list shows it: its Bill,
 * its optional label, when it started by the server clock, and its Orders
 * that aren't voided, as their count and food and drinks, what they cost.
 */
export const OpenCounterSale = Schema.Struct({
  billId: BillId,
  label: Schema.OptionFromNullOr(CounterSaleLabel),
  openedAt: Timestamp,
  billedOrders: Schema.Int,
  ordersTotal: Rupiah,
});

export type OpenCounterSale = typeof OpenCounterSale.Type;

/** A Counter sale just started, at `openedAt` by the server clock. */
export const StartedCounterSale = Schema.Struct({
  billId: BillId,
  label: Schema.OptionFromNullOr(CounterSaleLabel),
  openedAt: Timestamp,
});

export type StartedCounterSale = typeof StartedCounterSale.Type;

/** A Counter sale just cancelled, at `cancelledAt` by the server clock. */
export const CancelledCounterSale = Schema.Struct({
  billId: BillId,
  cancelledAt: Timestamp,
});

export type CancelledCounterSale = typeof CancelledCounterSale.Type;

/**
 * For a Member with `add-orders`: starting a Counter sale, a Bill for Orders
 * with no Table or Session, and cancelling one that owes nothing. Its Orders
 * are in the `orders` group.
 */
export class CounterSalesApiGroup extends HttpApiGroup.make("counterSales")
  .add(
    // Starts a Counter sale with an optional label, by the server clock.
    HttpApiEndpoint.post("startCounterSale", "/:venueId/counter-sales", {
      params: { venueId: VenueId },
      payload: CounterSaleInput,
      success: StartedCounterSale,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Cancels an open Counter sale with no Orders, or only voided ones.
    HttpApiEndpoint.post(
      "cancelCounterSale",
      "/:venueId/counter-sales/:billId/cancel",
      {
        params: { venueId: VenueId, billId: BillId },
        success: CancelledCounterSale,
        error: [
          VenueNotFound,
          NotAllowed,
          CounterSaleNotFound,
          CounterSaleHasOrders,
        ],
      }
    )
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
