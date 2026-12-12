import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

import * as Domain from "@qulo/domain";
import { suggestedVenueSettings, VenueEvent, weekdays } from "@qulo/domain";
import { Arbitrary, DateTime, Effect, Option, Predicate, Schema } from "effect";
import * as Str from "effect/String";
import { describe, expect, it } from "vite-plus/test";

import {
  CollectBalanceOwed,
  ListBalancesOwed,
  WriteOffBalanceOwed,
} from "../src/venue/balance-owed-commands.ts";
import {
  ApplyDiscount,
  OverrideLine,
  OverrideOrder,
  PayBill,
  ReadCounterSaleBill,
  ReadSessionBill,
} from "../src/venue/bill-commands.ts";
import { WatchBoard } from "../src/venue/board-feed.ts";
import {
  ChangeSettings,
  CreateVenue,
  EventRow,
  ReadSettings,
  sendDelay,
  toEventRow,
} from "../src/venue/commands.ts";
import {
  CorrectBill,
  ListPaidBills,
} from "../src/venue/correction-commands.ts";
import {
  CancelCounterSale,
  StartCounterSale,
} from "../src/venue/counter-sale-commands.ts";
import { DeleteVenue, ExpireDemoVenue } from "../src/venue/delete-venue.ts";
import { CreateDemoVenue } from "../src/venue/demo-commands.ts";
import {
  AcceptInvite,
  InviteMember,
  ListInvites,
  PreviewInvite,
  RevokeInvite,
} from "../src/venue/invite-commands.ts";
import {
  ChangeMemberRole,
  HandOverOwner,
  LeaveVenue,
  ListMembers,
  RemoveMember,
} from "../src/venue/member-commands.ts";
import {
  ArchiveMenuCategory,
  ArchiveMenuItem,
  ListMenu,
  ReorderMenuCategories,
  ReorderMenuItems,
  SaveMenuCategory,
  SaveMenuItem,
  SetMenuItemAvailability,
} from "../src/venue/menu-commands.ts";
import {
  AddCounterSaleOrder,
  AddOrder,
  ReadCounterSaleOrders,
  ReadSessionOrders,
  VoidOrder,
} from "../src/venue/order-commands.ts";
import {
  ArchivePackage,
  ListPackages,
  SavePackage,
} from "../src/venue/package-commands.ts";
import {
  ListRates,
  RemoveSpecialDate,
  SaveRateRules,
  SaveSpecialDate,
} from "../src/venue/rate-commands.ts";
import { ReadReportDays } from "../src/venue/report-commands.ts";
import {
  ClearReservation,
  ReserveTable,
} from "../src/venue/reservation-commands.ts";
import { DeleteRole, ListRoles, SaveRole } from "../src/venue/role-commands.ts";
import {
  MoveSession,
  OverrideSessionTimes,
  ReadBoard,
  ReadSessionTimes,
  StartSession,
  StopSession,
} from "../src/venue/session-commands.ts";
import {
  ArchiveTable,
  ArchiveTableType,
  ListTables,
  ReorderTables,
  SaveTable,
  SaveTableType,
} from "../src/venue/table-commands.ts";
import type { VenueObject } from "../src/venue/venue-object.ts";
import { seedMember } from "./support/members.ts";
import { makeDatabase } from "./support/sqlite-d1.ts";
import { makeVenueStorage } from "./support/sqlite-do.ts";
import type { VenueObjectStandIn } from "./support/venue-object.ts";
import { makeVenueObject } from "./support/venue-object.ts";

/**
 * Every call the VenueObject answers, but `ping`, which touches nothing,
 * `alarm`, which sends Events on and catches D1 up, and `resendEvents`,
 * cron's wake for the alarm. Taken from the VenueObject's own methods, so a
 * new Command fails type checking below until it has a case. The sending is
 * tested in `send-events.test.ts`.
 */
type Call = Exclude<keyof VenueObject, "ping" | "alarm" | "resendEvents">;

const venueId = "venue-1";
const ana = "user-ana";
const budi = "user-budi";
const cici = "user-cici";

const users = [
  [ana, "ana@example.com"],
  [budi, "budi@example.com"],
  [cici, "cici@example.com"],
] as const;

const suggested = Schema.encodeSync(Domain.VenueSettings)(
  suggestedVenueSettings
);

/** One rate for the whole week. */
const allWeek = (hourlyRate: number) => [
  { days: weekdays, start: 0, end: 0, hourlyRate },
];

/** One VenueObject, its D1, and a way to find the ids it made. */
interface World {
  readonly d1: ReturnType<typeof makeDatabase>;
  readonly venue: VenueObjectStandIn;
  /**
   * The `id` of the first row the query finds in the object. It keeps each
   * answer, so a call made twice sends the same Command twice.
   */
  readonly idOf: (query: string, ...params: string[]) => string;
}

/** What a VenueObject call answers: its value, or why it was refused. */
interface Outcome {
  readonly _tag: string;
}

const isSuccess = (outcome: Outcome) =>
  outcome._tag === "Done" || outcome._tag === "Settings";

/** Fails the test unless a setup call succeeded. */
const done = (outcome: Outcome) => {
  if (!isSuccess(outcome)) {
    throw new Error(`Setup was refused: ${JSON.stringify(outcome)}`);
  }
};

/** A row of a query for one id, such as `SELECT id FROM tables`. */
const decodeIdRow = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String })
);

