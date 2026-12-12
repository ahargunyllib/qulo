import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";
import { billTag, paidBillsTag } from "./bills.ts";

/**
 * The Bills paid on a Business day, today's without one, newest first, for
 * any Member. Fails with `VenueNotFound` or `NotAllowed`.
 */
export class ListPaidBills extends UiHttpApi.QueryService<ListPaidBills>()(
  "web/api/ListPaidBills",
  {
    api: Api,
    client: ApiClient,
    group: "corrections",
    endpoint: "paidBills",
    staleTime: "10 seconds",
    tags: [paidBillsTag],
  }
) {}

/**
 * Adds a Correction to a paid Bill, with a reason, for a Member with
 * `correct-bills`. Every Bill read and the Paid Bills list reload. Fails
 * with `VenueNotFound`, `NotAllowed`, `BillNotFound`,
 * `BillCorrectionsChanged` or `CorrectionRefused`.
 */
export class CorrectBill extends UiHttpApi.CommandService<CorrectBill>()(
  "web/api/CorrectBill",
  {
    api: Api,
    client: ApiClient,
    group: "corrections",
    endpoint: "correctBill",
    invalidates: () => [billTag, paidBillsTag],
  }
) {}
