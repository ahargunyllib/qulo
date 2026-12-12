import type { Reservation } from "@qulo/api";
import { ReservedTable } from "@qulo/api";
import type { SessionId, VenueEvent } from "@qulo/domain";
import {
  can,
  CorrelationId,
  ReservationNote,
  reserveTable as reserveTableAction,
  TableId,
  TableReservationCleared,
  TableReserved,
  Timestamp,
  UserId,
  VenueId,
} from "@qulo/domain";
import type { DateTime as DateTimeType } from "effect";
import { DateTime, Effect, Option, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

import * as WideEvent from "../wide-event.ts";
import { actorOf } from "./actors.ts";
import {
  appendEvents,
  CommandRefused,
  iso,
  loadVenueFacts,
  refuseUnless,
  requireVenue,
  VenueGone,
} from "./commands.ts";
import { envelopeOf } from "./table-commands.ts";

/** No active Table has this id: it doesn't exist, or it was archived. */
export class ReservationRejected extends Schema.TaggedError<ReservationRejected>()(
  "ReservationRejected",
  { problem: Schema.Literal("table-not-found") }
) {}

/**
 * Reserve Table: marks an active Table as Reserved, Free or Playing, with an
 * optional note. On a Table already Reserved, it changes the note.
 */
export class ReserveTable extends Schema.Class<ReserveTable>("ReserveTable")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  tableId: TableId,
  note: Schema.OptionFromNullOr(ReservationNote),
}) {}

/** Clear Reservation: clears an active Table's Reserved flag by hand. */
export class ClearReservation extends Schema.Class<ClearReservation>(
  "ClearReservation"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  tableId: TableId,
}) {}

const ReservationRow = Schema.Struct({
  id: TableId,
  reservedAt: Schema.NullOr(Timestamp),
  reservedNote: Schema.NullOr(ReservationNote),
});

const reservationOf = (
  row: typeof ReservationRow.Type
): Option.Option<Reservation> =>
  row.reservedAt === null
    ? Option.none()
    : Option.some({
        note: Option.fromNullishOr(row.reservedNote),
        reservedAt: row.reservedAt,
      });

/**
 * An active Table's Reserved flag: none when it isn't Reserved. Empty when
 * no active Table has this id.
 */
const loadActiveTable = Effect.fn("VenueObject.loadActiveTable")(function* (
  tableId: TableId
) {
  const sql = yield* SqlClient.SqlClient;

  const row = yield* SqlSchema.findOneOption({
    Request: TableId,
    Result: ReservationRow,
    execute: (id) => sql`
      SELECT id, reserved_at, reserved_note FROM tables
      WHERE id = ${id} AND archived_at IS NULL`,
  })(tableId);

  return Option.map(row, reservationOf);
});

/** The Reserved flags of the active Tables, by Table id. */
export const loadReservations = Effect.fn("VenueObject.loadReservations")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: ReservationRow,
      execute: () => sql`
        SELECT id, reserved_at, reserved_note FROM tables
        WHERE archived_at IS NULL AND reserved_at IS NOT NULL`,
    })(undefined);

    return new Map(
      rows.flatMap((row) =>
        Option.match(reservationOf(row), {
          onNone: () => [],
          onSome: (reservation) => [[row.id, reservation] as const],
        })
      )
    );
  }
);

/**
 * Clears the Table's Reserved flag, if it has one, and answers the
 * `TableReservationCleared.v1` that records it, or no Event when it wasn't
 * Reserved. `sessionId` is the Session that clears it by starting on the
 * Table, or by moving onto it (#61), and empty for a Member clearing it by
 * hand. Call it inside the Command's transaction, and append what it answers
 * with the Command's other Events.
 */
export const clearReservation = Effect.fn("VenueObject.clearReservation")(
  function* (clear: {
    readonly tableId: TableId;
    readonly sessionId: Option.Option<SessionId>;
    readonly command: {
      readonly venueId: VenueId;
      readonly actorId: UserId;
      readonly correlationId: CorrelationId;
    };
    readonly now: DateTimeType.Utc;
  }) {
    const sql = yield* SqlClient.SqlClient;

    const reservation = Option.flatten(yield* loadActiveTable(clear.tableId));
    const none: readonly VenueEvent[] = [];

    if (Option.isNone(reservation)) {
      return none;
    }

    yield* sql`UPDATE tables SET reserved_at = NULL, reserved_note = NULL
               WHERE id = ${clear.tableId}`;

    const envelope = yield* envelopeOf(clear.command, clear.now);

    yield* Effect.logInfo("Reservation cleared").pipe(
      Effect.annotateLogs({ cleared_event_id: envelope.id })
    );

    const cleared: readonly VenueEvent[] = [
      TableReservationCleared.make({
        ...envelope,
        payload: {
          tableId: clear.tableId,
          note: reservation.value.note,
          sessionId: clear.sessionId,
        },
      }),
    ];

    return cleared;
  }
);

