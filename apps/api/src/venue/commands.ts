import type { Decision, VenueFacts } from "@qulo/domain";
import {
  can,
  changedSettings,
  CorrelationId,
  DemoVenueCreated,
  EventId,
  ownerRoleId,
  Permission,
  Role,
  RoleId,
  RateRulesChanged,
  RoleName,
  starterRoles,
  Table,
  TableId,
  TableSaved,
  TableSetup,
  TableType,
  TableTypeId,
  TableTypeSaved,
  UserId,
  Venue,
  VenueCreated,
  VenueEvent,
  VenueId,
  VenueName,
  VenueSettings,
  VenueSettingsChanged,
} from "@qulo/domain";
import {
  Context,
  DateTime,
  Duration,
  Effect,
  Option,
  Schema,
  Struct,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import { noteEvents } from "./board-cache.ts";
import { D1Rows, hasD1Rows } from "./d1-rows.ts";
import { firstRates, insertRates } from "./rate-rows.ts";
import { insertTable, insertTableType } from "./table-rows.ts";

/** Create Venue: the signed-in User creates a Venue and becomes its Owner. */
export class CreateVenue extends Schema.Class<CreateVenue>("CreateVenue")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  /** Read by the Worker from D1 before it forwards the Command. */
  ownsAVenue: Schema.Boolean,
  name: VenueName,
  settings: VenueSettings,
  /** The Table types and Tables the Venue starts with, from setup. */
  tableTypes: TableSetup,
}) {}

/** Read the Venue settings, for an actor who can change them. */
export class ReadSettings extends Schema.Class<ReadSettings>("ReadSettings")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/**
 * Change Venue settings: the actor sends every setting, and the ones that
 * differ are saved. The change prices Bills from then on and never reprices a
 * paid Bill (ADR 0008).
 */
export class ChangeSettings extends Schema.Class<ChangeSettings>(
  "ChangeSettings"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  settings: VenueSettings,
}) {}

/** `can()` said no: the Denial's reason, and the Permission it needed, if any. */
export class CommandRefused extends Schema.TaggedError<CommandRefused>()(
  "CommandRefused",
  {
    reason: Schema.String,
    permission: Schema.OptionFromNullOr(Permission),
  }
) {}

/**
 * The Venue was deleted, or this object never held one. The Worker answers
 * it as not found.
 */
export class VenueGone extends Schema.TaggedError<VenueGone>()(
  "VenueGone",
  {}
) {}

/** The VenueObject's storage as a whole, beyond its SQL. */
export class VenueStorage extends Context.Service<
  VenueStorage,
  {
    /** Erases every table, the Event log too, and the alarm, for good. */
    readonly erase: Effect.Effect<void>;
    /** Whether this instance erased its storage, so its tables are gone. */
    readonly erased: Effect.Effect<boolean>;
  }
>()("api/venue/VenueStorage") {}

/**
 * Wakes the VenueObject later, to send its Events on and finish work such as
 * D1 rows that fell behind. The object has one alarm: `wakeAt` sets it for
 * `at` unless it is already set for earlier, so a later wake never delays an
 * earlier one.
 */
export class VenueAlarm extends Context.Service<
  VenueAlarm,
  { readonly wakeAt: (at: DateTime.Utc) => Effect.Effect<void> }
>()("api/venue/VenueAlarm") {}

/**
 * How soon the alarm checks on a Command's D1 rows. The Command writes them
 * right away, so the alarm usually finds nothing to do. It is there for when
 * the D1 write fails or the object stops before it.
 */
export const firstCheck = Duration.seconds(30);

/**
 * How soon the alarm sends a Command's Events to the queue. Commands within
 * this time of the first share one alarm, and their Events share a queue
 * message, since each message costs some of the Free plan's queue operations
 * (ADR 0003).
 */
export const sendDelay = Duration.seconds(10);

/** Retries wait twice as long each time, up to an hour. */
export const retryDelay = (attempts: number) =>
  Duration.min(
    Duration.times(firstCheck, 2 ** Math.min(attempts, 12)),
    Duration.hours(1)
  );

export const iso = (instant: DateTime.Utc) => DateTime.formatIso(instant);

export const refuseUnless = (decision: Decision) =>
  decision.allowed
    ? Effect.void
    : Effect.fail(
        new CommandRefused({
          reason: decision.reason,
          permission:
            decision.reason === "missing-permission"
              ? Option.some(decision.permission)
              : Option.none(),
        })
      );

