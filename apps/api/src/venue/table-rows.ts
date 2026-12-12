import {
  Table,
  TableId,
  TableName,
  TableType,
  TableTypeId,
  TableTypeName,
} from "@qulo/domain";
import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const TableTypeRow = Schema.Struct({ id: TableTypeId, name: TableTypeName });

const TableRow = Schema.Struct({
  id: TableId,
  name: TableName,
  tableTypeId: TableTypeId,
});

const PositionRow = Schema.Struct({ id: TableId, position: Schema.Int });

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

/** Each active Table's position, by id. */
export const tablePositions = Effect.fn("VenueObject.tablePositions")(
  function* () {
    const sql = yield* SqlClient.SqlClient;

    const rows = yield* SqlSchema.findAll({
      Request: Schema.Void,
      Result: PositionRow,
      execute: () => sql`
        SELECT id, position FROM tables WHERE archived_at IS NULL`,
    })(undefined);

    return new Map(rows.map((row) => [row.id, row.position]));
  }
);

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
