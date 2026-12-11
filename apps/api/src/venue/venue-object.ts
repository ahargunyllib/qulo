import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import { D1Client } from "@effect/sql-d1";
import { SqliteClient } from "@effect/sql-sqlite-do";
import { Venue } from "@qulo/domain";
import { DateTime, Effect, Layer, Ref, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import * as Str from "effect/String";

import { Database } from "../database.ts";
import {
  catchUpD1,
  ChangeSettings,
  changeSettings,
  CreateVenue,
  createVenue,
  ReadSettings,
  readSettings,
  toSettingsOutcome,
  VenueAlarm,
  VenueStorage,
} from "./commands.ts";
import * as D1Rows from "./d1-rows.ts";
import {
  DeletedVenueOutcome,
  DeleteVenue,
  deleteVenue,
} from "./delete-venue.ts";
import {
  AcceptInvite,
  acceptInvite,
  InvitedOutcome,
  InviteMember,
  inviteMember,
  JoinedOutcome,
  ListInvites,
  listInvites,
  PendingInvitesOutcome,
  PreviewInvite,
  previewInvite,
  PreviewOutcome,
  RevokedOutcome,
  RevokeInvite,
  revokeInvite,
} from "./invite-commands.ts";
import {
  ChangeMemberRole,
  changeMemberRole,
  HandOverOwner,
  handOverOwner,
  LeaveVenue,
  leaveVenue,
  ListMembers,
  listMembers,
  MemberOutcome,
  MembersOutcome,
  RemoveMember,
  removeMember,
} from "./member-commands.ts";
import {
  ArchivedPackageOutcome,
  ArchivePackage,
  archivePackage,
  ListPackages,
  listPackages,
  PackagesOutcome,
  SavedPackageOutcome,
  SavePackage,
  savePackage,
} from "./package-commands.ts";
import {
  ListRates,
  listRates,
  RatesOutcome,
  RemoveSpecialDate,
  removeSpecialDate,
  SavedRatesOutcome,
  SaveRateRules,
  saveRateRules,
  SaveSpecialDate,
  saveSpecialDate,
} from "./rate-commands.ts";
import {
  ClearedReservationOutcome,
  ClearReservation,
  clearTableReservation,
  ReservedTableOutcome,
  ReserveTable,
  reserveTable,
} from "./reservation-commands.ts";
import {
  DeletedRoleOutcome,
  DeleteRole,
  deleteRole,
  ListRoles,
  listRoles,
  RolesOutcome,
  SavedRoleOutcome,
  SaveRole,
  saveRole,
} from "./role-commands.ts";
import {
  BoardOutcome,
  ReadBoard,
  readBoard,
  StartedSessionOutcome,
  StartSession,
  startSession,
  StoppedSessionOutcome,
  StopSession,
  stopSession,
} from "./session-commands.ts";
import {
  ArchivedTableOutcome,
  ArchivedTableTypeOutcome,
  ArchiveTable,
  archiveTable,
  ArchiveTableType,
  archiveTableType,
  ListTables,
  listTables,
  OrderedTablesOutcome,
  ReorderTables,
  reorderTables,
  SavedTableOutcome,
  SavedTableTypeOutcome,
  SaveTable,
  saveTable,
  SaveTableType,
  saveTableType,
  TablesOutcome,
} from "./table-commands.ts";

const columnNames = {
  transformQueryNames: Str.camelToSnake,
  transformResultNames: Str.snakeToCamel,
};

const decodeCreateVenue = Schema.decodeUnknownEffect(CreateVenue);
const decodeReadSettings = Schema.decodeUnknownEffect(ReadSettings);
const decodeChangeSettings = Schema.decodeUnknownEffect(ChangeSettings);
const encodeVenue = Schema.encodeEffect(Venue);
const decodeInviteMember = Schema.decodeUnknownEffect(InviteMember);
const decodeListInvites = Schema.decodeUnknownEffect(ListInvites);
const decodeRevokeInvite = Schema.decodeUnknownEffect(RevokeInvite);
const decodePreviewInvite = Schema.decodeUnknownEffect(PreviewInvite);
const decodeAcceptInvite = Schema.decodeUnknownEffect(AcceptInvite);
const decodeListRoles = Schema.decodeUnknownEffect(ListRoles);
const decodeSaveRole = Schema.decodeUnknownEffect(SaveRole);
const decodeDeleteRole = Schema.decodeUnknownEffect(DeleteRole);
const decodeListMembers = Schema.decodeUnknownEffect(ListMembers);
const decodeChangeMemberRole = Schema.decodeUnknownEffect(ChangeMemberRole);
const decodeRemoveMember = Schema.decodeUnknownEffect(RemoveMember);
const decodeLeaveVenue = Schema.decodeUnknownEffect(LeaveVenue);
const decodeHandOverOwner = Schema.decodeUnknownEffect(HandOverOwner);
const decodeDeleteVenue = Schema.decodeUnknownEffect(DeleteVenue);
const decodeListTables = Schema.decodeUnknownEffect(ListTables);
const decodeSaveTableType = Schema.decodeUnknownEffect(SaveTableType);
const decodeArchiveTableType = Schema.decodeUnknownEffect(ArchiveTableType);
const decodeSaveTable = Schema.decodeUnknownEffect(SaveTable);
const decodeArchiveTable = Schema.decodeUnknownEffect(ArchiveTable);
const decodeReorderTables = Schema.decodeUnknownEffect(ReorderTables);
const decodeListPackages = Schema.decodeUnknownEffect(ListPackages);
const decodeSavePackage = Schema.decodeUnknownEffect(SavePackage);
const decodeArchivePackage = Schema.decodeUnknownEffect(ArchivePackage);
const decodeListRates = Schema.decodeUnknownEffect(ListRates);
const decodeSaveRateRules = Schema.decodeUnknownEffect(SaveRateRules);
const decodeSaveSpecialDate = Schema.decodeUnknownEffect(SaveSpecialDate);
const decodeRemoveSpecialDate = Schema.decodeUnknownEffect(RemoveSpecialDate);
const decodeReadBoard = Schema.decodeUnknownEffect(ReadBoard);
const decodeStartSession = Schema.decodeUnknownEffect(StartSession);
const decodeStopSession = Schema.decodeUnknownEffect(StopSession);
const decodeReserveTable = Schema.decodeUnknownEffect(ReserveTable);
const decodeClearReservation = Schema.decodeUnknownEffect(ClearReservation);

/**
 * One per Venue, named by the Venue's id. It handles every Command for its
 * Venue, one at a time, and keeps the Venue's data in its own SQLite
 * database (ADR 0002). Its migrations in `venue-migrations` run when it
 * starts, before its first Command.
 */
export class VenueObject extends Cloudflare.DurableObject<VenueObject>()(
  "VenueObject",
  Effect.gen(function* () {
    // Read when the Worker is built, and carried in its bundle.
    const migrations = yield* Cloudflare.SqlMigrations({
      dir: "./venue-migrations",
      table: "migrations",
    });

    const d1 = yield* SQL.D1(
      yield* Cloudflare.D1.QueryDatabase(Database),
      columnNames
    );

    const state = yield* Cloudflare.DurableObjectState;

    return Effect.gen(function* () {
      yield* migrations.apply().pipe(Effect.orDie);

      // Set once Delete Venue erases the storage. The tables are gone then, so
      // every call answers that the Venue is gone without asking them.
      const erased = yield* Ref.make(false);

      const services = yield* Layer.build(
        Layer.mergeAll(
          SqliteClient.layer({ storage: state.raw.storage, ...columnNames }),
          D1Rows.layer.pipe(
            Layer.provide(Layer.succeed(D1Client.D1Client)(d1))
          ),
          Layer.succeed(VenueAlarm)({
            wakeAt: (at) =>
              Effect.promise(async () => {
                await state.raw.storage.setAlarm(DateTime.toEpochMillis(at));
              }),
          }),
          Layer.succeed(VenueStorage)({
            erase: Effect.promise(async () => {
              // deleteAll() keeps the alarm, so it goes after.
              await state.raw.storage.deleteAll();
            }).pipe(
              Effect.andThen(Ref.set(erased, true)),
              Effect.andThen(
                Effect.promise(async () => {
                  await state.raw.storage.deleteAlarm();
                })
              )
            ),
            erased: Ref.get(erased),
          }),
          SecureRandom.layerWebCrypto
        )
      );

      return {
        ping: () => Effect.succeed("pong" as const),
        /** Takes and returns encoded values, since they cross the RPC boundary. */
        createVenue: (command: typeof CreateVenue.Encoded) =>
          decodeCreateVenue(command).pipe(
            Effect.flatMap(createVenue),
            Effect.flatMap(encodeVenue),
            Effect.provide(services),
            Effect.orDie
          ),
        /** Answers an encoded `SettingsOutcome`: the settings, or why `can()` refused. */
        getSettings: (request: typeof ReadSettings.Encoded) =>
          decodeReadSettings(request).pipe(
            Effect.orDie,
            Effect.flatMap(readSettings),
            toSettingsOutcome,
            Effect.provide(services)
          ),
        /** Answers an encoded `SettingsOutcome`: the saved settings, or why `can()` refused. */
        changeSettings: (command: typeof ChangeSettings.Encoded) =>
          decodeChangeSettings(command).pipe(
            Effect.orDie,
            Effect.flatMap(changeSettings),
            toSettingsOutcome,
            Effect.provide(services)
          ),
        /** Each invite call answers an encoded outcome: its value, or why it was refused. */
        inviteMember: (command: typeof InviteMember.Encoded) =>
          decodeInviteMember(command).pipe(
            Effect.orDie,
            Effect.flatMap(inviteMember),
            InvitedOutcome.to,
            Effect.provide(services)
          ),
        listInvites: (request: typeof ListInvites.Encoded) =>
          decodeListInvites(request).pipe(
            Effect.orDie,
            Effect.flatMap(listInvites),
            PendingInvitesOutcome.to,
            Effect.provide(services)
          ),
        revokeInvite: (command: typeof RevokeInvite.Encoded) =>
          decodeRevokeInvite(command).pipe(
            Effect.orDie,
            Effect.flatMap(revokeInvite),
            RevokedOutcome.to,
            Effect.provide(services)
          ),
        previewInvite: (request: typeof PreviewInvite.Encoded) =>
          decodePreviewInvite(request).pipe(
            Effect.orDie,
            Effect.flatMap(previewInvite),
            PreviewOutcome.to,
            Effect.provide(services)
          ),
        acceptInvite: (command: typeof AcceptInvite.Encoded) =>
          decodeAcceptInvite(command).pipe(
            Effect.orDie,
            Effect.flatMap(acceptInvite),
            JoinedOutcome.to,
            Effect.provide(services)
          ),
        /** Each Role call answers an encoded outcome: its value, or why it was refused. */
        listRoles: (request: typeof ListRoles.Encoded) =>
          decodeListRoles(request).pipe(
            Effect.orDie,
            Effect.flatMap(listRoles),
            RolesOutcome.to,
            Effect.provide(services)
          ),
        saveRole: (command: typeof SaveRole.Encoded) =>
          decodeSaveRole(command).pipe(
            Effect.orDie,
            Effect.flatMap(saveRole),
            SavedRoleOutcome.to,
            Effect.provide(services)
          ),
        deleteRole: (command: typeof DeleteRole.Encoded) =>
          decodeDeleteRole(command).pipe(
            Effect.orDie,
            Effect.flatMap(deleteRole),
            DeletedRoleOutcome.to,
            Effect.provide(services)
          ),
        /** Each Member call answers an encoded outcome: its value, or why it was refused. */
        listMembers: (request: typeof ListMembers.Encoded) =>
          decodeListMembers(request).pipe(
            Effect.orDie,
            Effect.flatMap(listMembers),
            MembersOutcome.to,
            Effect.provide(services)
          ),
        changeMemberRole: (command: typeof ChangeMemberRole.Encoded) =>
          decodeChangeMemberRole(command).pipe(
            Effect.orDie,
            Effect.flatMap(changeMemberRole),
            MemberOutcome.to,
            Effect.provide(services)
          ),
        removeMember: (command: typeof RemoveMember.Encoded) =>
          decodeRemoveMember(command).pipe(
            Effect.orDie,
            Effect.flatMap(removeMember),
            MemberOutcome.to,
            Effect.provide(services)
          ),
        leaveVenue: (command: typeof LeaveVenue.Encoded) =>
          decodeLeaveVenue(command).pipe(
            Effect.orDie,
            Effect.flatMap(leaveVenue),
            MemberOutcome.to,
            Effect.provide(services)
          ),
        handOverOwner: (command: typeof HandOverOwner.Encoded) =>
          decodeHandOverOwner(command).pipe(
            Effect.orDie,
            Effect.flatMap(handOverOwner),
            MemberOutcome.to,
            Effect.provide(services)
          ),
        /** Answers an encoded outcome: the Venue's id, or why it was refused. */
        deleteVenue: (command: typeof DeleteVenue.Encoded) =>
          decodeDeleteVenue(command).pipe(
            Effect.orDie,
            Effect.flatMap(deleteVenue),
            DeletedVenueOutcome.to,
            Effect.provide(services)
          ),
        /** Each Table call answers an encoded outcome: its value, or why it was refused. */
        listTables: (request: typeof ListTables.Encoded) =>
          decodeListTables(request).pipe(
            Effect.orDie,
            Effect.flatMap(listTables),
            TablesOutcome.to,
            Effect.provide(services)
          ),
        saveTableType: (command: typeof SaveTableType.Encoded) =>
          decodeSaveTableType(command).pipe(
            Effect.orDie,
            Effect.flatMap(saveTableType),
            SavedTableTypeOutcome.to,
            Effect.provide(services)
          ),
        archiveTableType: (command: typeof ArchiveTableType.Encoded) =>
          decodeArchiveTableType(command).pipe(
            Effect.orDie,
            Effect.flatMap(archiveTableType),
            ArchivedTableTypeOutcome.to,
            Effect.provide(services)
          ),
        saveTable: (command: typeof SaveTable.Encoded) =>
          decodeSaveTable(command).pipe(
            Effect.orDie,
            Effect.flatMap(saveTable),
            SavedTableOutcome.to,
            Effect.provide(services)
          ),
        archiveTable: (command: typeof ArchiveTable.Encoded) =>
          decodeArchiveTable(command).pipe(
            Effect.orDie,
            Effect.flatMap(archiveTable),
            ArchivedTableOutcome.to,
            Effect.provide(services)
          ),
        reorderTables: (command: typeof ReorderTables.Encoded) =>
          decodeReorderTables(command).pipe(
            Effect.orDie,
            Effect.flatMap(reorderTables),
            OrderedTablesOutcome.to,
            Effect.provide(services)
          ),
        /** Each Package call answers an encoded outcome: its value, or why it was refused. */
        listPackages: (request: typeof ListPackages.Encoded) =>
          decodeListPackages(request).pipe(
            Effect.orDie,
            Effect.flatMap(listPackages),
            PackagesOutcome.to,
            Effect.provide(services)
          ),
        savePackage: (command: typeof SavePackage.Encoded) =>
          decodeSavePackage(command).pipe(
            Effect.orDie,
            Effect.flatMap(savePackage),
            SavedPackageOutcome.to,
            Effect.provide(services)
          ),
        archivePackage: (command: typeof ArchivePackage.Encoded) =>
          decodeArchivePackage(command).pipe(
            Effect.orDie,
            Effect.flatMap(archivePackage),
            ArchivedPackageOutcome.to,
            Effect.provide(services)
          ),
        /** Each Rate call answers an encoded outcome: its value, or why it was refused. */
        listRates: (request: typeof ListRates.Encoded) =>
          decodeListRates(request).pipe(
            Effect.orDie,
            Effect.flatMap(listRates),
            RatesOutcome.to,
            Effect.provide(services)
          ),
        saveRateRules: (command: typeof SaveRateRules.Encoded) =>
          decodeSaveRateRules(command).pipe(
            Effect.orDie,
            Effect.flatMap(saveRateRules),
            SavedRatesOutcome.to,
            Effect.provide(services)
          ),
        saveSpecialDate: (command: typeof SaveSpecialDate.Encoded) =>
          decodeSaveSpecialDate(command).pipe(
            Effect.orDie,
            Effect.flatMap(saveSpecialDate),
            SavedRatesOutcome.to,
            Effect.provide(services)
          ),
        removeSpecialDate: (command: typeof RemoveSpecialDate.Encoded) =>
          decodeRemoveSpecialDate(command).pipe(
            Effect.orDie,
            Effect.flatMap(removeSpecialDate),
            SavedRatesOutcome.to,
            Effect.provide(services)
          ),
        /** Each Board call answers an encoded outcome: its value, or why it was refused. */
        readBoard: (request: typeof ReadBoard.Encoded) =>
          decodeReadBoard(request).pipe(
            Effect.orDie,
            Effect.flatMap(readBoard),
            BoardOutcome.to,
            Effect.provide(services)
          ),
        startSession: (command: typeof StartSession.Encoded) =>
          decodeStartSession(command).pipe(
            Effect.orDie,
            Effect.flatMap(startSession),
            StartedSessionOutcome.to,
            Effect.provide(services)
          ),
        stopSession: (command: typeof StopSession.Encoded) =>
          decodeStopSession(command).pipe(
            Effect.orDie,
            Effect.flatMap(stopSession),
            StoppedSessionOutcome.to,
            Effect.provide(services)
          ),
        /** Each Reserved flag call answers an encoded outcome: its value, or why it was refused. */
        reserveTable: (command: typeof ReserveTable.Encoded) =>
          decodeReserveTable(command).pipe(
            Effect.orDie,
            Effect.flatMap(reserveTable),
            ReservedTableOutcome.to,
            Effect.provide(services)
          ),
        clearReservation: (command: typeof ClearReservation.Encoded) =>
          decodeClearReservation(command).pipe(
            Effect.orDie,
            Effect.flatMap(clearTableReservation),
            ClearedReservationOutcome.to,
            Effect.provide(services)
          ),
        alarm: () =>
          catchUpD1().pipe(
            Effect.provide(services),
            Effect.catchCause((cause) =>
              Effect.logError("The VenueObject alarm failed", cause)
            )
          ),
      };
    });
  }).pipe(Effect.provide(Cloudflare.D1.QueryDatabaseBinding))
) {}
