import type { Permission, TargetMember } from "@qulo/domain";
import {
  can,
  CorrelationId,
  EventId,
  MemberRemoved,
  MemberRoleChanged,
  OwnerHandedOver,
  ownerRoleId,
  ownerRoleName,
  Role,
  RoleId,
  RoleName,
  seeMembers,
  Timestamp,
  UserId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import {
  appendEvents,
  catchUpD1,
  CommandRefused,
  firstCheck,
  loadSettings,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueAlarm,
  VenueGone,
} from "./commands.ts";
import { deletedRoleName } from "./invite-commands.ts";
import { loadRoles, roleIdOf } from "./role-commands.ts";

/**
 * The Command names a Member or a Role the Venue doesn't have.
 * `member-not-found`: the User isn't a Member. `role-not-found`: the Venue has
 * no Role with this id. The Owner Role has no row: it is handed over, never
 * given.
 */
export class MemberRejected extends Schema.TaggedError<MemberRejected>()(
  "MemberRejected",
  { problem: Schema.Literals(["member-not-found", "role-not-found"]) }
) {}

/** The Venue's Members, for an actor who can manage them. */
export class ListMembers extends Schema.Class<ListMembers>("ListMembers")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/** Change Member Role: give a Member another of the Venue's Roles. */
export class ChangeMemberRole extends Schema.Class<ChangeMemberRole>(
  "ChangeMemberRole"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  userId: UserId,
  roleId: RoleId,
}) {}

/** Remove Member: the Member loses access from their next request. */
export class RemoveMember extends Schema.Class<RemoveMember>("RemoveMember")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  userId: UserId,
}) {}

/** Leave Venue: the actor stops being a Member, on their own. */
export class LeaveVenue extends Schema.Class<LeaveVenue>("LeaveVenue")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
}) {}

/**
 * Hand Over Owner: the Owner gives the Owner Role to another Member and
 * keeps `keepRoleId`, one of the Venue's Roles.
 */
export class HandOverOwner extends Schema.Class<HandOverOwner>("HandOverOwner")(
  {
    venueId: VenueId,
    actorId: UserId,
    correlationId: CorrelationId,
    to: UserId,
    keepRoleId: RoleId,
    /** Read by the Worker from D1 before it forwards the Command. */
    toOwnsAVenue: Schema.Boolean,
  }
) {}

/** A Member as the VenueObject holds them. The Worker adds who they are from D1. */
export const VenueMember = Schema.Struct({
  userId: UserId,
  role: Schema.Struct({ id: RoleId, name: RoleName }),
  joinedAt: Timestamp,
});

/**
 * Every Member, the Owner first, then by when they joined. Also the Venue's
 * Roles, to offer, and its time zone, to show when each Member joined.
 */
export const MembersOfVenue = Schema.Struct({
  members: Schema.Array(VenueMember),
  roles: Schema.Array(Role),
  timeZone: Schema.TimeZoneNamedFromString,
});

const MemberRow = Schema.Struct({
  userId: UserId,
  roleId: RoleId,
  /** Null for the Owner, who has no row in `roles`, or if the Role is gone. */
  roleName: Schema.NullOr(RoleName),
  joinedAt: Timestamp,
});

/** Who a Member is to the actor, for `can()`. */
const targetOf = (
  actorId: UserId,
  userId: UserId,
  roleId: Option.Option<RoleId>
): TargetMember => ({
  isSelf: actorId === userId,
  isOwner: Option.contains(roleId, ownerRoleId),
});

const memberNotFound = new MemberRejected({ problem: "member-not-found" });

const roleNotFound = new MemberRejected({ problem: "role-not-found" });

/** The Venue's Role with this id. Never the Owner Role, which has no row. */
const findRole = (roles: readonly Role[], roleId: RoleId) =>
  Option.fromNullishOr(roles.find((role) => role.id === roleId));

const permissionsOf = (role: Option.Option<Role>): ReadonlySet<Permission> =>
  new Set(
    Option.match(role, { onNone: () => [], onSome: (r) => r.permissions })
  );

/**
 * Every Member, with the Roles to offer. Seeing the Members goes with
 * managing them, so it needs the same Permission.
 */
