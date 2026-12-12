import type { UserId } from "@qulo/domain";
import {
  Clock,
  DateTime,
  Option,
  Effect,
  Layer,
  ManagedRuntime,
  Ref,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { afterEach } from "vite-plus/test";

import type {
  CollectBalanceOwed,
  ListBalancesOwed,
  WriteOffBalanceOwed,
} from "../../src/venue/balance-owed-commands.ts";
import * as BalancesOwed from "../../src/venue/balance-owed-commands.ts";
import type {
  ApplyDiscount,
  OverrideLine,
  OverrideOrder,
  PayBill,
  ReadCounterSaleBill,
  ReadSessionBill,
} from "../../src/venue/bill-commands.ts";
import * as Bills from "../../src/venue/bill-commands.ts";
import { BoardCache } from "../../src/venue/board-cache.ts";
import type { WatchBoard } from "../../src/venue/board-feed.ts";
import {
  BoardWatchers,
  flushBoard,
  watchBoard,
} from "../../src/venue/board-feed.ts";
import type {
  ChangeSettings,
  CreateVenue,
  ReadSettings,
} from "../../src/venue/commands.ts";
import * as Commands from "../../src/venue/commands.ts";
import type {
  CorrectBill,
  ListPaidBills,
} from "../../src/venue/correction-commands.ts";
import * as Corrections from "../../src/venue/correction-commands.ts";
import type {
  CancelCounterSale,
  StartCounterSale,
} from "../../src/venue/counter-sale-commands.ts";
import * as CounterSales from "../../src/venue/counter-sale-commands.ts";
import * as D1Rows from "../../src/venue/d1-rows.ts";
import type { DeleteVenue } from "../../src/venue/delete-venue.ts";
import * as Deletion from "../../src/venue/delete-venue.ts";
import * as Demo from "../../src/venue/demo-commands.ts";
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
  ArchiveMenuCategory,
  ArchiveMenuItem,
  ListMenu,
  ReorderMenuCategories,
  ReorderMenuItems,
  SaveMenuCategory,
  SaveMenuItem,
  SetMenuItemAvailability,
} from "../../src/venue/menu-commands.ts";
import * as Menu from "../../src/venue/menu-commands.ts";
import type {
  AddCounterSaleOrder,
  AddOrder,
  ReadCounterSaleOrders,
  ReadSessionOrders,
  VoidOrder,
} from "../../src/venue/order-commands.ts";
import * as Orders from "../../src/venue/order-commands.ts";
import type { ResendEvents } from "../../src/venue/outbox.ts";
import * as Outbox from "../../src/venue/outbox.ts";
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
import type { ReadReportDays } from "../../src/venue/report-commands.ts";
import * as Reports from "../../src/venue/report-commands.ts";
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
  MoveSession,
  OverrideSessionTimes,
  ReadBoard,
  ReadSessionTimes,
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
import * as WideEvent from "../../src/wide-event.ts";
import type { EventQueueStandIn } from "./event-queue.ts";
import { makeEventQueue } from "./event-queue.ts";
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
 * in-memory SQLite for its storage, the given in-memory D1 and an in-memory
 * queue. The alarm records each time it was asked to wake, and keeps the
 * earliest as the one set, as the real object's does. It runs only when the
 * test calls `alarm`. Erasing drops every table, as `deleteAll()` does, and
 * forgets the alarm.
 */