/** Ana's object, with no Venue yet. D1 knows Ana, Budi and Cici. */
const blankWorld = (): World => {
  const d1 = makeDatabase();

  for (const [id, email] of users) {
    d1.sqlite
      .prepare(
        "INSERT INTO users (id, email, created_at) VALUES (?, ?, '2026-12-11T00:00:00Z')"
      )
      .run(id, email);
  }

  const venue = makeVenueObject(d1);

  // 16:00 on Friday 11 December 2026 in Jakarta.
  venue.clock.set("2026-12-11T09:00:00Z");

  const found = new Map<string, string>();

  const idOf = (query: string, ...params: string[]) => {
    const key = JSON.stringify([query, params]);
    const known = found.get(key);

    if (known !== undefined) {
      return known;
    }

    const { id } = decodeIdRow(venue.sqlite.prepare(query).get(...params));

    found.set(key, id);

    return id;
  };

  return { d1, venue, idOf };
};

const createRackAndRoll = (correlationId: string) =>
  Schema.decodeSync(CreateVenue)({
    venueId,
    actorId: ana,
    correlationId,
    ownsAVenue: false,
    name: "Rack & Roll",
    settings: suggested,
    tableTypes: [
      { name: "Regular", tables: ["1", "2", "3", "4"], hourlyRate: 30_000 },
      { name: "Spare", tables: [], hourlyRate: 30_000 },
    ],
  });

/** The Session on Table 4, awaiting payment. */
const stoppedSessionId = (world: World) =>
  world.idOf(
    "SELECT s.session_id AS id FROM segments s JOIN tables t ON t.id = s.table_id WHERE t.name = '4'"
  );

/**
 * Rack & Roll, set up so every Command has something to act on. Ana is the
 * Owner and Budi a Cashier. Cici has a pending Invite. Regular has Tables 1
 * to 4, a Package and a Special date, and Spare has no Tables. The Floor
 * Role has no holders. A Session runs on Table 1 since 30 minutes ago, and
 * Table 2 is Reserved. The Menu has Drinks, with Iced tea and Coffee, and
 * Seasonal, with no Menu items. The Session's Bill has one Coffee. A
 * Counter sale, "Bar", is open with no Orders. A Session on Table 4 played
 * 30 minutes and is awaiting payment. A Counter sale, "Tab", had a Coffee
 * and is paid with Rp2,000 in cash, leaving Dodi a Balance owed of Rp10,000.
 */
const rackAndRoll = async (): Promise<World> => {
  const world = blankWorld();
  const { d1, venue, idOf } = world;

  await venue.createVenue(createRackAndRoll("setup"));

  seedMember({
    venueObject: venue.sqlite,
    d1: d1.sqlite,
    venueId,
    userId: budi,
    roleName: "Cashier",
  });

  const regular = idOf("SELECT id FROM table_types WHERE name = 'Regular'");
  const base = { venueId, actorId: ana, correlationId: "setup" };

  done(
    await venue.saveRole(
      Schema.decodeSync(SaveRole)({
        ...base,
        roleId: null,
        name: "Floor",
        permissions: ["start-sessions"],
      })
    )
  );
  done(
    await venue.inviteMember(
      Schema.decodeSync(InviteMember)({
        ...base,
        email: "cici@example.com",
        roleId: idOf("SELECT id FROM roles WHERE name = 'Cashier'"),
        tokenHash: "token-of-cici",
        sealedToken: "sealed-token-of-cici",
        invitedUserId: cici,
      })
    )
  );
  done(
    await venue.savePackage(
      Schema.decodeSync(SavePackage)({
        ...base,
        packageId: null,
        input: {
          name: "2 hours",
          tableTypeId: regular,
          minutes: 120,
          price: 50_000,
          hourlyRate: 20_000,
        },
      })
    )
  );
  done(
    await venue.saveSpecialDate(
      Schema.decodeSync(SaveSpecialDate)({
        ...base,
        tableTypeId: regular,
        specialDateId: null,
        date: "2026-12-25",
        name: "Christmas",
        windows: [{ start: 0, end: 0, hourlyRate: 40_000 }],
      })
    )
  );
  done(
    await venue.startSession(
      Schema.decodeSync(StartSession)({
        ...base,
        tableId: idOf("SELECT id FROM tables WHERE name = '1'"),
        packageId: null,
      })
    )
  );
  done(
    await venue.startSession(
      Schema.decodeSync(StartSession)({
        ...base,
        tableId: idOf("SELECT id FROM tables WHERE name = '4'"),
        packageId: null,
      })
    )
  );
  done(
    await venue.reserveTable(
      Schema.decodeSync(ReserveTable)({
        ...base,
        tableId: idOf("SELECT id FROM tables WHERE name = '2'"),
        note: "Budi, 20:00",
      })
    )
  );

  for (const name of ["Drinks", "Seasonal"]) {
    done(
      // oxlint-disable-next-line no-await-in-loop -- in order, so Drinks comes first
      await venue.saveMenuCategory(
        Schema.decodeSync(SaveMenuCategory)({
          ...base,
          menuCategoryId: null,
          name,
        })
      )
    );
  }

  for (const [name, price] of [
    ["Iced tea", 8000],
    ["Coffee", 12_000],
  ] as const) {
    done(
      // oxlint-disable-next-line no-await-in-loop -- in order, so Iced tea comes first
      await venue.saveMenuItem(
        Schema.decodeSync(SaveMenuItem)({
          ...base,
          menuItemId: null,
          input: {
            name,
            menuCategoryId: idOf(
              "SELECT id FROM menu_categories WHERE name = 'Drinks'"
            ),
            price,
          },
        })
      )
    );
  }

  done(
    await venue.addOrder(
      Schema.decodeSync(AddOrder)({
        ...base,
        sessionId: idOf("SELECT id FROM sessions"),
        menuItemId: idOf("SELECT id FROM menu_items WHERE name = 'Coffee'"),
        quantity: 1,
        note: null,
      })
    )
  );
  done(
    await venue.startCounterSale(
      Schema.decodeSync(StartCounterSale)({ ...base, label: "Bar" })
    )
  );

  venue.clock.advance(30);

  done(
    await venue.stopSession(
      Schema.decodeSync(StopSession)({
        ...base,
        sessionId: stoppedSessionId(world),
      })
    )
  );
  done(
    await venue.startCounterSale(
      Schema.decodeSync(StartCounterSale)({ ...base, label: "Tab" })
    )
  );

  const tab = idOf("SELECT id FROM bills WHERE label = 'Tab'");

  done(
    await venue.addCounterSaleOrder(
      Schema.decodeSync(AddCounterSaleOrder)({
        ...base,
        billId: tab,
        menuItemId: idOf("SELECT id FROM menu_items WHERE name = 'Coffee'"),
        quantity: 1,
        note: null,
      })
    )
  );
  done(
    await venue.payBill(
      Schema.decodeSync(PayBill)({
        ...base,
        billId: tab,
        total: 12_000,
        payments: [{ method: "Cash", amount: 2000 }],
        tip: 0,
        shortfall: { kind: "balance-owed", customerName: "Dodi", note: null },
      })
    )
  );

  return world;
};

