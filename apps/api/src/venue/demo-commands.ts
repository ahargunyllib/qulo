import type { SessionId, DemoOrder, DemoPlay } from "@qulo/domain";
import {
  CorrelationId,
  demoMenu,
  demoPackage,
  demoPlays,
  demoReservation,
  demoSettings,
  demoTableTypes,
  demoVenueName,
  demoWeekly,
  MenuItemId,
  MenuItemName,
  Rupiah,
  TableId,
  TableName,
  TableTypeName,
  Timestamp,
  UserId,
  Venue,
  VenueId,
} from "@qulo/domain";
import { Clock, Duration, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { CreateVenue, createVenue } from "./commands.ts";
import {
  SaveMenuCategory,
  SaveMenuItem,
  saveMenuCategory,
  saveMenuItem,
} from "./menu-commands.ts";
import { AddOrder, addOrder } from "./order-commands.ts";
import { SavePackage, savePackage } from "./package-commands.ts";
import { SaveRateRules, saveRateRules } from "./rate-commands.ts";
import { ReserveTable, reserveTable } from "./reservation-commands.ts";
import {
  MoveSession,
  moveSession,
  StartSession,
  startSession,
  StopSession,
  stopSession,
} from "./session-commands.ts";

/**
 * Create Demo Venue: a visitor's temporary User creates a Demo venue from
 * seed data, and is its Owner. The Worker made the User and checked the
 * abuse guard and the daily cap first.
 */
export class CreateDemoVenue extends Schema.Class<CreateDemoVenue>(
  "CreateDemoVenue"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  /** When cron deletes the Demo venue, with its visitor. */
  expiresAt: Timestamp,
}) {}

const DemoTable = Schema.Struct({
  id: TableId,
  name: TableName,
  tableType: TableTypeName,
});

const DemoMenuItem = Schema.Struct({
  id: MenuItemId,
  name: MenuItemName,
  price: Rupiah,
});

/**
 * The Demo venue, when cron deletes it, and its Tables and Menu items, for
 * the history the Worker writes into the `reports` Read models.
 */
export const DemoVenueSeeded = Schema.Struct({
  venue: Venue,
  expiresAt: Timestamp,
  tables: Schema.Array(DemoTable),
  menuItems: Schema.Array(DemoMenuItem),
});

export type DemoVenueSeeded = typeof DemoVenueSeeded.Type;

/** How long before now the Venue is set up: before the first seeded Session. */
const setUpMinutesAgo = 180;

/** A clock that stands still at `millis`, so a Command runs at that time. */
const clockAt = (real: Clock.Clock, millis: number): Clock.Clock => ({
  currentTimeMillisUnsafe: () => millis,
  currentTimeMillis: Effect.succeed(millis),
  currentTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
  currentTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
  monotonicTimeNanos: real.monotonicTimeNanos,
  sleep: (duration) => real.sleep(duration),
});

const decode =
  <S extends Schema.Top>(schema: S) =>
  (input: S["Encoded"]) =>
    Schema.decodeUnknownEffect(schema)(input).pipe(Effect.orDie);

const Named = Schema.Struct({ id: Schema.String, name: Schema.String });

const byName = (rows: readonly { id: string; name: string }[]) =>
  new Map(rows.map((row) => [row.name, row.id]));

/** The id of a seeded entry by its name. A name the seed doesn't have is a bug. */
const idOf = (ids: ReadonlyMap<string, string>, name: string) => {
  const id = ids.get(name);

  return id === undefined
    ? Effect.die(new Error(`The demo seed names an unknown entry: ${name}`))
    : Effect.succeed(id);
};

/** One seeded step after setup, with how many minutes ago it happened. */
type Step =
  | { readonly kind: "start"; readonly at: number; readonly play: DemoPlay }
  | {
      readonly kind: "order";
      readonly at: number;
      readonly play: DemoPlay;
      readonly order: DemoOrder;
    }
  | {
      readonly kind: "move";
      readonly at: number;
      readonly play: DemoPlay;
      readonly to: string;
    }
  | { readonly kind: "stop"; readonly at: number; readonly play: DemoPlay }
  | { readonly kind: "reserve"; readonly at: number };