export const listMembers = Effect.fn("VenueObject.listMembers")(function* (
  request: ListMembers
) {
  const sql = yield* SqlClient.SqlClient;

  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, seeMembers, yield* loadVenueFacts()));

  const rows = yield* SqlSchema.findAll({
    Request: Schema.String,
    Result: MemberRow,
    execute: (owner) => sql`
      SELECT m.user_id, m.role_id, r.name AS role_name, m.joined_at
      FROM members m LEFT JOIN roles r ON r.id = m.role_id
      ORDER BY m.role_id = ${owner} DESC, m.joined_at, m.user_id`,
  })(ownerRoleId);

  const { timeZone } = yield* loadSettings();

  return MembersOfVenue.make({
    timeZone,
    roles: yield* loadRoles(),
    members: rows.map((row) => ({
      userId: row.userId,
      role: {
        id: row.roleId,
        name:
          row.roleId === ownerRoleId
            ? ownerRoleName
            : (row.roleName ?? deletedRoleName),
      },
      joinedAt: row.joinedAt,
    })),
  });
}, Effect.scoped);

/** The fields every Command here annotates its logs with. */
const annotate = (
  command: {
    readonly venueId: VenueId;
    readonly actorId: UserId;
    readonly correlationId: CorrelationId;
  },
  name: string,
  extra: Record<string, string> = {}
) =>
  WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: name,
    ...extra,
  });

/**
 * Change Member Role. Checks `can()` with the Member and the new Role, then
 * writes the Member's Role and `MemberRoleChanged.v1` in one transaction,
 * then the D1 rows. Giving the Role they hold already writes nothing.
 */
export const changeMemberRole = Effect.fn("VenueObject.changeMemberRole")(
  function* (command: ChangeMemberRole) {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const alarm = yield* VenueAlarm;

    yield* annotate(command, "ChangeMemberRole", {
      member_id: command.userId,
      role_id: command.roleId,
    });

    const actor = yield* actorOf(command.actorId);
    const facts = yield* loadVenueFacts();
    const now = yield* DateTime.now;
    const eventId = EventId.make(yield* random.uuidV7());

    const changed = yield* sql.withTransaction(
      Effect.gen(function* () {
        const held = yield* roleIdOf(command.userId);
        const role = findRole(yield* loadRoles(), command.roleId);

        // A Member or Role that doesn't exist reveals nothing until `can()`
        // agrees: an unknown Role grants nothing.
        yield* refuseUnless(
          can(
            actor,
            {
              _tag: "ChangeMemberRole",
              member: targetOf(command.actorId, command.userId, held),
              role: { permissions: permissionsOf(role) },
            },
            facts
          )
        );

        if (Option.isNone(held)) {
          return yield* memberNotFound;
        }

        if (Option.isNone(role)) {
          return yield* roleNotFound;
        }

        if (held.value === role.value.id) {
          return false;
        }

        yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));
        yield* sql`UPDATE members SET role_id = ${role.value.id}
                   WHERE user_id = ${command.userId}`;
        yield* appendEvents([
          MemberRoleChanged.make({
            id: eventId,
            venueId: command.venueId,
            actorId: command.actorId,
            correlationId: command.correlationId,
            occurredAt: now,
            payload: {
              userId: command.userId,
              roleId: role.value.id,
              previousRoleId: held.value,
            },
          }),
        ]);

        return true;
      })
    );

    if (!changed) {
      yield* Effect.logInfo("Member Role unchanged");

      return command.userId;
    }

    yield* WideEvent.annotate({ event_id: eventId });
    yield* catchUpD1();
    yield* Effect.logInfo("Member Role changed");

    return command.userId;
  },
  Effect.scoped
);

/**
 * Deletes the Member and writes `MemberRemoved.v1` in one transaction, then
 * the D1 rows. `decide` is the `can()` check for this Member. The actor is
 * the Member themselves when they leave.
 */
const remove = Effect.fn("VenueObject.deleteMember")(function* (
  command: {
    readonly venueId: VenueId;
    readonly actorId: UserId;
    readonly correlationId: CorrelationId;
  },
  userId: UserId,
  decide: (held: Option.Option<RoleId>) => Effect.Effect<void, CommandRefused>
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;
  const now = yield* DateTime.now;
  const eventId = EventId.make(yield* random.uuidV7());

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const held = yield* roleIdOf(userId);

      yield* decide(held);

      if (Option.isNone(held)) {
        return yield* memberNotFound;
      }

      yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));
      yield* sql`DELETE FROM members WHERE user_id = ${userId}`;
      yield* appendEvents([
        MemberRemoved.make({
          id: eventId,
          venueId: command.venueId,
          actorId: command.actorId,
          correlationId: command.correlationId,
          occurredAt: now,
          payload: { userId, roleId: held.value },
        }),
      ]);

      return held.value;
    })
  );

  yield* WideEvent.annotate({ event_id: eventId });
  yield* catchUpD1();

  return userId;
});

