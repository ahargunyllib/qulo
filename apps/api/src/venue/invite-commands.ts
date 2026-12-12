import { PendingInvites } from "@qulo/api";
import type { Actor, InviteProblem, Permission, Role } from "@qulo/domain";
import {
  can,
  CorrelationId,
  Email,
  EventId,
  Invite,
  InviteId,
  InvitePreview,
  inviteLifetime,
  InviteRevoked,
  MemberInvited,
  MemberJoined,
  Membership,
  RoleId,
  RoleName,
  SealedInviteToken,
  Timestamp,
  UserId,
  Venue,
  VenueId,
  VenueName,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";

import { actorOf } from "./actors.ts";
import {
  appendEvents,
  catchUpD1,
  CommandRefused,
  firstCheck,
  iso,
  loadSettings,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueAlarm,
  VenueGone,
} from "./commands.ts";
import { loadRoles } from "./role-commands.ts";

/**
 * The Invite can't do what was asked. `expired`, `revoked`, `accepted` and
 * `unknown` describe the Invite itself. `already-invited` and
 * `already-a-member` stop a new Invite for that email. `role-not-found`: the
 * Venue has no such Role. The Owner Role has no row, so it is never offered.
 */
export class InviteRejected extends Schema.TaggedError<InviteRejected>()(
  "InviteRejected",
  {
    problem: Schema.Literals([
      "expired",
      "revoked",
      "accepted",
      "unknown",
      "already-invited",
      "already-a-member",
      "role-not-found",
    ]),
  }
) {}

/** Invite Member: offer an email a Role in the Venue, through a link. */
export class InviteMember extends Schema.Class<InviteMember>("InviteMember")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  email: Email,
  roleId: RoleId,
  /** The SHA-256 of the link's token. The Worker keeps the token to send it. */
  tokenHash: Schema.String,
  /**
   * The token sealed with the Worker's `INVITE_TOKEN_KEY`, for the `email`
   * Handler. Empty when no key is set up, and then no email goes out.
   */
  sealedToken: Schema.OptionFromNullOr(SealedInviteToken),
  /** The User with this email, read by the Worker from D1, if there is one. */
  invitedUserId: Schema.OptionFromNullOr(UserId),
}) {}

/** The pending Invites, for an actor who can invite and revoke. */
export class ListInvites extends Schema.Class<ListInvites>("ListInvites")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/** Revoke Invite: a pending Invite stops working. */
export class RevokeInvite extends Schema.Class<RevokeInvite>("RevokeInvite")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  inviteId: InviteId,
}) {}

/** The signed-in User and the Invite link they opened. */
const invitee = {
  venueId: VenueId,
  actorId: UserId,
  /** The signed-in User's email, read by the Worker from D1. */
  email: Email,
  tokenHash: Schema.String,
};

/** What the person who opened an Invite link sees before they join. */
export class PreviewInvite extends Schema.Class<PreviewInvite>("PreviewInvite")(
  invitee
) {}

/** Accept Invite: the signed-in User joins with the Invite's Role. */
export class AcceptInvite extends Schema.Class<AcceptInvite>("AcceptInvite")({
  ...invitee,
  correlationId: CorrelationId,
}) {}

const InviteRow = Schema.Struct({
  id: InviteId,
  email: Email,
  roleId: RoleId,
  /** Null only if the Role was deleted. */
  roleName: Schema.NullOr(RoleName),
  invitedBy: UserId,
  createdAt: Timestamp,
  expiresAt: Timestamp,
  revokedAt: Schema.NullOr(Schema.String),
  acceptedAt: Schema.NullOr(Schema.String),
});

type InviteRow = typeof InviteRow.Type;

/** Shown for an Invite or Member whose Role is gone. Deleting a held Role is refused. */
export const deletedRoleName = RoleName.make("Deleted Role");

/** Why an Invite no longer works at `now`, if it doesn't. */
const problemOf = (
  row: InviteRow,
  now: DateTime.Utc
): Option.Option<InviteProblem> => {
  if (row.acceptedAt !== null) {
    return Option.some("accepted");
  }

  if (row.revokedAt !== null) {
    return Option.some("revoked");
  }

  return DateTime.isLessThanOrEqualTo(row.expiresAt, now)
    ? Option.some("expired")
    : Option.none();
};

