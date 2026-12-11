import type { Actor, UserId } from "@qulo/domain";
import { ownerRoleId, Permission } from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const MemberRow = Schema.Struct({
  roleId: Schema.String,
  /** The Role's Permissions as JSON, or null for the Owner or a missing Role. */
  permissions: Schema.NullOr(Schema.String),
});

const decodeNames = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String))
);

const isPermission = Schema.is(Permission);

/**
 * The Permissions in a Role's JSON column. A name the code no longer knows is
 * left out, so it grants nothing.
 */
export const permissionsFromJson = (json: string): readonly Permission[] => {
  const names: readonly string[] = Option.getOrElse(
    decodeNames(json),
    () => []
  );

  return names.filter((name): name is Permission => isPermission(name));
};

/**
 * Who a User is in this Venue, from the VenueObject's own `members` and
 * `roles` tables, because its SQLite is the source of truth (ADR 0002). The
 * Owner holds every Permission. A Member holds their Role's Permissions, and
 * none if the Role is gone. A User who isn't a Member holds none, so `can()`
 * refuses them every Venue action.
 *
 * Every Command resolves its actor here before it calls `can()`.
 */
export const actorOf = Effect.fn("VenueObject.actorOf")(function* (
  userId: UserId
) {
  const sql = yield* SqlClient.SqlClient;

  const member = yield* SqlSchema.findOneOption({
    Request: Schema.String,
    Result: MemberRow,
    execute: (id) => sql`
      SELECT m.role_id, r.permissions
      FROM members m LEFT JOIN roles r ON r.id = m.role_id
      WHERE m.user_id = ${id}`,
  })(userId);

  return Option.match(member, {
    onNone: (): Actor => ({ role: "user" }),
    onSome: (row): Actor =>
      row.roleId === ownerRoleId
        ? { role: "owner" }
        : {
            role: "member",
            permissions: new Set(permissionsFromJson(row.permissions ?? "[]")),
          },
  });
});
