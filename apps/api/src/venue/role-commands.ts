import {
  can,
  CorrelationId,
  EventId,
  orderedPermissions,
  ownerRoleId,
  ownerRoleName,
  permissions as everyPermission,
  Permission,
  Role,
  RoleDeleted,
  RoleId,
  RoleName,
  roleNameTaken,
  RoleSaved,
  RoleSummary,
  seeRoles,
  UserId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf, permissionsFromJson } from "./actors.ts";
import {
  appendEvents,
  catchUpD1,
  CommandRefused,
  firstCheck,
  iso,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueAlarm,
  VenueGone,
} from "./commands.ts";

/**
 * The Role can't be saved or deleted. `role-not-found`: the Venue has no Role
 * with this id. `name-taken`: another Role, or the Owner, has the name.
 */
export class RoleRejected extends Schema.TaggedError<RoleRejected>()(
  "RoleRejected",
  { problem: Schema.Literals(["role-not-found", "name-taken"]) }
) {}

/**
 * `can()` refused to delete a Role that Members or pending Invites still
 * hold. Says how many, so the page can ask to move them first.
 */
export class RoleInUse extends Schema.TaggedError<RoleInUse>()("RoleInUse", {
  members: Schema.Int,
  invites: Schema.Int,
}) {}

/** The Venue's Roles, for an actor who can make them. */
export class ListRoles extends Schema.Class<ListRoles>("ListRoles")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/**
 * Save Role: make a Role, or edit one when `roleId` is set. The actor sends
 * the whole Role: its name and every Permission it holds.
 */
export class SaveRole extends Schema.Class<SaveRole>("SaveRole")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  roleId: Schema.OptionFromNullOr(RoleId),
  name: RoleName,
  permissions: Schema.Array(Permission),
}) {}

/** Delete Role: only a Role that no Member or pending Invite holds. */
export class DeleteRole extends Schema.Class<DeleteRole>("DeleteRole")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  roleId: RoleId,
}) {}

const RoleRow = Schema.Struct({
  id: RoleId,
  name: RoleName,
  permissions: Schema.String,
});

type RoleRow = typeof RoleRow.Type;

const toRole = (row: RoleRow) =>
  new Role({
    id: row.id,
    name: row.name,
    permissions: permissionsFromJson(row.permissions),
  });

/** Every Role this Venue made, oldest first. The Owner has no row. */
export const loadRoles = Effect.fn("VenueObject.loadRoles")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: RoleRow,
    execute: () =>
      sql`SELECT id, name, permissions FROM roles ORDER BY created_at, name`,
  })(undefined);

  return rows.map(toRole);
});

/** The id of the Role the User holds in this Venue, if they are a Member. */
export const roleIdOf = Effect.fn("VenueObject.roleIdOf")(function* (
  userId: UserId
) {
  const sql = yield* SqlClient.SqlClient;

  const member = yield* SqlSchema.findOneOption({
    Request: Schema.String,
    Result: Schema.Struct({ roleId: RoleId }),
    execute: (id) => sql`SELECT role_id FROM members WHERE user_id = ${id}`,
  })(userId);

  return Option.map(member, (row) => row.roleId);
});

const HolderCount = Schema.Struct({
  roleId: Schema.String,
  count: Schema.Number,
});

/**
 * How many Members, and how many Invites pending at `now`, hold each Role,
 * by Role id. An expired, revoked or accepted Invite holds nothing.
 */
const holderCounts = Effect.fn("VenueObject.holderCounts")(function* (
  now: DateTime.Utc
) {
  const sql = yield* SqlClient.SqlClient;

  const members = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: HolderCount,
    execute: () => sql`
      SELECT role_id, COUNT(*) AS count FROM members GROUP BY role_id`,
  })(undefined);

  const invites = yield* SqlSchema.findAll({
    Request: Schema.String,
    Result: HolderCount,
    execute: (at) => sql`
      SELECT role_id, COUNT(*) AS count FROM invites
      WHERE revoked_at IS NULL AND accepted_at IS NULL AND expires_at > ${at}
      GROUP BY role_id`,
  })(iso(now));

  const byRole = (rows: readonly (typeof HolderCount.Type)[]) =>
    new Map(rows.map((row) => [row.roleId, row.count]));

  const memberCounts = byRole(members);
  const inviteCounts = byRole(invites);

  return (roleId: RoleId) => ({
    members: memberCounts.get(roleId) ?? 0,
    invites: inviteCounts.get(roleId) ?? 0,
  });
});

