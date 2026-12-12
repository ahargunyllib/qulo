import type { Permission, VenueFacts } from "@qulo/domain";
import {
  Email,
  Membership,
  ownerRoleId,
  ownerRoleName,
  permissions,
  RoleId,
  RoleName,
  Timestamp,
  UserId,
  Venue,
  VenueId,
  VenueName,
} from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import { permissionsFromJson } from "./actors.ts";

/**
 * Reads the Venues a User is a Member of, from the D1 rows the VenueObjects
 * write (ADR 0007). Every query starts from the User's own memberships, so a
 * Venue id from a request only ever narrows them. A removed Member's row
 * stays as a marker, and no query here counts it.
 */
export class Memberships extends Context.Service<
  Memberships,
  {
    readonly list: (userId: UserId) => Effect.Effect<readonly Membership[]>;
    readonly find: (input: {
      readonly userId: UserId;
      readonly venueId: VenueId;
    }) => Effect.Effect<Option.Option<Membership>>;
    /** Whether the User is the Owner of any Venue. */
    readonly ownsAVenue: (userId: UserId) => Effect.Effect<boolean>;
    /** The Permissions of one of the Venue's Roles. None for the Owner, who has no row. */
    readonly rolePermissions: (input: {
      readonly venueId: VenueId;
      readonly roleId: RoleId;
    }) => Effect.Effect<Option.Option<ReadonlySet<Permission>>>;
    /**
     * How many Members, and how many Invites pending now, hold one of the
     * Venue's Roles, from D1's copy. The VenueObject counts again.
     */
    readonly roleHolders: (input: {
      readonly venueId: VenueId;
      readonly roleId: RoleId;
    }) => Effect.Effect<{ readonly members: number; readonly invites: number }>;
    /** The facts about a Venue that `can()` checks. */
    readonly venueFacts: (venueId: VenueId) => Effect.Effect<VenueFacts>;
    /** The email and name of each of these Users that has an account, not deleted. */
    readonly people: (
      userIds: readonly UserId[]
    ) => Effect.Effect<ReadonlyMap<UserId, Person>>;
  }
>()("api/venue/Memberships") {}

/** Who a User is, as the Members page shows them. */
export interface Person {
  readonly email: Email;
  readonly name: Option.Option<string>;
}

const PersonRow = Schema.Struct({
  id: UserId,
  email: Email,
  name: Schema.OptionFromNullOr(Schema.String),
});

const MembershipRow = Schema.Struct({
  venueId: VenueId,
  name: VenueName,
  createdAt: Timestamp,
  roleId: RoleId,
  roleName: RoleName,
  /** The Role's Permissions as JSON. Null for the Owner, who has no row. */
  permissions: Schema.NullOr(Schema.String),
});

/** The Membership of the Owner, who holds every Permission. */
export const ownerMembership = (venue: Venue) =>
  new Membership({
    venue,
    role: { id: ownerRoleId, name: ownerRoleName },
    permissions,
  });

const toMembership = (row: typeof MembershipRow.Type) => {
  const venue = new Venue({
    id: row.venueId,
    name: row.name,
    createdAt: row.createdAt,
  });

  return row.roleId === ownerRoleId
    ? ownerMembership(venue)
    : new Membership({
        venue,
        role: { id: row.roleId, name: row.roleName },
        permissions: permissionsFromJson(row.permissions ?? "[]"),
      });
};