/** The open Counter sale's Bill. */
const counterSaleId = (world: World) =>
  world.idOf("SELECT id FROM bills WHERE label = 'Bar'");

/** Dodi's Balance owed, Rp10,000 left of the paid Counter sale "Tab". */
const balanceOwedId = (world: World) =>
  world.idOf("SELECT id FROM balances_owed");

const tableId = (world: World, name: string) =>
  world.idOf("SELECT id FROM tables WHERE name = ?", name);

const tableTypeId = (world: World, name: string) =>
  world.idOf("SELECT id FROM table_types WHERE name = ?", name);

const roleId = (world: World, name: string) =>
  world.idOf("SELECT id FROM roles WHERE name = ?", name);

const sessionId = (world: World) => world.idOf("SELECT id FROM sessions");

const menuCategoryId = (world: World, name: string) =>
  world.idOf("SELECT id FROM menu_categories WHERE name = ?", name);

const menuItemId = (world: World, name: string) =>
  world.idOf("SELECT id FROM menu_items WHERE name = ?", name);

/** The worlds the Expire Demo venue case already made its Demo venue in. */
const expiredDemos = new WeakSet<World>();

interface Case {
  /** A read: it writes nothing at all, not even bookkeeping. */
  readonly reads?: true;
  /** Runs on an object with no Venue yet, not on Rack & Roll. */
  readonly blank?: true;
  /** Makes the call. Its outcome must succeed, so the case tests something. */
  readonly call: (world: World, correlationId: string) => Promise<Outcome>;
}

/** A read as Ana, the Owner. */
const asAna = { venueId, actorId: ana };

/**
 * One case for every call. The key set must equal `Call`, so adding a
 * method to the VenueObject without a case here fails type checking.
 */
