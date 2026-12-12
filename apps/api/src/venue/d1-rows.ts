import { D1Client } from "@effect/sql-d1";
import type {
  DemoVenueCreated,
  InviteRevoked,
  MemberInvited,
  MemberInvitedV1,
  MemberJoined,
  MemberRemoved,
  MemberRoleChanged,
  OwnerHandedOver,
  RoleDeleted,
  RoleSaved,
  VenueCreated,
  VenueCreatedV1,
  VenueDeleted,
  VenueEvent,
} from "@qulo/domain";
import { ownerRoleId } from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Match, Semaphore } from "effect";
import type { SqlError } from "effect/sql";

/**
 * Writes a Venue's D1 rows (`venues`, `roles`, `memberships`, `invites`) from the Events
 * its VenueObject wrote (ADR 0007). Every write is safe to repeat, and a row
 * that more than one Event changes keeps the id of the newest, so an older
 * Event written late never undoes a newer one. `VenueDeleted.v1` marks the
 * Venue deleted, and the `cleanup` Handler erases the rows (#104).
 */
export class D1Rows extends Context.Service<
  D1Rows,
  {
    /** Writes the rows for these Events, in order, in one D1 batch. */
    readonly write: (
      events: readonly VenueEvent[]
    ) => Effect.Effect<void, SqlError.SqlError>;
    /**
     * Runs `effect` alone: one catch-up at a time, so D1 sees the object's
     * writes in the order it sent them. A write still on its way to D1 then
     * can't land after the Venue's rows are deleted and bring one back.
     */
    readonly oneAtATime: <A, E, R>(
      effect: Effect.Effect<A, E, R>
    ) => Effect.Effect<A, E, R>;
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
    // The demo flag and the expiry, which cron reads.
    "DemoVenueCreated.v1": () => true,
    // Settings live only in the VenueObject.
    "VenueSettingsChanged.v1": () => false,
    "MemberInvited.v1": () => true,
    "MemberInvited.v2": () => true,
    "InviteRevoked.v1": () => true,
    "MemberJoined.v1": () => true,
    "RoleSaved.v1": () => true,
    "RoleDeleted.v1": () => true,
    "MemberRoleChanged.v1": () => true,
    "MemberRemoved.v1": () => true,
    "OwnerHandedOver.v1": () => true,
    "VenueDeleted.v1": () => true,
    // The Board reads Table types and Tables from the VenueObject, so they
    // have no copy in D1.
    "TableTypeSaved.v1": () => false,
    "TableTypeArchived.v1": () => false,
    "TableSaved.v1": () => false,
    "TableArchived.v1": () => false,
    "TablesReordered.v1": () => false,
    // Packages too: only the VenueObject reads them.
    "PackageSaved.v1": () => false,
    "PackageArchived.v1": () => false,
    // The Menu too: only the VenueObject reads it.
    "MenuCategorySaved.v1": () => false,
    "MenuCategoryArchived.v1": () => false,
    "MenuCategoriesReordered.v1": () => false,
    "MenuItemSaved.v1": () => false,
    "MenuItemArchived.v1": () => false,
    "MenuItemsReordered.v1": () => false,
    "MenuItemAvailabilityChanged.v1": () => false,
    // Only the VenueObject prices Sessions, so Rate rules have no copy in D1.
    "RateRulesChanged.v1": () => false,
    "SpecialDateSaved.v1": () => false,
    "SpecialDateRemoved.v1": () => false,
    // Sessions live only in the VenueObject. Reports read them from the
    // queue in M4.
    "SessionStarted.v1": () => false,
    "SessionStopped.v1": () => false,
    // The Reserved flag lives only in the VenueObject, on its Table.
    "TableReserved.v1": () => false,
    "TableReservationCleared.v1": () => false,
    "SessionMoved.v1": () => false,
    // Overrides live only in the VenueObject, beside their Sessions.
    "SessionTimesOverridden.v1": () => false,
    // Bills and their Orders live only in the VenueObject. Reports read
    // them from the queue in M4.
    "OrderAdded.v1": () => false,
    "OrderVoided.v1": () => false,
    // A Counter sale is a Bill, which lives only in the VenueObject.
    "CounterSaleStarted.v1": () => false,
    "CounterSaleCancelled.v1": () => false,
    // The discount lives only in the VenueObject, on its Bill.
    "DiscountApplied.v1": () => false,
    "DiscountRemoved.v1": () => false,
    // Overrides live only in the VenueObject, beside their Bill.
    "OrderOverridden.v1": () => false,
    "LineOverridden.v1": () => false,
    // A paid Bill lives only in the VenueObject. The reports and receipts
    // Handlers read it from the queue.
    "BillPaid.v1": () => false,
    "BillPaid.v2": () => false,
    // A collection or a later Write-off adds to a paid Bill's history, which
    // lives only in the VenueObject. The reports Handler (M4) reads them
    // from the queue.
    "BalanceOwedCollected.v1": () => false,
    "BalanceOwedWrittenOff.v1": () => false,
    // A Correction adds to a paid Bill, which lives only in the VenueObject.
    // The reports and receipts Handlers (M4) read it from the queue.
    "BillCorrected.v1": () => false,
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

    // Always in the same batch as the Venue's `VenueCreated.v2`, after it.
    // Setting the same flag and expiry again changes nothing.
    const demoVenueCreated = ({ venueId, payload }: DemoVenueCreated) => [
      d1`UPDATE venues
         SET demo = 1, expires_at = ${DateTime.formatIso(payload.expiresAt)}
         WHERE id = ${venueId}`,
    ];

    // An Invite is sent once, so its row only ever inserts. A repeat never
    // undoes a later revoke or accept.
    const memberInvited = ({
      venueId,
      occurredAt,
      payload,
    }: MemberInvited | MemberInvitedV1) => [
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

    // One Member's row as Event `eventId` leaves it. Only a newer Event
    // changes the row, so a repeat, or an older Event written late, never
    // undoes a later change. A removed Member keeps a row with `removed_at`,
    // so a late older Event can't bring them back.
    const memberRow = (row: {
      readonly venueId: string;
      readonly userId: string;
      readonly roleId: string;
      readonly eventId: string;
      readonly removedAt: string | null;
    }) =>
      d1`INSERT INTO memberships (venue_id, user_id, role_id, saved_by, removed_at)
         VALUES (${row.venueId}, ${row.userId}, ${row.roleId}, ${row.eventId},
                 ${row.removedAt})
         ON CONFLICT (venue_id, user_id) DO UPDATE
         SET role_id = excluded.role_id, saved_by = excluded.saved_by,
             removed_at = excluded.removed_at
         WHERE excluded.saved_by > memberships.saved_by`;

    const memberJoined = ({
      id,
      venueId,
      occurredAt,
      payload,
    }: MemberJoined) => [
      memberRow({
        venueId,
        userId: payload.userId,
        roleId: payload.roleId,
        eventId: id,
        removedAt: null,
      }),
      d1`UPDATE invites
         SET accepted_at = COALESCE(accepted_at, ${DateTime.formatIso(occurredAt)})
         WHERE venue_id = ${venueId} AND id = ${payload.inviteId}`,
    ];

    const memberRoleChanged = ({ id, venueId, payload }: MemberRoleChanged) => [
      memberRow({
        venueId,
        userId: payload.userId,
        roleId: payload.roleId,
        eventId: id,
        removedAt: null,
      }),
    ];

    const memberRemoved = ({
      id,
      venueId,
      occurredAt,
      payload,
    }: MemberRemoved) => [
      memberRow({
        venueId,
        userId: payload.userId,
        roleId: payload.roleId,
        eventId: id,
        removedAt: DateTime.formatIso(occurredAt),
      }),
    ];

    // The Owner on `venues` follows the same rule: only a newer Event moves it.
    const ownerHandedOver = ({ id, venueId, payload }: OwnerHandedOver) => [
      memberRow({
        venueId,
        userId: payload.to,
        roleId: ownerRoleId,
        eventId: id,
        removedAt: null,
      }),
      memberRow({
        venueId,
        userId: payload.from,
        roleId: payload.fromRoleId,
        eventId: id,
        removedAt: null,
      }),
      d1`UPDATE venues SET owner_id = ${payload.to}, owner_saved_by = ${id}
         WHERE id = ${venueId} AND owner_saved_by < ${id}`,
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

    // Marks the Venue deleted, so every list and the one-Venue rule skip it
    // at once. The `cleanup` Handler erases its rows from the queue. A
    // repeat keeps the first time, and one after the erase changes nothing.
    const venueDeleted = ({ venueId, occurredAt }: VenueDeleted) => [
      d1`UPDATE venues
         SET deleted_at = COALESCE(deleted_at, ${DateTime.formatIso(occurredAt)})
         WHERE id = ${venueId}`,
    ];

    const statementsFor = Match.type<VenueEvent>().pipe(
      Match.discriminatorsExhaustive("type")({
        "VenueCreated.v1": venueCreated,
        "VenueCreated.v2": venueCreated,
        "DemoVenueCreated.v1": demoVenueCreated,
        "VenueSettingsChanged.v1": () => [],
        "MemberInvited.v1": memberInvited,
        "MemberInvited.v2": memberInvited,
        "InviteRevoked.v1": inviteRevoked,
        "MemberJoined.v1": memberJoined,
        "RoleSaved.v1": roleSaved,
        "RoleDeleted.v1": roleDeleted,
        "MemberRoleChanged.v1": memberRoleChanged,
        "MemberRemoved.v1": memberRemoved,
        "OwnerHandedOver.v1": ownerHandedOver,
        "VenueDeleted.v1": venueDeleted,
        "TableTypeSaved.v1": () => [],
        "TableTypeArchived.v1": () => [],
        "TableSaved.v1": () => [],
        "TableArchived.v1": () => [],
        "TablesReordered.v1": () => [],
        "PackageSaved.v1": () => [],
        "PackageArchived.v1": () => [],
        "MenuCategorySaved.v1": () => [],
        "MenuCategoryArchived.v1": () => [],
        "MenuCategoriesReordered.v1": () => [],
        "MenuItemSaved.v1": () => [],
        "MenuItemArchived.v1": () => [],
        "MenuItemsReordered.v1": () => [],
        "MenuItemAvailabilityChanged.v1": () => [],
        "RateRulesChanged.v1": () => [],
        "SpecialDateSaved.v1": () => [],
        "SpecialDateRemoved.v1": () => [],
        "SessionStarted.v1": () => [],
        "SessionStopped.v1": () => [],
        "TableReserved.v1": () => [],
        "TableReservationCleared.v1": () => [],
        "SessionMoved.v1": () => [],
        "SessionTimesOverridden.v1": () => [],
        "OrderAdded.v1": () => [],
        "OrderVoided.v1": () => [],
        "CounterSaleStarted.v1": () => [],
        "CounterSaleCancelled.v1": () => [],
        "DiscountApplied.v1": () => [],
        "DiscountRemoved.v1": () => [],
        "OrderOverridden.v1": () => [],
        "LineOverridden.v1": () => [],
        "BillPaid.v1": () => [],
        "BillPaid.v2": () => [],
        "BalanceOwedCollected.v1": () => [],
        "BalanceOwedWrittenOff.v1": () => [],
        "BillCorrected.v1": () => [],
      })
    );

    const lock = yield* Semaphore.make(1);

    return D1Rows.of({
      oneAtATime: (effect) => lock.withPermit(effect),
      write: Effect.fn("D1Rows.write")(function* (events) {
        const statements = events.flatMap(statementsFor);

        if (statements.length > 0) {
          yield* d1.batch(statements);
        }
      }),
    });
  })
);