const toInvite = (row: InviteRow) =>
  new Invite({
    id: row.id,
    email: row.email,
    role: { id: row.roleId, name: row.roleName ?? deletedRoleName },
    invitedBy: row.invitedBy,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  });

const selectInvites = (sql: SqlClient.SqlClient) => sql`
  SELECT i.id, i.email, i.role_id, r.name AS role_name, i.invited_by,
         i.created_at, i.expires_at, i.revoked_at, i.accepted_at
  FROM invites i LEFT JOIN roles r ON r.id = i.role_id`;

/** The Invite whose link has this token hash, pending or not. */
const findByToken = Effect.fn("VenueObject.findInviteByToken")(function* (
  tokenHash: string
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* SqlSchema.findOneOption({
    Request: Schema.String,
    Result: InviteRow,
    execute: (hash) => sql`${selectInvites(sql)} WHERE i.token_hash = ${hash}`,
  })(tokenHash);
});

/** The Invite with this id, pending or not. */
const findById = Effect.fn("VenueObject.findInviteById")(function* (
  inviteId: InviteId
) {
  const sql = yield* SqlClient.SqlClient;

  return yield* SqlSchema.findOneOption({
    Request: Schema.String,
    Result: InviteRow,
    execute: (id) => sql`${selectInvites(sql)} WHERE i.id = ${id}`,
  })(inviteId);
});

/** The Invite with this token hash if it is still pending at `now`. */
const pendingByToken = Effect.fn("VenueObject.pendingInviteByToken")(function* (
  tokenHash: string,
  now: DateTime.Utc
) {
  const found = yield* findByToken(tokenHash);

  if (Option.isNone(found)) {
    return yield* new InviteRejected({ problem: "unknown" });
  }

  const problem = problemOf(found.value, now);

  if (Option.isSome(problem)) {
    return yield* new InviteRejected({ problem: problem.value });
  }

  return found.value;
});

const permissionsOf = (role: Role) => new Set<Permission>(role.permissions);

/** The Venue this object holds. */
const loadVenue = Effect.fn("VenueObject.loadVenue")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const venue = yield* SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({
      id: VenueId,
      name: VenueName,
      createdAt: Timestamp,
    }),
    execute: () => sql`SELECT id, name, created_at FROM venue`,
  })(undefined);

  return new Venue(venue);
});

/** The `can()` decision for this actor accepting an Invite sent to `invited`. */
const acceptDecision = (actor: Actor, invited: Email, email: Email) =>
  can(
    actor,
    { _tag: "AcceptInvite", emailMatches: invited === email },
    {
      // Accepting sends nothing, so a Demo venue changes nothing here.
      demo: false,
    }
  );

/**
 * Invite Member. Checks `can()` with the Role's Permissions, then writes the
 * Invite and `MemberInvited.v2` in one transaction, then the D1 rows. The
 * `email` Handler sends the link from the Event.
 */
