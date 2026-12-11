import { Clock, DateTime, Option, Effect, Layer, ManagedRuntime } from "effect";
import { SecureRandom } from "effect/crypto";
import { afterEach } from "vite-plus/test";

import type {
  ChangeSettings,
  CreateVenue,
  ReadSettings,
} from "../../src/venue/commands.ts";
import * as Commands from "../../src/venue/commands.ts";
import * as D1Rows from "../../src/venue/d1-rows.ts";
import type { DeleteVenue } from "../../src/venue/delete-venue.ts";
import * as Deletion from "../../src/venue/delete-venue.ts";
import type {
  AcceptInvite,
  InviteMember,
  ListInvites,
  PreviewInvite,
  RevokeInvite,
} from "../../src/venue/invite-commands.ts";
import * as Invites from "../../src/venue/invite-commands.ts";
import type {
  ChangeMemberRole,
  HandOverOwner,
  LeaveVenue,
  ListMembers,
  RemoveMember,
} from "../../src/venue/member-commands.ts";
import * as Members from "../../src/venue/member-commands.ts";
import type {
  ArchivePackage,
  ListPackages,
  SavePackage,
} from "../../src/venue/package-commands.ts";
import * as Packages from "../../src/venue/package-commands.ts";
import type {
  ListRates,
  RemoveSpecialDate,
  SaveRateRules,
  SaveSpecialDate,
} from "../../src/venue/rate-commands.ts";
import * as Rates from "../../src/venue/rate-commands.ts";
import type {
  ClearReservation,
  ReserveTable,
} from "../../src/venue/reservation-commands.ts";
import * as Reservations from "../../src/venue/reservation-commands.ts";
import type {
  DeleteRole,
  ListRoles,
  SaveRole,
} from "../../src/venue/role-commands.ts";
import * as Roles from "../../src/venue/role-commands.ts";
import type {
  ReadBoard,
  StartSession,
  StopSession,
} from "../../src/venue/session-commands.ts";
import * as Sessions from "../../src/venue/session-commands.ts";
import type {
  ArchiveTable,
  ArchiveTableType,
  ListTables,
  ReorderTables,
  SaveTable,
  SaveTableType,
} from "../../src/venue/table-commands.ts";
import * as Tables from "../../src/venue/table-commands.ts";
import type { makeDatabase } from "./sqlite-d1.ts";
import { makeVenueStorage } from "./sqlite-do.ts";

const disposers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(
    disposers.splice(0).map(async (dispose) => {
      await dispose();
    })
  );
});

/**
 * One VenueObject's Command logic, as the real object runs it, over an
 * in-memory SQLite for its storage and the given in-memory D1. The alarm only
 * records when it was asked to wake. Erasing drops every table, as
 * `deleteAll()` does, and forgets the alarm.
 */