/** Every step of the seeded plays and the reservation, oldest first. */
const stepsOf = (plays: readonly DemoPlay[]): readonly Step[] =>
  [
    ...plays.flatMap((play): Step[] => [
      { kind: "start", at: play.startedMinutesAgo, play },
      ...play.orders.map((order): Step => ({
        kind: "order",
        at: play.startedMinutesAgo - order.minutesIn,
        play,
        order,
      })),
      ...(play.movedTo === undefined
        ? []
        : [
            {
              kind: "move",
              at: play.movedTo.minutesAgo,
              play,
              to: play.movedTo.table,
            } satisfies Step,
          ]),
      ...(play.stoppedMinutesAgo === undefined
        ? []
        : [{ kind: "stop", at: play.stoppedMinutesAgo, play } satisfies Step]),
    ]),
    { kind: "reserve", at: demoReservation.minutesAgo } satisfies Step,
  ].toSorted((a, b) => b.at - a.at);

/**
 * Create Demo Venue. Sets the Venue up through the same Commands a Member
 * uses, each at a time before now, so the Board shows Sessions that started
 * a while ago: Create Venue with the demo flag and `DemoVenueCreated.v1`,
 * day and night Rate rules, a Package, the Menu, then Sessions, Orders, a
 * move, a stop and a reservation, in the order they happened. Each Command
 * writes its own state and Events in its own transaction, as always. None
 * of them is refused for an Owner of a new Venue, so a refusal is a bug.
 */
