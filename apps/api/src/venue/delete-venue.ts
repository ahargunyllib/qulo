import {
  can,
  confirmsVenueName,
  CorrelationId,
  EventId,
  ownerRoleId,
  UserId,
  VenueDeleted,
  VenueId,
  VenueName,
} from "@qulo/domain";
import { DateTime, Effect, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient, SqlSchema } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import {
  appendEvents,
  catchUpD1,
  CommandRefused,
  firstCheck,
  iso,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueAlarm,
  VenueGone,
  venueStands,
} from "./commands.ts";

/**
 * Delete Venue: the Owner deletes the Venue and all of its data. `typedName`
 * is the name the Owner typed to confirm.
 */
export class DeleteVenue extends Schema.Class<DeleteVenue>("DeleteVenue")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  typedName: Schema.String,
}) {}

/** The name the Owner typed isn't the Venue's name, so nothing was deleted. */
export class WrongVenueName extends Schema.TaggedError<WrongVenueName>()(
  "WrongVenueName",
  {}
) {}

/**
 * In one transaction, drops every D1 write still behind, writes
 * `VenueDeleted.v1` and marks the Venue deleted, so every later Command and
 * read is refused as not found. Then it deletes the Venue's D1 rows and
 * erases the storage. If D1 fails, the alarm finishes both.
 */
const removeVenue = Effect.fn("VenueObject.removeVenue")(function* (command: {
  readonly venueId: VenueId;
  readonly actorId: UserId;
  readonly correlationId: CorrelationId;
}) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const alarm = yield* VenueAlarm;
  const now = yield* DateTime.now;

  const event = VenueDeleted.make({
    id: EventId.make(yield* random.uuidV7()),
    venueId: command.venueId,
    actorId: command.actorId,
    correlationId: command.correlationId,
    occurredAt: now,
    payload: {},
  });

  yield* WideEvent.annotate({ event_id: event.id });

  // Set first: if the object stops before the D1 rows are gone, the alarm
  // finishes the job.
  yield* alarm.wakeAt(DateTime.addDuration(now, firstCheck));

  yield* sql.withTransaction(
    Effect.gen(function* () {
      // The rows are about to be deleted, so a write still behind would only
      // bring one back.
      yield* sql`DELETE FROM d1_behind`;
      yield* appendEvents([event]);
      yield* sql`UPDATE venue SET deleted_at = ${iso(now)}`;
    })
  );

  yield* Effect.logInfo("Venue deleted");
  yield* catchUpD1();

  return command.venueId;
});

/**
 * Delete Venue. Checks `can()`, then the typed name, then removes the
 * Venue.
 */
export const deleteVenue = Effect.fn("VenueObject.deleteVenue")(function* (
  command: DeleteVenue
) {
  const sql = yield* SqlClient.SqlClient;

  yield* WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    command: "DeleteVenue",
  });

  const actor = yield* actorOf(command.actorId);

  yield* refuseUnless(
    can(actor, { _tag: "DeleteVenue" }, yield* loadVenueFacts())
  );

  const venue = yield* SqlSchema.findOne({
    Request: Schema.Void,
    Result: Schema.Struct({ name: VenueName }),
    execute: () => sql`SELECT name FROM venue`,
  })(undefined);

  if (!confirmsVenueName(command.typedName, venue.name)) {
    return yield* new WrongVenueName();
  }

  return yield* removeVenue(command);
}, Effect.scoped);

/** Any refusal Delete Venue can answer with, besides the Venue's id. */
type Refusal = CommandRefused | VenueGone | WrongVenueName;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof WrongVenueName;

const DeletedVenueSchema = Schema.Union([
  Schema.TaggedStruct("Done", { value: VenueId }),
  CommandRefused,
  VenueGone,
  WrongVenueName,
]);

const encodeOutcome = Schema.encodeEffect(DeletedVenueSchema);
const decodeOutcome = Schema.decodeEffect(DeletedVenueSchema);

/**
 * What Delete Venue answers across the VenueObject's RPC boundary: the
 * Venue's id, or why it was refused. A Venue already deleted answers
 * `VenueGone`. `to` runs inside the VenueObject, where any other failure is a
 * bug or an outage and dies. `from` runs in the Worker.
 */
export const DeletedVenueOutcome = {
  to: <E, R>(effect: Effect.Effect<VenueId, Refusal | E, R>) =>
    requireVenue().pipe(
      Effect.andThen(effect),
      Effect.map((done) => ({ _tag: "Done" as const, value: done })),
      Effect.catchIf(
        (failure): failure is Refusal => isRefusal(failure),
        Effect.succeed
      ),
      Effect.flatMap(encodeOutcome),
      Effect.orDie
    ),
  from: (encoded: typeof DeletedVenueSchema.Encoded) =>
    decodeOutcome(encoded).pipe(
      Effect.orDie,
      Effect.flatMap((decoded) =>
        decoded._tag === "Done"
          ? Effect.succeed(decoded.value)
          : Effect.fail(decoded)
      )
    ),
};

/**
 * Expire Demo venue: cron deletes a Demo venue whose expiry passed, in its
 * Owner's name, through the same path as Delete Venue. Anything else is left
 * alone, so a real Venue or a Demo venue with time left never goes.
 */
export class ExpireDemoVenue extends Schema.Class<ExpireDemoVenue>(
  "ExpireDemoVenue"
)({
  venueId: VenueId,
  correlationId: CorrelationId,
}) {}

/**
 * What Expire Demo venue did: `deleted` it now, found it already `gone`, or
 * found it `kept`, as a real Venue or a Demo venue with time left.
 */
export const DemoVenueExpiry = Schema.Literals(["deleted", "gone", "kept"]);

export type DemoVenueExpiry = typeof DemoVenueExpiry.Type;

/** Expire Demo venue. Asking twice deletes it once and then answers `gone`. */
export const expireDemoVenue = Effect.fn("VenueObject.expireDemoVenue")(
  function* (command: ExpireDemoVenue) {
    const sql = yield* SqlClient.SqlClient;

    yield* WideEvent.annotate({
      venue_id: command.venueId,
      correlation_id: command.correlationId,
      command: "ExpireDemoVenue",
    });

    if (!(yield* venueStands())) {
      return "gone" as const;
    }

    const venue = yield* SqlSchema.findOne({
      Request: Schema.Void,
      Result: Schema.Struct({
        demo: Schema.Number,
        expiresAt: Schema.NullOr(Schema.String),
      }),
      execute: () => sql`SELECT demo, expires_at FROM venue`,
    })(undefined);

    const now = yield* DateTime.now;

    if (
      venue.demo !== 1 ||
      venue.expiresAt === null ||
      venue.expiresAt > iso(now)
    ) {
      return "kept" as const;
    }

    const owner = yield* SqlSchema.findOne({
      Request: Schema.Void,
      Result: Schema.Struct({ userId: UserId }),
      execute: () =>
        sql`SELECT user_id FROM members WHERE role_id = ${ownerRoleId}`,
    })(undefined);

    yield* WideEvent.annotate({ actor_id: owner.userId });
    yield* removeVenue({
      venueId: command.venueId,
      actorId: owner.userId,
      correlationId: command.correlationId,
    });

    return "deleted" as const;
  },
  Effect.scoped
);