/**
 * Every Role, the Owner first, with how many Members and pending Invites hold
 * each. Seeing the Roles goes with making them, so it needs the same
 * Permission.
 */
export const listRoles = Effect.fn("VenueObject.listRoles")(function* (
  request: ListRoles
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, seeRoles, yield* loadVenueFacts()));

  const holders = yield* holderCounts(yield* DateTime.now);
  const roles = yield* loadRoles();

  return [
    new RoleSummary({
      id: ownerRoleId,
      name: ownerRoleName,
      permissions: everyPermission,
      ...holders(ownerRoleId),
    }),
    ...roles.map(
      (role) =>
        new RoleSummary({
          id: role.id,
          name: role.name,
          permissions: role.permissions,
          ...holders(role.id),
        })
    ),
  ];
}, Effect.scoped);

/**
 * Save Role. Checks `can()` with the Role as it would be saved, then writes
 * the Role and `RoleSaved.v1` in one transaction, then the D1 rows. An edit
 * that changes nothing writes nothing. Every holder gets the new Permissions
 * on their next request, since each Command reads the actor's Role here.
 */
export const saveRole = Effect.fn("VenueObject.saveRole")(function* (
  command: SaveRole
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;

  yield* WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    role_id: Option.getOrElse(command.roleId, () => "new"),
    command: "SaveRole",
  });

  const actor = yield* actorOf(command.actorId);
  const ownRoleId = yield* roleIdOf(command.actorId);
  const permissions = orderedPermissions(command.permissions);

  yield* refuseUnless(
    can(
      actor,
      {
        _tag: "SaveRole",
        role: { permissions: new Set(permissions) },
        isOwnerRole: Option.contains(command.roleId, ownerRoleId),
        isOwnRole:
          Option.isSome(command.roleId) &&
          Option.contains(ownRoleId, command.roleId.value),
      },
      yield* loadVenueFacts()
    )
  );

  const now = yield* DateTime.now;
  const eventId = EventId.make(yield* random.uuidV7());
  const newId = RoleId.make(yield* random.uuidV7());

  const saved = yield* sql.withTransaction(
    Effect.gen(function* () {
      const roles = yield* loadRoles();

      const previous = Option.match(command.roleId, {
        onNone: () => Option.some(Option.none<Role>()),
        onSome: (roleId) =>
          Option.map(
            Option.fromNullishOr(roles.find((role) => role.id === roleId)),
            Option.some
          ),
      });

      if (Option.isNone(previous)) {
        return yield* new RoleRejected({ problem: "role-not-found" });
      }

      const roleId = Option.getOrElse(command.roleId, () => newId);
      const others = roles.filter((role) => role.id !== roleId);

      if (roleNameTaken(command.name, others)) {
        return yield* new RoleRejected({ problem: "name-taken" });
      }

      const role = new Role({ id: roleId, name: command.name, permissions });

      const unchanged = Option.exists(
        previous.value,
        (before) =>
          before.name === role.name &&
          before.permissions.join(",") === role.permissions.join(",")
      );

      if (unchanged) {
        return Option.none<Role>();
      }

      yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));

      yield* Option.match(previous.value, {
        onNone: () =>
          sql`INSERT INTO roles ${sql.insert({
            id: role.id,
            name: role.name,
            permissions: JSON.stringify(role.permissions),
            createdAt: iso(now),
          })}`,
        onSome: () =>
          sql`UPDATE roles
              SET name = ${role.name},
                  permissions = ${JSON.stringify(role.permissions)}
              WHERE id = ${role.id}`,
      });

      yield* appendEvents([
        RoleSaved.make({
          id: eventId,
          venueId: command.venueId,
          actorId: command.actorId,
          correlationId: command.correlationId,
          occurredAt: now,
          payload: {
            roleId: role.id,
            name: role.name,
            permissions: role.permissions,
            previous: Option.map(previous.value, (before) => ({
              name: before.name,
              permissions: before.permissions,
            })),
          },
        }),
      ]);

      return Option.some(role);
    })
  );

  if (Option.isNone(saved)) {
    yield* Effect.logInfo("Role unchanged");

    return new Role({
      id: Option.getOrElse(command.roleId, () => newId),
      name: command.name,
      permissions,
    });
  }

  yield* WideEvent.annotate({
    event_id: eventId,
    role_id: saved.value.id,
  });
  yield* catchUpD1();
  yield* Effect.logInfo("Role saved");

  return saved.value;
}, Effect.scoped);

