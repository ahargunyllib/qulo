import { Api } from "@qulo/api";
import { Schema } from "effect";
import { UiHttpApi } from "effect/ui";

import { ApiClient } from "./api-client.ts";
import { GetVenue, ListVenues } from "./venues.ts";

/**
 * The pending Invite behind a link, and whether the signed-in User can
 * accept it. Fails with `InviteInvalid` when it ended or matches nothing.
 */
export class PreviewInvite extends UiHttpApi.QueryService<PreviewInvite>()(
  "web/api/PreviewInvite",
  {
    api: Api,
    client: ApiClient,
    group: "invites",
    endpoint: "preview",
    args: { token: Schema.String },
    request: ({ token }) => ({ payload: { token } }),
    staleTime: "1 minute",
  }
) {}

/** Joins the Venue with the Invite's Role. */
export class AcceptInvite extends UiHttpApi.CommandService<AcceptInvite>()(
  "web/api/AcceptInvite",
  {
    api: Api,
    client: ApiClient,
    group: "invites",
    endpoint: "accept",
    invalidates: () => [ListVenues, GetVenue, PreviewInvite],
  }
) {}
