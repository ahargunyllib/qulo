import type { Decision, VenueFacts } from "@qulo/domain";
import {
  can,
  changedSettings,
  CorrelationId,
  EventId,
  ownerRoleId,
  Permission,
  Role,
  RoleId,
  RoleName,
  starterRoles,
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

import { actorOf } from "./actors.ts";
import { D1Rows, hasD1Rows } from "./d1-rows.ts";

/** Create Venue: the signed-in User creates a Venue and becomes its Owner. */
export class CreateVenue extends Schema.Class<CreateVenue>("CreateVenue")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  /** Read by the Worker from D1 before it forwards the Command. */
  ownsAVenue: Schema.Boolean,
  name: VenueName,
  settings: VenueSettings,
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

/** Wakes the VenueObject later, to finish work such as D1 rows that fell behind. */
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

/** Retries wait twice as long each time, up to an hour. */
const retryDelay = (attempts: number) =>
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

const encodeEvent = Schema.encodeSync(VenueEvent);

/**
 * Appends Events to the log and marks their D1 rows as behind. Call it inside
 * the Command's transaction, so the Events commit with the state they describe.
 */
export const appendEvents = Effect.fn("VenueObject.appendEvents")(function* (
  events: readonly VenueEvent[]
) {
  const sql = yield* SqlClient.SqlClient;

  for (const event of events) {
    const { payload, ...envelope } = encodeEvent(event);

    yield* sql`INSERT INTO events ${sql.insert({
      ...envelope,
      payload: JSON.stringify(payload),
    })}`;

    if (hasD1Rows(event)) {
      yield* sql`INSERT INTO d1_behind ${sql.insert({ eventId: envelope.id })}`;
    }
  }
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

const EventRow = Schema.Struct({
  id: Schema.String,
  type: Schema.String,
  venueId: Schema.String,
  actorId: Schema.String,
  correlationId: Schema.String,
  occurredAt: Schema.String,
  payload: Schema.fromJsonString(Schema.Unknown),
  attempts: Schema.Number,
});

const decodeEvent = Schema.decodeUnknownEffect(VenueEvent);

/**
 * Writes the D1 rows of every Event still behind, then forgets them. If D1
 * fails, the Events stay behind and the alarm tries again later (ADR 0007).
 * Safe to run any number of times.
 */
export const catchUpD1 = Effect.fn("VenueObject.catchUpD1")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const d1Rows = yield* D1Rows;
  const alarm = yield* VenueAlarm;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: EventRow,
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
 * Create Venue. Writes the Venue, its settings, the starter Roles, the Owner
 * and `VenueCreated.v2` in one transaction, then the D1 rows.
 */
export const createVenue = Effect.fn("VenueObject.createVenue")(function* (
  command: CreateVenue
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;

  yield* Effect.annotateLogsScoped({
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

  yield* Effect.annotateLogsScoped({ event_id: event.id });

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
      yield* appendEvents([event]);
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
  yield* Effect.annotateLogsScoped({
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

    yield* Effect.annotateLogsScoped({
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

    yield* Effect.annotateLogsScoped({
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
]);

/**
 * Inside the VenueObject: turns a settings call into its encoded outcome. Any
 * failure besides a refusal is a bug or an outage, so it dies.
 */
export const toSettingsOutcome = <E, R>(
  effect: Effect.Effect<VenueSettings, CommandRefused | E, R>
) =>
  effect.pipe(
    Effect.map((settings) => ({ _tag: "Settings" as const, settings })),
    Effect.catchIf(
      (failure): failure is CommandRefused => failure instanceof CommandRefused,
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
