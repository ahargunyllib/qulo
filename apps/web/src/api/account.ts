import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";
import { GetMe } from "./auth.ts";
import { ListVenues } from "./venues.ts";

/**
 * Deletes the signed-in User's account, sending the email they typed. Fails
 * with `AccountEmailMismatch`, `NotAllowed` (they own a Venue) or
 * `AccountNotDeleted` (try again). `GetMe` then fails, which shows the
 * sign-in page.
 */
export class DeleteAccount extends UiHttpApi.CommandService<DeleteAccount>()(
  "web/api/DeleteAccount",
  {
    api: Api,
    client: ApiClient,
    group: "account",
    endpoint: "delete",
    invalidates: () => [GetMe, ListVenues],
  }
) {}
