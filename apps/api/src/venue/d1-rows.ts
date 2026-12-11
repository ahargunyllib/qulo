import { D1Client } from "@effect/sql-d1";
import type {
  InviteRevoked,
  MemberInvited,
  MemberJoined,
  RoleDeleted,
  RoleSaved,
  VenueCreated,
  VenueCreatedV1,
  VenueEvent,
} from "@qulo/domain";
import { ownerRoleId } from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Match } from "effect";
import type { SqlError } from "effect/sql";

/**
 * Writes a Venue's D1 rows (`venues`, `roles`, `memberships`, `invites`) from the Events
 * its VenueObject wrote (ADR 0007). Every write is safe to repeat.
 */
export class D1Rows extends Context.Service<
  D1Rows,
  {
    /** Writes the rows for these Events, in order, in one D1 batch. */
    readonly write: (
      events: readonly VenueEvent[]
    ) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("api/venue/D1Rows") {}

/**
 * Whether an Event writes D1 rows. Only these are marked as behind, so a
 * Command whose Events have none never waits on D1.
 */
export const hasD1Rows = Match.type<VenueEvent>().pipe(
  Match.discriminatorsExhaustive("type")({
    "VenueCreated.v1": () => true,
    "VenueCreated.v2": () => true,
    // Settings live only in the VenueObject.
    "VenueSettingsChanged.v1": () => false,
    "MemberInvited.v1": () => true,
    "InviteRevoked.v1": () => true,
    "MemberJoined.v1": () => true,
    "RoleSaved.v1": () => true,
    "RoleDeleted.v1": () => true,
  })
);

export const layer = Layer.effect(
  D1Rows,
  Effect.gen(function* () {
    const d1 = yield* D1Client.D1Client;

    // A Venue is created once, so its rows only ever insert. A repeat
    // changes nothing, and never undoes a later Event's change.
    const venueCreated = ({
      venueId,
      occurredAt,
      payload,
    }: VenueCreated | VenueCreatedV1) => [
      d1`INSERT INTO venues (id, name, owner_id, created_at)
         VALUES (${venueId}, ${payload.name}, ${payload.ownerId},
                 ${DateTime.formatIso(occurredAt)})
         ON CONFLICT (id) DO NOTHING`,
      ...payload.roles.map(
        (role) =>
          d1`INSERT INTO roles (venue_id, id, name, permissions)
             VALUES (${venueId}, ${role.id}, ${role.name},
                     ${JSON.stringify(role.permissions)})
             ON CONFLICT (venue_id, id) DO NOTHING`
      ),
      d1`INSERT INTO memberships (venue_id, user_id, role_id)
         VALUES (${venueId}, ${payload.ownerId}, ${ownerRoleId})
         ON CONFLICT (venue_id, user_id) DO NOTHING`,
    ];

    // An Invite is sent once, so its row only ever inserts. A repeat never
    // undoes a later revoke or accept.
    const memberInvited = ({ venueId, occurredAt, payload }: MemberInvited) => [
      d1`INSERT INTO invites
           (venue_id, id, email, role_id, token_hash, expires_at, created_at)
         VALUES (${venueId}, ${payload.inviteId}, ${payload.email},
                 ${payload.roleId}, ${payload.tokenHash},
                 ${DateTime.formatIso(payload.expiresAt)},
                 ${DateTime.formatIso(occurredAt)})
         ON CONFLICT (venue_id, id) DO NOTHING`,
    ];

    // A repeat keeps the first time.
    const inviteRevoked = ({ venueId, occurredAt, payload }: InviteRevoked) => [
      d1`UPDATE invites
         SET revoked_at = COALESCE(revoked_at, ${DateTime.formatIso(occurredAt)})
         WHERE venue_id = ${venueId} AND id = ${payload.inviteId}`,
    ];

    // A repeat changes nothing, and never undoes a later change of Role.
    const memberJoined = ({ venueId, occurredAt, payload }: MemberJoined) => [
      d1`INSERT INTO memberships (venue_id, user_id, role_id)
         VALUES (${venueId}, ${payload.userId}, ${payload.roleId})
         ON CONFLICT (venue_id, user_id) DO NOTHING`,
      d1`UPDATE invites
         SET accepted_at = COALESCE(accepted_at, ${DateTime.formatIso(occurredAt)})
         WHERE venue_id = ${venueId} AND id = ${payload.inviteId}`,
    ];

    // Only a newer Event changes a saved Role, so a repeat, or an older Event
    // written late, never undoes a later edit.
    const roleSaved = ({ id, venueId, payload }: RoleSaved) => [
      d1`INSERT INTO roles (venue_id, id, name, permissions, saved_by)
         VALUES (${venueId}, ${payload.roleId}, ${payload.name},
                 ${JSON.stringify(payload.permissions)}, ${id})
         ON CONFLICT (venue_id, id) DO UPDATE
         SET name = excluded.name, permissions = excluded.permissions,
             saved_by = excluded.saved_by
         WHERE excluded.saved_by > roles.saved_by`,
    ];

    // Nobody holds a deleted Role, so no membership or pending Invite needs
    // its row. A repeat deletes nothing.
    const roleDeleted = ({ venueId, payload }: RoleDeleted) => [
      d1`DELETE FROM roles WHERE venue_id = ${venueId} AND id = ${payload.roleId}`,
    ];

    const statementsFor = Match.type<VenueEvent>().pipe(
      Match.discriminatorsExhaustive("type")({
        "VenueCreated.v1": venueCreated,
        "VenueCreated.v2": venueCreated,
        "VenueSettingsChanged.v1": () => [],
        "MemberInvited.v1": memberInvited,
        "InviteRevoked.v1": inviteRevoked,
        "MemberJoined.v1": memberJoined,
        "RoleSaved.v1": roleSaved,
        "RoleDeleted.v1": roleDeleted,
      })
    );

    return D1Rows.of({
      write: Effect.fn("D1Rows.write")(function* (events) {
        const statements = events.flatMap(statementsFor);

        if (statements.length > 0) {
          yield* d1.batch(statements);
        }
      }),
    });
  })
);