export const makeVenueObject = (d1: ReturnType<typeof makeDatabase>) => {
  const storage = makeVenueStorage();
  const alarms: DateTime.Utc[] = [];
  const state = { erased: false };
  // The server clock. It is the real one until a test sets it.
  const real = Clock.Clock.defaultValue();
  const time = { fixed: Option.none<number>() };

  const millis = () =>
    Option.getOrElse(time.fixed, () => real.currentTimeMillisUnsafe());

  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: millis,
    currentTimeMillis: Effect.sync(millis),
    currentTimeNanosUnsafe: () => BigInt(millis()) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(millis()) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: real.monotonicTimeNanos,
    sleep: (duration) => real.sleep(duration),
  };

  const erase = () => {
    const tables = storage.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name));

    storage.sqlite.exec("PRAGMA foreign_keys = OFF");

    for (const table of tables) {
      storage.sqlite.exec(`DROP TABLE "${table}"`);
    }

    storage.sqlite.exec("PRAGMA foreign_keys = ON");
    alarms.splice(0);
    state.erased = true;
  };

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      storage.layer,
      D1Rows.layer.pipe(Layer.provide(d1.layer)),
      Layer.succeed(Commands.VenueAlarm)({
        wakeAt: (at) =>
          Effect.sync(() => {
            alarms.push(at);
          }),
      }),
      Layer.succeed(Commands.VenueStorage)({
        erase: Effect.sync(erase),
        erased: Effect.sync(() => state.erased),
      }),
      Layer.succeed(Clock.Clock)(clock),
      SecureRandom.layerWebCrypto
    )
  );

  disposers.push(runtime.dispose);

  return {
    sqlite: storage.sqlite,
    alarms,
    /** Whether the object erased its storage. */
    erased: () => state.erased,
    createVenue: async (command: CreateVenue) =>
      await runtime.runPromise(Commands.createVenue(command)),
    /** The encoded outcome, as the real object answers over RPC. */
    getSettings: async (request: ReadSettings) =>
      await runtime.runPromise(
        Commands.toSettingsOutcome(Commands.readSettings(request))
      ),
    /** The encoded outcome, as the real object answers over RPC. */
    changeSettings: async (command: ChangeSettings) =>
      await runtime.runPromise(
        Commands.toSettingsOutcome(Commands.changeSettings(command))
      ),
    /** Each invite call answers its encoded outcome, as the real object does. */
    inviteMember: async (command: InviteMember) =>
      await runtime.runPromise(
        Invites.InvitedOutcome.to(Invites.inviteMember(command))
      ),
    listInvites: async (request: ListInvites) =>
      await runtime.runPromise(
        Invites.PendingInvitesOutcome.to(Invites.listInvites(request))
      ),
    revokeInvite: async (command: RevokeInvite) =>
      await runtime.runPromise(
        Invites.RevokedOutcome.to(Invites.revokeInvite(command))
      ),
    previewInvite: async (request: PreviewInvite) =>
      await runtime.runPromise(
        Invites.PreviewOutcome.to(Invites.previewInvite(request))
      ),
    acceptInvite: async (command: AcceptInvite) =>
      await runtime.runPromise(
        Invites.JoinedOutcome.to(Invites.acceptInvite(command))
      ),
    /** Each Role call answers its encoded outcome, as the real object does. */
    listRoles: async (request: ListRoles) =>
      await runtime.runPromise(Roles.RolesOutcome.to(Roles.listRoles(request))),
    saveRole: async (command: SaveRole) =>
      await runtime.runPromise(
        Roles.SavedRoleOutcome.to(Roles.saveRole(command))
      ),
    deleteRole: async (command: DeleteRole) =>
      await runtime.runPromise(
        Roles.DeletedRoleOutcome.to(Roles.deleteRole(command))
      ),
    /** Each Member call answers its encoded outcome, as the real object does. */
    listMembers: async (request: ListMembers) =>
      await runtime.runPromise(
        Members.MembersOutcome.to(Members.listMembers(request))
      ),
    changeMemberRole: async (command: ChangeMemberRole) =>
      await runtime.runPromise(
        Members.MemberOutcome.to(Members.changeMemberRole(command))
      ),
    removeMember: async (command: RemoveMember) =>
      await runtime.runPromise(
        Members.MemberOutcome.to(Members.removeMember(command))
      ),
    leaveVenue: async (command: LeaveVenue) =>
      await runtime.runPromise(
        Members.MemberOutcome.to(Members.leaveVenue(command))
      ),
    handOverOwner: async (command: HandOverOwner) =>
      await runtime.runPromise(
        Members.MemberOutcome.to(Members.handOverOwner(command))
      ),
    /** The encoded outcome, as the real object answers over RPC. */
    deleteVenue: async (command: DeleteVenue) =>
      await runtime.runPromise(
        Deletion.DeletedVenueOutcome.to(Deletion.deleteVenue(command))
      ),
    /**
     * The server clock: `set` fixes it at an instant, `advance` moves it on
     * by minutes, and `real` gives it back to the real time.
     */
    clock: {
      set: (instant: string | DateTime.Utc) => {
        time.fixed = Option.some(
          DateTime.toEpochMillis(DateTime.makeUnsafe(instant))
        );
      },
      advance: (minutes: number) => {
        time.fixed = Option.some(millis() + minutes * 60_000);
      },
      real: () => {
        time.fixed = Option.none();
      },
    },
    /** Each Board call answers its encoded outcome, as the real object does. */
    readBoard: async (request: ReadBoard) =>
      await runtime.runPromise(
        Sessions.BoardOutcome.to(Sessions.readBoard(request))
      ),
    startSession: async (command: StartSession) =>
      await runtime.runPromise(
        Sessions.StartedSessionOutcome.to(Sessions.startSession(command))
      ),
    stopSession: async (command: StopSession) =>
      await runtime.runPromise(
        Sessions.StoppedSessionOutcome.to(Sessions.stopSession(command))
      ),
    /** Each Reserved flag call answers its encoded outcome, as the real object does. */
    reserveTable: async (command: ReserveTable) =>
      await runtime.runPromise(
        Reservations.ReservedTableOutcome.to(Reservations.reserveTable(command))
      ),
    clearReservation: async (command: ClearReservation) =>
      await runtime.runPromise(
        Reservations.ClearedReservationOutcome.to(
          Reservations.clearTableReservation(command)
        )
      ),
    /** Each Table call answers its encoded outcome, as the real object does. */
    listTables: async (request: ListTables) =>
      await runtime.runPromise(
        Tables.TablesOutcome.to(Tables.listTables(request))
      ),
    saveTableType: async (command: SaveTableType) =>
      await runtime.runPromise(
        Tables.SavedTableTypeOutcome.to(Tables.saveTableType(command))
      ),
    archiveTableType: async (command: ArchiveTableType) =>
      await runtime.runPromise(
        Tables.ArchivedTableTypeOutcome.to(Tables.archiveTableType(command))
      ),
    saveTable: async (command: SaveTable) =>
      await runtime.runPromise(
        Tables.SavedTableOutcome.to(Tables.saveTable(command))
      ),
    archiveTable: async (command: ArchiveTable) =>
      await runtime.runPromise(
        Tables.ArchivedTableOutcome.to(Tables.archiveTable(command))
      ),
    reorderTables: async (command: ReorderTables) =>
      await runtime.runPromise(
        Tables.OrderedTablesOutcome.to(Tables.reorderTables(command))
      ),
    /** Each Package call answers its encoded outcome, as the real object does. */
    listPackages: async (request: ListPackages) =>
      await runtime.runPromise(
        Packages.PackagesOutcome.to(Packages.listPackages(request))
      ),
    savePackage: async (command: SavePackage) =>
      await runtime.runPromise(
        Packages.SavedPackageOutcome.to(Packages.savePackage(command))
      ),
    archivePackage: async (command: ArchivePackage) =>
      await runtime.runPromise(
        Packages.ArchivedPackageOutcome.to(Packages.archivePackage(command))
      ),
    /** Each Rate call answers its encoded outcome, as the real object does. */
    listRates: async (request: ListRates) =>
      await runtime.runPromise(Rates.RatesOutcome.to(Rates.listRates(request))),
    saveRateRules: async (command: SaveRateRules) =>
      await runtime.runPromise(
        Rates.SavedRatesOutcome.to(Rates.saveRateRules(command))
      ),
    saveSpecialDate: async (command: SaveSpecialDate) =>
      await runtime.runPromise(
        Rates.SavedRatesOutcome.to(Rates.saveSpecialDate(command))
      ),
    removeSpecialDate: async (command: RemoveSpecialDate) =>
      await runtime.runPromise(
        Rates.SavedRatesOutcome.to(Rates.removeSpecialDate(command))
      ),
    /** What the real object's alarm runs. */
    alarm: async () => {
      await runtime.runPromise(Commands.catchUpD1());
    },
  };
};

export type VenueObjectStandIn = ReturnType<typeof makeVenueObject>;
