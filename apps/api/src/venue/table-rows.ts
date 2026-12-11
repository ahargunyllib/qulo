import {
  Table,
  TableId,
  TableName,
  TableType,
  TableTypeId,
  TableTypeName,
} from "@qulo/domain";
import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

/**
 * Whether a Session is running on a Table. A Table with one can't be
 * archived or moved to another Table type. Until Sessions exist, none runs;
 * Start Session (#59) answers from its own tables instead.
 */
export class RunningSessions extends Context.Service<
  RunningSessions,
  { readonly onTable: (tableId: TableId) => Effect.Effect<boolean> }
>()("api/venue/RunningSessions") {}

/** No Session runs yet, so no Table is in play. */
export const noRunningSessions = Layer.succeed(RunningSessions)({
  onTable: () => Effect.succeed(false),
});

const TableTypeRow = Schema.Struct({ id: TableTypeId, name: TableTypeName });

const TableRow = Schema.Struct({
  id: TableId,
  name: TableName,
  tableTypeId: TableTypeId,
});

/** The active Table types, oldest first. Archived ones are left out. */
export const loadTableTypes = Effect.fn("VenueObject.loadTableTypes")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: TableTypeRow,
      execute: () => sql`
        SELECT id, name FROM table_types
        WHERE archived_at IS NULL
        ORDER BY created_at, id`,
    })(undefined);

    return rows.map((row) => new TableType(row));
  }
);

/**
 * The active Tables in the Venue's order, the order the Board shows.
 * Archived ones are left out.
 */
export const loadTables = Effect.fn("VenueObject.loadTables")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: TableRow,
    execute: () => sql`
      SELECT id, name, table_type_id FROM tables
      WHERE archived_at IS NULL
      ORDER BY position, id`,
  })(undefined);

  return rows.map((row) => new Table(row));
});

/** Adds a Table type. Call it inside the Command's transaction. */
export const insertTableType = Effect.fn("VenueObject.insertTableType")(
  function* (tableType: TableType, createdAt: string) {
    const sql = yield* SqlClient.SqlClient;

    yield* sql`INSERT INTO table_types ${sql.insert({
      id: tableType.id,
      name: tableType.name,
      createdAt,
    })}`;
  }
);

/**
 * Adds a Table after every other, archived ones too, so it is last in the
 * order. Call it inside the Command's transaction.
 */
export const insertTable = Effect.fn("VenueObject.insertTable")(function* (
  table: Table,
  createdAt: string
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO tables (id, name, table_type_id, position, created_at)
             SELECT ${table.id}, ${table.name}, ${table.tableTypeId},
                    COALESCE(MAX(position) + 1, 0), ${createdAt}
             FROM tables`;
});
