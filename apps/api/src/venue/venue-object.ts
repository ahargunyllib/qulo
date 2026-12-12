import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import { D1Client } from "@effect/sql-d1";
import { SqliteClient } from "@effect/sql-sqlite-do";
import { boardPing, boardPong } from "@qulo/api";
import { UserId, Venue, VenueId } from "@qulo/domain";
import { RuntimeContext } from "alchemy/RuntimeContext";
import type { NativeDurableObjectState } from "alchemy/Workers/Workerd/DurableObjectState";
import { DateTime, Effect, Layer, Option, Ref, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Str from "effect/String";

import { Database } from "../database.ts";
import { Events } from "../events/queues.ts";
import * as WideEvent from "../wide-event.ts";
import {
  BalanceOwedOutcome,
  BalancesOwedOutcome,
  CollectBalanceOwed,
  collectBalanceOwed,
  ListBalancesOwed,
  listBalancesOwed,
  WriteOffBalanceOwed,
  writeOffBalanceOwed,
} from "./balance-owed-commands.ts";
import {
  ApplyDiscount,
  applyDiscount,
  BillViewOutcome,
  OverrideLine,
  overrideLine,
  OverrideOrder,
  overrideOrder,
  PayBill,
  payBill,
  ReadCounterSaleBill,
  readCounterSaleBill,
  ReadSessionBill,
  readSessionBill,
} from "./bill-commands.ts";
import { BoardCache } from "./board-cache.ts";
import type { BoardWatcher } from "./board-feed.ts";
import {
  boardWatcherHeader,
  BoardWatchers,
  flushBoard,
  WatchBoard,
  watchBoard,
} from "./board-feed.ts";
import {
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
import {
  CorrectBill,
  correctBill,
  CorrectedBillOutcome,
  ListPaidBills,
  listPaidBills,
  PaidBillsOutcome,
} from "./correction-commands.ts";
import {
  CancelCounterSale,
  cancelCounterSale,
  CancelledCounterSaleOutcome,
  StartCounterSale,
  startCounterSale,
  StartedCounterSaleOutcome,
} from "./counter-sale-commands.ts";
import * as D1Rows from "./d1-rows.ts";
import {
  DeletedVenueOutcome,
  DeleteVenue,
  deleteVenue,
  DemoVenueExpiry,
  ExpireDemoVenue,
  expireDemoVenue,
} from "./delete-venue.ts";
import {
  CreateDemoVenue,
  createDemoVenue,
  DemoVenueSeeded,
} from "./demo-commands.ts";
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
  ArchivedMenuCategoryOutcome,
  ArchivedMenuItemOutcome,
  ArchiveMenuCategory,
  archiveMenuCategory,
  ArchiveMenuItem,
  archiveMenuItem,
  ListMenu,
  listMenu,
  MenuOutcome,
  OrderedMenuCategoriesOutcome,
  OrderedMenuItemsOutcome,
  ReorderMenuCategories,
  reorderMenuCategories,
  ReorderMenuItems,
  reorderMenuItems,
  SavedMenuCategoryOutcome,
  SavedMenuItemOutcome,
  SaveMenuCategory,
  saveMenuCategory,
  SaveMenuItem,
  saveMenuItem,
  SetMenuItemAvailability,
  setMenuItemAvailability,
} from "./menu-commands.ts";
import {
  AddCounterSaleOrder,
  addCounterSaleOrder,
  AddOrder,
  addOrder,
  BillOrdersOutcome,
  ReadCounterSaleOrders,
  readCounterSaleOrders,
  ReadSessionOrders,
  readSessionOrders,
  VoidOrder,
  voidOrder,
} from "./order-commands.ts";
import {
  EventQueue,
  EventQueueFailed,
  outboxesBehindLayer,
  ResendEvents,
  resendEvents,
  runAlarm,
} from "./outbox.ts";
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
  ReadReportDays,
  readReportDays,
  ReportDaysOutcome,
} from "./report-commands.ts";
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
  MovedSessionOutcome,
  MoveSession,
  moveSession,
  OverrideSessionTimes,
  overrideSessionTimes,
  ReadBoard,
  readBoard,
  ReadSessionTimes,
  readSessionTimes,
  SessionTimesOutcome,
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

const decodeCreateDemoVenue = Schema.decodeUnknownEffect(CreateDemoVenue);