/** The facts about this Venue that `can()` checks, from its `venue` row. */
export const loadVenueFacts = Effect.fn("VenueObject.loadVenueFacts")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const venue = yield* SqlSchema.findOneOption({
      Request: Schema.Void,
      Result: Schema.Struct({ demo: Schema.Number }),
      execute: () => sql`SELECT demo FROM venue`,
    })(undefined);

    return Option.match(venue, {
      onNone: (): VenueFacts => ({ demo: false }),
      onSome: (row): VenueFacts => ({ demo: row.demo === 1 }),
    });
  }
);

/**
 * Whether the object holds a Venue that wasn't deleted. Asks nothing of its
 * tables once they are erased.
 */
export const venueStands = Effect.fn("VenueObject.venueStands")(function* () {
  const storage = yield* VenueStorage;

  if (yield* storage.erased) {
    return false;
  }

  const sql = yield* SqlClient.SqlClient;

  const venue = yield* SqlSchema.findOneOption({
    Request: Schema.Void,
    Result: Schema.Struct({ deletedAt: Schema.NullOr(Schema.String) }),
    execute: () => sql`SELECT deleted_at FROM venue`,
  })(undefined);

  return Option.exists(venue, (row) => row.deletedAt === null);
});

/**
 * Fails with `VenueGone` if the Venue was deleted. Every call but Create
 * Venue starts with it, and so does every write of Events, inside its
 * transaction, so nothing is written after the Venue is deleted.
 */
export const requireVenue = Effect.fn("VenueObject.requireVenue")(function* () {
  const stands = yield* venueStands();

  return yield* stands ? Effect.void : new VenueGone();
});

/**
 * An Event's row in the `events` table: the envelope, the versioned `type`
 * and the payload as JSON. Its `sent_at` starts null, which puts it in the
 * outbox (ADR 0003). Every `type` stored is a member of `VenueEvent`.
 */
export const EventRow = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  venueId: Schema.String,
  actorId: Schema.String,
  correlationId: Schema.String,
  occurredAt: Schema.String,
  payload: Schema.fromJsonString(Schema.Unknown),
});

const encodeEvent = Schema.encodeSync(VenueEvent);
const encodeEventRow = Schema.encodeSync(EventRow);

/** The `events` row that stores an Event, as `appendEvents` writes it. */
export const toEventRow = (event: VenueEvent) =>
  encodeEventRow(encodeEvent(event));

/**
 * Appends Events to the log and marks their D1 rows as behind. Call it inside
 * the Command's transaction, so the Events commit with the state they
 * describe. Fails with `VenueGone`, so the transaction writes nothing, if the
 * Venue was deleted after the Command began. Sets the alarm that sends the
 * Events to the queue, and notes what they do to the live Board, which the
 * VenueObject pushes after the Command.
 */
export const appendEvents = Effect.fn("VenueObject.appendEvents")(function* (
  events: readonly VenueEvent[]
) {
  const sql = yield* SqlClient.SqlClient;
  const alarm = yield* VenueAlarm;

  yield* requireVenue();

  if (events.length > 0) {
    // In the transaction, like the Events: if the object stops right after
    // the commit, the alarm still comes.
    yield* alarm.wakeAt(DateTime.addDuration(yield* DateTime.now, sendDelay));
  }

  for (const event of events) {
    const row = toEventRow(event);

    yield* sql`INSERT INTO events ${sql.insert(row)}`;

    if (hasD1Rows(event)) {
      yield* sql`INSERT INTO d1_behind ${sql.insert({ eventId: row.id })}`;
    }
  }

  // The live Board's one hook: what these Events do to the Board.
  yield* noteEvents(events);
  yield* WideEvent.noteEvents(events);
});

const encodeSettings = Schema.encodeSync(VenueSettings);

/**
 * Saves settings, one row each with a JSON value. Call it inside the
 * Command's transaction.
 */
