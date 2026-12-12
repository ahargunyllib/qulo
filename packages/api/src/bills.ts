import {
  BillId,
  BillLineView,
  Rupiah,
  SessionId,
  Timestamp,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { SessionNotFound } from "./board.ts";
import { CounterSaleNotFound } from "./counter-sales.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * A Bill as Qulo shows it before it is paid: every Line, priced by
 * `showBill` from what the Venue keeps and the Venue settings in force at
 * `pricedAt`, by the server clock. `sessionId` is the Session the Bill is
 * for, and empty for a Counter sale.
 *
 * While the Session runs, `estimate` is true: its table time counts up to
 * `pricedAt`, as the Board's estimate does. Once it stops, its table time is
 * the one priced at the stop, or at an Override of its times. `tableTime`
 * is table time with the Package and the Minimum charge, and `orders` is
 * food and drinks, both before discount. The total adds every Line but tax
 * that prices already include.
 */
export const BillView = Schema.Struct({
  billId: BillId,
  sessionId: Schema.OptionFromNullOr(SessionId),
  estimate: Schema.Boolean,
  pricedAt: Timestamp,
  lines: Schema.Array(BillLineView),
  tableTime: Rupiah,
  orders: Rupiah,
  total: Rupiah,
});

export type BillView = typeof BillView.Type;

/**
 * Bills: a Session's, Playing, Time's up or awaiting payment, and an open
 * Counter sale's. Any Member reads them, as they read the Board.
 */
export class BillsApiGroup extends HttpApiGroup.make("bills")
  .add(
    // The Bill of a Session: an estimate while it runs.
    HttpApiEndpoint.get("sessionBill", "/:venueId/sessions/:sessionId/bill", {
      params: { venueId: VenueId, sessionId: SessionId },
      success: BillView,
      error: [VenueNotFound, NotAllowed, SessionNotFound],
    })
  )
  .add(
    // The Bill of an open Counter sale.
    HttpApiEndpoint.get(
      "counterSaleBill",
      "/:venueId/counter-sales/:billId/bill",
      {
        params: { venueId: VenueId, billId: BillId },
        success: BillView,
        error: [VenueNotFound, NotAllowed, CounterSaleNotFound],
      }
    )
  )
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
