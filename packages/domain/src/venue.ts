import { DateTime, Schema, SchemaTransformation } from "effect";

import { BusinessDayCutoff, defaultBusinessDayCutoff } from "./business-day.ts";
import { Permission } from "./permission.ts";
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

/**
 * The Venue settings that setup asks so far (ADR 0008). Later tickets add
 * their own, each with a suggested answer.
 */
export class VenueSettings extends Schema.Class<VenueSettings>("VenueSettings")(
  {
    /** Used only to split Time windows, find the Business day and show times. */
    timeZone: Schema.TimeZoneNamedFromString,
    businessDayCutoff: BusinessDayCutoff,
  }
) {}

/** The answers setup selects for a new Venue before anyone changes them. */
export const suggestedVenueSettings = new VenueSettings({
  timeZone: DateTime.zoneMakeNamedUnsafe("Asia/Jakarta"),
  businessDayCutoff: defaultBusinessDayCutoff,
});

/** One billiard hall: the tenant in Qulo. */
export class Venue extends Schema.Class<Venue>("Venue")({
  id: VenueId,
  name: VenueName,
  createdAt: Timestamp,
}) {}

/** A Venue as one Member sees it: the Venue and the Member's Role. */
export class Membership extends Schema.Class<Membership>("Membership")({
  venue: Venue,
  role: Schema.Struct({ id: RoleId, name: RoleName }),
}) {}