const saveSettings = Effect.fn("VenueObject.saveSettings")(function* (
  encoded: Partial<typeof VenueSettings.Encoded>
) {
  const sql = yield* SqlClient.SqlClient;

  for (const [key, value] of Object.entries(encoded)) {
    yield* sql`INSERT INTO settings ${sql.insert({
      key,
      value: JSON.stringify(value),
    })} ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
  }
});

const SettingRow = Schema.Struct({
  key: Schema.String,
  value: Schema.fromJsonString(Schema.Unknown),
});

const decodeSettings = Schema.decodeUnknownEffect(VenueSettings);

/** The Venue's settings, as its `settings` rows hold them. */
export const loadSettings = Effect.fn("VenueObject.loadSettings")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: SettingRow,
    execute: () => sql`SELECT key, value FROM settings`,
  })(undefined);

  // Every row is written from a decoded VenueSettings, so a failure is a bug.
  return yield* decodeSettings(
    Object.fromEntries(rows.map((row) => [row.key, row.value]))
  ).pipe(Effect.orDie);
});

const BehindRow = Schema.Struct({
  ...EventRow.fields,
  attempts: Schema.Number,
});

const decodeEvent = Schema.decodeUnknownEffect(VenueEvent);

/**
 * Writes the D1 rows of every Event still behind, then forgets them. If D1
 * fails, the Events stay behind and the alarm tries again later (ADR 0007).
 */
const writeBehind = Effect.fn("VenueObject.writeBehind")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const d1Rows = yield* D1Rows;
  const alarm = yield* VenueAlarm;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: BehindRow,
    execute: () => sql`
      SELECT e.id, e.type, e.venue_id, e.actor_id, e.correlation_id,
             e.occurred_at, e.payload, b.attempts
      FROM d1_behind b JOIN events e ON e.id = b.event_id
      ORDER BY e.id`,
  })(undefined);

  if (rows.length === 0) {
    return;
  }

  const events = yield* Effect.forEach(rows, ({ attempts: _, ...row }) =>
    decodeEvent(row)
  );

  const ids = rows.map((row) => row.id);

  yield* d1Rows.write(events).pipe(
    Effect.matchEffect({
      onSuccess: () =>
        sql`DELETE FROM d1_behind WHERE event_id IN ${sql.in(ids)}`,
      onFailure: (error) =>
        Effect.gen(function* () {
          const attempts = Math.max(...rows.map((row) => row.attempts)) + 1;
          const now = yield* DateTime.now;

          yield* sql`UPDATE d1_behind SET attempts = attempts + 1
                     WHERE event_id IN ${sql.in(ids)}`;
          yield* alarm.wakeAt(DateTime.addDuration(now, retryDelay(attempts)));
          yield* Effect.logWarning("D1 rows are behind; the alarm retries", {
            error,
            attempts,
          });
        }),
    })
  );
});

/**
 * Whether the queue accepted every Event in the log. The partial index of
 * unsent Events answers it without reading the log.
 */
export const nothingUnsent = Effect.fn("VenueObject.nothingUnsent")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const unsent = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: Schema.Struct({ id: Schema.String }),
      execute: () => sql`SELECT id FROM events WHERE sent_at IS NULL LIMIT 1`,
    })(undefined);

    return unsent.length === 0;
  }
);

/** Whether every Event's D1 rows are written. */
const nothingBehind = Effect.fn("VenueObject.nothingBehind")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const behind = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ eventId: Schema.String }),
    execute: () => sql`SELECT event_id FROM d1_behind LIMIT 1`,
  })(undefined);

  return behind.length === 0;
});

/**
 * Erases the storage. If that fails, the alarm tries again, since it finds
 * the Venue deleted, nothing behind and nothing unsent.
 */
const eraseStorage = Effect.fn("VenueObject.eraseStorage")(function* () {
  const storage = yield* VenueStorage;
  const alarm = yield* VenueAlarm;

  yield* storage.erase.pipe(
    Effect.andThen(Effect.logInfo("Venue storage erased")),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;

        yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));
        yield* Effect.logWarning(
          "Erasing the Venue's storage failed; the alarm retries",
          cause
        );
      })
    )
  );
});

/**
 * Catches D1 up with the Events still behind (ADR 0007). Once a deleted
 * Venue has nothing left behind, its D1 rows are gone, and once the queue
 * has every Event, `VenueDeleted.v1` too, it erases the storage. One
 * catch-up runs at a time. Safe to run any number of times, and from the
 * alarm.
 */
export const catchUpD1 = Effect.fn("VenueObject.catchUpD1")(function* () {
  const d1Rows = yield* D1Rows;
  const storage = yield* VenueStorage;

  yield* d1Rows.oneAtATime(
    Effect.gen(function* () {
      if (yield* storage.erased) {
        return;
      }

      yield* writeBehind();

      // Another call may have added Events while this one wrote, so count again.
      if (
        !(yield* venueStands()) &&
        (yield* nothingBehind()) &&
        (yield* nothingUnsent())
      ) {
        yield* eraseStorage();
      }
    })
  );
});

/**
 * The Table types and Tables of setup, with new ids, in order, and each
 * Table type's first Rate rules at its setup rate. A Table type is listed
 * before its Tables, and the Tables in the order setup gave them.
 */
const tablesOfSetup = Effect.fn("VenueObject.tablesOfSetup")(function* (
  setup: TableSetup,
  now: DateTime.Utc
) {
  const random = yield* SecureRandom.SecureRandom;

  return yield* Effect.forEach(setup, (entry) =>
    Effect.gen(function* () {
      const tableType = new TableType({
        id: TableTypeId.make(yield* random.uuidV7()),
        name: entry.name,
      });

      const tables = yield* Effect.forEach(entry.tables, (name) =>
        random.uuidV7().pipe(
          Effect.map(
            (id) =>
              new Table({
                id: TableId.make(id),
                name,
                tableTypeId: tableType.id,
              })
          )
        )
      );

      return {
        tableType,
        tables,
        rates: firstRates(tableType.id, entry.hourlyRate, now),
      };
    })
  );
});

/**
 * Create Venue. Writes the Venue, its settings, the starter Roles, the Owner,
 * the Table types, their Rate rules and the Tables of setup,
 * `VenueCreated.v2`, a `TableTypeSaved.v1` and `RateRulesChanged.v1` for each
 * Table type and a `TableSaved.v1` for each Table, in one transaction, then
 * the D1 rows.
 */
export const createVenue = Effect.fn("VenueObject.createVenue")(function* (
  command: CreateVenue,
  /** Set for a Demo venue: when cron deletes it. */
  demo: Option.Option<DateTime.Utc> = Option.none()
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;

  yield* WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "CreateVenue",
  });

  // Nobody is a Member of a Venue that doesn't exist yet.
  yield* refuseUnless(
    can(
      { role: "user" },
      { _tag: "CreateVenue", ownsAVenue: command.ownsAVenue },
      { demo: false }
    )
  );

  const existing = yield* sql`SELECT id FROM venue`;

  if (existing.length > 0) {
    return yield* Effect.die(
      new Error(`VenueObject ${command.venueId} already holds a Venue`)
    );
  }

  const now = yield* DateTime.now;

  const roles = yield* Effect.forEach(starterRoles, (role) =>
    random.uuidV7().pipe(
      Effect.map(
        (id) =>
          new Role({
            id: RoleId.make(id),
            name: RoleName.make(role.name),
            permissions: role.permissions,
          })
      )
    )
  );

  const event = VenueCreated.make({
    id: EventId.make(yield* random.uuidV7()),
    venueId: command.venueId,
    actorId: command.actorId,
    correlationId: command.correlationId,
    occurredAt: now,
    payload: {
      name: command.name,
      ownerId: command.actorId,
      settings: command.settings,
      roles,
    },
  });

  const demoEvents = yield* Effect.forEach(
    Option.toArray(demo),
    Effect.fnUntraced(function* (expiresAt) {
      return DemoVenueCreated.make({
        id: EventId.make(yield* random.uuidV7()),
        venueId: command.venueId,
        actorId: command.actorId,
        correlationId: command.correlationId,
        occurredAt: now,
        payload: { expiresAt },
      });
    })
  );

  const setup = yield* tablesOfSetup(command.tableTypes, now);

  const envelope = Effect.fn("VenueObject.setupEnvelope")(function* () {
    return {
      id: EventId.make(yield* random.uuidV7()),
      venueId: command.venueId,
      actorId: command.actorId,
      correlationId: command.correlationId,
      occurredAt: now,
    };
  });

  const tableEvents = yield* Effect.forEach(
    setup,
    ({ tableType, tables, rates }) =>
      Effect.gen(function* () {
        const typeSaved = TableTypeSaved.make({
          ...(yield* envelope()),
          payload: {
            tableTypeId: tableType.id,
            name: tableType.name,
            previous: Option.none(),
          },
        });

        const tablesSaved = yield* Effect.forEach(tables, (table) =>
          envelope().pipe(
            Effect.map((fields) =>
              TableSaved.make({
                ...fields,
                payload: {
                  tableId: table.id,
                  name: table.name,
                  tableTypeId: table.tableTypeId,
                  previous: Option.none(),
                },
              })
            )
          )
        );

        const ratesChanged = RateRulesChanged.make({
          ...(yield* envelope()),
          payload: {
            tableTypeId: tableType.id,
            version: rates.version,
            weekly: rates.weekly,
            previous: Option.none(),
          },
        });

        return [typeSaved, ratesChanged, ...tablesSaved];
      })
  );

  yield* WideEvent.annotate({
    event_id: event.id,
    table_types: setup.length,
    tables: setup.reduce((count, entry) => count + entry.tables.length, 0),
  });

  // Set first: if the object stops after the commit but before the D1 write,
  // the alarm still comes. If the transaction fails, it finds nothing to do.
  yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO venue ${sql.insert({
        id: command.venueId,
        name: command.name,
        ownerId: command.actorId,
        createdAt: iso(now),
        demo: Option.isSome(demo) ? 1 : 0,
        expiresAt: Option.getOrNull(Option.map(demo, iso)),
      })}`;

      yield* saveSettings(encodeSettings(command.settings));

      for (const role of roles) {
        yield* sql`INSERT INTO roles ${sql.insert({
          id: role.id,
          name: role.name,
          permissions: JSON.stringify(role.permissions),
          createdAt: iso(now),
        })}`;
      }

      yield* sql`INSERT INTO members ${sql.insert({
        userId: command.actorId,
        roleId: ownerRoleId,
        joinedAt: iso(now),
      })}`;

      for (const { tableType, tables, rates } of setup) {
        yield* insertTableType(tableType, iso(now));
        yield* insertRates(rates, iso(now));

        for (const table of tables) {
          yield* insertTable(table, iso(now));
        }
      }

      yield* appendEvents([event, ...demoEvents, ...tableEvents.flat()]);
    })
  );

  yield* catchUpD1();
  yield* Effect.logInfo("Venue created");

  return new Venue({ id: command.venueId, name: command.name, createdAt: now });
}, Effect.scoped);

