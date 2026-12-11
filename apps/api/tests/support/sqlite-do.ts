/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";

import { SqliteClient } from "@effect/sql-sqlite-do";
import * as Str from "effect/String";

type Storage = NonNullable<Parameters<typeof SqliteClient.layer>[0]["storage"]>;

const MIGRATIONS = path.join(import.meta.dirname, "../../venue-migrations");

/**
 * Whether `value` has what `@effect/sql-sqlite-do` calls on a Durable
 * Object's storage: `sql.exec(...)` and `transaction(...)`. The rest of the
 * storage API is never used.
 */
const usableAsStorage = <
  T extends { readonly sql: unknown; readonly transaction: unknown },
>(
  value: T
): value is T & Storage =>
  typeof value.transaction === "function" &&
  typeof value.sql === "object" &&
  value.sql !== null;

/**
 * A VenueObject's SQLite storage in memory, with every migration in
 * `venue-migrations` applied, as the VenueObject applies them when it starts.
 */
export const makeVenueStorage = () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON");

  for (const file of readdirSync(MIGRATIONS).toSorted()) {
    sqlite.exec(readFileSync(path.join(MIGRATIONS, file), "utf-8"));
  }

  // Every statement the VenueObject ran, in order, for tests that check what
  // a call read.
  const statements: string[] = [];

  const exec = (query: string, ...bindings: SQLInputValue[]) => {
    statements.push(query);
    const statement = sqlite.prepare(query);
    const columnNames = statement.columns().map((column) => column.name);
    const rows = statement.all(...bindings);

    const values: SQLOutputValue[][] = rows.map((row) =>
      columnNames.map((name) => row[name] ?? null)
    );

    return {
      columnNames,
      raw: () => values[Symbol.iterator](),
      toArray: () => rows,
    };
  };

  let depth = 0;

  // Like a Durable Object's `transaction()`: a nested call is a savepoint, and
  // `rollback()` or a rejection undoes only its own writes.
  const transaction = async <T>(
    closure: (txn: { readonly rollback: () => void }) => Promise<T>
  ) => {
    depth += 1;
    const name = `txn_${depth}`;
    let rolledBack = false;
    sqlite.exec(`SAVEPOINT ${name}`);

    try {
      const result = await closure({
        rollback: () => {
          rolledBack = true;
        },
      });

      if (rolledBack) {
        sqlite.exec(`ROLLBACK TO ${name}`);
      }

      sqlite.exec(`RELEASE ${name}`);

      return result;
    } catch (error) {
      sqlite.exec(`ROLLBACK TO ${name}`);
      sqlite.exec(`RELEASE ${name}`);
      throw error;
    } finally {
      depth -= 1;
    }
  };

  const storage = { sql: { exec }, transaction };

  if (!usableAsStorage(storage)) {
    throw new Error("The SQLite stand-in lacks sql or transaction");
  }

  return {
    sqlite,
    statements,
    layer: SqliteClient.layer({
      storage,
      transformQueryNames: Str.camelToSnake,
      transformResultNames: Str.snakeToCamel,
    }),
  };
};