const encodeDemoVenueSeeded = Schema.encodeEffect(DemoVenueSeeded);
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
const decodeExpireDemoVenue = Schema.decodeUnknownEffect(ExpireDemoVenue);
const encodeDemoVenueExpiry = Schema.encodeEffect(DemoVenueExpiry);
const decodeListTables = Schema.decodeUnknownEffect(ListTables);
const decodeSaveTableType = Schema.decodeUnknownEffect(SaveTableType);
const decodeArchiveTableType = Schema.decodeUnknownEffect(ArchiveTableType);
const decodeSaveTable = Schema.decodeUnknownEffect(SaveTable);
const decodeArchiveTable = Schema.decodeUnknownEffect(ArchiveTable);
const decodeReorderTables = Schema.decodeUnknownEffect(ReorderTables);
const decodeListPackages = Schema.decodeUnknownEffect(ListPackages);
const decodeSavePackage = Schema.decodeUnknownEffect(SavePackage);
const decodeArchivePackage = Schema.decodeUnknownEffect(ArchivePackage);
const decodeListMenu = Schema.decodeUnknownEffect(ListMenu);
const decodeSaveMenuCategory = Schema.decodeUnknownEffect(SaveMenuCategory);
const decodeSaveMenuItem = Schema.decodeUnknownEffect(SaveMenuItem);
const decodeArchiveMenuItem = Schema.decodeUnknownEffect(ArchiveMenuItem);
const decodeReorderMenuItems = Schema.decodeUnknownEffect(ReorderMenuItems);
const decodeListRates = Schema.decodeUnknownEffect(ListRates);
const decodeSaveRateRules = Schema.decodeUnknownEffect(SaveRateRules);
const decodeSaveSpecialDate = Schema.decodeUnknownEffect(SaveSpecialDate);
const decodeRemoveSpecialDate = Schema.decodeUnknownEffect(RemoveSpecialDate);
const decodeReadBoard = Schema.decodeUnknownEffect(ReadBoard);
const decodeStartSession = Schema.decodeUnknownEffect(StartSession);
const decodeMoveSession = Schema.decodeUnknownEffect(MoveSession);
const decodeStopSession = Schema.decodeUnknownEffect(StopSession);
const decodeReadSessionTimes = Schema.decodeUnknownEffect(ReadSessionTimes);
const decodeReserveTable = Schema.decodeUnknownEffect(ReserveTable);
const decodeClearReservation = Schema.decodeUnknownEffect(ClearReservation);
const decodeReadSessionOrders = Schema.decodeUnknownEffect(ReadSessionOrders);
const decodeAddOrder = Schema.decodeUnknownEffect(AddOrder);
const decodeVoidOrder = Schema.decodeUnknownEffect(VoidOrder);
const decodeStartCounterSale = Schema.decodeUnknownEffect(StartCounterSale);
const decodeCancelCounterSale = Schema.decodeUnknownEffect(CancelCounterSale);

const decodeAddCounterSaleOrder =
  Schema.decodeUnknownEffect(AddCounterSaleOrder);

const decodeReadCounterSaleOrders = Schema.decodeUnknownEffect(
  ReadCounterSaleOrders
);

const decodeReadSessionBill = Schema.decodeUnknownEffect(ReadSessionBill);

const decodeReadCounterSaleBill =
  Schema.decodeUnknownEffect(ReadCounterSaleBill);

const decodeApplyDiscount = Schema.decodeUnknownEffect(ApplyDiscount);

const decodeOverrideOrder = Schema.decodeUnknownEffect(OverrideOrder);

const decodeResendEvents = Schema.decodeUnknownEffect(ResendEvents);

const decodeOverrideLine = Schema.decodeUnknownEffect(OverrideLine);

const decodePayBill = Schema.decodeUnknownEffect(PayBill);

const decodeListBalancesOwed = Schema.decodeUnknownEffect(ListBalancesOwed);

const decodeListPaidBills = Schema.decodeUnknownEffect(ListPaidBills);

const decodeReadReportDays = Schema.decodeUnknownEffect(ReadReportDays);

const decodeCorrectBill = Schema.decodeUnknownEffect(CorrectBill);

const decodeCollectBalanceOwed = Schema.decodeUnknownEffect(CollectBalanceOwed);

const decodeWriteOffBalanceOwed =
  Schema.decodeUnknownEffect(WriteOffBalanceOwed);

const decodeOverrideSessionTimes =
  Schema.decodeUnknownEffect(OverrideSessionTimes);

const decodeArchiveMenuCategory =
  Schema.decodeUnknownEffect(ArchiveMenuCategory);

