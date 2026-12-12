import { VenueTables } from "@qulo/api";
import {
  can,
  CorrelationId,
  EventId,
  HourlyRate,
  isOrderOf,
  manageRates,
  manageTables,
  RateRulesChanged,
  Table,
  TableArchived,
  TableId,
  TableName,
  tableNameTaken,
  TableSaved,
  TablesReordered,
  TableType,
  TableTypeArchived,
  TableTypeId,
  TableTypeName,
  TableTypeSaved,
  UserId,
  VenueId,
} from "@qulo/domain";
import { DateTime, Effect, Option, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { SqlClient } from "effect/sql";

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
import { firstRates, insertRates } from "./rate-rows.ts";
import { tableInPlay } from "./session-rows.ts";
import {
  insertTable,
  insertTableType,
  loadTables,
  loadTableTypes,
  tablePositions,
} from "./table-rows.ts";

/**
 * The Table or Table type can't be saved, archived or reordered.
 *
 * - `table-type-not-found`: no active Table type has this id.
 * - `table-not-found`: no active Table has this id.
 * - `table-type-name-taken`: another active Table type has the name.
 * - `table-name-taken`: another active Table has the name.
 * - `session-running`: a Session is running on the Table, so it can't be
 *   archived or moved to another Table type.
 * - `order-stale`: the new order doesn't list exactly the active Tables, so
 *   someone added or archived one since the list was read.
 */
export class TableRejected extends Schema.TaggedError<TableRejected>()(
  "TableRejected",
  {
    problem: Schema.Literals([
      "table-type-not-found",
      "table-not-found",
      "table-type-name-taken",
      "table-name-taken",
      "session-running",
      "order-stale",
    ]),
  }
) {}

/**
 * Active Tables still use the Table type, so it can't be archived. Names
 * them, so the page can ask to move or archive them first.
 */
export class TableTypeInUse extends Schema.TaggedError<TableTypeInUse>()(
  "TableTypeInUse",
  { tables: Schema.Array(TableName) }
) {}

/** The active Table types and Tables, for an actor who can manage them. */
export class ListTables extends Schema.Class<ListTables>("ListTables")({
  venueId: VenueId,
  actorId: UserId,
}) {}

/**
 * Save Table type: add one, or rename one when `tableTypeId` is set. A new
 * one with `hourlyRate` gets its first Rate rules too, at that rate all week,
 * which needs `manage-rates`. A rename ignores it.
 */
export class SaveTableType extends Schema.Class<SaveTableType>("SaveTableType")(
  {
    venueId: VenueId,
    actorId: UserId,
    correlationId: CorrelationId,
    tableTypeId: Schema.OptionFromNullOr(TableTypeId),
    name: TableTypeName,
    hourlyRate: Schema.OptionFromNullOr(HourlyRate),
  }
) {}

/** Archive Table type: only one that no active Table uses. */
export class ArchiveTableType extends Schema.Class<ArchiveTableType>(
  "ArchiveTableType"
)({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  tableTypeId: TableTypeId,
}) {}

/**
 * Save Table: add one, last in the order, or edit one when `tableId` is set.
 * The actor sends its name and Table type.
 */
export class SaveTable extends Schema.Class<SaveTable>("SaveTable")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  tableId: Schema.OptionFromNullOr(TableId),
  name: TableName,
  tableTypeId: TableTypeId,
}) {}

/** Archive Table: only one with no running Session. */
export class ArchiveTable extends Schema.Class<ArchiveTable>("ArchiveTable")({
  venueId: VenueId,
  actorId: UserId,
  correlationId: CorrelationId,
  tableId: TableId,
}) {}

/** Reorder Tables: every active Table, once each, first to last. */
export class ReorderTables extends Schema.Class<ReorderTables>("ReorderTables")(
  {
    venueId: VenueId,
    actorId: UserId,
    correlationId: CorrelationId,
    tableIds: Schema.Array(TableId),
  }
) {}

/**
 * Every Command here starts the same way: it names itself in the logs,
 * resolves the actor from the VenueObject's own tables and checks
 * `manage-tables` through `can()`.
 */