const cases = {
  fetch: {
    reads: true,
    call: async ({ venue }) => {
      const opened = await venue.watch(Schema.decodeSync(WatchBoard)(asAna));

      return { _tag: "socket" in opened ? "Done" : opened.refused };
    },
  },
  createVenue: {
    blank: true,
    call: async ({ venue }, correlationId) => {
      await venue.createVenue(createRackAndRoll(correlationId));

      return { _tag: "Done" };
    },
  },
  createDemoVenue: {
    blank: true,
    call: async ({ venue }, correlationId) => {
      await venue.createDemoVenue(
        Schema.decodeSync(CreateDemoVenue)({
          venueId,
          actorId: ana,
          correlationId,
          expiresAt: "2026-12-12T09:00:00.000Z",
        })
      );

      return { _tag: "Done" };
    },
  },
  expireDemoVenue: {
    blank: true,
    call: async (world, correlationId) => {
      // The first call makes a Demo venue that already expired.
      if (!expiredDemos.has(world)) {
        expiredDemos.add(world);
        await world.venue.createDemoVenue(
          Schema.decodeSync(CreateDemoVenue)({
            venueId,
            actorId: ana,
            correlationId,
            expiresAt: "2026-01-01T00:00:00.000Z",
          })
        );
      }

      const outcome = await world.venue.expireDemoVenue(
        Schema.decodeSync(ExpireDemoVenue)({ venueId, correlationId })
      );

      return { _tag: outcome === "deleted" ? "Done" : outcome };
    },
  },
  getSettings: {
    reads: true,
    call: async ({ venue }) =>
      await venue.getSettings(Schema.decodeSync(ReadSettings)(asAna)),
  },
  changeSettings: {
    call: async ({ venue }, correlationId) =>
      await venue.changeSettings(
        Schema.decodeSync(ChangeSettings)({
          ...asAna,
          correlationId,
          settings: { ...suggested, graceMinutes: 5 },
        })
      ),
  },
  inviteMember: {
    call: async (world, correlationId) =>
      await world.venue.inviteMember(
        Schema.decodeSync(InviteMember)({
          ...asAna,
          correlationId,
          email: "dewi@example.com",
          roleId: roleId(world, "Cashier"),
          tokenHash: "token-of-dewi",
          sealedToken: null,
          invitedUserId: null,
        })
      ),
  },
  listInvites: {
    reads: true,
    call: async ({ venue }) =>
      await venue.listInvites(Schema.decodeSync(ListInvites)(asAna)),
  },
  revokeInvite: {
    call: async (world, correlationId) =>
      await world.venue.revokeInvite(
        Schema.decodeSync(RevokeInvite)({
          ...asAna,
          correlationId,
          inviteId: world.idOf("SELECT id FROM invites"),
        })
      ),
  },
  previewInvite: {
    reads: true,
    call: async ({ venue }) =>
      await venue.previewInvite(
        Schema.decodeSync(PreviewInvite)({
          venueId,
          actorId: cici,
          email: "cici@example.com",
          tokenHash: "token-of-cici",
        })
      ),
  },
  acceptInvite: {
    call: async ({ venue }, correlationId) =>
      await venue.acceptInvite(
        Schema.decodeSync(AcceptInvite)({
          venueId,
          actorId: cici,
          correlationId,
          email: "cici@example.com",
          tokenHash: "token-of-cici",
        })
      ),
  },
  listRoles: {
    reads: true,
    call: async ({ venue }) =>
      await venue.listRoles(Schema.decodeSync(ListRoles)(asAna)),
  },
  saveRole: {
    call: async ({ venue }, correlationId) =>
      await venue.saveRole(
        Schema.decodeSync(SaveRole)({
          ...asAna,
          correlationId,
          roleId: null,
          name: "Kitchen",
          permissions: ["add-orders"],
        })
      ),
  },
  deleteRole: {
    call: async (world, correlationId) =>
      await world.venue.deleteRole(
        Schema.decodeSync(DeleteRole)({
          ...asAna,
          correlationId,
          roleId: roleId(world, "Floor"),
        })
      ),
  },
  listMembers: {
    reads: true,
    call: async ({ venue }) =>
      await venue.listMembers(Schema.decodeSync(ListMembers)(asAna)),
  },
  changeMemberRole: {
    call: async (world, correlationId) =>
      await world.venue.changeMemberRole(
        Schema.decodeSync(ChangeMemberRole)({
          ...asAna,
          correlationId,
          userId: budi,
          roleId: roleId(world, "Admin"),
        })
      ),
  },
  removeMember: {
    call: async ({ venue }, correlationId) =>
      await venue.removeMember(
        Schema.decodeSync(RemoveMember)({
          ...asAna,
          correlationId,
          userId: budi,
        })
      ),
  },
  leaveVenue: {
    call: async ({ venue }, correlationId) =>
      await venue.leaveVenue(
        Schema.decodeSync(LeaveVenue)({
          venueId,
          actorId: budi,
          correlationId,
        })
      ),
  },
  handOverOwner: {
    call: async (world, correlationId) =>
      await world.venue.handOverOwner(
        Schema.decodeSync(HandOverOwner)({
          ...asAna,
          correlationId,
          to: budi,
          keepRoleId: roleId(world, "Admin"),
          toOwnsAVenue: false,
        })
      ),
  },
  deleteVenue: {
    call: async ({ venue }, correlationId) =>
      await venue.deleteVenue(
        Schema.decodeSync(DeleteVenue)({
          ...asAna,
          correlationId,
          typedName: "Rack & Roll",
        })
      ),
  },
  listTables: {
    reads: true,
    call: async ({ venue }) =>
      await venue.listTables(Schema.decodeSync(ListTables)(asAna)),
  },
  saveTableType: {
    call: async ({ venue }, correlationId) =>
      await venue.saveTableType(
        Schema.decodeSync(SaveTableType)({
          ...asAna,
          correlationId,
          tableTypeId: null,
          name: "VIP",
          hourlyRate: 60_000,
        })
      ),
  },
  archiveTableType: {
    call: async (world, correlationId) =>
      await world.venue.archiveTableType(
        Schema.decodeSync(ArchiveTableType)({
          ...asAna,
          correlationId,
          tableTypeId: tableTypeId(world, "Spare"),
        })
      ),
  },
  saveTable: {
    call: async (world, correlationId) =>
      await world.venue.saveTable(
        Schema.decodeSync(SaveTable)({
          ...asAna,
          correlationId,
          tableId: null,
          name: "5",
          tableTypeId: tableTypeId(world, "Regular"),
        })
      ),
  },
  archiveTable: {
    call: async (world, correlationId) =>
      await world.venue.archiveTable(
        Schema.decodeSync(ArchiveTable)({
          ...asAna,
          correlationId,
          tableId: tableId(world, "4"),
        })
      ),
  },
  reorderTables: {
    call: async (world, correlationId) =>
      await world.venue.reorderTables(
        Schema.decodeSync(ReorderTables)({
          ...asAna,
          correlationId,
          tableIds: ["4", "3", "2", "1"].map((name) => tableId(world, name)),
        })
      ),
  },
  listPackages: {
    reads: true,
    call: async ({ venue }) =>
      await venue.listPackages(Schema.decodeSync(ListPackages)(asAna)),
  },
  savePackage: {
    call: async (world, correlationId) =>
      await world.venue.savePackage(
        Schema.decodeSync(SavePackage)({
          ...asAna,
          correlationId,
          packageId: null,
          input: {
            name: "3 hours",
            tableTypeId: tableTypeId(world, "Regular"),
            minutes: 180,
            price: 70_000,
            hourlyRate: 20_000,
          },
        })
      ),
  },
  archivePackage: {
    call: async (world, correlationId) =>
      await world.venue.archivePackage(
        Schema.decodeSync(ArchivePackage)({
          ...asAna,
          correlationId,
          packageId: world.idOf("SELECT id FROM packages"),
        })
      ),
  },
  listMenu: {
    reads: true,
    call: async ({ venue }) =>
      await venue.listMenu(Schema.decodeSync(ListMenu)(asAna)),
  },
  saveMenuCategory: {
    call: async ({ venue }, correlationId) =>
      await venue.saveMenuCategory(
        Schema.decodeSync(SaveMenuCategory)({
          ...asAna,
          correlationId,
          menuCategoryId: null,
          name: "Food",
        })
      ),
  },
  archiveMenuCategory: {
    call: async (world, correlationId) =>
      await world.venue.archiveMenuCategory(
        Schema.decodeSync(ArchiveMenuCategory)({
          ...asAna,
          correlationId,
          menuCategoryId: menuCategoryId(world, "Seasonal"),
        })
      ),
  },
  reorderMenuCategories: {
    call: async (world, correlationId) =>
      await world.venue.reorderMenuCategories(
        Schema.decodeSync(ReorderMenuCategories)({
          ...asAna,
          correlationId,
          menuCategoryIds: ["Seasonal", "Drinks"].map((name) =>
            menuCategoryId(world, name)
          ),
        })
      ),
  },
  saveMenuItem: {
    call: async (world, correlationId) =>
      await world.venue.saveMenuItem(
        Schema.decodeSync(SaveMenuItem)({
          ...asAna,
          correlationId,
          menuItemId: null,
          input: {
            name: "Lemon tea",
            menuCategoryId: menuCategoryId(world, "Drinks"),
            price: 10_000,
          },
        })
      ),
  },
  archiveMenuItem: {
    call: async (world, correlationId) =>
      await world.venue.archiveMenuItem(
        Schema.decodeSync(ArchiveMenuItem)({
          ...asAna,
          correlationId,
          menuItemId: menuItemId(world, "Iced tea"),
        })
      ),
  },
  reorderMenuItems: {
    call: async (world, correlationId) =>
      await world.venue.reorderMenuItems(
        Schema.decodeSync(ReorderMenuItems)({
          ...asAna,
          correlationId,
          menuItemIds: ["Coffee", "Iced tea"].map((name) =>
            menuItemId(world, name)
          ),
        })
      ),
  },
  setMenuItemAvailability: {
    call: async (world, correlationId) =>
      await world.venue.setMenuItemAvailability(
        Schema.decodeSync(SetMenuItemAvailability)({
          ...asAna,
          correlationId,
          menuItemId: menuItemId(world, "Iced tea"),
          available: false,
        })
      ),
  },
  listRates: {
    reads: true,
    call: async ({ venue }) =>
      await venue.listRates(Schema.decodeSync(ListRates)(asAna)),
  },
  saveRateRules: {
    call: async (world, correlationId) =>
      await world.venue.saveRateRules(
        Schema.decodeSync(SaveRateRules)({
          ...asAna,
          correlationId,
          tableTypeId: tableTypeId(world, "Regular"),
          weekly: allWeek(35_000),
        })
      ),
  },
  saveSpecialDate: {
    call: async (world, correlationId) =>
      await world.venue.saveSpecialDate(
        Schema.decodeSync(SaveSpecialDate)({
          ...asAna,
          correlationId,
          tableTypeId: tableTypeId(world, "Regular"),
          specialDateId: null,
          date: "2026-12-31",
          name: "New Year's Eve",
          windows: [{ start: 0, end: 0, hourlyRate: 45_000 }],
        })
      ),
  },
  removeSpecialDate: {
    call: async (world, correlationId) =>
      await world.venue.removeSpecialDate(
        Schema.decodeSync(RemoveSpecialDate)({
          ...asAna,
          correlationId,
          tableTypeId: tableTypeId(world, "Regular"),
          specialDateId: world.idOf(
            `SELECT json_extract(rules, '$.specialDates[0].id') AS id
             FROM rate_rules ORDER BY version DESC LIMIT 1`
          ),
        })
      ),
  },
  readBoard: {
    reads: true,
    call: async ({ venue }) =>
      await venue.readBoard(Schema.decodeSync(ReadBoard)(asAna)),
  },
  startSession: {
    call: async (world, correlationId) =>
      await world.venue.startSession(
        Schema.decodeSync(StartSession)({
          ...asAna,
          correlationId,
          tableId: tableId(world, "3"),
          packageId: world.idOf("SELECT id FROM packages"),
        })
      ),
  },
  moveSession: {
    call: async (world, correlationId) =>
      await world.venue.moveSession(
        Schema.decodeSync(MoveSession)({
          ...asAna,
          correlationId,
          sessionId: sessionId(world),
          tableId: tableId(world, "3"),
        })
      ),
  },
  stopSession: {
    call: async (world, correlationId) =>
      await world.venue.stopSession(
        Schema.decodeSync(StopSession)({
          ...asAna,
          correlationId,
          sessionId: sessionId(world),
        })
      ),
  },
  readSessionTimes: {
    reads: true,
    call: async (world) =>
      await world.venue.readSessionTimes(
        Schema.decodeSync(ReadSessionTimes)({
          ...asAna,
          sessionId: sessionId(world),
        })
      ),
  },
  overrideSessionTimes: {
    call: async (world, correlationId) =>
      await world.venue.overrideSessionTimes(
        Schema.decodeSync(OverrideSessionTimes)({
          ...asAna,
          correlationId,
          sessionId: sessionId(world),
          changes: [
            {
              segmentId: world.idOf("SELECT id FROM segments"),
              edge: "start",
              at: "2026-12-11T08:50:00.000Z",
            },
          ],
          reason: "Started before the tablet was on",
        })
      ),
  },
  reserveTable: {
    call: async (world, correlationId) =>
      await world.venue.reserveTable(
        Schema.decodeSync(ReserveTable)({
          ...asAna,
          correlationId,
          tableId: tableId(world, "3"),
          note: null,
        })
      ),
  },
  clearReservation: {
    call: async (world, correlationId) =>
      await world.venue.clearReservation(
        Schema.decodeSync(ClearReservation)({
          ...asAna,
          correlationId,
          tableId: tableId(world, "2"),
        })
      ),
  },
  readSessionOrders: {
    reads: true,
    call: async (world) =>
      await world.venue.readSessionOrders(
        Schema.decodeSync(ReadSessionOrders)({
          ...asAna,
          sessionId: sessionId(world),
        })
      ),
  },
  addOrder: {
    call: async (world, correlationId) =>
      await world.venue.addOrder(
        Schema.decodeSync(AddOrder)({
          ...asAna,
          correlationId,
          sessionId: sessionId(world),
          menuItemId: menuItemId(world, "Iced tea"),
          quantity: 2,
          note: "No sugar",
        })
      ),
  },
  voidOrder: {
    call: async (world, correlationId) =>
      await world.venue.voidOrder(
        Schema.decodeSync(VoidOrder)({
          ...asAna,
          correlationId,
          orderId: world.idOf("SELECT id FROM orders"),
          reason: "Customer changed their mind",
        })
      ),
  },
  startCounterSale: {
    call: async (world, correlationId) =>
      await world.venue.startCounterSale(
        Schema.decodeSync(StartCounterSale)({
          ...asAna,
          correlationId,
          label: "Pool side",
        })
      ),
  },
  cancelCounterSale: {
    call: async (world, correlationId) =>
      await world.venue.cancelCounterSale(
        Schema.decodeSync(CancelCounterSale)({
          ...asAna,
          correlationId,
          billId: counterSaleId(world),
        })
      ),
  },
  readCounterSaleOrders: {
    reads: true,
    call: async (world) =>
      await world.venue.readCounterSaleOrders(
        Schema.decodeSync(ReadCounterSaleOrders)({
          ...asAna,
          billId: counterSaleId(world),
        })
      ),
  },
  addCounterSaleOrder: {
    call: async (world, correlationId) =>
      await world.venue.addCounterSaleOrder(
        Schema.decodeSync(AddCounterSaleOrder)({
          ...asAna,
          correlationId,
          billId: counterSaleId(world),
          menuItemId: menuItemId(world, "Iced tea"),
          quantity: 1,
          note: null,
        })
      ),
  },
  readSessionBill: {
    reads: true,
    call: async (world) =>
      await world.venue.readSessionBill(
        Schema.decodeSync(ReadSessionBill)({
          ...asAna,
          sessionId: sessionId(world),
        })
      ),
  },
  readCounterSaleBill: {
    reads: true,
    call: async (world) =>
      await world.venue.readCounterSaleBill(
        Schema.decodeSync(ReadCounterSaleBill)({
          ...asAna,
          billId: counterSaleId(world),
        })
      ),
  },
  applyDiscount: {
    call: async (world, correlationId) =>
      await world.venue.applyDiscount(
        Schema.decodeSync(ApplyDiscount)({
          ...asAna,
          correlationId,
          billId: world.idOf(
            "SELECT id FROM bills WHERE session_id IS NOT NULL"
          ),
          discount: { percent: 1000 },
          reason: "Regular customer",
        })
      ),
  },
  overrideOrder: {
    call: async (world, correlationId) =>
      await world.venue.overrideOrder(
        Schema.decodeSync(OverrideOrder)({
          ...asAna,
          correlationId,
          orderId: world.idOf("SELECT id FROM orders"),
          unitPrice: 10_000,
          quantity: 1,
          reason: "Happy hour price",
        })
      ),
  },
  overrideLine: {
    call: async (world, correlationId) =>
      await world.venue.overrideLine(
        Schema.decodeSync(OverrideLine)({
          ...asAna,
          correlationId,
          billId: world.idOf(
            "SELECT id FROM bills WHERE session_id = ?",
            stoppedSessionId(world)
          ),
          line: {
            kind: "table-time",
            segmentId: world.idOf(
              "SELECT id FROM segments WHERE session_id = ?",
              stoppedSessionId(world)
            ),
          },
          amount: 10_000,
          reason: "The light over Table 4 was out",
        })
      ),
  },
  payBill: {
    call: async (world, correlationId) =>
      await world.venue.payBill(
        Schema.decodeSync(PayBill)({
          ...asAna,
          correlationId,
          billId: world.idOf(
            "SELECT id FROM bills WHERE session_id = ?",
            stoppedSessionId(world)
          ),
          // 30 minutes at Rp30,000 an hour.
          total: 15_000,
          payments: [{ method: "Cash", amount: 20_000 }],
          tip: 0,
          shortfall: null,
        })
      ),
  },
  listBalancesOwed: {
    reads: true,
    call: async (world) =>
      await world.venue.listBalancesOwed(
        Schema.decodeSync(ListBalancesOwed)(asAna)
      ),
  },
  collectBalanceOwed: {
    call: async (world, correlationId) =>
      await world.venue.collectBalanceOwed(
        Schema.decodeSync(CollectBalanceOwed)({
          ...asAna,
          correlationId,
          balanceOwedId: balanceOwedId(world),
          left: 10_000,
          method: "Cash",
          amount: 4000,
        })
      ),
  },
  writeOffBalanceOwed: {
    call: async (world, correlationId) =>
      await world.venue.writeOffBalanceOwed(
        Schema.decodeSync(WriteOffBalanceOwed)({
          ...asAna,
          correlationId,
          balanceOwedId: balanceOwedId(world),
          left: 10_000,
          reason: "Dodi moved away",
        })
      ),
  },
  listPaidBills: {
    reads: true,
    call: async (world) =>
      await world.venue.listPaidBills(
        Schema.decodeSync(ListPaidBills)({ ...asAna, businessDay: null })
      ),
  },
  readReportDays: {
    reads: true,
    call: async (world) =>
      await world.venue.readReportDays(
        Schema.decodeSync(ReadReportDays)({ ...asAna, days: null })
      ),
  },
  correctBill: {
    call: async (world, correlationId) =>
      await world.venue.correctBill(
        Schema.decodeSync(CorrectBill)({
          ...asAna,
          correlationId,
          billId: world.idOf("SELECT id FROM bills WHERE label = 'Tab'"),
          corrections: 0,
          correction: { kind: "refund", method: "Cash", amount: 1000 },
          reason: "Coffee was cold",
        })
      ),
  },
} satisfies { readonly [Name in Call]: Case };

