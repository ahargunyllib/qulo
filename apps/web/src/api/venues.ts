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
 * The Owner deletes the Venue, sending the name they typed. Fails with
 * `VenueNameMismatch`, `NotAllowed` or `VenueNotFound`. Only the list is read
 * again: the deleted Venue's page would only answer `VenueNotFound`.
 */
export class DeleteVenue extends UiHttpApi.CommandService<DeleteVenue>()(
  "web/api/DeleteVenue",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "delete",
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

/**
 * Every Role, the Owner first, with how many Members and pending Invites hold
 * each. Fails with `VenueNotFound` or `NotAllowed`.
 */
export class ListRoles extends UiHttpApi.QueryService<ListRoles>()(
  "web/api/ListRoles",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "listRoles",
    staleTime: "1 minute",
  }
) {}

/** Makes a Role. Invites offer it from then on. */
export class MakeRole extends UiHttpApi.CommandService<MakeRole>()(
  "web/api/MakeRole",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "makeRole",
    invalidates: () => [ListRoles, ListInvites],
  }
) {}

/** Edits a Role's name and Permissions. */
export class EditRole extends UiHttpApi.CommandService<EditRole>()(
  "web/api/EditRole",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "editRole",
    invalidates: () => [ListRoles, ListInvites],
  }
) {}

/** Deletes a Role that no Member or pending Invite holds. */
export class DeleteRole extends UiHttpApi.CommandService<DeleteRole>()(
  "web/api/DeleteRole",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "deleteRole",
    invalidates: () => [ListRoles, ListInvites],
  }
) {}

/**
 * Every Member with their Role, the Owner first, and the Roles to offer.
 * Fails with `VenueNotFound` or `NotAllowed`.
 */
export class ListMembers extends UiHttpApi.QueryService<ListMembers>()(
  "web/api/ListMembers",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "listMembers",
    staleTime: "1 minute",
  }
) {}

/** Gives a Member another Role. Roles count their Members again after. */
export class ChangeMemberRole extends UiHttpApi.CommandService<ChangeMemberRole>()(
  "web/api/ChangeMemberRole",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "changeMemberRole",
    invalidates: () => [ListMembers, ListRoles],
  }
) {}

/** Removes a Member. They lose access from their next request. */
export class RemoveMember extends UiHttpApi.CommandService<RemoveMember>()(
  "web/api/RemoveMember",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "removeMember",
    invalidates: () => [ListMembers, ListRoles],
  }
) {}

/** The signed-in Member leaves the Venue. */
export class LeaveVenue extends UiHttpApi.CommandService<LeaveVenue>()(
  "web/api/LeaveVenue",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "leave",
    invalidates: () => [ListVenues, GetVenue],
  }
) {}

/** The Owner hands the Owner Role to another Member and keeps a Role. */
export class HandOverOwner extends UiHttpApi.CommandService<HandOverOwner>()(
  "web/api/HandOverOwner",
  {
    api: Api,
    client: ApiClient,
    group: "venues",
    endpoint: "handOverOwner",
    invalidates: () => [ListMembers, ListRoles, ListVenues, GetVenue],
  }
) {}