/** The Venue settings, for an actor who can change them. */
export const readSettings = Effect.fn("VenueObject.readSettings")(function* (
  request: ReadSettings
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(
    can(actor, { _tag: "EditSettings" }, yield* loadVenueFacts())
  );

  return yield* loadSettings();
}, Effect.scoped);

/**
 * Change Venue settings. Writes the settings that changed and
 * `VenueSettingsChanged.v1` in one transaction. A change to nothing writes
 * nothing. The Event has no D1 rows.
 */
export const changeSettings = Effect.fn("VenueObject.changeSettings")(
  function* (command: ChangeSettings) {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;

    yield* WideEvent.annotate({
      venue_id: command.venueId,
      actor_id: command.actorId,
      correlation_id: command.correlationId,
      command: "ChangeSettings",
    });

    const actor = yield* actorOf(command.actorId);

    yield* refuseUnless(
      can(actor, { _tag: "EditSettings" }, yield* loadVenueFacts())
    );

    const current = yield* loadSettings();
    const change = changedSettings(current, command.settings);

    if (change.keys.length === 0) {
      yield* Effect.logInfo("Venue settings unchanged");

      return current;
    }

    const event = VenueSettingsChanged.make({
      id: EventId.make(yield* random.uuidV7()),
      venueId: command.venueId,
      actorId: command.actorId,
      correlationId: command.correlationId,
      occurredAt: yield* DateTime.now,
      payload: { changed: change.changed, previous: change.previous },
    });

    yield* WideEvent.annotate({
      event_id: event.id,
      settings_changed: change.keys.join(","),
    });

    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* saveSettings(
          Struct.pick(encodeSettings(command.settings), change.keys)
        );
        yield* appendEvents([event]);
      })
    );

    yield* Effect.logInfo("Venue settings changed");

    return command.settings;
  },
  Effect.scoped
);