/** Every case, by the name of its call. */
const allCases: readonly (readonly [string, Case])[] = Object.entries(cases);

/**
 * Tables that aren't Venue state. The `events` table is the log itself, and
 * `d1_behind` only tracks which Events D1 has yet to copy.
 */
const bookkeeping = new Set(["events", "d1_behind", "outbox"]);

/** A table's rows, as `node:sqlite` reads them. */
type Row = Readonly<Record<string, SQLOutputValue>>;

type Rows = readonly Row[];

/** Every row of every table in the object's SQLite, by table. */
const snapshot = (db: DatabaseSync) =>
  new Map(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
      )
      .all()
      .map(({ name }) => {
        const table = String(name);

        const rows: Rows = db
          .prepare(`SELECT * FROM "${table}" ORDER BY rowid`)
          .all()
          .map((row) => ({ ...row }));

        return [table, rows] as const;
      })
  );

const same = (a: Rows | undefined, b: Rows | undefined) =>
  JSON.stringify(a) === JSON.stringify(b);

const decodeEventRow = Schema.decodeUnknownSync(EventRow);
const decodeEvent = Schema.decodeUnknownSync(VenueEvent);

/** The Event an `events` row stores, as SQL reads it back. */
const eventOf = (row: Row) =>
  decodeEvent(
    decodeEventRow(
      Object.fromEntries(
        Object.entries(row).map(([column, value]) => [
          Str.snakeToCamel(column),
          value,
        ])
      )
    )
  );