/** Remove Member. Checks `can()` with the Member, then removes them. */
export const removeMember = Effect.fn("VenueObject.removeMember")(function* (
  command: RemoveMember
) {
  yield* annotate(command, "RemoveMember", { member_id: command.userId });

  const actor = yield* actorOf(command.actorId);
  const facts = yield* loadVenueFacts();

  const removed = yield* remove(command, command.userId, (held) =>
    refuseUnless(
      can(
        actor,
        {
          _tag: "RemoveMember",
          member: targetOf(command.actorId, command.userId, held),
        },
        facts
      )
    )
  );

  yield* Effect.logInfo("Member removed");

  return removed;
}, Effect.scoped);

/** Leave Venue. Any Member but the Owner may leave, with no Permission. */
export const leaveVenue = Effect.fn("VenueObject.leaveVenue")(function* (
  command: LeaveVenue
) {
  yield* annotate(command, "LeaveVenue");

  const actor = yield* actorOf(command.actorId);
  const facts = yield* loadVenueFacts();

  const left = yield* remove(command, command.actorId, () =>
    refuseUnless(can(actor, { _tag: "LeaveVenue" }, facts))
  );

  yield* Effect.logInfo("Member left");

  return left;
}, Effect.scoped);

/**
 * Hand Over Owner. Checks `can()` with the new Owner, then, in one
 * transaction, makes them the Owner, gives the Owner before the Role they
 * picked, and writes `OwnerHandedOver.v1`. Then the D1 rows.
 */
export const handOverOwner = Effect.fn("VenueObject.handOverOwner")(function* (
  command: HandOverOwner
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;

  yield* annotate(command, "HandOverOwner", {
    member_id: command.to,
    role_id: command.keepRoleId,
  });

  const actor = yield* actorOf(command.actorId);
  const facts = yield* loadVenueFacts();
  const now = yield* DateTime.now;
  const eventId = EventId.make(yield* random.uuidV7());

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const held = yield* roleIdOf(command.to);

      yield* refuseUnless(
        can(
          actor,
          {
            _tag: "HandOverOwner",
            to: targetOf(command.actorId, command.to, held),
            toOwnsAVenue: command.toOwnsAVenue,
          },
          facts
        )
      );

      if (Option.isNone(held)) {
        return yield* memberNotFound;
      }

      const kept = findRole(yield* loadRoles(), command.keepRoleId);

      if (Option.isNone(kept)) {
        return yield* roleNotFound;
      }

      yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));
      yield* sql`UPDATE members SET role_id = ${ownerRoleId}
                 WHERE user_id = ${command.to}`;
      yield* sql`UPDATE members SET role_id = ${kept.value.id}
                 WHERE user_id = ${command.actorId}`;
      yield* sql`UPDATE venue SET owner_id = ${command.to}`;
      yield* appendEvents([
        OwnerHandedOver.make({
          id: eventId,
          venueId: command.venueId,
          actorId: command.actorId,
          correlationId: command.correlationId,
          occurredAt: now,
          payload: {
            from: command.actorId,
            fromRoleId: kept.value.id,
            to: command.to,
            toPreviousRoleId: held.value,
          },
        }),
      ]);

      return kept.value.id;
    })
  );

  yield* WideEvent.annotate({ event_id: eventId });
  yield* catchUpD1();
  yield* Effect.logInfo("Owner handed over");

  return command.to;
}, Effect.scoped);

/** Any refusal a Member call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | MemberRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof MemberRejected;

/**
 * What a Member call answers across the VenueObject's RPC boundary: its
 * value, or why it was refused. `to` runs inside the VenueObject, where any
 * other failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    MemberRejected,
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

export const MembersOutcome = outcomeOf(MembersOfVenue);

/** Change, remove, leave and hand over each answer the Member's id. */
export const MemberOutcome = outcomeOf(UserId);