export const makeVenueObject = (
  d1: ReturnType<typeof makeDatabase>,
  queue: EventQueueStandIn = makeEventQueue()
) => {
  const storage = makeVenueStorage();
  // Every wake asked for, in order.
  const alarms: DateTime.Utc[] = [];
  // The alarm set: the earliest wake asked for since it last ran.
  const pending = { at: Option.none<DateTime.Utc>() };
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
    pending.at = Option.none();
    state.erased = true;
  };

  // The tablets' Board sockets, as the object's hibernatable WebSockets.
  // Hibernation keeps them; only `close` ends one.
  const sockets: BoardSocketStandIn[] = [];

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      storage.layer,
      Layer.merge(D1Rows.layer, Outbox.outboxesBehindLayer).pipe(
        Layer.provide(d1.layer)
      ),
      queue.layer,
      Layer.succeed(Commands.VenueAlarm)({
        wakeAt: (at) =>
          Effect.sync(() => {
            alarms.push(at);

            if (
              Option.isNone(pending.at) ||
              DateTime.isLessThan(at, pending.at.value)
            ) {
              pending.at = Option.some(at);
            }
          }),
      }),
      Layer.succeed(Commands.VenueStorage)({
        erase: Effect.sync(erase),
        erased: Effect.sync(() => state.erased),
      }),
      Layer.succeed(Clock.Clock)(clock),
      SecureRandom.layerWebCrypto,
      BoardCache.layer,
      Layer.succeed(BoardWatchers)({
        all: Effect.sync(() =>
          sockets.flatMap((socket) =>
            socket.closed === null
              ? [
                  {
                    userId: Option.some(socket.userId),
                    send: (text: string) =>
                      Effect.sync(() => {
                        socket.received.push(text);
                      }),
                    close: (code: number, reason: string) =>
                      Effect.sync(() => {
                        socket.closed = { code, reason };
                      }),
                  },
                ]
              : []
          )
        ),
      })
    )
  );

  disposers.push(runtime.dispose);

  // Each call's log line, as the real object writes it.
  const logLines: WideEvent.Line[] = [];

  /**
   * Runs a call as the real object does: then pays what it owes the Board,
   * and writes the call's log line.
   */
  const run = async <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ManagedRuntime.ManagedRuntime.Services<typeof runtime>
    >
  ) =>
    await runtime.runPromise(
      WideEvent.command(
        "call",
        undefined,
        Effect.ensuring(effect, flushBoard())
      ).pipe(
        Effect.provideService(WideEvent.CurrentSink, (level, line) => {
          logLines.push({ level, line });
        })
      )
    );

  return {
    sqlite: storage.sqlite,
    logLines,
    alarms,
    /** The alarm set now, if any. */
    nextAlarm: () => pending.at,
    queue,
    /** Whether the object erased its storage. */
    erased: () => state.erased,
    createVenue: async (command: CreateVenue) =>
      await run(Commands.createVenue(command)),
    createDemoVenue: async (command: Demo.CreateDemoVenue) =>
      await run(Demo.createDemoVenue(command)),
    /** The encoded outcome, as the real object answers over RPC. */
    getSettings: async (request: ReadSettings) =>
      await run(Commands.toSettingsOutcome(Commands.readSettings(request))),
    /** The encoded outcome, as the real object answers over RPC. */
    changeSettings: async (command: ChangeSettings) =>
      await run(Commands.toSettingsOutcome(Commands.changeSettings(command))),
    /** Each invite call answers its encoded outcome, as the real object does. */
    inviteMember: async (command: InviteMember) =>
      await run(Invites.InvitedOutcome.to(Invites.inviteMember(command))),
    listInvites: async (request: ListInvites) =>
      await run(Invites.PendingInvitesOutcome.to(Invites.listInvites(request))),
    revokeInvite: async (command: RevokeInvite) =>
      await run(Invites.RevokedOutcome.to(Invites.revokeInvite(command))),
    previewInvite: async (request: PreviewInvite) =>
      await run(Invites.PreviewOutcome.to(Invites.previewInvite(request))),
    acceptInvite: async (command: AcceptInvite) =>
      await run(Invites.JoinedOutcome.to(Invites.acceptInvite(command))),
    /** Each Role call answers its encoded outcome, as the real object does. */
    listRoles: async (request: ListRoles) =>
      await run(Roles.RolesOutcome.to(Roles.listRoles(request))),
    saveRole: async (command: SaveRole) =>
      await run(Roles.SavedRoleOutcome.to(Roles.saveRole(command))),
    deleteRole: async (command: DeleteRole) =>
      await run(Roles.DeletedRoleOutcome.to(Roles.deleteRole(command))),
    /** Each Member call answers its encoded outcome, as the real object does. */
    listMembers: async (request: ListMembers) =>
      await run(Members.MembersOutcome.to(Members.listMembers(request))),
    changeMemberRole: async (command: ChangeMemberRole) =>
      await run(Members.MemberOutcome.to(Members.changeMemberRole(command))),
    removeMember: async (command: RemoveMember) =>
      await run(Members.MemberOutcome.to(Members.removeMember(command))),
    leaveVenue: async (command: LeaveVenue) =>
      await run(Members.MemberOutcome.to(Members.leaveVenue(command))),
    handOverOwner: async (command: HandOverOwner) =>
      await run(Members.MemberOutcome.to(Members.handOverOwner(command))),
    /** The encoded outcome, as the real object answers over RPC. */
    deleteVenue: async (command: DeleteVenue) =>
      await run(Deletion.DeletedVenueOutcome.to(Deletion.deleteVenue(command))),
    expireDemoVenue: async (command: Deletion.ExpireDemoVenue) =>
      await run(Deletion.expireDemoVenue(command)),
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
      await run(Sessions.BoardOutcome.to(Sessions.readBoard(request))),
    startSession: async (command: StartSession) =>
      await run(
        Sessions.StartedSessionOutcome.to(Sessions.startSession(command))
      ),
    moveSession: async (command: MoveSession) =>
      await run(Sessions.MovedSessionOutcome.to(Sessions.moveSession(command))),
    stopSession: async (command: StopSession) =>
      await run(
        Sessions.StoppedSessionOutcome.to(Sessions.stopSession(command))
      ),
    readSessionTimes: async (request: ReadSessionTimes) =>
      await run(
        Sessions.SessionTimesOutcome.to(Sessions.readSessionTimes(request))
      ),
    overrideSessionTimes: async (command: OverrideSessionTimes) =>
      await run(
        Sessions.SessionTimesOutcome.to(Sessions.overrideSessionTimes(command))
      ),
    /** Each Reserved flag call answers its encoded outcome, as the real object does. */
    reserveTable: async (command: ReserveTable) =>
      await run(
        Reservations.ReservedTableOutcome.to(Reservations.reserveTable(command))
      ),
    clearReservation: async (command: ClearReservation) =>
      await run(
        Reservations.ClearedReservationOutcome.to(
          Reservations.clearTableReservation(command)
        )
      ),
    /** Each Table call answers its encoded outcome, as the real object does. */
    listTables: async (request: ListTables) =>
      await run(Tables.TablesOutcome.to(Tables.listTables(request))),
    saveTableType: async (command: SaveTableType) =>
      await run(Tables.SavedTableTypeOutcome.to(Tables.saveTableType(command))),
    archiveTableType: async (command: ArchiveTableType) =>
      await run(
        Tables.ArchivedTableTypeOutcome.to(Tables.archiveTableType(command))
      ),
    saveTable: async (command: SaveTable) =>
      await run(Tables.SavedTableOutcome.to(Tables.saveTable(command))),
    archiveTable: async (command: ArchiveTable) =>
      await run(Tables.ArchivedTableOutcome.to(Tables.archiveTable(command))),
    reorderTables: async (command: ReorderTables) =>
      await run(Tables.OrderedTablesOutcome.to(Tables.reorderTables(command))),
    /** Each Package call answers its encoded outcome, as the real object does. */
    listPackages: async (request: ListPackages) =>
      await run(Packages.PackagesOutcome.to(Packages.listPackages(request))),
    savePackage: async (command: SavePackage) =>
      await run(Packages.SavedPackageOutcome.to(Packages.savePackage(command))),
    archivePackage: async (command: ArchivePackage) =>
      await run(
        Packages.ArchivedPackageOutcome.to(Packages.archivePackage(command))
      ),
    /** Each Menu call answers its encoded outcome, as the real object does. */
    listMenu: async (request: ListMenu) =>
      await run(Menu.MenuOutcome.to(Menu.listMenu(request))),
    saveMenuCategory: async (command: SaveMenuCategory) =>
      await run(
        Menu.SavedMenuCategoryOutcome.to(Menu.saveMenuCategory(command))
      ),
    archiveMenuCategory: async (command: ArchiveMenuCategory) =>
      await run(
        Menu.ArchivedMenuCategoryOutcome.to(Menu.archiveMenuCategory(command))
      ),
    reorderMenuCategories: async (command: ReorderMenuCategories) =>
      await run(
        Menu.OrderedMenuCategoriesOutcome.to(
          Menu.reorderMenuCategories(command)
        )
      ),
    saveMenuItem: async (command: SaveMenuItem) =>
      await run(Menu.SavedMenuItemOutcome.to(Menu.saveMenuItem(command))),
    archiveMenuItem: async (command: ArchiveMenuItem) =>
      await run(Menu.ArchivedMenuItemOutcome.to(Menu.archiveMenuItem(command))),
    reorderMenuItems: async (command: ReorderMenuItems) =>
      await run(
        Menu.OrderedMenuItemsOutcome.to(Menu.reorderMenuItems(command))
      ),
    setMenuItemAvailability: async (command: SetMenuItemAvailability) =>
      await run(
        Menu.SavedMenuItemOutcome.to(Menu.setMenuItemAvailability(command))
      ),
    /** Each Rate call answers its encoded outcome, as the real object does. */
    listRates: async (request: ListRates) =>
      await run(Rates.RatesOutcome.to(Rates.listRates(request))),
    saveRateRules: async (command: SaveRateRules) =>
      await run(Rates.SavedRatesOutcome.to(Rates.saveRateRules(command))),
    saveSpecialDate: async (command: SaveSpecialDate) =>
      await run(Rates.SavedRatesOutcome.to(Rates.saveSpecialDate(command))),
    removeSpecialDate: async (command: RemoveSpecialDate) =>
      await run(Rates.SavedRatesOutcome.to(Rates.removeSpecialDate(command))),
    /** Each Order call answers its encoded outcome, as the real object does. */
    readSessionOrders: async (request: ReadSessionOrders) =>
      await run(Orders.BillOrdersOutcome.to(Orders.readSessionOrders(request))),
    addOrder: async (command: AddOrder) =>
      await run(Orders.BillOrdersOutcome.to(Orders.addOrder(command))),
    voidOrder: async (command: VoidOrder) =>
      await run(Orders.BillOrdersOutcome.to(Orders.voidOrder(command))),
    readCounterSaleOrders: async (request: ReadCounterSaleOrders) =>
      await run(
        Orders.BillOrdersOutcome.to(Orders.readCounterSaleOrders(request))
      ),
    addCounterSaleOrder: async (command: AddCounterSaleOrder) =>
      await run(
        Orders.BillOrdersOutcome.to(Orders.addCounterSaleOrder(command))
      ),
    /** Each Bill read answers its encoded outcome, as the real object does. */
    readSessionBill: async (request: ReadSessionBill) =>
      await run(Bills.BillViewOutcome.to(Bills.readSessionBill(request))),
    readCounterSaleBill: async (request: ReadCounterSaleBill) =>
      await run(Bills.BillViewOutcome.to(Bills.readCounterSaleBill(request))),
    applyDiscount: async (command: ApplyDiscount) =>
      await run(Bills.BillViewOutcome.to(Bills.applyDiscount(command))),
    overrideOrder: async (command: OverrideOrder) =>
      await run(Bills.BillViewOutcome.to(Bills.overrideOrder(command))),
    overrideLine: async (command: OverrideLine) =>
      await run(Bills.BillViewOutcome.to(Bills.overrideLine(command))),
    payBill: async (command: PayBill) =>
      await run(Bills.BillViewOutcome.to(Bills.payBill(command))),
    /** Each Balance owed call answers its encoded outcome, as the real object does. */
    listBalancesOwed: async (request: ListBalancesOwed) =>
      await run(
        BalancesOwed.BalancesOwedOutcome.to(
          BalancesOwed.listBalancesOwed(request)
        )
      ),
    collectBalanceOwed: async (command: CollectBalanceOwed) =>
      await run(
        BalancesOwed.BalanceOwedOutcome.to(
          BalancesOwed.collectBalanceOwed(command)
        )
      ),
    writeOffBalanceOwed: async (command: WriteOffBalanceOwed) =>
      await run(
        BalancesOwed.BalanceOwedOutcome.to(
          BalancesOwed.writeOffBalanceOwed(command)
        )
      ),
    /** Each Correction call answers its encoded outcome, as the real object does. */
    listPaidBills: async (request: ListPaidBills) =>
      await run(
        Corrections.PaidBillsOutcome.to(Corrections.listPaidBills(request))
      ),
    correctBill: async (command: CorrectBill) =>
      await run(
        Corrections.CorrectedBillOutcome.to(Corrections.correctBill(command))
      ),
    /** The Business days a report covers, as the real object answers them. */
    readReportDays: async (request: ReadReportDays) =>
      await run(Reports.ReportDaysOutcome.to(Reports.readReportDays(request))),
    /** Each Counter sale call answers its encoded outcome, as the real object does. */
    startCounterSale: async (command: StartCounterSale) =>
      await run(
        CounterSales.StartedCounterSaleOutcome.to(
          CounterSales.startCounterSale(command)
        )
      ),
    cancelCounterSale: async (command: CancelCounterSale) =>
      await run(
        CounterSales.CancelledCounterSaleOutcome.to(
          CounterSales.cancelCounterSale(command)
        )
      ),
    /** The Board sockets the object accepted, open or closed. */
    sockets,
    /**
     * Opens a Board socket as the object's `fetch` does: the socket is
     * accepted, with the whole Board as its first message, only if the
     * object's own tables let the User see the Board. Otherwise it answers
     * the refusal's tag.
     */
    watch: async (request: WatchBoard) => {
      const first = await run(Effect.result(watchBoard(request)));

      if (first._tag === "Failure") {
        return { refused: first.failure._tag } as const;
      }

      const socket: BoardSocketStandIn = {
        userId: request.actorId,
        received: [first.success],
        closed: null,
      };

      sockets.push(socket);

      return { socket } as const;
    },
    /**
     * Drops the object's memory, as hibernation or eviction does. The sockets
     * stay open, and the next read builds the Board again from SQLite.
     */
    hibernate: async () => {
      await runtime.runPromise(
        Effect.gen(function* () {
          const cache = yield* BoardCache;

          yield* Ref.set(cache.snapshot, Option.none());
        })
      );
    },
    /** Every SQL statement the object ran, in order. */
    statements: storage.statements,
    /**
     * What the real object's alarm runs. The alarm set is used up as it
     * starts, so a wake asked for while it runs sets the next one.
     */
    alarm: async () => {
      pending.at = Option.none();
      await run(Outbox.runAlarm());
    },
    /** Cron's wake, as the real object answers it. */
    resendEvents: async (request: ResendEvents) => {
      await run(Outbox.resendEvents(request));
    },
  };
};

export type VenueObjectStandIn = ReturnType<typeof makeVenueObject>;

/** A tablet's Board socket in the stand-in object. */
export interface BoardSocketStandIn {
  readonly userId: UserId;
  /** Each message the object sent, as text. */
  readonly received: string[];
  closed: { readonly code: number; readonly reason: string } | null;
}