/** What one call did to the object's SQLite. */
const observe = async (world: World, call: () => Promise<Outcome>) => {
  const before = snapshot(world.venue.sqlite);
  const alarmsBefore = world.venue.alarms.length;

  // A defect, such as Create Venue on an object that holds one, is an
  // outcome too: it must write nothing.
  const outcome = await call().catch(() => ({ _tag: "Died" }));

  const after = snapshot(world.venue.sqlite);

  const tables = [...new Set([...before.keys(), ...after.keys()])];

  const changed = tables.filter(
    (table) => !same(before.get(table), after.get(table))
  );

  const eventsBefore = before.get("events") ?? [];
  const eventsAfter = after.get("events") ?? [];

  return {
    outcome,
    changed,
    /** The Venue state tables the call changed. */
    stateChanged: changed.filter((table) => !bookkeeping.has(table)),
    /** Whether every Event from before is still there, unchanged. */
    appendOnly: same(eventsAfter.slice(0, eventsBefore.length), eventsBefore),
    newEvents: eventsAfter.slice(eventsBefore.length),
    /** Each wake the call asked the alarm for. */
    newAlarms: world.venue.alarms.slice(alarmsBefore),
  };
};

type Observation = Awaited<ReturnType<typeof observe>>;

/**
 * What breaks the outbox rule in one write: state changed without an
 * Event, or an Event without a state change, or an Event not in the
 * outbox, not from this Command or not decodable. Empty when it holds.
 */
