import {
  HourlyRate,
  Table,
  TableId,
  TableName,
  TableNameInput,
  TableType,
  TableTypeId,
  TableTypeNameInput,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi, HttpApiSchema } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/** The Venue has no active Table type with this id. It may be archived. */
export class TableTypeNotFound extends Schema.TaggedError<TableTypeNotFound>()(
  "TableTypeNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** The Venue has no active Table with this id. It may be archived. */
export class TableNotFound extends Schema.TaggedError<TableNotFound>()(
  "TableNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** Another active Table type already has this name, compared without case. */
export class TableTypeNameTaken extends Schema.TaggedError<TableTypeNameTaken>()(
  "TableTypeNameTaken",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** Another active Table already has this name, compared without case. */
export class TableNameTaken extends Schema.TaggedError<TableNameTaken>()(
  "TableNameTaken",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * Active Tables still use the Table type, so it can't be archived until they
 * move to another Table type or are archived. Names them.
 */
export class TableTypeInUse extends Schema.TaggedError<TableTypeInUse>()(
  "TableTypeInUse",
  { tables: Schema.Array(TableName) },
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * A Session is running on the Table, so it can't be archived or moved to
 * another Table type until the Session stops.
 */
export class TableInPlay extends Schema.TaggedError<TableInPlay>()(
  "TableInPlay",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The new order doesn't list exactly the active Tables: someone added or
 * archived a Table since the list was read. Read it again.
 */
export class TableOrderStale extends Schema.TaggedError<TableOrderStale>()(
  "TableOrderStale",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The active Table types, oldest first, and the active Tables in order. */
export const VenueTables = Schema.Struct({
  tableTypes: Schema.Array(TableType),
  tables: Schema.Array(Table),
});

export type VenueTables = typeof VenueTables.Type;

/** A Table type as a Member renames it. */
export const TableTypeInput = Schema.Struct({ name: TableTypeNameInput });

/**
 * A new Table type as a Member adds it: its name, and its hourly rate for
 * the whole week, which needs `manage-rates`. Without a rate, it has no Rate
 * rules until a Member sets them on the Rates page, and no Session can start
 * on its Tables.
 */
export const NewTableTypeInput = Schema.Struct({
  name: TableTypeNameInput,
  hourlyRate: Schema.OptionFromNullOr(HourlyRate),
});

/** A Table as a Member saves it: its name and its Table type. */
export const TableInput = Schema.Struct({
  name: TableNameInput,
  tableTypeId: TableTypeId,
});

/** For a Member with `manage-tables`: a Venue's Table types and Tables. */
export class TablesApiGroup extends HttpApiGroup.make("tables")
  .add(
    // The active Table types and Tables.
    HttpApiEndpoint.get("list", "/:venueId/tables", {
      params: { venueId: VenueId },
      success: VenueTables,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Adds a Table type, and its first Rate rules when it has a rate.
    HttpApiEndpoint.post("addTableType", "/:venueId/table-types", {
      params: { venueId: VenueId },
      payload: NewTableTypeInput,
      success: TableType,
      error: [VenueNotFound, NotAllowed, TableTypeNameTaken],
    })
  )
  .add(
    // Renames a Table type.
    HttpApiEndpoint.put(
      "renameTableType",
      "/:venueId/table-types/:tableTypeId",
      {
        params: { venueId: VenueId, tableTypeId: TableTypeId },
        payload: TableTypeInput,
        success: TableType,
        error: [
          VenueNotFound,
          NotAllowed,
          TableTypeNotFound,
          TableTypeNameTaken,
        ],
      }
    )
  )
  .add(
    // Archives a Table type that no active Table uses.
    HttpApiEndpoint.post(
      "archiveTableType",
      "/:venueId/table-types/:tableTypeId/archive",
      {
        params: { venueId: VenueId, tableTypeId: TableTypeId },
        success: HttpApiSchema.NoContent,
        error: [VenueNotFound, NotAllowed, TableTypeNotFound, TableTypeInUse],
      }
    )
  )
  .add(
    // Adds a Table, last in the order.
    HttpApiEndpoint.post("addTable", "/:venueId/tables", {
      params: { venueId: VenueId },
      payload: TableInput,
      success: Table,
      error: [VenueNotFound, NotAllowed, TableTypeNotFound, TableNameTaken],
    })
  )
  .add(
    // Renames a Table or moves it to another Table type.
    HttpApiEndpoint.put("editTable", "/:venueId/tables/:tableId", {
      params: { venueId: VenueId, tableId: TableId },
      payload: TableInput,
      success: Table,
      error: [
        VenueNotFound,
        NotAllowed,
        TableNotFound,
        TableTypeNotFound,
        TableNameTaken,
        TableInPlay,
      ],
    })
  )
  .add(
    // Archives a Table with no running Session.
    HttpApiEndpoint.post("archiveTable", "/:venueId/tables/:tableId/archive", {
      params: { venueId: VenueId, tableId: TableId },
      success: HttpApiSchema.NoContent,
      error: [VenueNotFound, NotAllowed, TableNotFound, TableInPlay],
    })
  )
  .add(
    // Puts the active Tables in a new order: every one, once, first to last.
    HttpApiEndpoint.put("reorderTables", "/:venueId/table-order", {
      params: { venueId: VenueId },
      payload: Schema.Struct({
        tableIds: Schema.Array(TableId).check(Schema.isMaxLength(500)),
      }),
      success: Schema.Array(Table),
      error: [VenueNotFound, NotAllowed, TableOrderStale],
    })
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