const decodeReorderMenuCategories = Schema.decodeUnknownEffect(
  ReorderMenuCategories
);

const decodeSetMenuItemAvailability = Schema.decodeUnknownEffect(
  SetMenuItemAvailability
);

declare global {
  /** workerd's pair for a WebSocket auto-response: a global with no import. */
  const WebSocketRequestResponsePair: new (
    request: string,
    response: string
  ) => NonNullable<
    Parameters<NativeDurableObjectState["setWebSocketAutoResponse"]>[0]
  >;
}

/**
 * One VenueObject call that writes one log line: the Command or read, its
 * outcome and the Events it wrote. See "Observability" in
 * docs/architecture.md.
 */
const call =
  <I extends WideEvent.CommandIds, A, E, R>(
    name: string,
    method: (input: I) => Effect.Effect<A, E, R>
  ) =>
  (input: I) =>
    WideEvent.command(name, input, method(input));

const decodeApplied = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ name: Schema.String }))
);

/**
 * Whether the object already has every migration in the bundle. A woken
 * object then starts with this one read instead of the migration runner's
 * checks (#75). A new object has no table yet and runs them all. Merged
 * migrations are append-only, so an applied name needs nothing more.
 */
const migrationsCurrent = (
  storage: NativeDurableObjectState["storage"],
  migrations: {
    readonly table: string;
    readonly records: readonly { readonly name: string }[];
  }
) =>
  Effect.try(() =>
    storage.sql.exec(`SELECT name FROM "${migrations.table}"`).toArray()
  ).pipe(
    Effect.map((rows) =>
      Option.exists(decodeApplied(rows), (applied) => {
        const names = new Set(applied.map((row) => row.name));

        return migrations.records.every((record) => names.has(record.name));
      })
    ),
    Effect.orElseSucceed(() => false)
  );

/** Pushes what the call's Command owes the live Board, once it committed. */
const afterCall = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.ensuring(effect, flushBoard());

/** What a Board WebSocket keeps across hibernation: the Member who opened it. */
const WatcherAttachment = Schema.Struct({ userId: UserId });

const decodeAttachment = Schema.decodeUnknownOption(WatcherAttachment);

/** A hibernatable WebSocket as the Board's push sees it. */
const watcherOf = (socket: Cloudflare.RawWebSocket): BoardWatcher => ({
  userId: Option.map(
    decodeAttachment(socket.deserializeAttachment()),
    (attachment) => attachment.userId
  ),
  // A socket can close between listing and sending. The tablet reconnects
  // and gets the whole Board then, so a lost push is never a failure here.
  send: (text) =>
    Effect.try(() => {
      socket.send(text);
    }).pipe(Effect.ignore),
  close: (code, reason) =>
    Effect.try(() => {
      socket.close(code, reason);
    }).pipe(Effect.ignore),
});