const outboxProblems = (seen: Observation, correlationId: string) => {
  const problems: string[] = [];

  if (!seen.appendOnly) {
    problems.push("changed an Event already in the log");
  }

  if (seen.stateChanged.length > 0 && seen.newEvents.length === 0) {
    problems.push(`changed ${seen.stateChanged.join(", ")} with no Event`);
  }

  if (seen.stateChanged.length === 0 && seen.newEvents.length > 0) {
    problems.push(
      `wrote ${seen.newEvents.map((row) => String(row.type)).join(", ")} but changed no state`
    );
  }

  const lastWritten = Option.flatMap(
    Option.fromNullishOr(seen.newEvents.at(-1)),
    Option.liftThrowable(eventOf)
  );

  if (
    Option.isSome(lastWritten) &&
    !seen.newAlarms.some((at) =>
      DateTime.isLessThanOrEqualTo(
        at,
        DateTime.addDuration(lastWritten.value.occurredAt, sendDelay)
      )
    )
  ) {
    problems.push("wrote Events but set no alarm to send them");
  }

  for (const row of seen.newEvents) {
    if (row.sent_at !== null) {
      problems.push(`wrote ${String(row.type)} with sent_at set`);
    }

    const event = Option.liftThrowable(eventOf)(row);

    if (Option.isNone(event)) {
      problems.push(`wrote ${String(row.type)}, which VenueEvent can't decode`);
    } else if (
      event.value.correlationId !== correlationId ||
      event.value.venueId !== venueId
    ) {
      problems.push(`wrote ${event.value.type} for another Command or Venue`);
    }
  }

  return problems;
};

