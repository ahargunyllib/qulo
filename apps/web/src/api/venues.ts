import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/** Every Venue the signed-in User is a Member of, oldest first. */
export class ListVenues extends UiHttpApi.QueryService<ListVenues>()(
  "web/api/ListVenues",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "list",
    staleTime: "1 minute",
  }
) {}

/** One Venue and the signed-in User's Role in it. Fails with `VenueNotFound`. */
export class GetVenue extends UiHttpApi.QueryService<GetVenue>()(
  "web/api/GetVenue",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "get",
    staleTime: "1 minute",
  }
) {}

/** Creates a Venue with the setup answers. The signed-in User becomes its Owner. */
export class CreateVenue extends UiHttpApi.CommandService<CreateVenue>()(
  "web/api/CreateVenue",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "create",
    invalidates: () => [ListVenues],
  }
) {}
