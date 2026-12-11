import { DateTime } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Permission } from "../src/index.ts";
import {
  canManageMembers,
  Membership,
  ownerRoleId,
  ownerRoleName,
  permissions,
  RoleId,
  RoleName,
  Venue,
  VenueId,
  VenueName,
} from "../src/index.ts";

const venue = new Venue({
  id: VenueId.make("venue-1"),
  name: VenueName.make("Rack & Roll"),
  createdAt: DateTime.makeUnsafe("2026-12-12T00:00:00Z"),
});

const memberWith = (...held: readonly Permission[]) =>
  new Membership({
    venue,
    role: { id: RoleId.make("role-1"), name: RoleName.make("Floor lead") },
    permissions: held,
  });

describe(canManageMembers, () => {
  it("lets the Owner see the Members", () => {
    const owner = new Membership({
      venue,
      role: { id: ownerRoleId, name: ownerRoleName },
      permissions,
    });

    expect(canManageMembers(owner)).toBeTruthy();
  });

  it("lets a Member whose Role holds manage-members see them", () => {
    expect(canManageMembers(memberWith("manage-members"))).toBeTruthy();
  });

  it("keeps the Members from a Member without manage-members", () => {
    expect(canManageMembers(memberWith("invite-members"))).toBeFalsy();
  });
});