/**
 * The world a case runs in, with D1 down. Then nothing is copied and Delete
 * Venue can't erase the storage, so the test sees everything a call wrote.
 */
const ready = async (entry: Case) => {
  const world = entry.blank === true ? blankWorld() : await rackAndRoll();

  world.d1.outage.batches = true;

  return world;
};

describe("Every Command writes its Events to the outbox", () => {
  const reads = allCases.filter(([, entry]) => entry.reads === true);

  const writes = allCases.filter(([, entry]) => entry.reads !== true);

  it.each(writes)(
    "%s changes state and writes its Events in the same call",
    async (name, entry) => {
      const world = await ready(entry);
      const correlationId = `correlation-${name}`;

      const seen = await observe(
        world,
        async () => await entry.call(world, correlationId)
      );

      expect(seen.outcome).toSatisfy(isSuccess);
      // The case must change something, or it tests nothing.
      expect(seen.stateChanged).not.toStrictEqual([]);
      expect(outboxProblems(seen, correlationId)).toStrictEqual([]);
    }
  );

  it.each(writes)(
    "%s again changes state with Events, or writes nothing",
    async (name, entry) => {
      const world = await ready(entry);

      await entry.call(world, `correlation-${name}`);

      const correlationId = `correlation-${name}-again`;

      const seen = await observe(
        world,
        async () => await entry.call(world, correlationId)
      );

      expect(outboxProblems(seen, correlationId)).toStrictEqual([]);
    }
  );

  it.each(reads)("%s writes nothing at all", async (_, entry) => {
    const world = await ready(entry);

    const seen = await observe(
      world,
      async () => await entry.call(world, "correlation-read")
    );

    expect(seen.outcome).toSatisfy(isSuccess);
    expect(seen.changed).toStrictEqual([]);
  });
});

/** Whether a domain export is an Event schema: it has the Event's fields. */
const isEventSchema = (value: (typeof Domain)[keyof typeof Domain]) => {
  if (!Schema.isSchema(value) || !Predicate.hasProperty(value, "fields")) {
    return false;
  }

  const { fields } = value;

  return (
    Predicate.isObject(fields) &&
    ["type", "payload", ...Object.keys(Domain.eventEnvelope)].every(
      (field) => field in fields
    )
  );
};

describe("Every Event version", () => {
  it("is in the VenueEvent union", () => {
    const members = new Set<unknown>(VenueEvent.members);

    const missing = Object.entries(Domain)
      .filter(([, value]) => isEventSchema(value))
      .filter(([, value]) => !members.has(value))
      .map(([name]) => name);

    expect(missing).toStrictEqual([]);
  });

  const storage = makeVenueStorage();

  const insert = storage.sqlite.prepare(
    `INSERT INTO events (id, type, venue_id, actor_id, correlation_id, occurred_at, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  );

  const select = storage.sqlite.prepare("SELECT * FROM events WHERE id = ?");

  /**
   * Leaves out samples with a lone UTF-16 surrogate in a string column, which
   * SQLite can't store as text. Every value a Venue stores comes from JSON
   * or the server, as well-formed text.
   */
  const storable = Arbitrary.filter((event: VenueEvent) =>
    Object.values(toEventRow(event)).every((value) => value.isWellFormed())
  );

  /** Writes the Event's row as `appendEvents` does, and reads it back. */
  const stored = (event: VenueEvent) => {
    const row = toEventRow(event);

    storage.sqlite.exec("DELETE FROM events");
    insert.run(
      row.id,
      row.type,
      row.venueId,
      row.actorId,
      row.correlationId,
      row.occurredAt,
      row.payload
    );

    return { ...select.get(row.id) };
  };

  it.each(
    VenueEvent.members.map((member) => [member.fields.type.ast.literal, member])
  )("%s decodes from its stored row", async (_, member) => {
    // A fixed seed, so a failure shows again on the next run.
    const samples = await Effect.runPromise(
      Arbitrary.sampleEffect(storable(Arbitrary.schema(member)), {
        count: 25,
        seed: 23,
        // A random `LocalDate` is rarely a real date, so most are discarded.
        maxDiscards: 5000,
      })
    );

    expect(samples).toHaveLength(25);

    for (const event of samples) {
      const row = stored(event);

      expect(row.sent_at).toBeNull();
      // Stored again, the decoded Event gives the same row.
      expect(toEventRow(eventOf(row))).toStrictEqual(toEventRow(event));
    }
  });
});
