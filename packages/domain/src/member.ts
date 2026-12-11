import { Schema } from "effect";

import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { Email, Timestamp, UserId } from "./user.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership, RoleId, RoleName } from "./venue.ts";

/** A Member as the Members page shows them: who they are, their Role, and when they joined. */
export class MemberSummary extends Schema.Class<MemberSummary>("MemberSummary")(
  {
    userId: UserId,
    email: Email,
    /** From Google. A User who only signs in with a Magic link has none. */
    name: Schema.OptionFromNullOr(Schema.String),
    role: Schema.Struct({ id: RoleId, name: RoleName }),
    joinedAt: Timestamp,
  }
) {}

/**
 * The `can()` action that lets a Member see the Members: removing a Member
 * who isn't the Owner. Seeing the Members goes with managing them.
 */
export const seeMembers: ActionOf<"RemoveMember"> = {
  _tag: "RemoveMember",
  member: { isSelf: false, isOwner: false },
};

/**
 * Whether a Membership may see the Members page. The web app uses it only to
 * choose what to show. The VenueObject checks again.
 */
export const canManageMembers = (membership: Membership) =>
  can(actorOfMembership(membership), seeMembers, { demo: false }).allowed;
