import type { Decision } from "@qulo/domain";
import {
  can,
  CorrelationId,
  EventId,
  ownerRoleId,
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
} from "@qulo/domain";
import { Context, DateTime, Duration, Effect, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";

import { D1Rows } from "./d1-rows.ts";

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

/** `can()` said no. */
export class CommandRefused extends Schema.TaggedError<CommandRefused>()(
  "CommandRefused",
  { reason: Schema.String }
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
const firstCheck = Duration.seconds(30);

/** Retries wait twice as long each time, up to an hour. */
const retryDelay = (attempts: number) =>
  Duration.min(
    Duration.times(firstCheck, 2 ** Math.min(attempts, 12)),
    Duration.hours(1)
  );

const iso = (instant: DateTime.Utc) => DateTime.formatIso(instant);

const refuseUnless = (decision: Decision) =>
  decision.allowed
    ? Effect.void
    : Effect.fail(new CommandRefused({ reason: decision.reason }));

const encodeEvent = Schema.encodeSync(VenueEvent);

/**
 * Appends Events to the log and marks their D1 rows as behind. Call it inside
 * the Command's transaction, so the Events commit with the state they describe.
 */
const appendEvents = Effect.fn("VenueObject.appendEvents")(function* (
  events: readonly VenueEvent[]
) {
  const sql = yield* SqlClient.SqlClient;

  for (const event of events) {
    const { payload, ...envelope } = encodeEvent(event);

    yield* sql`INSERT INTO events ${sql.insert({
      ...envelope,
      payload: JSON.stringify(payload),
    })}`;
    yield* sql`INSERT INTO d1_behind ${sql.insert({ eventId: envelope.id })}`;
  }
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
 * and `VenueCreated.v1` in one transaction, then the D1 rows.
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

  const settings = Schema.encodeSync(VenueSettings)(command.settings);

  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`INSERT INTO venue ${sql.insert({
        id: command.venueId,
        name: command.name,
        ownerId: command.actorId,
        createdAt: iso(now),
      })}`;

      for (const [key, value] of Object.entries(settings)) {
        yield* sql`INSERT INTO settings ${sql.insert({
          key,
          value: JSON.stringify(value),
        })}`;
      }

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
