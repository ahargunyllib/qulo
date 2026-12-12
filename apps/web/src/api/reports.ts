import { Api } from "@qulo/api";
import { Effect } from "effect";
import { Command, Query, UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/** Every report a page has read. "Refresh" reads them again. */
const reportTag = Query.Tag("report");

/**
 * A report of a Venue's Business days: today's without days, for a Member
 * with `view-today-report` or `view-all-reports`, or any day or range of up
 * to 31 days with `view-all-reports`. Fails with `VenueNotFound`,
 * `NotAllowed` or `ReportRangeInvalid`.
 */
export class GetReport extends UiHttpApi.QueryService<GetReport>()(
  "web/api/GetReport",
  {
    api: Api,
    client: ApiClient,
    group: "reports",
    endpoint: "report",
    staleTime: "10 seconds",
    tags: [reportTag],
  }
) {}

/** Reads the report again, such as once the newest Events have arrived. */
export class RefreshReport extends Command.Service<RefreshReport>()(
  "web/RefreshReport",
  { invalidates: () => [reportTag] }
) {
  static readonly layer = this.toLayer(() => Effect.void);
}
