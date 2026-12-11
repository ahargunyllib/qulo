import { Api } from "@qulo/api";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";

/** The signed-in User. Fails with `Unauthorized` when signed out. */
export class GetMe extends UiHttpApi.QueryService<GetMe>()("web/api/GetMe", {
  api: Api,
  client: ApiClient,
  group: "auth",
  endpoint: "me",
  staleTime: "5 minutes",
}) {}

/** Emails a Magic link. */
export class SendMagicLink extends UiHttpApi.CommandService<SendMagicLink>()(
  "web/api/SendMagicLink",
  { api: Api, client: ApiClient, group: "auth", endpoint: "sendMagicLink" }
) {}

/** Uses a Magic link and signs this browser in. */
export class RedeemMagicLink extends UiHttpApi.CommandService<RedeemMagicLink>()(
  "web/api/RedeemMagicLink",
  {
    api: Api,
    client: ApiClient,
    group: "auth",
    endpoint: "redeemMagicLink",
    invalidates: () => [GetMe],
  }
) {}

/** Ends the auth session. The `GetMe` query then fails, which shows the sign-in page. */
export class SignOut extends UiHttpApi.CommandService<SignOut>()(
  "web/api/SignOut",
  {
    api: Api,
    client: ApiClient,
    group: "auth",
    endpoint: "signOut",
    invalidates: () => [GetMe],
  }
) {}