const allowed = Effect.fn("VenueObject.manageTables")(function* (
  request: { readonly venueId: VenueId; readonly actorId: UserId },
  annotations: Readonly<Record<string, string>>
) {
  yield* WideEvent.annotate({
    venue_id: request.venueId,
    actor_id: request.actorId,
    ...annotations,
  });

  const actor = yield* actorOf(request.actorId);

  yield* refuseUnless(can(actor, manageTables, yield* loadVenueFacts()));
});

/** The fields every Event of a Command carries, with a new id. */
export const envelopeOf = Effect.fn("VenueObject.envelopeOf")(function* (
  command: {
    readonly venueId: VenueId;
    readonly actorId: UserId;
    readonly correlationId: CorrelationId;
  },
  now: DateTime.Utc
) {
  const random = yield* SecureRandom.SecureRandom;

  return {
    id: EventId.make(yield* random.uuidV7()),
    venueId: command.venueId,
    actorId: command.actorId,
    correlationId: command.correlationId,
    occurredAt: now,
  };
});

/** The active Table types and Tables. Seeing them goes with managing them. */
export const listTables = Effect.fn("VenueObject.listTables")(function* (
  request: ListTables
) {
  yield* allowed(request, {});

  return {
    tableTypes: yield* loadTableTypes(),
    tables: yield* loadTables(),
  };
}, Effect.scoped);

/**
 * Save Table type. Writes the Table type and `TableTypeSaved.v1` in one
 * transaction, and for a new one with a rate, its first Rate rules and
 * `RateRulesChanged.v1` too. A rename to the same name writes nothing. The
 * name must be free among the other active Table types.
 */
export const saveTableType = Effect.fn("VenueObject.saveTableType")(function* (
  command: SaveTableType
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  yield* allowed(command, {
    correlation_id: command.correlationId,
    command: "SaveTableType",
    table_type_id: Option.getOrElse(command.tableTypeId, () => "new"),
  });

  // Only a new Table type takes a rate, and setting one needs manage-rates.
  const hourlyRate = Option.isNone(command.tableTypeId)
    ? command.hourlyRate
    : Option.none();

  if (Option.isSome(hourlyRate)) {
    yield* refuseUnless(
      can(yield* actorOf(command.actorId), manageRates, yield* loadVenueFacts())
    );
  }

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);
  const ratesEnvelope = yield* envelopeOf(command, now);
  const newId = TableTypeId.make(yield* random.uuidV7());

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tableTypes = yield* loadTableTypes();

      const previous = Option.match(command.tableTypeId, {
        onNone: () => Option.some(Option.none<TableType>()),
        onSome: (id) =>
          Option.map(
            Option.fromNullishOr(tableTypes.find((type) => type.id === id)),
            Option.some
          ),
      });

      if (Option.isNone(previous)) {
        return yield* new TableRejected({ problem: "table-type-not-found" });
      }

      const id = Option.getOrElse(command.tableTypeId, () => newId);
      const saved = new TableType({ id, name: command.name });

      if (
        tableNameTaken(
          saved.name,
          tableTypes.filter((type) => type.id !== id)
        )
      ) {
        return yield* new TableRejected({ problem: "table-type-name-taken" });
      }

      if (
        Option.exists(previous.value, (before) => before.name === saved.name)
      ) {
        yield* Effect.logInfo("Table type unchanged");

        return saved;
      }

      yield* Option.match(previous.value, {
        onNone: () => insertTableType(saved, iso(now)),
        onSome: () =>
          sql`UPDATE table_types SET name = ${saved.name} WHERE id = ${id}`,
      });

      const rates = Option.map(hourlyRate, (rate) => firstRates(id, rate, now));

      if (Option.isSome(rates)) {
        yield* insertRates(rates.value, iso(now));
      }

      yield* appendEvents([
        TableTypeSaved.make({
          ...envelope,
          payload: {
            tableTypeId: id,
            name: saved.name,
            previous: Option.map(previous.value, (before) => ({
              name: before.name,
            })),
          },
        }),
        ...Option.toArray(rates).map((first) =>
          RateRulesChanged.make({
            ...ratesEnvelope,
            payload: {
              tableTypeId: id,
              version: first.version,
              weekly: first.weekly,
              previous: Option.none(),
            },
          })
        ),
      ]);

      yield* WideEvent.annotate({
        event_id: envelope.id,
        table_type_id: id,
      });
      yield* Effect.logInfo("Table type saved");

      return saved;
    })
  );
}, Effect.scoped);

