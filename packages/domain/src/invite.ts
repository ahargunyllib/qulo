import { Duration, Schema } from "effect";

import { Email, Timestamp, UserId } from "./user.ts";
import { RoleId, RoleName, VenueId, VenueName } from "./venue.ts";

export const InviteId = Schema.String.pipe(Schema.brand("InviteId"));

export type InviteId = typeof InviteId.Type;

/**
 * An Invite works for 7 days after it is sent. Like a Magic link, it expires
 * on a fixed schedule, not a Venue setting (ADR 0008).
 */
export const inviteLifetime = Duration.days(7);

/** The Role an Invite offers, by id and name. */
export const InviteRole = Schema.Struct({ id: RoleId, name: RoleName });

/** A pending Invite, as a Member who can invite sees it. */
export class Invite extends Schema.Class<Invite>("Invite")({
  id: InviteId,
  email: Email,
  role: InviteRole,
  invitedBy: UserId,
  createdAt: Timestamp,
  expiresAt: Timestamp,
}) {}

/**
 * Why an Invite's link can't be used: the Invite expired, was revoked or was
 * already accepted, or the link matches no Invite.
 */
export const InviteProblem = Schema.Literals([
  "expired",
  "revoked",
  "accepted",
  "unknown",
]);

export type InviteProblem = typeof InviteProblem.Type;

/**
 * Why the signed-in User can't accept a pending Invite, from `can()`: the
 * Invite is for another email, or the User is already a Member.
 */
export const InviteRefusal = Schema.Literals(["wrong-email", "already-member"]);

export type InviteRefusal = typeof InviteRefusal.Type;

/** A pending Invite, as the person who opened its link sees it before joining. */
export class InvitePreview extends Schema.Class<InvitePreview>("InvitePreview")(
  {
    venueId: VenueId,
    venueName: VenueName,
    email: Email,
    role: InviteRole,
    expiresAt: Timestamp,
    /** Why the signed-in User can't accept it, if they can't. */
    refusal: Schema.OptionFromNullOr(InviteRefusal),
  }
) {}