export const inviteMember = Effect.fn("VenueObject.inviteMember")(function* (
  command: InviteMember
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;

  yield* Effect.annotateLogsScoped({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "InviteMember",
  });

  const actor = yield* actorOf(command.actorId);
  const facts = yield* loadVenueFacts();
  const roles = yield* loadRoles();

  const role = Option.fromNullishOr(
    roles.find((candidate) => candidate.id === command.roleId)
  );

  // A Role that doesn't exist grants nothing, so the Permission and Demo
  // venue checks still answer first, and reveal no Role ids.
  yield* refuseUnless(
    can(
      actor,
      {
        _tag: "InviteMember",
        role: {
          permissions: Option.match(role, {
            onNone: () => new Set<Permission>(),
            onSome: permissionsOf,
          }),
        },
      },
      facts
    )
  );

  if (Option.isNone(role)) {
    return yield* new InviteRejected({ problem: "role-not-found" });
  }

  const now = yield* DateTime.now;
  const inviteId = InviteId.make(yield* random.uuidV7());
  const expiresAt = DateTime.addDuration(now, inviteLifetime);

  const venue = yield* SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ name: VenueName }),
    execute: () => sql`SELECT name FROM venue`,
  })(undefined);

  const event = MemberInvited.make({
    id: EventId.make(yield* random.uuidV7()),
    venueId: command.venueId,
    actorId: command.actorId,
    correlationId: command.correlationId,
    occurredAt: now,
    payload: {
      inviteId,
      email: command.email,
      roleId: role.value.id,
      tokenHash: command.tokenHash,
      expiresAt,
      roleName: role.value.name,
      venueName: venue.name,
      sealedToken: command.sealedToken,
    },
  });

  yield* Effect.annotateLogsScoped({ event_id: event.id, invite_id: inviteId });
  yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));

  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (Option.isSome(command.invitedUserId)) {
        const member =
          yield* sql`SELECT user_id FROM members WHERE user_id = ${command.invitedUserId.value}`;

        if (member.length > 0) {
          return yield* new InviteRejected({ problem: "already-a-member" });
        }
      }

      const pending = yield* sql`
        SELECT id FROM invites
        WHERE email = ${command.email} AND revoked_at IS NULL
          AND accepted_at IS NULL AND expires_at > ${iso(now)}`;

      if (pending.length > 0) {
        return yield* new InviteRejected({ problem: "already-invited" });
      }

      yield* sql`INSERT INTO invites ${sql.insert({
        id: inviteId,
        email: command.email,
        roleId: role.value.id,
        tokenHash: command.tokenHash,
        invitedBy: command.actorId,
        createdAt: iso(now),
        expiresAt: iso(expiresAt),
      })}`;
      yield* appendEvents([event]);

      return inviteId;
    })
  );

  yield* catchUpD1();
  yield* Effect.logInfo("Member invited");

  return new Invite({
    id: inviteId,
    email: command.email,
    role: { id: role.value.id, name: role.value.name },
    invitedBy: command.actorId,
    createdAt: now,
    expiresAt,
  });
}, Effect.scoped);

/**
 * The pending Invites, newest first, and the Roles the actor may invite
 * with. Seeing pending Invites goes with revoking them, so it needs the same
 * Permission.
 */
export const listInvites = Effect.fn("VenueObject.listInvites")(function* (
  request: ListInvites
) {
  const sql = yield* SqlClient.SqlClient;

  yield* Effect.annotateLogsScoped({
    venue_id: request.venueId,
    actor_id: request.actorId,
  });

  const actor = yield* actorOf(request.actorId);
  const facts = yield* loadVenueFacts();

  yield* refuseUnless(can(actor, { _tag: "RevokeInvite" }, facts));

  const now = yield* DateTime.now;

  const pending = yield* SqlSchema.findAll({
    Request: Schema.String,
    Result: InviteRow,
    execute: (at) => sql`${selectInvites(sql)}
      WHERE i.revoked_at IS NULL AND i.accepted_at IS NULL AND i.expires_at > ${at}
      ORDER BY i.created_at DESC, i.id DESC`,
  })(iso(now));

  const roles = yield* loadRoles();
  const { timeZone } = yield* loadSettings();

  return PendingInvites.make({
    timeZone,
    invites: pending.map(toInvite),
    roles: roles
      .filter(
        (role) =>
          can(
            actor,
            {
              _tag: "InviteMember",
              role: { permissions: permissionsOf(role) },
            },
            facts
          ).allowed
      )
      .map((role) => ({ id: role.id, name: role.name })),
  });
}, Effect.scoped);

/**
 * Revoke Invite. Marks a pending Invite revoked and writes `InviteRevoked.v1`
 * in one transaction, then the D1 rows.
 */
export const revokeInvite = Effect.fn("VenueObject.revokeInvite")(function* (
  command: RevokeInvite
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;

  yield* Effect.annotateLogsScoped({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    invite_id: command.inviteId,
    command: "RevokeInvite",
  });

  const actor = yield* actorOf(command.actorId);

  yield* refuseUnless(
    can(actor, { _tag: "RevokeInvite" }, yield* loadVenueFacts())
  );

  const now = yield* DateTime.now;

  const event = InviteRevoked.make({
    id: EventId.make(yield* random.uuidV7()),
    venueId: command.venueId,
    actorId: command.actorId,
    correlationId: command.correlationId,
    occurredAt: now,
    payload: { inviteId: command.inviteId },
  });

  yield* sql.withTransaction(
    Effect.gen(function* () {
      const found = yield* findById(command.inviteId);

      if (Option.isNone(found)) {
        return yield* new InviteRejected({ problem: "unknown" });
      }

      const problem = problemOf(found.value, now);

      if (Option.isSome(problem)) {
        return yield* new InviteRejected({ problem: problem.value });
      }

      yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));
      yield* sql`UPDATE invites
                 SET revoked_at = ${iso(now)}, revoked_by = ${command.actorId}
                 WHERE id = ${command.inviteId}`;
      yield* appendEvents([event]);

      return found.value.id;
    })
  );

  yield* Effect.annotateLogsScoped({ event_id: event.id });
  yield* catchUpD1();
  yield* Effect.logInfo("Invite revoked");

  return command.inviteId;
}, Effect.scoped);

