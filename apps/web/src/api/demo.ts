import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";
import { GetMe } from "./auth.ts";

/** Makes a Demo venue and signs this browser in as its Owner. */
export class StartDemo extends UiHttpApi.CommandService<StartDemo>()(
  "web/api/StartDemo",
  {
    api: Api,
    client: ApiClient,
    group: "demo",
    endpoint: "create",
    invalidates: () => [GetMe],
  }
) {}