/** Names the Command in the logs, resolves the actor and checks `can()`. */
const allowed = Effect.fn("VenueObject.reservationAllowed")(function* (
  command: ReserveTable | ClearReservation,
  annotations: Readonly<Record<string, string>>
) {
  yield* WideEvent.annotate({
    venue_id: command.venueId,
    actor_id: command.actorId,
    correlation_id: command.correlationId,
    table_id: command.tableId,
    ...annotations,
  });

  const actor = yield* actorOf(command.actorId);

  yield* refuseUnless(can(actor, reserveTableAction, yield* loadVenueFacts()));
});

/**
 * Reserve Table. In one transaction: the Table must be active. Sets the
 * flag, or the new note on a Table already Reserved, which keeps the time it
 * was first Reserved, and writes `TableReserved.v1`. The same note on a
 * Table already Reserved writes nothing.
 */
export const reserveTable = Effect.fn("VenueObject.reserveTable")(function* (
  command: ReserveTable
) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(command, { command: "ReserveTable" });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const table = yield* loadActiveTable(command.tableId);

      if (Option.isNone(table)) {
        return yield* new ReservationRejected({ problem: "table-not-found" });
      }

      const previous = table.value;

      const reservedAt = Option.match(previous, {
        onNone: () => now,
        onSome: (reservation) => reservation.reservedAt,
      });

      const reserved = ReservedTable.make({
        tableId: command.tableId,
        note: command.note,
        reservedAt,
      });

      const unchanged = Option.exists(
        previous,
        (reservation) =>
          Option.getOrNull(reservation.note) === Option.getOrNull(command.note)
      );

      if (unchanged) {
        return reserved;
      }

      yield* sql`UPDATE tables SET ${sql.update({
        reservedAt: iso(reservedAt),
        reservedNote: Option.getOrNull(command.note),
      })} WHERE id = ${command.tableId}`;

      yield* appendEvents([
        TableReserved.make({
          ...envelope,
          payload: {
            tableId: command.tableId,
            note: command.note,
            previous: Option.map(previous, (reservation) => ({
              note: reservation.note,
            })),
          },
        }),
      ]);

      yield* WideEvent.annotate({ event_id: envelope.id });
      yield* Effect.logInfo("Table reserved");

      return reserved;
    })
  );
}, Effect.scoped);

/**
 * Clear Reservation. In one transaction: the Table must be active. Clears
 * its flag and writes `TableReservationCleared.v1`. A Table that isn't
 * Reserved stays as it is, and nothing is written.
 */
export const clearTableReservation = Effect.fn(
  "VenueObject.clearTableReservation"
)(function* (command: ClearReservation) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(command, { command: "ClearReservation" });

  const now = yield* DateTime.now;

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const table = yield* loadActiveTable(command.tableId);

      if (Option.isNone(table)) {
        return yield* new ReservationRejected({ problem: "table-not-found" });
      }

      yield* appendEvents(
        yield* clearReservation({
          tableId: command.tableId,
          sessionId: Option.none(),
          command,
          now,
        })
      );

      return command.tableId;
    })
  );
}, Effect.scoped);

/** Any refusal a Reserved flag call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | ReservationRejected;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof ReservationRejected;

/**
 * What a Reserved flag call answers across the VenueObject's RPC boundary:
 * its value, or why it was refused. `to` runs inside the VenueObject, where
 * any other failure is a bug or an outage and dies. `from` runs in the
 * Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    ReservationRejected,
  ]);

  const encode = Schema.encodeEffect(schema);
  const decode = Schema.decodeEffect(schema);

  return {
    to: <E, R>(effect: Effect.Effect<A, Refusal | E, R>) =>
      requireVenue().pipe(
        Effect.andThen(effect),
        Effect.map((done) => ({ _tag: "Done" as const, value: done })),
        Effect.catchIf(
          (failure): failure is Refusal => isRefusal(failure),
          Effect.succeed
        ),
        Effect.flatMap(encode),
        Effect.orDie
      ),
    from: (encoded: typeof schema.Encoded) =>
      decode(encoded).pipe(
        Effect.orDie,
        Effect.flatMap((decoded) =>
          decoded._tag === "Done"
            ? Effect.succeed(decoded.value)
            : Effect.fail(decoded)
        )
      ),
  };
};

export const ReservedTableOutcome = outcomeOf(ReservedTable);

export const ClearedReservationOutcome = outcomeOf(TableId);