/**
 * The pending Invite behind a link, and whether the signed-in User can
 * accept it. Writes nothing.
 */
export const previewInvite = Effect.fn("VenueObject.previewInvite")(function* (
  request: PreviewInvite
) {
  yield* Effect.annotateLogsScoped({
    venue_id: request.venueId,
    actor_id: request.actorId,
  });

  const invite = yield* pendingByToken(request.tokenHash, yield* DateTime.now);
  const actor = yield* actorOf(request.actorId);
  const venue = yield* loadVenue();
  const decision = acceptDecision(actor, invite.email, request.email);

  return new InvitePreview({
    venueId: venue.id,
    venueName: venue.name,
    email: invite.email,
    role: { id: invite.roleId, name: invite.roleName ?? deletedRoleName },
    expiresAt: invite.expiresAt,
    refusal:
      decision.allowed ||
      (decision.reason !== "wrong-email" &&
        decision.reason !== "already-member")
        ? Option.none()
        : Option.some(decision.reason),
  });
}, Effect.scoped);

/**
 * Accept Invite. The signed-in User, with the invited email, becomes a Member
 * with the Invite's Role. Writes the Member, the accepted Invite and
 * `MemberJoined.v1` in one transaction, then the D1 rows.
 */
export const acceptInvite = Effect.fn("VenueObject.acceptInvite")(function* (
  command: AcceptInvite
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;

  yield* Effect.annotateLogsScoped({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "AcceptInvite",
  });

  const now = yield* DateTime.now;
  const eventId = EventId.make(yield* random.uuidV7());

  const invite = yield* sql.withTransaction(
    Effect.gen(function* () {
      const pending = yield* pendingByToken(command.tokenHash, now);
      const actor = yield* actorOf(command.actorId);

      yield* refuseUnless(acceptDecision(actor, pending.email, command.email));

      const event = MemberJoined.make({
        id: eventId,
        venueId: command.venueId,
        actorId: command.actorId,
        correlationId: command.correlationId,
        occurredAt: now,
        payload: {
          inviteId: pending.id,
          userId: command.actorId,
          roleId: pending.roleId,
        },
      });

      yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));
      yield* sql`INSERT INTO members ${sql.insert({
        userId: command.actorId,
        roleId: pending.roleId,
        joinedAt: iso(now),
      })}`;
      yield* sql`UPDATE invites
                 SET accepted_at = ${iso(now)}, accepted_by = ${command.actorId}
                 WHERE id = ${pending.id}`;
      yield* appendEvents([event]);

      return pending;
    })
  );

  yield* Effect.annotateLogsScoped({ event_id: eventId, invite_id: invite.id });
  yield* catchUpD1();
  yield* Effect.logInfo("Member joined");

  const roles = yield* loadRoles();
  const role = roles.find((candidate) => candidate.id === invite.roleId);

  return new Membership({
    venue: yield* loadVenue(),
    role: { id: invite.roleId, name: role?.name ?? deletedRoleName },
    permissions: role === undefined ? [] : role.permissions,
  });
}, Effect.scoped);

/** Either refusal a Command can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | InviteRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof InviteRejected;

/**
 * What a call answers across the VenueObject's RPC boundary: its value, or
 * why it was refused. Plain data, so it survives the trip. `to` runs inside
 * the VenueObject, where any other failure is a bug or an outage and dies.
 * `from` runs in the Worker and turns the answer back into the value or the
 * refusal.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    InviteRejected,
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

export const InvitedOutcome = outcomeOf(Invite);

export const PendingInvitesOutcome = outcomeOf(PendingInvites);

export const RevokedOutcome = outcomeOf(InviteId);

export const PreviewOutcome = outcomeOf(InvitePreview);

export const JoinedOutcome = outcomeOf(Membership);
