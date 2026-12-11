import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/**
 * The Board, for any Member. Fails with `VenueNotFound` or `NotAllowed`.
 *
 * Until the live Board over WebSockets (#22), a tablet reads it again after
 * its own Commands, when its window gets focus, and every 60 seconds
 * (Proposed). One read is one Worker request and
 * one VenueObject request. A tablet on the Board for a 12-hour night reads it
 * 720 times, so 3 tablets make 2,160 a day: 2.2% of the Free plan's 100,000
 * Durable Object requests a day, or about 46 such Venues at once. Running
 * time ticks on the tablet between reads, from the server's clock.
 */
export class GetBoard extends UiHttpApi.QueryService<GetBoard>()(
  "web/api/GetBoard",
  {
    api: Api,
    client: ApiClient,
    group: "board",
    endpoint: "board",
    staleTime: "10 seconds",
    refetchInterval: "60 seconds",
  }
) {}

/** Starts an Open session on a Free Table. */
export class StartSession extends UiHttpApi.CommandService<StartSession>()(
  "web/api/StartSession",
  {
    api: Api,
    client: ApiClient,
    group: "board",
    endpoint: "startSession",
    invalidates: () => [GetBoard],
  }
) {}

/** Stops a running Session and prices its table time. */
export class StopSession extends UiHttpApi.CommandService<StopSession>()(
  "web/api/StopSession",
  {
    api: Api,
    client: ApiClient,
    group: "board",
    endpoint: "stopSession",
    invalidates: () => [GetBoard],
  }
) {}