/**
 * Archive Table type. Refused while an active Table uses it. Otherwise sets
 * `archived_at` and writes `TableTypeArchived.v1` in one transaction. The
 * row stays, so past Sessions still name it.
 */
export const archiveTableType = Effect.fn("VenueObject.archiveTableType")(
  function* (command: ArchiveTableType) {
    const sql = yield* SqlClient.SqlClient;

    yield* allowed(command, {
      correlation_id: command.correlationId,
      command: "ArchiveTableType",
      table_type_id: command.tableTypeId,
    });

    const now = yield* DateTime.now;
    const envelope = yield* envelopeOf(command, now);

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const tableType = (yield* loadTableTypes()).find(
          (type) => type.id === command.tableTypeId
        );

        if (tableType === undefined) {
          return yield* new TableRejected({ problem: "table-type-not-found" });
        }

        const using = (yield* loadTables()).filter(
          (table) => table.tableTypeId === tableType.id
        );

        if (using.length > 0) {
          return yield* new TableTypeInUse({
            tables: using.map((table) => table.name),
          });
        }

        yield* sql`UPDATE table_types SET archived_at = ${iso(now)}
                   WHERE id = ${tableType.id}`;
        yield* appendEvents([
          TableTypeArchived.make({
            ...envelope,
            payload: { tableTypeId: tableType.id, name: tableType.name },
          }),
        ]);

        yield* WideEvent.annotate({ event_id: envelope.id });
        yield* Effect.logInfo("Table type archived");

        return tableType.id;
      })
    );
  },
  Effect.scoped
);

/**
 * Save Table. Writes the Table and `TableSaved.v1` in one transaction. A new
 * Table goes last in the order. Its Table type must be active, its name free
 * among the other active Tables, and a Table with a running Session keeps its
 * Table type. An edit that changes nothing writes nothing.
 */
export const saveTable = Effect.fn("VenueObject.saveTable")(function* (
  command: SaveTable
) {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;

  yield* allowed(command, {
    correlation_id: command.correlationId,
    command: "SaveTable",
    table_id: Option.getOrElse(command.tableId, () => "new"),
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);
  const newId = TableId.make(yield* random.uuidV7());

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* loadTables();

      const previous = Option.match(command.tableId, {
        onNone: () => Option.some(Option.none<Table>()),
        onSome: (id) =>
          Option.map(
            Option.fromNullishOr(tables.find((table) => table.id === id)),
            Option.some
          ),
      });

      if (Option.isNone(previous)) {
        return yield* new TableRejected({ problem: "table-not-found" });
      }

      const tableTypes = yield* loadTableTypes();

      if (!tableTypes.some((type) => type.id === command.tableTypeId)) {
        return yield* new TableRejected({ problem: "table-type-not-found" });
      }

      const id = Option.getOrElse(command.tableId, () => newId);

      const saved = new Table({
        id,
        name: command.name,
        tableTypeId: command.tableTypeId,
      });

      if (
        tableNameTaken(
          saved.name,
          tables.filter((table) => table.id !== id)
        )
      ) {
        return yield* new TableRejected({ problem: "table-name-taken" });
      }

      const before = previous.value;

      if (
        Option.exists(
          before,
          (table) =>
            table.name === saved.name && table.tableTypeId === saved.tableTypeId
        )
      ) {
        yield* Effect.logInfo("Table unchanged");

        return saved;
      }

      const moves = Option.exists(
        before,
        (table) => table.tableTypeId !== saved.tableTypeId
      );

      if (moves && (yield* tableInPlay(id))) {
        return yield* new TableRejected({ problem: "session-running" });
      }

      yield* Option.match(before, {
        onNone: () => insertTable(saved, iso(now)),
        onSome: () =>
          sql`UPDATE tables
              SET name = ${saved.name}, table_type_id = ${saved.tableTypeId}
              WHERE id = ${id}`,
      });

      yield* appendEvents([
        TableSaved.make({
          ...envelope,
          payload: {
            tableId: id,
            name: saved.name,
            tableTypeId: saved.tableTypeId,
            previous: Option.map(before, (table) => ({
              name: table.name,
              tableTypeId: table.tableTypeId,
            })),
          },
        }),
      ]);

      yield* WideEvent.annotate({ event_id: envelope.id, table_id: id });
      yield* Effect.logInfo("Table saved");

      return saved;
    })
  );
}, Effect.scoped);

