import { Schema, SchemaTransformation } from "effect";

import type { ActionOf } from "./policy.ts";
import { can } from "./policy.ts";
import { TableTypeId } from "./pricing/rate-rules.ts";
import { HourlyRate, suggestedHourlyRate } from "./rates.ts";
import type { Membership } from "./venue.ts";
import { actorOfMembership } from "./venue.ts";

/** One billiard table in a Venue. */
export const TableId = Schema.String.pipe(Schema.brand("TableId"));

export type TableId = typeof TableId.Type;

/** A Table's number or name, such as `7` or `VIP 2`, as the Board shows it. */
export const TableName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(20)
).pipe(Schema.brand("TableName"));

export type TableName = typeof TableName.Type;

/** A Table's name as a person types it: trimmed on decode. */
export const TableNameInput = Schema.String.pipe(
  Schema.decodeTo(TableName, SchemaTransformation.trim())
);

/** A Table type's name, such as Regular or VIP. */
export const TableTypeName = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(40)
).pipe(Schema.brand("TableTypeName"));

export type TableTypeName = typeof TableTypeName.Type;

/** A Table type's name as a person types it: trimmed on decode. */
export const TableTypeNameInput = Schema.String.pipe(
  Schema.decodeTo(TableTypeName, SchemaTransformation.trim())
);

/** A group of Tables priced the same way. Only an active one is listed. */
export class TableType extends Schema.Class<TableType>("TableType")({
  id: TableTypeId,
  name: TableTypeName,
}) {}

/**
 * One billiard table and its Table type. Only an active one is listed, in
 * the order the Venue set, which is the order the Board shows.
 */
export class Table extends Schema.Class<Table>("Table")({
  id: TableId,
  name: TableName,
  tableTypeId: TableTypeId,
}) {}

/**
 * How a Table's or Table type's name is compared for uniqueness: trimmed and
 * without case, so "vip " and "VIP" are the same name.
 */
const nameKey = (name: string) => name.trim().toLocaleLowerCase("en");

export const sameTableName = (a: string, b: string) =>
  nameKey(a) === nameKey(b);

/**
 * Whether a name is taken by one of `others`. Pass only the active Tables,
 * or only the active Table types, besides the one being saved: an archived
 * one's name is free again.
 */
export const tableNameTaken = (
  name: string,
  others: readonly { readonly name: string }[]
) => others.some((other) => sameTableName(other.name, name));

/**
 * The most Table types and Tables setup takes, so Create Venue stays a small
 * transaction inside the Free plan's CPU budget. More can be added one at a
 * time on the Tables page.
 */
export const setupLimits = { tableTypes: 20, tables: 100 };

/**
 * One Table type from setup, with the names of its Tables and its hourly
 * rate for the whole week. The Venue sets day and night rates later on the
 * Rates page.
 */
export const SetupTableType = Schema.Struct({
  name: TableTypeNameInput,
  tables: Schema.Array(TableNameInput).check(
    Schema.isMaxLength(setupLimits.tables)
  ),
  hourlyRate: HourlyRate,
});

export type SetupTableType = typeof SetupTableType.Type;

/** The name used twice in setup, if any, compared as `sameTableName` does. */
const repeatedName = (names: readonly string[]) => {
  const seen = new Set<string>();

  return names.find((name) => {
    const key = nameKey(name);
    const repeated = seen.has(key);

    seen.add(key);

    return repeated;
  });
};

/**
 * The Table types and Tables a new Venue starts with. Each name is used once:
 * once among the Table types, and once among every Table. It may be empty,
 * and the Venue adds them later on the Tables page.
 */
export const TableSetup = Schema.Array(SetupTableType).check(
  Schema.isMaxLength(setupLimits.tableTypes),
  Schema.makeFilter((setup: readonly SetupTableType[]) => {
    const type = repeatedName(setup.map((tableType) => tableType.name));

    if (type !== undefined) {
      return `Two Table types are named ${type}. Give each its own name.`;
    }

    const tables = setup.flatMap((tableType) => tableType.tables);

    if (tables.length > setupLimits.tables) {
      return `Setup adds up to ${setupLimits.tables} Tables. Add more later on the Tables page.`;
    }

    const table = repeatedName(tables);

    return table === undefined
      ? true
      : `Two Tables are named ${table}. Give each its own name.`;
  })
);

export type TableSetup = typeof TableSetup.Type;

/**
 * The suggested start that setup selects: one Table type, Regular, with four
 * Tables named 1 to 4, at the suggested hourly rate all week. The Venue can
 * change it in setup and later.
 */
export const suggestedTableSetup: TableSetup = [
  {
    name: TableTypeName.make("Regular"),
    tables: ["1", "2", "3", "4"].map((name) => TableName.make(name)),
    hourlyRate: suggestedHourlyRate,
  },
];

/**
 * Whether `order` lists every one of `active` exactly once, and nothing
 * else. A new order for the Tables, the Menu categories or the Menu items
 * must, so that a stale list, made before someone added or archived one, is
 * refused instead of guessed at.
 */
export const isOrderOf = <Id extends string>(
  order: readonly Id[],
  active: readonly Id[]
) => {
  const wanted = new Set(active);

  return (
    order.length === active.length &&
    new Set(order).size === order.length &&
    order.every((id) => wanted.has(id))
  );
};

/** The `can()` action for seeing and changing Table types and Tables. */
export const manageTables: ActionOf<"ManageTables"> = { _tag: "ManageTables" };

/**
 * Whether a Membership may see the Tables page. The web app uses it only to
 * choose what to show. The VenueObject checks again.
 */
export const canManageTables = (membership: Membership) =>
  can(actorOfMembership(membership), manageTables, { demo: false }).allowed;
