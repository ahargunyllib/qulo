import { Schema, SchemaTransformation } from "effect";

import { Permission } from "./permission.ts";
import type { Actor } from "./policy.ts";
import { Timestamp } from "./user.ts";

export const VenueId = Schema.String.pipe(Schema.brand("VenueId"));

export type VenueId = typeof VenueId.Type;

/** A Venue's name, as its Members and its Receipts show it. */
export const VenueName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(80)
).pipe(Schema.brand("VenueName"));

export type VenueName = typeof VenueName.Type;

/**
 * Whether the name the Owner typed to confirm deleting the Venue is its name.
 * Spaces around it don't count. Anything else, case too, must match.
 */
export const confirmsVenueName = (typed: string, name: VenueName) =>
  typed.trim() === name;

/** A Venue's name as a person types it: trimmed on decode. */
export const VenueNameInput = Schema.String.pipe(
  Schema.decodeTo(VenueName, SchemaTransformation.trim())
);

export const RoleId = Schema.String.pipe(Schema.brand("RoleId"));

export type RoleId = typeof RoleId.Type;

export const RoleName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(40)
).pipe(Schema.brand("RoleName"));

export type RoleName = typeof RoleName.Type;

/**
 * The Owner is the one built-in Role (ADR 0006). It isn't a row in a Venue's
 * Roles: a Member whose Role id is this one is the Owner.
 */
export const ownerRoleId = RoleId.make("owner");

export const ownerRoleName = RoleName.make("Owner");

/** A Role a Venue made, such as the starter Admin and Cashier Roles. */
export class Role extends Schema.Class<Role>("Role")({
  id: RoleId,
  name: RoleName,
  permissions: Schema.Array(Permission),
}) {}

/** One billiard hall: the tenant in Qulo. */
export class Venue extends Schema.Class<Venue>("Venue")({
  id: VenueId,
  name: VenueName,
  createdAt: Timestamp,
}) {}

/**
 * A Venue as one Member sees it: the Venue, the Member's Role and the
 * Permissions it holds. The Owner holds every Permission. The web app uses
 * them only to hide what the Member can't use: the VenueObject checks again.
 */
export class Membership extends Schema.Class<Membership>("Membership")({
  venue: Venue,
  role: Schema.Struct({ id: RoleId, name: RoleName }),
  permissions: Schema.Array(Permission),
}) {}

/**
 * The actor of a Membership, for `can()` in the web app: what to show. The
 * VenueObject resolves its own actor from its tables for every Command.
 */
export const actorOfMembership = (membership: Membership): Actor =>
  membership.role.id === ownerRoleId
    ? { role: "owner" }
    : { role: "member", permissions: new Set(membership.permissions) };