/** Who wants to watch the Board, as the Worker forwards it after its checks. */
const watcherOfRequest = (request: HttpServerRequest.HttpServerRequest) =>
  Schema.decodeUnknownOption(WatchBoard)({
    venueId: VenueId.make(
      new URL(request.url, "https://venue.object").pathname.split("/")[3] ?? ""
    ),
    actorId: request.headers[boardWatcherHeader],
  });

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

    const events = yield* Cloudflare.Queues.WriteQueue(Events);

    const state = yield* Cloudflare.DurableObjectState;

    return Effect.gen(function* () {
      if (!(yield* migrationsCurrent(state.raw.storage, migrations))) {
        yield* migrations.apply().pipe(Effect.orDie);
      }

      // Set once Delete Venue erases the storage. The tables are gone then, so
      // every call answers that the Venue is gone without asking them.
      const erased = yield* Ref.make(false);

      const services = yield* Layer.build(
        Layer.mergeAll(
          SqliteClient.layer({ storage: state.raw.storage, ...columnNames }),
          Layer.merge(D1Rows.layer, outboxesBehindLayer).pipe(
            Layer.provide(Layer.succeed(D1Client.D1Client)(d1))
          ),
          Layer.succeed(EventQueue)({
            send: (messages) =>
              events
                .sendBatch(
                  messages.map((body) => ({ body, contentType: "json" }))
                )
                .pipe(
                  // The binding reads the object's env, so the context is only a type.
                  Effect.provide(RuntimeContext.phantom),
                  Effect.mapError(
                    (error) => new EventQueueFailed({ message: error.message })
                  )
                ),
          }),
          Layer.succeed(VenueAlarm)({
            wakeAt: (at) =>
              Effect.promise(async () => {
                const wanted = DateTime.toEpochMillis(at);
                // Null while the alarm runs, so a wake set then always holds.
                const current = await state.raw.storage.getAlarm();

                if (current === null || current > wanted) {
                  await state.raw.storage.setAlarm(wanted);
                }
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
          SecureRandom.layerWebCrypto,
          BoardCache.layer,
          Layer.succeed(BoardWatchers)({
            all: Effect.sync(() => state.raw.getWebSockets().map(watcherOf)),
          })
        )
      );

      // A tablet checks its Board socket with `ping`. Cloudflare answers
      // `pong` itself, without waking the object or billing duration.
      state.raw.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair(boardPing, boardPong)
      );

      return {
        /**
         * Opens a tablet's live Board: a hibernatable WebSocket. The Worker
         * checked the auth session and the membership in D1, and names the
         * User in a header only it can set. The VenueObject checks the
         * membership again from its own tables, then sends the whole Board.
         */
        fetch: WideEvent.command(
          "WatchBoard",
          undefined,
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;

            if (request.headers.upgrade?.toLowerCase() !== "websocket") {
              return HttpServerResponse.text("Expected a WebSocket.", {
                status: 426,
              });
            }

            const watcher = watcherOfRequest(request);

            if (Option.isNone(watcher)) {
              return HttpServerResponse.text("Unknown watcher.", {
                status: 400,
              });
            }

            const first = yield* watchBoard(watcher.value).pipe(
              Effect.provide(services),
              Effect.result
            );

            if (first._tag === "Failure") {
              return first.failure._tag === "VenueGone"
                ? HttpServerResponse.text("Not found.", { status: 404 })
                : HttpServerResponse.text("Not allowed.", { status: 403 });
            }

            const [response, socket] = yield* Cloudflare.upgrade();

            yield* socket
              .setAttachment(WatcherAttachment, {
                userId: watcher.value.actorId,
              })
              .pipe(Effect.orDie);
            yield* socket.send(first.success);

            return response;
          })
        ),
        ping: () => Effect.succeed("pong" as const),
        /** Takes and returns encoded values, since they cross the RPC boundary. */
        createVenue: call(
          "CreateVenue",
          (command: typeof CreateVenue.Encoded) =>
            decodeCreateVenue(command).pipe(
              Effect.flatMap(createVenue),
              Effect.flatMap(encodeVenue),
              Effect.provide(services),
              Effect.orDie
            )
        ),
        /**
         * Creates a Demo venue from seed data. Takes and returns encoded
         * values, since they cross the RPC boundary.
         */
        createDemoVenue: call(
          "CreateDemoVenue",
          (command: typeof CreateDemoVenue.Encoded) =>
            decodeCreateDemoVenue(command).pipe(
              Effect.flatMap(createDemoVenue),
              Effect.flatMap(encodeDemoVenueSeeded),
              afterCall,
              Effect.provide(services),
              Effect.orDie
            )
        ),
        /** Answers an encoded `SettingsOutcome`: the settings, or why `can()` refused. */
        getSettings: call(
          "GetSettings",
          (request: typeof ReadSettings.Encoded) =>
            decodeReadSettings(request).pipe(
              Effect.orDie,
              Effect.flatMap(readSettings),
              toSettingsOutcome,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Answers an encoded `SettingsOutcome`: the saved settings, or why `can()` refused. */
        changeSettings: call(
          "ChangeSettings",
          (command: typeof ChangeSettings.Encoded) =>
            decodeChangeSettings(command).pipe(
              Effect.orDie,
              Effect.flatMap(changeSettings),
              toSettingsOutcome,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each invite call answers an encoded outcome: its value, or why it was refused. */
        inviteMember: call(
          "InviteMember",
          (command: typeof InviteMember.Encoded) =>
            decodeInviteMember(command).pipe(
              Effect.orDie,
              Effect.flatMap(inviteMember),
              InvitedOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        listInvites: call(
          "ListInvites",
          (request: typeof ListInvites.Encoded) =>
            decodeListInvites(request).pipe(
              Effect.orDie,
              Effect.flatMap(listInvites),
              PendingInvitesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        revokeInvite: call(
          "RevokeInvite",
          (command: typeof RevokeInvite.Encoded) =>
            decodeRevokeInvite(command).pipe(
              Effect.orDie,
              Effect.flatMap(revokeInvite),
              RevokedOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        previewInvite: call(
          "PreviewInvite",
          (request: typeof PreviewInvite.Encoded) =>
            decodePreviewInvite(request).pipe(
              Effect.orDie,
              Effect.flatMap(previewInvite),
              PreviewOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        acceptInvite: call(
          "AcceptInvite",
          (command: typeof AcceptInvite.Encoded) =>
            decodeAcceptInvite(command).pipe(
              Effect.orDie,
              Effect.flatMap(acceptInvite),
              JoinedOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Role call answers an encoded outcome: its value, or why it was refused. */
        listRoles: call("ListRoles", (request: typeof ListRoles.Encoded) =>
          decodeListRoles(request).pipe(
            Effect.orDie,
            Effect.flatMap(listRoles),
            RolesOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        saveRole: call("SaveRole", (command: typeof SaveRole.Encoded) =>
          decodeSaveRole(command).pipe(
            Effect.orDie,
            Effect.flatMap(saveRole),
            SavedRoleOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        deleteRole: call("DeleteRole", (command: typeof DeleteRole.Encoded) =>
          decodeDeleteRole(command).pipe(
            Effect.orDie,
            Effect.flatMap(deleteRole),
            DeletedRoleOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        /** Each Member call answers an encoded outcome: its value, or why it was refused. */
        listMembers: call(
          "ListMembers",
          (request: typeof ListMembers.Encoded) =>
            decodeListMembers(request).pipe(
              Effect.orDie,
              Effect.flatMap(listMembers),
              MembersOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        changeMemberRole: call(
          "ChangeMemberRole",
          (command: typeof ChangeMemberRole.Encoded) =>
            decodeChangeMemberRole(command).pipe(
              Effect.orDie,
              Effect.flatMap(changeMemberRole),
              MemberOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        removeMember: call(
          "RemoveMember",
          (command: typeof RemoveMember.Encoded) =>
            decodeRemoveMember(command).pipe(
              Effect.orDie,
              Effect.flatMap(removeMember),
              MemberOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        leaveVenue: call("LeaveVenue", (command: typeof LeaveVenue.Encoded) =>
          decodeLeaveVenue(command).pipe(
            Effect.orDie,
            Effect.flatMap(leaveVenue),
            MemberOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        handOverOwner: call(
          "HandOverOwner",
          (command: typeof HandOverOwner.Encoded) =>
            decodeHandOverOwner(command).pipe(
              Effect.orDie,
              Effect.flatMap(handOverOwner),
              MemberOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Answers an encoded outcome: the Venue's id, or why it was refused. */
        deleteVenue: call(
          "DeleteVenue",
          (command: typeof DeleteVenue.Encoded) =>
            decodeDeleteVenue(command).pipe(
              Effect.orDie,
              Effect.flatMap(deleteVenue),
              DeletedVenueOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /**
         * Cron's call: deletes the Demo venue if its expiry passed. Never
         * refused, so any failure is a bug or an outage.
         */
        expireDemoVenue: call(
          "ExpireDemoVenue",
          (command: typeof ExpireDemoVenue.Encoded) =>
            decodeExpireDemoVenue(command).pipe(
              Effect.flatMap(expireDemoVenue),
              Effect.flatMap(encodeDemoVenueExpiry),
              afterCall,
              Effect.provide(services),
              Effect.orDie
            )
        ),
        /** Each Table call answers an encoded outcome: its value, or why it was refused. */
        listTables: call("ListTables", (request: typeof ListTables.Encoded) =>
          decodeListTables(request).pipe(
            Effect.orDie,
            Effect.flatMap(listTables),
            TablesOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        saveTableType: call(
          "SaveTableType",
          (command: typeof SaveTableType.Encoded) =>
            decodeSaveTableType(command).pipe(
              Effect.orDie,
              Effect.flatMap(saveTableType),
              SavedTableTypeOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        archiveTableType: call(
          "ArchiveTableType",
          (command: typeof ArchiveTableType.Encoded) =>
            decodeArchiveTableType(command).pipe(
              Effect.orDie,
              Effect.flatMap(archiveTableType),
              ArchivedTableTypeOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        saveTable: call("SaveTable", (command: typeof SaveTable.Encoded) =>
          decodeSaveTable(command).pipe(
            Effect.orDie,
            Effect.flatMap(saveTable),
            SavedTableOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        archiveTable: call(
          "ArchiveTable",
          (command: typeof ArchiveTable.Encoded) =>
            decodeArchiveTable(command).pipe(
              Effect.orDie,
              Effect.flatMap(archiveTable),
              ArchivedTableOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        reorderTables: call(
          "ReorderTables",
          (command: typeof ReorderTables.Encoded) =>
            decodeReorderTables(command).pipe(
              Effect.orDie,
              Effect.flatMap(reorderTables),
              OrderedTablesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Package call answers an encoded outcome: its value, or why it was refused. */
        listPackages: call(
          "ListPackages",
          (request: typeof ListPackages.Encoded) =>
            decodeListPackages(request).pipe(
              Effect.orDie,
              Effect.flatMap(listPackages),
              PackagesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        savePackage: call(
          "SavePackage",
          (command: typeof SavePackage.Encoded) =>
            decodeSavePackage(command).pipe(
              Effect.orDie,
              Effect.flatMap(savePackage),
              SavedPackageOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        archivePackage: call(
          "ArchivePackage",
          (command: typeof ArchivePackage.Encoded) =>
            decodeArchivePackage(command).pipe(
              Effect.orDie,
              Effect.flatMap(archivePackage),
              ArchivedPackageOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Menu call answers an encoded outcome: its value, or why it was refused. */
        listMenu: call("ListMenu", (request: typeof ListMenu.Encoded) =>
          decodeListMenu(request).pipe(
            Effect.orDie,
            Effect.flatMap(listMenu),
            MenuOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        saveMenuCategory: call(
          "SaveMenuCategory",
          (command: typeof SaveMenuCategory.Encoded) =>
            decodeSaveMenuCategory(command).pipe(
              Effect.orDie,
              Effect.flatMap(saveMenuCategory),
              SavedMenuCategoryOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        archiveMenuCategory: call(
          "ArchiveMenuCategory",
          (command: typeof ArchiveMenuCategory.Encoded) =>
            decodeArchiveMenuCategory(command).pipe(
              Effect.orDie,
              Effect.flatMap(archiveMenuCategory),
              ArchivedMenuCategoryOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        reorderMenuCategories: call(
          "ReorderMenuCategories",
          (command: typeof ReorderMenuCategories.Encoded) =>
            decodeReorderMenuCategories(command).pipe(
              Effect.orDie,
              Effect.flatMap(reorderMenuCategories),
              OrderedMenuCategoriesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        saveMenuItem: call(
          "SaveMenuItem",
          (command: typeof SaveMenuItem.Encoded) =>
            decodeSaveMenuItem(command).pipe(
              Effect.orDie,
              Effect.flatMap(saveMenuItem),
              SavedMenuItemOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        archiveMenuItem: call(
          "ArchiveMenuItem",
          (command: typeof ArchiveMenuItem.Encoded) =>
            decodeArchiveMenuItem(command).pipe(
              Effect.orDie,
              Effect.flatMap(archiveMenuItem),
              ArchivedMenuItemOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        reorderMenuItems: call(
          "ReorderMenuItems",
          (command: typeof ReorderMenuItems.Encoded) =>
            decodeReorderMenuItems(command).pipe(
              Effect.orDie,
              Effect.flatMap(reorderMenuItems),
              OrderedMenuItemsOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        setMenuItemAvailability: call(
          "SetMenuItemAvailability",
          (command: typeof SetMenuItemAvailability.Encoded) =>
            decodeSetMenuItemAvailability(command).pipe(
              Effect.orDie,
              Effect.flatMap(setMenuItemAvailability),
              SavedMenuItemOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Rate call answers an encoded outcome: its value, or why it was refused. */
        listRates: call("ListRates", (request: typeof ListRates.Encoded) =>
          decodeListRates(request).pipe(
            Effect.orDie,
            Effect.flatMap(listRates),
            RatesOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        saveRateRules: call(
          "SaveRateRules",
          (command: typeof SaveRateRules.Encoded) =>
            decodeSaveRateRules(command).pipe(
              Effect.orDie,
              Effect.flatMap(saveRateRules),
              SavedRatesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        saveSpecialDate: call(
          "SaveSpecialDate",
          (command: typeof SaveSpecialDate.Encoded) =>
            decodeSaveSpecialDate(command).pipe(
              Effect.orDie,
              Effect.flatMap(saveSpecialDate),
              SavedRatesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        removeSpecialDate: call(
          "RemoveSpecialDate",
          (command: typeof RemoveSpecialDate.Encoded) =>
            decodeRemoveSpecialDate(command).pipe(
              Effect.orDie,
              Effect.flatMap(removeSpecialDate),
              SavedRatesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Board call answers an encoded outcome: its value, or why it was refused. */
        readBoard: call("ReadBoard", (request: typeof ReadBoard.Encoded) =>
          decodeReadBoard(request).pipe(
            Effect.orDie,
            Effect.flatMap(readBoard),
            BoardOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        startSession: call(
          "StartSession",
          (command: typeof StartSession.Encoded) =>
            decodeStartSession(command).pipe(
              Effect.orDie,
              Effect.flatMap(startSession),
              StartedSessionOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        moveSession: call(
          "MoveSession",
          (command: typeof MoveSession.Encoded) =>
            decodeMoveSession(command).pipe(
              Effect.orDie,
              Effect.flatMap(moveSession),
              MovedSessionOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        stopSession: call(
          "StopSession",
          (command: typeof StopSession.Encoded) =>
            decodeStopSession(command).pipe(
              Effect.orDie,
              Effect.flatMap(stopSession),
              StoppedSessionOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        readSessionTimes: call(
          "ReadSessionTimes",
          (request: typeof ReadSessionTimes.Encoded) =>
            decodeReadSessionTimes(request).pipe(
              Effect.orDie,
              Effect.flatMap(readSessionTimes),
              SessionTimesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        overrideSessionTimes: call(
          "OverrideSessionTimes",
          (command: typeof OverrideSessionTimes.Encoded) =>
            decodeOverrideSessionTimes(command).pipe(
              Effect.orDie,
              Effect.flatMap(overrideSessionTimes),
              SessionTimesOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Reserved flag call answers an encoded outcome: its value, or why it was refused. */
        reserveTable: call(
          "ReserveTable",
          (command: typeof ReserveTable.Encoded) =>
            decodeReserveTable(command).pipe(
              Effect.orDie,
              Effect.flatMap(reserveTable),
              ReservedTableOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        clearReservation: call(
          "ClearReservation",
          (command: typeof ClearReservation.Encoded) =>
            decodeClearReservation(command).pipe(
              Effect.orDie,
              Effect.flatMap(clearTableReservation),
              ClearedReservationOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Order call answers an encoded outcome: its value, or why it was refused. */
        readSessionOrders: call(
          "ReadSessionOrders",
          (request: typeof ReadSessionOrders.Encoded) =>
            decodeReadSessionOrders(request).pipe(
              Effect.orDie,
              Effect.flatMap(readSessionOrders),
              BillOrdersOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        addOrder: call("AddOrder", (command: typeof AddOrder.Encoded) =>
          decodeAddOrder(command).pipe(
            Effect.orDie,
            Effect.flatMap(addOrder),
            BillOrdersOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        voidOrder: call("VoidOrder", (command: typeof VoidOrder.Encoded) =>
          decodeVoidOrder(command).pipe(
            Effect.orDie,
            Effect.flatMap(voidOrder),
            BillOrdersOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        readCounterSaleOrders: call(
          "ReadCounterSaleOrders",
          (request: typeof ReadCounterSaleOrders.Encoded) =>
            decodeReadCounterSaleOrders(request).pipe(
              Effect.orDie,
              Effect.flatMap(readCounterSaleOrders),
              BillOrdersOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        addCounterSaleOrder: call(
          "AddCounterSaleOrder",
          (command: typeof AddCounterSaleOrder.Encoded) =>
            decodeAddCounterSaleOrder(command).pipe(
              Effect.orDie,
              Effect.flatMap(addCounterSaleOrder),
              BillOrdersOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Bill read answers an encoded outcome: the Bill, or why it was refused. */
        readSessionBill: call(
          "ReadSessionBill",
          (request: typeof ReadSessionBill.Encoded) =>
            decodeReadSessionBill(request).pipe(
              Effect.orDie,
              Effect.flatMap(readSessionBill),
              BillViewOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        readCounterSaleBill: call(
          "ReadCounterSaleBill",
          (request: typeof ReadCounterSaleBill.Encoded) =>
            decodeReadCounterSaleBill(request).pipe(
              Effect.orDie,
              Effect.flatMap(readCounterSaleBill),
              BillViewOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Gives, changes or takes off a Bill's discount, and answers the Bill. */
        applyDiscount: call(
          "ApplyDiscount",
          (command: typeof ApplyDiscount.Encoded) =>
            decodeApplyDiscount(command).pipe(
              Effect.orDie,
              Effect.flatMap(applyDiscount),
              BillViewOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Changes an Order's price or quantity, and answers the Bill. */
        overrideOrder: call(
          "OverrideOrder",
          (command: typeof OverrideOrder.Encoded) =>
            decodeOverrideOrder(command).pipe(
              Effect.orDie,
              Effect.flatMap(overrideOrder),
              BillViewOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Changes a Line's amount, and answers the Bill. */
        overrideLine: call(
          "OverrideLine",
          (command: typeof OverrideLine.Encoded) =>
            decodeOverrideLine(command).pipe(
              Effect.orDie,
              Effect.flatMap(overrideLine),
              BillViewOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Records the Payments and closes the Bill, and answers it paid. */
        payBill: call("PayBill", (command: typeof PayBill.Encoded) =>
          decodePayBill(command).pipe(
            Effect.orDie,
            Effect.flatMap(payBill),
            BillViewOutcome.to,
            afterCall,
            Effect.provide(services)
          )
        ),
        /** Each Balance owed call answers an encoded outcome: its value, or why it was refused. */
        listBalancesOwed: call(
          "ListBalancesOwed",
          (request: typeof ListBalancesOwed.Encoded) =>
            decodeListBalancesOwed(request).pipe(
              Effect.orDie,
              Effect.flatMap(listBalancesOwed),
              BalancesOwedOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        collectBalanceOwed: call(
          "CollectBalanceOwed",
          (command: typeof CollectBalanceOwed.Encoded) =>
            decodeCollectBalanceOwed(command).pipe(
              Effect.orDie,
              Effect.flatMap(collectBalanceOwed),
              BalanceOwedOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        writeOffBalanceOwed: call(
          "WriteOffBalanceOwed",
          (command: typeof WriteOffBalanceOwed.Encoded) =>
            decodeWriteOffBalanceOwed(command).pipe(
              Effect.orDie,
              Effect.flatMap(writeOffBalanceOwed),
              BalanceOwedOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Correction call answers an encoded outcome: its value, or why it was refused. */
        listPaidBills: call(
          "ListPaidBills",
          (request: typeof ListPaidBills.Encoded) =>
            decodeListPaidBills(request).pipe(
              Effect.orDie,
              Effect.flatMap(listPaidBills),
              PaidBillsOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        correctBill: call(
          "CorrectBill",
          (command: typeof CorrectBill.Encoded) =>
            decodeCorrectBill(command).pipe(
              Effect.orDie,
              Effect.flatMap(correctBill),
              CorrectedBillOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** The Business days a report covers: its value, or why it was refused. */
        readReportDays: call(
          "ReadReportDays",
          (request: typeof ReadReportDays.Encoded) =>
            decodeReadReportDays(request).pipe(
              Effect.orDie,
              Effect.flatMap(readReportDays),
              ReportDaysOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Each Counter sale call answers an encoded outcome: its value, or why it was refused. */
        startCounterSale: call(
          "StartCounterSale",
          (command: typeof StartCounterSale.Encoded) =>
            decodeStartCounterSale(command).pipe(
              Effect.orDie,
              Effect.flatMap(startCounterSale),
              StartedCounterSaleOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        cancelCounterSale: call(
          "CancelCounterSale",
          (command: typeof CancelCounterSale.Encoded) =>
            decodeCancelCounterSale(command).pipe(
              Effect.orDie,
              Effect.flatMap(cancelCounterSale),
              CancelledCounterSaleOutcome.to,
              afterCall,
              Effect.provide(services)
            )
        ),
        /** Cron's wake for a Venue that D1 lists with old unsent Events. */
        resendEvents: call(
          "ResendEvents",
          (request: typeof ResendEvents.Encoded) =>
            decodeResendEvents(request).pipe(
              Effect.flatMap(resendEvents),
              Effect.provide(services),
              Effect.orDie
            )
        ),
        /** Sends unsent Events to the queue, then catches D1 up. */
        alarm: () =>
          WideEvent.job(
            "alarm",
            {},
            runAlarm().pipe(
              Effect.provide(services),
              Effect.catchCause((cause) =>
                Effect.logError("The VenueObject alarm failed", cause)
              )
            )
          ),
      };
    });
  }).pipe(
    Effect.provide([
      Cloudflare.D1.QueryDatabaseBinding,
      Cloudflare.Queues.WriteQueueBinding,
    ])
  )
) {}