/**
 * Archive Table. Refused while a Session runs on it. Otherwise sets
 * `archived_at` and writes `TableArchived.v1` in one transaction. It leaves
 * the order, and the row stays, so past Sessions still name it.
 */
export const archiveTable = Effect.fn("VenueObject.archiveTable")(function* (
  command: ArchiveTable
) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(command, {
    correlation_id: command.correlationId,
    command: "ArchiveTable",
    table_id: command.tableId,
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const table = (yield* loadTables()).find(
        (candidate) => candidate.id === command.tableId
      );

      if (table === undefined) {
        return yield* new TableRejected({ problem: "table-not-found" });
      }

      if (yield* tableInPlay(table.id)) {
        return yield* new TableRejected({ problem: "session-running" });
      }

      yield* sql`UPDATE tables SET archived_at = ${iso(now)}
                 WHERE id = ${table.id}`;
      yield* appendEvents([
        TableArchived.make({
          ...envelope,
          payload: {
            tableId: table.id,
            name: table.name,
            tableTypeId: table.tableTypeId,
          },
        }),
      ]);

      yield* WideEvent.annotate({ event_id: envelope.id });
      yield* Effect.logInfo("Table archived");

      return table.id;
    })
  );
}, Effect.scoped);

/**
 * Reorder Tables. The new order must list every active Table once, or it is
 * stale and refused. Writes the positions and `TablesReordered.v1` in one
 * transaction. The same order writes nothing.
 */
export const reorderTables = Effect.fn("VenueObject.reorderTables")(function* (
  command: ReorderTables
) {
  const sql = yield* SqlClient.SqlClient;

  yield* allowed(command, {
    correlation_id: command.correlationId,
    command: "ReorderTables",
  });

  const now = yield* DateTime.now;
  const envelope = yield* envelopeOf(command, now);

  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* loadTables();
      const previous = tables.map((table) => table.id);

      if (!isOrderOf(command.tableIds, previous)) {
        return yield* new TableRejected({ problem: "order-stale" });
      }

      if (command.tableIds.join(",") === previous.join(",")) {
        yield* Effect.logInfo("Table order unchanged");

        return tables;
      }

      // Only the Tables whose stored position differs, so a small move writes
      // few rows. An archived Table leaves a gap in the stored positions, so
      // a Table can keep its place in the list and still need a new position.
      const positions = yield* tablePositions();

      for (const [position, id] of command.tableIds.entries()) {
        if (positions.get(id) !== position) {
          yield* sql`UPDATE tables SET position = ${position} WHERE id = ${id}`;
        }
      }

      yield* appendEvents([
        TablesReordered.make({
          ...envelope,
          payload: { tableIds: command.tableIds, previous },
        }),
      ]);

      yield* WideEvent.annotate({ event_id: envelope.id });
      yield* Effect.logInfo("Tables reordered");

      return yield* loadTables();
    })
  );
}, Effect.scoped);

/** Any refusal a Table call can answer with, besides its value. */
type Refusal = CommandRefused | VenueGone | TableRejected | TableTypeInUse;

const isRefusal = (failure: unknown): failure is Refusal =>
  failure instanceof CommandRefused ||
  failure instanceof VenueGone ||
  failure instanceof TableRejected ||
  failure instanceof TableTypeInUse;

/**
 * What a Table call answers across the VenueObject's RPC boundary: its
 * value, or why it was refused. `to` runs inside the VenueObject, where any
 * other failure is a bug or an outage and dies. `from` runs in the Worker.
 */
const outcomeOf = <A, I>(value: Schema.Codec<A, I>) => {
  const schema = Schema.Union([
    Schema.TaggedStruct("Done", { value }),
    CommandRefused,
    VenueGone,
    TableRejected,
    TableTypeInUse,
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

export const TablesOutcome = outcomeOf(VenueTables);

export const SavedTableTypeOutcome = outcomeOf(TableType);

export const ArchivedTableTypeOutcome = outcomeOf(TableTypeId);

export const SavedTableOutcome = outcomeOf(Table);

export const ArchivedTableOutcome = outcomeOf(TableId);

export const OrderedTablesOutcome = outcomeOf(Schema.Array(Table));