/**
 * Delete Role. Counts the Members and pending Invites that hold it for
 * `can()`, then deletes the Role and writes `RoleDeleted.v1` in one
 * transaction, then the D1 rows.
 */
export const deleteRole = Effect.fn("VenueObject.deleteRole")(function* (
  command: DeleteRole
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;

  yield* WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    role_id: command.roleId,
    command: "DeleteRole",
  });

  const actor = yield* actorOf(command.actorId);
  const facts = yield* loadVenueFacts();
  const now = yield* DateTime.now;
  const eventId = EventId.make(yield* random.uuidV7());

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const held = (yield* holderCounts(now))(command.roleId);

      const decision = can(
        actor,
        {
          _tag: "DeleteRole",
          isOwnerRole: command.roleId === ownerRoleId,
          holders: held.members + held.invites,
        },
        facts
      );

      if (!decision.allowed && decision.reason === "role-in-use") {
        return yield* new RoleInUse(held);
      }

      yield* refuseUnless(decision);

      const roles = yield* loadRoles();
      const role = roles.find((candidate) => candidate.id === command.roleId);

      if (role === undefined) {
        return yield* new RoleRejected({ problem: "role-not-found" });
      }

      yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));
      yield* sql`DELETE FROM roles WHERE id = ${role.id}`;
      yield* appendEvents([
        RoleDeleted.make({
          id: eventId,
          venueId: command.venueId,
          actorId: command.actorId,
          correlationId: command.correlationId,
          occurredAt: now,
          payload: { roleId: role.id, name: role.name },
        }),
      ]);

      return role.id;
    })
  );

  yield* WideEvent.annotate({ event_id: eventId });
  yield* catchUpD1();
  yield* Effect.logInfo("Role deleted");

  return command.roleId;
}, Effect.scoped);

/** Any refusal a Role call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | RoleRejected | RoleInUse;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof RoleRejected ||
  failure instanceof RoleInUse;

/**
 * What a Role call answers across the VenueObject's RPC boundary: its value,
 * or why it was refused. `to` runs inside the VenueObject, where any other
 * failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    RoleRejected,
    RoleInUse,
  ]);

  const encode = Schema.encodeEffect(schema);
  const decode = Schema.decodeEffect(schema);

  return {
    to: <E, R>(effect: Effect.Effect<A, Refusal | E, R>) =>
      requireVenue().pipe(
        Effect.andThen(effect),
        Effect.map((done) => ({ _tag: "Done" as const, value: done })),
        Effect.catchIf(
          (failure): failure is Refusal => isRefusal(failure),
          Effect.succeed
        ),
        Effect.flatMap(encode),
        Effect.orDie
      ),
    from: (encoded: typeof schema.Encoded) =>
      decode(encoded).pipe(
        Effect.orDie,
        Effect.flatMap((decoded) =>
          decoded._tag === "Done"
            ? Effect.succeed(decoded.value)
            : Effect.fail(decoded)
        )
      ),
  };
};

export const RolesOutcome = outcomeOf(Schema.Array(RoleSummary));

export const SavedRoleOutcome = outcomeOf(Role);

export const DeletedRoleOutcome = outcomeOf(RoleId);
