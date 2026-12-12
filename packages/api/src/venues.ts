import {
  EmailInput,
  Invite,
  InviteId,
  InviteProblem,
  InviteRole,
  MemberSummary,
  Membership,
  Permission,
  Role,
  RoleId,
  RoleNameInput,
  RoleSummary,
  UserId,
  VenueId,
  VenueNameInput,
  TableSetup,
  VenueSettings,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi, HttpApiMiddleware, HttpApiSchema } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";

/**
 * The Venue doesn't exist, or the signed-in User isn't its Member. Both get
 * the same answer, so nobody can learn which Venues exist.
 */
export class VenueNotFound extends Schema.TaggedError<VenueNotFound>()(
  "VenueNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** The User already owns a Venue. One account has one Venue (docs/product.md). */
export class AlreadyOwnsAVenue extends Schema.TaggedError<AlreadyOwnsAVenue>()(
  "AlreadyOwnsAVenue",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * `can()` refused the Member: their Role doesn't hold the Permission, or
 * another rule says no. `reason` is the Denial's reason, such as
 * `missing-permission`, and `permission` the one it needed, if any.
 */
export class NotAllowed extends Schema.TaggedError<NotAllowed>()(
  "NotAllowed",
  {
    reason: Schema.String,
    permission: Schema.OptionFromNullOr(Permission),
  },
  { httpApiStatus: HttpStatus.fromLiteral("Forbidden") }
) {}

/**
 * The name typed to confirm deleting the Venue isn't the Venue's name, so
 * nothing was deleted.
 */
export class VenueNameMismatch extends Schema.TaggedError<VenueNameMismatch>()(
  "VenueNameMismatch",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("BadRequest") }
) {}

/** The Venue has no Role with this id. The Owner Role is handed over, never offered. */
export class RoleNotFound extends Schema.TaggedError<RoleNotFound>()(
  "RoleNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** Another of the Venue's Roles, or the Owner, already has this name. */
export class RoleNameTaken extends Schema.TaggedError<RoleNameTaken>()(
  "RoleNameTaken",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * Members or pending Invites still hold the Role, so it can't be deleted
 * until they move to another Role. Says how many of each.
 */
export class RoleInUse extends Schema.TaggedError<RoleInUse>()(
  "RoleInUse",
  { members: Schema.Int, invites: Schema.Int },
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The User isn't a Member of the Venue. They may have left or been removed. */
export class MemberNotFound extends Schema.TaggedError<MemberNotFound>()(
  "MemberNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/**
 * Every Member, the Owner first, then by when they joined. Also the Venue's
 * Roles, to offer when changing a Member's Role or handing over the Owner
 * Role, and its time zone, to show when each Member joined.
 */
export const VenueMembers = Schema.Struct({
  members: Schema.Array(MemberSummary),
  roles: Schema.Array(Role),
  timeZone: Schema.TimeZoneNamedFromString,
});

/** A Role as a Member saves it: its name and every Permission it holds. */
export const RoleInput = Schema.Struct({
  name: RoleNameInput,
  permissions: Schema.Array(Permission),
});

/**
 * The email can't be invited: it already has a pending Invite, or it belongs
 * to a Member of the Venue.
 */
export class InviteConflict extends Schema.TaggedError<InviteConflict>()(
  "InviteConflict",
  { reason: Schema.Literals(["already-invited", "already-a-member"]) },
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The Invite expired, was revoked or accepted, or no Invite matches. */
export class InviteInvalid extends Schema.TaggedError<InviteInvalid>()(
  "InviteInvalid",
  { problem: InviteProblem },
  { httpApiStatus: HttpStatus.fromLiteral("BadRequest") }
) {}

/**
 * What will happen to the invite email, which the `email` Handler sends
 * within a minute. `sending`: it is on its way. `not-set-up`: no email
 * provider or no key to seal the link is set up, so none goes out.
 * `limited`: today's invite emails ran out. Either way, the link works.
 */
export const InviteEmail = Schema.Literals([
  "sending",
  "not-set-up",
  "limited",
]);

export type InviteEmail = typeof InviteEmail.Type;

/** A new Invite, its link to copy, and what happened to its email. */
export const SentInvite = Schema.Struct({
  invite: Invite,
  /** The only copy of the link: Qulo stores just a hash of its token. */
  link: Schema.String,
  email: InviteEmail,
});

/**
 * The pending Invites, the Roles the Member may invite people with, and the
 * Venue's time zone, to show when each Invite expires.
 */
export const PendingInvites = Schema.Struct({
  invites: Schema.Array(Invite),
  roles: Schema.Array(InviteRole),
  timeZone: Schema.TimeZoneNamedFromString,
});

/** One value a request can't take: where it is, and why. */
export const RequestIssue = Schema.Struct({
  /** The keys from the body down to the value, such as `["settings", "tax"]`. */
  path: Schema.Array(Schema.String),
  message: Schema.String,
});

/** The request body has values the endpoint can't take. Lists every one. */
export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()(
  "InvalidRequest",
  { issues: Schema.Array(RequestIssue) },
  { httpApiStatus: HttpStatus.fromLiteral("BadRequest") }
) {}

/**
 * Answers a body that doesn't decode with `InvalidRequest` and each problem,
 * instead of an empty 400.
 */
export class ExplainInvalidRequest extends HttpApiMiddleware.Service<ExplainInvalidRequest>()(
  "api/venues/ExplainInvalidRequest",
  { error: InvalidRequest }
) {}

/**
 * The answers to setup: the name, every Venue setting (ADR 0008), and the
 * Table types and Tables the Venue starts with.
 */
export const SetupAnswers = Schema.Struct({
  name: VenueNameInput,
  settings: VenueSettings,
  tableTypes: TableSetup,
});

export type SetupAnswers = typeof SetupAnswers.Type;

export class VenuesApiGroup extends HttpApiGroup.make("venues")
  .add(
    // Creates a Venue. The signed-in User becomes its Owner.
    HttpApiEndpoint.post("create", "/", {
      payload: SetupAnswers,
      success: Membership,
      error: AlreadyOwnsAVenue,
    })
  )
  .add(
    // Every Venue the signed-in User is a Member of, oldest first.
    HttpApiEndpoint.get("list", "/", {
      success: Schema.Array(Membership),
    })
  )
  .add(
    HttpApiEndpoint.get("get", "/:venueId", {
      params: { venueId: VenueId },
      success: Membership,
      error: VenueNotFound,
    })
  )
  .add(
    // The Owner deletes the Venue and all of its data, after typing its name.
    HttpApiEndpoint.delete("delete", "/:venueId", {
      params: { venueId: VenueId },
      payload: Schema.Struct({ name: Schema.String }),
      success: HttpApiSchema.NoContent,
      error: [VenueNotFound, NotAllowed, VenueNameMismatch],
    })
  )
  .add(
    // The Venue's settings, for a Member who can change them.
    HttpApiEndpoint.get("getSettings", "/:venueId/settings", {
      params: { venueId: VenueId },
      success: VenueSettings,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Change Venue settings: send every setting, and the changed ones are saved.
    HttpApiEndpoint.put("changeSettings", "/:venueId/settings", {
      params: { venueId: VenueId },
      payload: VenueSettings,
      success: VenueSettings,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // The pending Invites, for a Member who can invite.
    HttpApiEndpoint.get("listInvites", "/:venueId/invites", {
      params: { venueId: VenueId },
      success: PendingInvites,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Invites an email with one of the Venue's Roles, and emails the link.
    HttpApiEndpoint.post("invite", "/:venueId/invites", {
      params: { venueId: VenueId },
      payload: Schema.Struct({ email: EmailInput, roleId: RoleId }),
      success: SentInvite,
      error: [VenueNotFound, NotAllowed, RoleNotFound, InviteConflict],
    })
  )
  .add(
    // Revokes a pending Invite, so its link stops working.
    HttpApiEndpoint.delete("revokeInvite", "/:venueId/invites/:inviteId", {
      params: { venueId: VenueId, inviteId: InviteId },
      success: HttpApiSchema.NoContent,
      error: [VenueNotFound, NotAllowed, InviteInvalid],
    })
  )
  .add(
    // Every Role, the Owner first, for a Member who can make Roles.
    HttpApiEndpoint.get("listRoles", "/:venueId/roles", {
      params: { venueId: VenueId },
      success: Schema.Array(RoleSummary),
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Makes a Role.
    HttpApiEndpoint.post("makeRole", "/:venueId/roles", {
      params: { venueId: VenueId },
      payload: RoleInput,
      success: Role,
      error: [VenueNotFound, NotAllowed, RoleNameTaken],
    })
  )
  .add(
    // Edits a Role: send its name and every Permission it holds.
    HttpApiEndpoint.put("editRole", "/:venueId/roles/:roleId", {
      params: { venueId: VenueId, roleId: RoleId },
      payload: RoleInput,
      success: Role,
      error: [VenueNotFound, NotAllowed, RoleNotFound, RoleNameTaken],
    })
  )
  .add(
    // Deletes a Role that no Member or pending Invite holds.
    HttpApiEndpoint.delete("deleteRole", "/:venueId/roles/:roleId", {
      params: { venueId: VenueId, roleId: RoleId },
      success: HttpApiSchema.NoContent,
      error: [VenueNotFound, NotAllowed, RoleNotFound, RoleInUse],
    })
  )
  .add(
    // Every Member with their Role, for a Member who can manage Members.
    HttpApiEndpoint.get("listMembers", "/:venueId/members", {
      params: { venueId: VenueId },
      success: VenueMembers,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Gives a Member another of the Venue's Roles.
    HttpApiEndpoint.put("changeMemberRole", "/:venueId/members/:userId/role", {
      params: { venueId: VenueId, userId: UserId },
      payload: Schema.Struct({ roleId: RoleId }),
      success: HttpApiSchema.NoContent,
      error: [VenueNotFound, NotAllowed, MemberNotFound, RoleNotFound],
    })
  )
  .add(
    // Removes a Member. They lose access from their next request.
    HttpApiEndpoint.delete("removeMember", "/:venueId/members/:userId", {
      params: { venueId: VenueId, userId: UserId },
      success: HttpApiSchema.NoContent,
      error: [VenueNotFound, NotAllowed, MemberNotFound],
    })
  )
  .add(
    // The signed-in Member leaves the Venue. The Owner hands over first.
    HttpApiEndpoint.post("leave", "/:venueId/leave", {
      params: { venueId: VenueId },
      success: HttpApiSchema.NoContent,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // The Owner hands the Owner Role to another Member and keeps `keepRoleId`.
    HttpApiEndpoint.post("handOverOwner", "/:venueId/owner", {
      params: { venueId: VenueId },
      payload: Schema.Struct({ to: UserId, keepRoleId: RoleId }),
      success: HttpApiSchema.NoContent,
      error: [VenueNotFound, NotAllowed, MemberNotFound, RoleNotFound],
    })
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