export const layer = Layer.effect(
  Memberships,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    // The Owner is built in, so it has no row in `roles`. A deleted Venue
    // keeps its rows until the `cleanup` Handler erases them, and every read
    // skips it.
    const select = sql`
      SELECT m.venue_id, v.name, v.created_at, m.role_id,
             CASE WHEN m.role_id = ${ownerRoleId} THEN ${ownerRoleName}
                  ELSE r.name END AS role_name,
             r.permissions
      FROM memberships m
      JOIN venues v ON v.id = m.venue_id AND v.deleted_at IS NULL
      LEFT JOIN roles r ON r.venue_id = m.venue_id AND r.id = m.role_id
      WHERE m.removed_at IS NULL`;

    const list = SqlSchema.findAll({
      Request: Schema.String,
      Result: MembershipRow,
      execute: (userId) =>
        sql`${select} AND m.user_id = ${userId} ORDER BY v.created_at, v.id`,
    });

    const find = SqlSchema.findOneOption({
      Request: Schema.Struct({ userId: Schema.String, venueId: Schema.String }),
      Result: MembershipRow,
      execute: (request) =>
        sql`${select} AND m.user_id = ${request.userId} AND m.venue_id = ${request.venueId}`,
    });

    const owned = SqlSchema.findAll({
      Request: Schema.String,
      Result: Schema.Struct({ id: Schema.String }),
      execute: (userId) =>
        sql`SELECT id FROM venues
            WHERE owner_id = ${userId} AND deleted_at IS NULL LIMIT 1`,
    });

    const role = SqlSchema.findOneOption({
      Request: Schema.Struct({ venueId: Schema.String, roleId: Schema.String }),
      Result: Schema.Struct({ permissions: Schema.String }),
      execute: (request) =>
        sql`SELECT permissions FROM roles
            WHERE venue_id = ${request.venueId} AND id = ${request.roleId}`,
    });

    const venue = SqlSchema.findOneOption({
      Request: Schema.String,
      Result: Schema.Struct({ demo: Schema.Number }),
      execute: (venueId) => sql`SELECT demo FROM venues WHERE id = ${venueId}`,
    });

    const holders = SqlSchema.findOne({
      Request: Schema.Struct({
        venueId: Schema.String,
        roleId: Schema.String,
        now: Schema.String,
      }),
      Result: Schema.Struct({ members: Schema.Number, invites: Schema.Number }),
      execute: (request) => sql`
        SELECT
          (SELECT COUNT(*) FROM memberships
           WHERE venue_id = ${request.venueId} AND role_id = ${request.roleId}
             AND removed_at IS NULL)
            AS members,
          (SELECT COUNT(*) FROM invites
           WHERE venue_id = ${request.venueId} AND role_id = ${request.roleId}
             AND revoked_at IS NULL AND accepted_at IS NULL
             AND expires_at > ${request.now})
            AS invites`,
    });

    // One JSON parameter, so any number of ids fits D1's limit on bound
    // parameters. A deleted account has no email or name to show.
    const people = SqlSchema.findAll({
      Request: Schema.String,
      Result: PersonRow,
      execute: (ids) => sql`
        SELECT id, email, name FROM users
        WHERE id IN (SELECT value FROM json_each(${ids}))
          AND deleted_at IS NULL`,
    });

    return Memberships.of({
      people: (userIds) =>
        people(JSON.stringify(userIds)).pipe(
          Effect.map(
            (rows) =>
              new Map(
                rows.map((row): [UserId, Person] => [
                  row.id,
                  { email: row.email, name: row.name },
                ])
              )
          ),
          Effect.orDie
        ),
      roleHolders: (input) =>
        DateTime.now.pipe(
          Effect.flatMap((now) =>
            holders({ ...input, now: DateTime.formatIso(now) })
          ),
          Effect.orDie
        ),
      rolePermissions: (input) =>
        role(input).pipe(
          Effect.map(
            Option.map(
              (row): ReadonlySet<Permission> =>
                new Set(permissionsFromJson(row.permissions))
            )
          ),
          Effect.orDie
        ),
      venueFacts: (venueId) =>
        venue(venueId).pipe(
          Effect.map((row): VenueFacts => ({
            demo: Option.exists(row, (found) => found.demo === 1),
          })),
          Effect.orDie
        ),
      ownsAVenue: (userId) =>
        owned(userId).pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.orDie
        ),
      list: (userId) =>
        list(userId).pipe(
          Effect.map((rows) => rows.map(toMembership)),
          Effect.orDie
        ),
      find: (input) =>
        find(input).pipe(Effect.map(Option.map(toMembership)), Effect.orDie),
    });
  })
);