export const createDemoVenue = Effect.fn("VenueObject.createDemoVenue")(
  function* (command: CreateDemoVenue) {
    const sql = yield* SqlClient.SqlClient;
    const real = yield* Clock.Clock;
    const nowMillis = real.currentTimeMillisUnsafe();
    const { expiresAt } = command;

    yield* WideEvent.annotate({
      venue_id: command.venueId,
      actor_id: command.actorId,
      correlation_id: command.correlationId,
      command: "CreateDemoVenue",
    });

    const envelope = {
      venueId: command.venueId,
      actorId: command.actorId,
      correlationId: command.correlationId,
    };

    /** Runs a Command as if it were `minutesAgo` minutes before now. */
    const minutesAgo =
      (minutes: number) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(
            Clock.Clock,
            clockAt(
              real,
              nowMillis - Duration.toMillis(Duration.minutes(minutes))
            )
          ),
          Effect.orDie
        );

    const setUp = minutesAgo(setUpMinutesAgo);

    const venue = yield* decode(CreateVenue)({
      ...envelope,
      ownsAVenue: false,
      name: demoVenueName,
      settings: Schema.encodeSync(CreateVenue.fields.settings)(demoSettings),
      tableTypes: demoTableTypes.map((tableType) => ({
        name: tableType.name,
        tables: [...tableType.tables],
        hourlyRate: tableType.dayRate,
      })),
    }).pipe(
      Effect.flatMap((create) => createVenue(create, Option.some(expiresAt))),
      setUp
    );

    const tableTypeIds = byName(
      yield* SqlSchema.findAll({
        Request: Schema.Void,
        Result: Named,
        execute: () => sql`SELECT id, name FROM table_types`,
      })(undefined)
    );

    for (const tableType of demoTableTypes) {
      yield* decode(SaveRateRules)({
        ...envelope,
        tableTypeId: yield* idOf(tableTypeIds, tableType.name),
        weekly: demoWeekly(tableType),
      }).pipe(Effect.flatMap(saveRateRules), setUp);
    }

    yield* decode(SavePackage)({
      ...envelope,
      packageId: null,
      input: {
        name: demoPackage.name,
        tableTypeId: yield* idOf(tableTypeIds, demoPackage.tableType),
        minutes: demoPackage.minutes,
        price: demoPackage.price,
        hourlyRate: demoPackage.hourlyRate,
      },
    }).pipe(Effect.flatMap(savePackage), setUp);

    for (const category of demoMenu) {
      yield* decode(SaveMenuCategory)({
        ...envelope,
        menuCategoryId: null,
        name: category.name,
      }).pipe(Effect.flatMap(saveMenuCategory), setUp);
    }

    const categoryIds = byName(
      yield* SqlSchema.findAll({
        Request: Schema.Void,
        Result: Named,
        execute: () => sql`SELECT id, name FROM menu_categories`,
      })(undefined)
    );

    for (const category of demoMenu) {
      const menuCategoryId = yield* idOf(categoryIds, category.name);

      for (const item of category.items) {
        yield* decode(SaveMenuItem)({
          ...envelope,
          menuItemId: null,
          input: { name: item.name, menuCategoryId, price: item.price },
        }).pipe(Effect.flatMap(saveMenuItem), setUp);
      }
    }

    const tables = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: DemoTable,
      execute: () => sql`
        SELECT t.id, t.name, tt.name AS table_type FROM tables t
        JOIN table_types tt ON tt.id = t.table_type_id
        ORDER BY t.position`,
    })(undefined);

    const menuItems = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: DemoMenuItem,
      execute: () => sql`SELECT id, name, price FROM menu_items`,
    })(undefined);

    const tableIds = byName(tables);
    const itemIds = byName(menuItems);

    const packageId = yield* SqlSchema.findOne({
      Request: Schema.Void,
      Result: Schema.Struct({ id: Schema.String }),
      execute: () => sql`SELECT id FROM packages`,
    })(undefined);

    const sessions = new Map<string, SessionId>();
    const sessionOf = (play: DemoPlay) => idOf(sessions, play.table);

    const run = Effect.fnUntraced(function* (step: Step) {
      switch (step.kind) {
        case "start": {
          const started = yield* decode(StartSession)({
            ...envelope,
            tableId: yield* idOf(tableIds, step.play.table),
            packageId: step.play.package === true ? packageId.id : null,
          }).pipe(Effect.flatMap(startSession));

          sessions.set(step.play.table, started.sessionId);

          return;
        }

        case "order": {
          yield* decode(AddOrder)({
            ...envelope,
            sessionId: yield* sessionOf(step.play),
            menuItemId: yield* idOf(itemIds, step.order.item),
            quantity: step.order.quantity,
            note: null,
          }).pipe(Effect.flatMap(addOrder));

          return;
        }

        case "move": {
          yield* decode(MoveSession)({
            ...envelope,
            sessionId: yield* sessionOf(step.play),
            tableId: yield* idOf(tableIds, step.to),
          }).pipe(Effect.flatMap(moveSession));

          return;
        }

        case "stop": {
          yield* decode(StopSession)({
            ...envelope,
            sessionId: yield* sessionOf(step.play),
          }).pipe(Effect.flatMap(stopSession));

          return;
        }

        case "reserve": {
          yield* decode(ReserveTable)({
            ...envelope,
            tableId: yield* idOf(tableIds, demoReservation.table),
            note: demoReservation.note,
          }).pipe(Effect.flatMap(reserveTable));

          return;
        }

        default: {
          yield* Effect.die(step satisfies never);
        }
      }
    });

    // Oldest first, so the Event log reads in the order things happened.
    const steps = stepsOf(demoPlays);

    for (const step of steps) {
      yield* run(step).pipe(minutesAgo(step.at));
    }

    yield* WideEvent.annotate({ steps: steps.length });
    yield* Effect.logInfo("Demo venue created");

    return {
      venue,
      expiresAt,
      tables,
      menuItems,
    } satisfies DemoVenueSeeded;
  },
  Effect.scoped
);
