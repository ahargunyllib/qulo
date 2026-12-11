import type { DatabaseSync } from "node:sqlite";

/**
 * Makes a User a Member of a Venue with one of its Roles, by name: a row in
 * the VenueObject's `members` and one in D1's `memberships`, as an accepted
 * Invite writes them. A shortcut for tests that are about something else, or
 * that need a Role an Invite can't give, such as a Role edited by hand.
 */
export const seedMember = (input: {
  readonly venueObject: DatabaseSync;
  readonly d1: DatabaseSync;
  readonly venueId: string;
  readonly userId: string;
  readonly roleName: string;
}) => {
  const role = input.venueObject
    .prepare("SELECT id FROM roles WHERE name = ?")
    .get(input.roleName);

  if (role === undefined) {
    throw new Error(`The Venue has no Role named ${input.roleName}`);
  }

  input.venueObject
    .prepare(
      "INSERT INTO members (user_id, role_id, joined_at) VALUES (?, ?, '2026-12-12T00:00:00Z')"
    )
    .run(input.userId, String(role.id));
  input.d1
    .prepare(
      "INSERT INTO memberships (venue_id, user_id, role_id) VALUES (?, ?, ?)"
    )
    .run(input.venueId, input.userId, String(role.id));
};
