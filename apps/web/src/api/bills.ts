import { Api } from "@qulo/api";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Query, UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/**
 * Every Bill a tablet has read. A Command that changes what a Bill shows,
 * such as an Order or a stop, invalidates it, without needing the Bill's
 * query itself.
 */
export const billTag = Query.Tag("bill");

/**
 * The list of open Balances owed. Paying a Bill short can add to it, and
 * collecting takes from it.
 */
export const balancesOwedTag = Query.Tag("balances-owed");

/**
 * The paid Bills of any Business day. Paying a Bill adds to today's, and a
 * Correction changes a corrected total.
 */
export const paidBillsTag = Query.Tag("paid-bills");

/**
 * The Bill of a Session, for any Member: an estimate up to now while it
 * runs, read again every minute while it is open, as pricing counts whole
 * minutes. Fails with `VenueNotFound`, `NotAllowed` or `SessionNotFound`.
 */
export class GetSessionBill extends UiHttpApi.QueryService<GetSessionBill>()(
  "web/api/GetSessionBill",
  {
    api: Api,
    client: ApiClient,
    group: "bills",
    endpoint: "sessionBill",
    staleTime: "10 seconds",
    tags: [billTag],
    refetchInterval: (result) =>
      Option.exists(AsyncResult.value(result), (bill) => bill.estimate)
        ? "1 minute"
        : undefined,
  }
) {}

/**
 * The Bill of an open Counter sale, for any Member. Fails with
 * `VenueNotFound`, `NotAllowed` or `CounterSaleNotFound`.
 */
export class GetCounterSaleBill extends UiHttpApi.QueryService<GetCounterSaleBill>()(
  "web/api/GetCounterSaleBill",
  {
    api: Api,
    client: ApiClient,
    group: "bills",
    endpoint: "counterSaleBill",
    staleTime: "10 seconds",
    tags: [billTag],
  }
) {}

/**
 * Gives, changes or takes off the discount on an unpaid Bill, with a
 * reason, for a Member with `apply-discounts`. Every Bill read reloads, and
 * the live Board pushes a Playing Table's Bill so far. Fails with
 * `VenueNotFound`, `NotAllowed`, `BillNotFound` or `DiscountUnchanged`.
 */
export class ApplyDiscount extends UiHttpApi.CommandService<ApplyDiscount>()(
  "web/api/ApplyDiscount",
  {
    api: Api,
    client: ApiClient,
    group: "bills",
    endpoint: "applyDiscount",
    invalidates: () => [billTag],
  }
) {}

/**
 * Changes a Line's amount on a stopped Session's unpaid Bill, such as 0 to
 * skip the Minimum charge, with a reason, for a Member with
 * `override-lines`. Every Bill read reloads. Fails with `VenueNotFound`,
 * `NotAllowed`, `BillNotFound`, `LineNotFound`, `LineNotPriced` or
 * `OverrideUnchanged`.
 */
export class OverrideLine extends UiHttpApi.CommandService<OverrideLine>()(
  "web/api/OverrideLine",
  {
    api: Api,
    client: ApiClient,
    group: "bills",
    endpoint: "overrideLine",
    invalidates: () => [billTag],
  }
) {}

/**
 * Records the Payments for a stopped Session's or a Counter sale's Bill
 * and closes it, for a Member with `record-payments`, and
 * `record-balances-owed` or `record-write-offs` to leave part unpaid. Every
 * Bill read reloads, and the live Board takes the Bill off "Awaiting
 * payment". A Balance owed joins its list. Fails with `VenueNotFound`,
 * `NotAllowed`, `BillNotFound`, `BillAlreadyPaid`, `SessionStillPlaying`,
 * `BillTotalChanged` or `PaymentRefused`.
 */
export class PayBill extends UiHttpApi.CommandService<PayBill>()(
  "web/api/PayBill",
  {
    api: Api,
    client: ApiClient,
    group: "bills",
    endpoint: "payBill",
    invalidates: () => [billTag, balancesOwedTag, paidBillsTag],
  }
) {}
