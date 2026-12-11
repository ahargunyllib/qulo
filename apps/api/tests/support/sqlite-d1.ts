/// <reference types="node" />
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue, SQLOutputValue } from "node:sqlite";

import { D1Client } from "@effect/sql-d1";
import { Layer } from "effect";
import * as Str from "effect/String";

type D1Database = Parameters<typeof D1Client.layer>[0]["db"];

type Row = Record<string, SQLOutputValue>;

const MIGRATIONS = path.join(import.meta.dirname, "../../migrations");

/** A batch the test holds back until it releases it. */
interface Held {
  readonly reach: (value: undefined) => void;
  readonly released: Promise<undefined>;
}

/** One statement with its parameters bound, as `prepare(sql).bind()` gives it. */
interface Bound {
  readonly all: () => Promise<{ results: Row[]; success: true }>;
  readonly raw: () => Promise<SQLOutputValue[][]>;
  readonly rows: () => Row[];
}

/**
 * Whether `value` has what @effect/sql-d1 calls on a D1 binding:
 * `prepare(sql).bind(...)` with `.all()` and `.raw()`, and `batch(...)`.
 * The rest of the binding (`exec`, `withSession`, `dump`) is never used.
 */
const usableAsD1 = <
  T extends { readonly prepare: unknown; readonly batch: unknown },
>(
  value: T
): value is T & D1Database =>
  typeof value.prepare === "function" && typeof value.batch === "function";

/**
 * An in-memory SQLite database with every migration applied, behind the
 * part of the D1 binding that `@effect/sql-d1` uses. Lets a test run a
 * store's real SQL without a Worker.
 */
export const makeDatabase = () => {
  const sqlite = new DatabaseSync(":memory:");
  // D1 enforces foreign keys, so ON DELETE CASCADE runs.
  sqlite.exec("PRAGMA foreign_keys = ON");

  for (const file of readdirSync(MIGRATIONS).toSorted()) {
    sqlite.exec(readFileSync(path.join(MIGRATIONS, file), "utf-8"));
  }

  // While `outage.batches` is true, every batch fails, as when a VenueObject
  // can't reach D1. Single statements, such as sign-in's, still work.
  const outage = { batches: false };

  // A batch held here waits until the test releases it, as a write still on
  // its way to D1 does.
  const gate = new Set<Held>();

  /**
   * Holds the next batch. `reached` settles when a batch arrives and waits,
   * and it runs once `release` is called.
   */
  const holdNextBatch = () => {
    const reached = Promise.withResolvers<undefined>();
    const released = Promise.withResolvers<undefined>();

    gate.add({ reach: reached.resolve, released: released.promise });

    return {
      reached: reached.promise,
      release: () => {
        released.resolve(undefined);
      },
    };
  };

  const prepare = (sql: string) => ({
    bind: (...params: SQLInputValue[]): Bound => {
      const rows = () => sqlite.prepare(sql).all(...params);

      return {
        all: async () => {
          await Promise.resolve();

          return { results: rows(), success: true };
        },
        raw: async () => {
          await Promise.resolve();

          return rows().map((row) => Object.values(row));
        },
        rows,
      };
    },
  });

  // A D1 batch is one transaction: all of it applies, or none.
  const batch = async (statements: readonly Bound[]) => {
    const [held] = gate;

    if (held === undefined) {
      await Promise.resolve();
    } else {
      gate.delete(held);
      held.reach(undefined);
      await held.released;
    }

    if (outage.batches) {
      throw new Error("D1 is unreachable");
    }

    sqlite.exec("BEGIN");

    try {
      const results = statements.map((statement) => ({
        results: statement.rows(),
        success: true,
      }));

      sqlite.exec("COMMIT");

      return results;
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  };

  const db = { prepare, batch };

  if (!usableAsD1(db)) {
    throw new Error("The SQLite stand-in lacks prepare or batch");
  }

  return {
    sqlite,
    outage,
    holdNextBatch,
    layer: D1Client.layer({
      db,
      transformQueryNames: Str.camelToSnake,
      transformResultNames: Str.snakeToCamel,
    }).pipe(Layer.orDie),
  };
};
