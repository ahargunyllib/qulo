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

/**
 * A Venue's settings, for a Member who can change them. Fails with
 * `VenueNotFound` or `NotAllowed`.
 */
export class GetVenueSettings extends UiHttpApi.QueryService<GetVenueSettings>()(
  "web/api/GetVenueSettings",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "getSettings",
    staleTime: "1 minute",
  }
) {}

/** Change Venue settings: sends every setting, and answers with the saved ones. */
export class ChangeVenueSettings extends UiHttpApi.CommandService<ChangeVenueSettings>()(
  "web/api/ChangeVenueSettings",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "changeSettings",
    invalidates: () => [GetVenueSettings],
  }
) {}

/**
 * The pending Invites and the Roles the Member may invite with. Fails with
 * `VenueNotFound` or `NotAllowed`.
 */
export class ListInvites extends UiHttpApi.QueryService<ListInvites>()(
  "web/api/ListInvites",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "listInvites",
    staleTime: "1 minute",
  }
) {}

/** Invites an email with a Role. Answers with the Invite and its link. */
export class SendInvite extends UiHttpApi.CommandService<SendInvite>()(
  "web/api/SendInvite",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "invite",
    invalidates: () => [ListInvites],
  }
) {}

/** Revokes a pending Invite. */
export class RevokeInvite extends UiHttpApi.CommandService<RevokeInvite>()(
  "web/api/RevokeInvite",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "revokeInvite",
    invalidates: () => [ListInvites],
  }
) {}