/**
 * What a settings call answers across the VenueObject's RPC boundary: the
 * settings, or why `can()` refused. Plain data, so it survives the trip.
 */
export const SettingsOutcome = Schema.Union([
  Schema.TaggedStruct("Settings", { settings: VenueSettings }),
  CommandRefused,
  VenueGone,
]);

/**
 * Inside the VenueObject: turns a settings call into its encoded outcome. Any
 * failure besides a refusal is a bug or an outage, so it dies.
 */
export const toSettingsOutcome = <E, R>(
  effect: Effect.Effect<VenueSettings, CommandRefused | VenueGone | E, R>
) =>
  requireVenue().pipe(
    Effect.andThen(effect),
    Effect.map((settings) => ({ _tag: "Settings" as const, settings })),
    Effect.catchIf(
      (failure): failure is CommandRefused | VenueGone =>
        failure instanceof CommandRefused || failure instanceof VenueGone,
      Effect.succeed
    ),
    Effect.flatMap(Schema.encodeEffect(SettingsOutcome)),
    Effect.orDie
  );

/** In the Worker: turns an encoded outcome back into the settings or the refusal. */
export const fromSettingsOutcome = (outcome: typeof SettingsOutcome.Encoded) =>
  Schema.decodeEffect(SettingsOutcome)(outcome).pipe(
    Effect.orDie,
    Effect.flatMap((decoded) =>
      decoded._tag === "Settings"
        ? Effect.succeed(decoded.settings)
        : Effect.fail(decoded)
    )
  );
