import { Schema, SchemaTransformation } from "effect";

import { Permission, permissions } from "./permission.ts";
import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership, ownerRoleName, RoleId, RoleName } from "./venue.ts";

/** A Role's name as a person types it: trimmed on decode. */
export const RoleNameInput = Schema.String.pipe(
  Schema.decodeTo(RoleName, SchemaTransformation.trim())
);

/**
 * How a Role's name is compared for uniqueness in a Venue: trimmed and
 * without case, so "cashier " and "Cashier" are the same name.
 */
const nameKey = (name: string) => name.trim().toLocaleLowerCase("en");

export const sameRoleName = (a: string, b: string) => nameKey(a) === nameKey(b);

/**
 * Whether a new name is taken by another of the Venue's Roles, or by the
 * built-in Owner, whose name no other Role may share.
 */
export const roleNameTaken = (
  name: string,
  others: readonly { readonly name: string }[]
) =>
  sameRoleName(name, ownerRoleName) ||
  others.some((other) => sameRoleName(other.name, name));

/**
 * Permissions in the order of the fixed list, each once, so two Roles with
 * the same Permissions store the same value.
 */
export const orderedPermissions = (
  held: Iterable<Permission>
): readonly Permission[] => {
  const set = new Set(held);

  return permissions.filter((permission) => set.has(permission));
};

/**
 * A Role as the Roles page shows it, with how many Members and pending
 * Invites hold it. The Owner Role is listed too, with every Permission.
 */
export class RoleSummary extends Schema.Class<RoleSummary>("RoleSummary")({
  id: RoleId,
  name: RoleName,
  permissions: Schema.Array(Permission),
  members: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  invites: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
}) {}

/**
 * The `can()` action that lets a Member see the Roles: making a new, empty
 * Role. Seeing the Roles goes with making them.
 */
export const seeRoles: ActionOf<"SaveRole"> = {
  _tag: "SaveRole",
  role: { permissions: new Set() },
  isOwnerRole: false,
  isOwnRole: false,
};

/**
 * Whether a Membership may see the Roles page. The web app uses it only to
 * choose what to show. The VenueObject checks again.
 */
export const canManageRoles = (membership: Membership) =>
  can(actorOfMembership(membership), seeRoles, { demo: false }).allowed;
