import {
  Package,
  PackageId,
  PackageName,
  PackageTerms,
  TableTypeId,
} from "@qulo/domain";
import { Effect, Schema } from "effect";
import { SqlClient, SqlSchema } from "effect/sql";

const PackageRow = Schema.Struct({
  id: PackageId,
  name: PackageName,
  tableTypeId: TableTypeId,
  minutes: PackageTerms.fields.minutes,
  price: PackageTerms.fields.price,
  hourlyRate: PackageTerms.fields.hourlyRate,
});

/**
 * The active Packages of the active Table types: shortest first, then
 * cheapest, then by name. An archived Package is left out, and so is every
 * Package of an archived Table type, which has no Tables to start one on.
 */
export const loadPackages = Effect.fn("VenueObject.loadPackages")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* SqlSchema.findAll({
    Request: Schema.Void,
    Result: PackageRow,
    execute: () => sql`
      SELECT p.id, p.name, p.table_type_id, p.minutes, p.price, p.hourly_rate
      FROM packages p
      JOIN table_types t ON t.id = p.table_type_id
      WHERE p.archived_at IS NULL AND t.archived_at IS NULL
      ORDER BY p.minutes, p.price, p.name COLLATE NOCASE, p.id`,
  })(undefined);

  return rows.map(
    (row) =>
      new Package({
        id: row.id,
        name: row.name,
        terms: {
          tableTypeId: row.tableTypeId,
          minutes: row.minutes,
          price: row.price,
          hourlyRate: row.hourlyRate,
        },
      })
  );
});

/** Adds a Package. Call it inside the Command's transaction. */
export const insertPackage = Effect.fn("VenueObject.insertPackage")(function* (
  saved: Package,
  createdAt: string
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`INSERT INTO packages ${sql.insert({
    id: saved.id,
    name: saved.name,
    tableTypeId: saved.terms.tableTypeId,
    minutes: saved.terms.minutes,
    price: saved.terms.price,
    hourlyRate: saved.terms.hourlyRate,
    createdAt,
  })}`;
});

/** Writes an edited Package's name and terms. Call it inside the transaction. */
export const updatePackage = Effect.fn("VenueObject.updatePackage")(function* (
  saved: Package
) {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE packages SET ${sql.update({
    name: saved.name,
    tableTypeId: saved.terms.tableTypeId,
    minutes: saved.terms.minutes,
    price: saved.terms.price,
    hourlyRate: saved.terms.hourlyRate,
  })} WHERE id = ${saved.id}`;
});
