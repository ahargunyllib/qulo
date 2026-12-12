import { VenueTables } from "@qulo/api";
import {
  Membership,
  suggestedTableSetup,
  suggestedVenueSettings,
  Table,
  TableType,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

/** Every Venue setting at its suggested answer, as setup sends them. */
const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeTables = Schema.decodeUnknownSync(VenueTables);
const decodeTableType = Schema.decodeUnknownSync(TableType);
const decodeTable = Schema.decodeUnknownSync(Table);

const decodeTag = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const decodeIssues = Schema.decodeUnknownSync(
  Schema.Struct({
    _tag: Schema.String,
    issues: Schema.Array(Schema.Struct({ path: Schema.Array(Schema.String) })),
  })
);

/**
 * Ana signs in and creates a Venue with `tableTypes` from setup, so she is
 * its Owner. Anyone else can sign in later and be made a Member with one of
 * the Venue's Roles.
 */
const venueOfAna = async (setup: readonly unknown[] = suggestedTableSetup) => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  const signIn = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = Option.fromNullishOr(
      /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(
        mail.sent.at(-1)?.text ?? ""
      )?.groups?.token
    ).pipe(Option.getOrThrow);

    const redeemed = await app.call("/api/auth/magic-link/redeem", {
      body: { token },
    });

    return cookieFrom(redeemed);
  };

  const ana = await signIn("ana@example.com");

  const created = await app.call("/api/venues", {
    cookie: ana,
    body: { name: "Rack & Roll", settings: suggested, tableTypes: setup },
  });

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  const userId = async (cookie: string) => {
    const response = await app.call("/api/auth/me", { cookie });

    return Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await response.json()
    ).user.id;
  };

  /** Signs the email in and makes them a Member with the Role. */
  const memberWith = async (email: string, roleName: string) => {
    const cookie = await signIn(email);

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(cookie),
      roleName,
    });

    return cookie;
  };

  const list = async (cookie = ana) => {
    const response = await app.call(`${base}/tables`, { cookie });

    expect(response.status).toBe(200);

    return decodeTables(await response.json());
  };

  /** The active Tables as `Type: name, name` lines, in order, by Table type. */
  const layout = async (cookie = ana) => {
    const { tableTypes, tables } = await list(cookie);

    return tableTypes.map(
      (type) =>
        `${type.name}: ${tables
          .filter((table) => table.tableTypeId === type.id)
          .map((table) => table.name)
          .join(", ")}`
    );
  };

  const addTableType = async (name: string, cookie = ana) =>
    await app.call(`${base}/table-types`, {
      cookie,
      body: { name, hourlyRate: null },
    });

  const renameTableType = async (id: string, name: string, cookie = ana) =>
    await app.call(`${base}/table-types/${id}`, {
      cookie,
      body: { name },
      method: "PUT",
    });

  const archiveTableType = async (id: string, cookie = ana) =>
    await app.call(`${base}/table-types/${id}/archive`, {
      cookie,
      method: "POST",
    });

  const addTable = async (name: string, tableTypeId: string, cookie = ana) =>
    await app.call(`${base}/tables`, { cookie, body: { name, tableTypeId } });

  const editTable = async (
    id: string,
    body: { readonly name: string; readonly tableTypeId: string },
    cookie = ana
  ) => await app.call(`${base}/tables/${id}`, { cookie, body, method: "PUT" });

  const archiveTable = async (id: string, cookie = ana) =>
    await app.call(`${base}/tables/${id}/archive`, { cookie, method: "POST" });

  const reorder = async (tableIds: readonly string[], cookie = ana) =>
    await app.call(`${base}/table-order`, {
      cookie,
      body: { tableIds },
      method: "PUT",
    });

  /** The payloads of the Events of this type, oldest first. */
  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** The names and previous values of the Events of this type. */
  const saved = (type: string) =>
    events(type).map((payload) => ({
      name: payload.name,
      previous: payload.previous,
    }));

  /** A row of the VenueObject's table, by id: its name and whether it is archived. */
  const stored = (table: "tables" | "table_types", id: string) => ({
    ...venueObject.sqlite
      .prepare(
        `SELECT name, archived_at IS NOT NULL AS archived FROM ${table} WHERE id = ?`
      )
      .get(id),
  });

  /** The active Tables' names, in order. */
  const names = async () => {
    const { tables } = await list();

    return tables.map((table) => table.name);
  };

  /** The active Tables' ids, in order. */
  const ids = async () => {
    const { tables } = await list();

    return tables.map((table) => table.id);
  };

  /** Adds a Table type that must be saved, and answers it. */
  const newTableType = async (name: string) => {
    const response = await addTableType(name);

    expect(response.status).toBe(200);

    return decodeTableType(await response.json());
  };

  /** The Table type of this name, from the list. */
  const tableType = async (name: string) => {
    const { tableTypes } = await list();
    const found = tableTypes.find((type) => type.name === name);

    if (found === undefined) {
      throw new Error(`No active Table type named ${name}`);
    }

    return found;
  };

  /** The Table of this name, from the list. */
  const table = async (name: string) => {
    const { tables } = await list();
    const found = tables.find((candidate) => candidate.name === name);

    if (found === undefined) {
      throw new Error(`No active Table named ${name}`);
    }

    return found;
  };

  /** Starts a Session on the Table, which must start. */
  const play = async (tableId: string) => {
    const started = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId },
    });

    expect(started.status).toBe(200);
  };

  return {
    app,
    venue,
    venueObject,
    ana,
    play,
    memberWith,
    list,
    layout,
    addTableType,
    renameTableType,
    archiveTableType,
    addTable,
    editTable,
    archiveTable,
    reorder,
    events,
    saved,
    stored,
    names,
    ids,
    newTableType,
    tableType,
    table,
  };
};

const tagOf = async (response: Response) => {
  const body: unknown = await response.json();

  return decodeTag(body)._tag;
};

/** Signs Ana in to a new app, for a setup that must be refused. */
const signedInApp = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  await app.call("/api/auth/magic-link", {
    body: { email: "ana@example.com" },
  });

  const token = /token=(?<token>[\w-]+)/u.exec(mail.sent.at(-1)?.text ?? "")
    ?.groups?.token;

  const redeemed = await app.call("/api/auth/magic-link/redeem", {
    body: { token },
  });

  return { app, cookie: cookieFrom(redeemed) };
};

describe("Setup", () => {
  it("creates the suggested Table type and its Tables, in order", async () => {
    const { layout, saved } = await venueOfAna();

    await expect(layout()).resolves.toStrictEqual(["Regular: 1, 2, 3, 4"]);
    expect(saved("TableTypeSaved.v1")).toStrictEqual([
      { name: "Regular", previous: null },
    ]);
    expect(saved("TableSaved.v1")).toStrictEqual(
      ["1", "2", "3", "4"].map((name) => ({ name, previous: null }))
    );
  });

  it("creates the Table types and Tables the Venue picked", async () => {
    const { layout } = await venueOfAna([
      { name: " Regular ", tables: ["1", "2"], hourlyRate: 30_000 },
      { name: "VIP", tables: ["3"], hourlyRate: 30_000 },
      { name: "Snooker", tables: [], hourlyRate: 30_000 },
    ]);

    await expect(layout()).resolves.toStrictEqual([
      "Regular: 1, 2",
      "VIP: 3",
      "Snooker: ",
    ]);
  });

  it("creates no Tables when setup has none", async () => {
    const { list, events } = await venueOfAna([]);

    await expect(list()).resolves.toStrictEqual({
      tableTypes: [],
      tables: [],
    });
    expect(events("TableSaved.v1")).toStrictEqual([]);
  });

  it("leaves no D1 rows behind: the Board reads Tables from the VenueObject", async () => {
    const { venueObject } = await venueOfAna();

    const behind = venueObject.sqlite
      .prepare("SELECT COUNT(*) AS count FROM d1_behind")
      .get();

    expect(Number(behind?.count)).toBe(0);
  });

  it.each([
    {
      why: "two Table types with one name",
      setup: [
        { name: "VIP", tables: [], hourlyRate: 30_000 },
        { name: "vip", tables: [], hourlyRate: 30_000 },
      ],
    },
    {
      why: "two Tables with one name",
      setup: [
        { name: "Regular", tables: ["1"], hourlyRate: 30_000 },
        { name: "VIP", tables: ["1"], hourlyRate: 30_000 },
      ],
    },
    {
      why: "a Table type without a name",
      setup: [{ name: " ", tables: [], hourlyRate: 30_000 }],
    },
  ])("refuses setup with $why", async ({ setup }) => {
    const { app, cookie } = await signedInApp();

    const created = await app.call("/api/venues", {
      cookie,
      body: { name: "Rack & Roll", settings: suggested, tableTypes: setup },
    });

    expect(created.status).toBe(400);

    const body = decodeIssues(await created.json());

    expect({
      tag: body._tag,
      fields: [...new Set(body.issues.map((issue) => issue.path[0]))],
    }).toStrictEqual({ tag: "InvalidRequest", fields: ["tableTypes"] });
    expect(app.sqlite.prepare("SELECT id FROM venues").all()).toStrictEqual([]);
  });
});

describe("List Tables", () => {
  it("lets a Member whose Role holds manage-tables see them", async () => {
    const { memberWith, layout } = await venueOfAna();
    const admin = await memberWith("budi@example.com", "Admin");

    await expect(layout(admin)).resolves.toStrictEqual(["Regular: 1, 2, 3, 4"]);
  });

  it("refuses a Member without manage-tables with 403", async () => {
    const { app, venue, memberWith } = await venueOfAna();
    const cashier = await memberWith("budi@example.com", "Cashier");

    const response = await app.call(`/api/venues/${venue.id}/tables`, {
      cookie: cashier,
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "manage-tables",
    });
  });

  it("answers a request without an auth session with 401", async () => {
    const { app, venue } = await venueOfAna();

    const response = await app.call(`/api/venues/${venue.id}/tables`);

    expect(response.status).toBe(401);
  });

  it("answers a Venue the User isn't a Member of with 404", async () => {
    const { venue } = await venueOfAna();
    const other = await venueOfAna();

    const response = await other.app.call(`/api/venues/${venue.id}/tables`, {
      cookie: other.ana,
    });

    expect(response.status).toBe(404);
  });
});

describe("Table types", () => {
  it("adds a Table type after the others", async () => {
    const { newTableType, layout, saved } = await venueOfAna();

    const vip = await newTableType("  VIP ");

    expect(vip.name).toBe("VIP");
    await expect(layout()).resolves.toStrictEqual([
      "Regular: 1, 2, 3, 4",
      "VIP: ",
    ]);
    expect(saved("TableTypeSaved.v1").at(-1)).toStrictEqual({
      name: "VIP",
      previous: null,
    });
  });

  it("refuses a name another active Table type has, without case", async () => {
    const { addTableType } = await venueOfAna();

    const added = await addTableType(" regular");

    expect(added.status).toBe(409);
    await expect(tagOf(added)).resolves.toBe("TableTypeNameTaken");
  });

  it.each(["", "   ", "x".repeat(41)])(
    "refuses the name %j with 400",
    async (name) => {
      const { addTableType } = await venueOfAna();

      const added = await addTableType(name);

      expect(added.status).toBe(400);
      await expect(tagOf(added)).resolves.toBe("InvalidRequest");
    }
  );

  it("renames a Table type", async () => {
    const { renameTableType, tableType, layout, saved } = await venueOfAna();
    const regular = await tableType("Regular");

    const renamed = await renameTableType(regular.id, "Standard");

    expect(renamed.status).toBe(200);
    await expect(layout()).resolves.toStrictEqual(["Standard: 1, 2, 3, 4"]);
    expect(saved("TableTypeSaved.v1").at(-1)).toStrictEqual({
      name: "Standard",
      previous: { name: "Regular" },
    });
  });

  it("writes nothing when the name doesn't change", async () => {
    const { renameTableType, tableType, events } = await venueOfAna();
    const regular = await tableType("Regular");

    const renamed = await renameTableType(regular.id, " Regular ");

    expect(renamed.status).toBe(200);
    expect(events("TableTypeSaved.v1")).toHaveLength(1);
  });

  it("lets a Table type change the case of its own name", async () => {
    const { renameTableType, tableType, layout } = await venueOfAna();
    const regular = await tableType("Regular");

    const renamed = await renameTableType(regular.id, "REGULAR");

    expect(renamed.status).toBe(200);
    await expect(layout()).resolves.toStrictEqual(["REGULAR: 1, 2, 3, 4"]);
  });

  it("refuses a rename to another Table type's name", async () => {
    const { newTableType, renameTableType } = await venueOfAna();
    const vip = await newTableType("VIP");

    const renamed = await renameTableType(vip.id, "regular");

    expect(renamed.status).toBe(409);
    await expect(tagOf(renamed)).resolves.toBe("TableTypeNameTaken");
  });

  it("answers a Table type it doesn't know with 404", async () => {
    const { renameTableType, archiveTableType } = await venueOfAna();

    const renamed = await renameTableType("type-unknown", "VIP");
    const archived = await archiveTableType("type-unknown");

    expect([renamed.status, archived.status]).toStrictEqual([404, 404]);
    await expect(tagOf(renamed)).resolves.toBe("TableTypeNotFound");
  });

  it("refuses to archive a Table type that active Tables use, naming them", async () => {
    const { archiveTableType, tableType, layout, events } = await venueOfAna();
    const regular = await tableType("Regular");

    const archived = await archiveTableType(regular.id);

    expect(archived.status).toBe(409);
    await expect(archived.json()).resolves.toStrictEqual({
      _tag: "TableTypeInUse",
      tables: ["1", "2", "3", "4"],
    });
    await expect(layout()).resolves.toStrictEqual(["Regular: 1, 2, 3, 4"]);
    expect(events("TableTypeArchived.v1")).toStrictEqual([]);
  });

  it("archives a Table type no active Table uses, and keeps its row", async () => {
    const { newTableType, archiveTableType, layout, events, stored } =
      await venueOfAna();

    const vip = await newTableType("VIP");

    const archived = await archiveTableType(vip.id);

    expect(archived.status).toBe(204);
    await expect(layout()).resolves.toStrictEqual(["Regular: 1, 2, 3, 4"]);
    expect(events("TableTypeArchived.v1")).toStrictEqual([
      { tableTypeId: vip.id, name: "VIP" },
    ]);
    expect(stored("table_types", vip.id)).toStrictEqual({
      name: "VIP",
      archived: 1,
    });
  });

  it("hides an archived Table type from Tables, and can't archive it twice", async () => {
    const { newTableType, archiveTableType, addTable } = await venueOfAna();
    const vip = await newTableType("VIP");

    await archiveTableType(vip.id);

    const added = await addTable("9", vip.id);
    const again = await archiveTableType(vip.id);

    expect([added.status, again.status]).toStrictEqual([404, 404]);
    await expect(tagOf(added)).resolves.toBe("TableTypeNotFound");
  });

  it("frees an archived Table type's name for a new one", async () => {
    const { newTableType, archiveTableType, layout } = await venueOfAna();
    const vip = await newTableType("VIP");

    await archiveTableType(vip.id);
    const again = await newTableType("VIP");

    expect(again.id).not.toBe(vip.id);
    await expect(layout()).resolves.toStrictEqual([
      "Regular: 1, 2, 3, 4",
      "VIP: ",
    ]);
  });
});

describe("Tables", () => {
  it("adds a Table last in the order", async () => {
    const { newTableType, addTable, names, saved } = await venueOfAna();
    const vip = await newTableType("VIP");

    const added = await addTable(" VIP 1 ", vip.id);

    expect(added.status).toBe(200);

    const table = decodeTable(await added.json());

    expect({ name: table.name, tableTypeId: table.tableTypeId }).toStrictEqual({
      name: "VIP 1",
      tableTypeId: vip.id,
    });
    await expect(names()).resolves.toStrictEqual(["1", "2", "3", "4", "VIP 1"]);
    expect(saved("TableSaved.v1").at(-1)).toStrictEqual({
      name: "VIP 1",
      previous: null,
    });
  });

  it("refuses a name another active Table has, in any Table type", async () => {
    const { newTableType, addTable } = await venueOfAna();
    const vip = await newTableType("VIP");

    const added = await addTable(" 2", vip.id);

    expect(added.status).toBe(409);
    await expect(tagOf(added)).resolves.toBe("TableNameTaken");
  });

  it("refuses a Table type it doesn't know", async () => {
    const { addTable } = await venueOfAna();

    const added = await addTable("9", "type-unknown");

    expect(added.status).toBe(404);
    await expect(tagOf(added)).resolves.toBe("TableTypeNotFound");
  });

  it.each(["", "  ", "x".repeat(21)])(
    "refuses the name %j with 400",
    async (name) => {
      const { addTable, tableType } = await venueOfAna();
      const regular = await tableType("Regular");

      const added = await addTable(name, regular.id);

      expect(added.status).toBe(400);
    }
  );

  it("renames a Table and moves it to another Table type", async () => {
    const { newTableType, editTable, table, layout, events } =
      await venueOfAna();

    const vip = await newTableType("VIP");
    const four = await table("4");

    const edited = await editTable(four.id, {
      name: "VIP 1",
      tableTypeId: vip.id,
    });

    expect(edited.status).toBe(200);
    await expect(layout()).resolves.toStrictEqual([
      "Regular: 1, 2, 3",
      "VIP: VIP 1",
    ]);
    expect(events("TableSaved.v1").at(-1)).toStrictEqual({
      tableId: four.id,
      name: "VIP 1",
      tableTypeId: vip.id,
      previous: { name: "4", tableTypeId: four.tableTypeId },
    });
  });

  it("writes nothing when a Table doesn't change", async () => {
    const { editTable, table, events } = await venueOfAna();
    const one = await table("1");

    const edited = await editTable(one.id, {
      name: " 1 ",
      tableTypeId: one.tableTypeId,
    });

    expect(edited.status).toBe(200);
    expect(events("TableSaved.v1")).toHaveLength(4);
  });

  it("refuses a rename to another Table's name", async () => {
    const { editTable, table } = await venueOfAna();
    const one = await table("1");

    const edited = await editTable(one.id, {
      name: "2",
      tableTypeId: one.tableTypeId,
    });

    expect(edited.status).toBe(409);
    await expect(tagOf(edited)).resolves.toBe("TableNameTaken");
  });

  it("refuses to move a Table with a running Session to another Table type", async () => {
    const { newTableType, editTable, table, play, layout } = await venueOfAna();

    const vip = await newTableType("VIP");
    const one = await table("1");

    await play(one.id);

    const moved = await editTable(one.id, { name: "1", tableTypeId: vip.id });

    expect(moved.status).toBe(409);
    await expect(tagOf(moved)).resolves.toBe("TableInPlay");
    await expect(layout()).resolves.toStrictEqual([
      "Regular: 1, 2, 3, 4",
      "VIP: ",
    ]);
  });

  it("lets a Table with a running Session be renamed in its Table type", async () => {
    const { editTable, table, play } = await venueOfAna();
    const one = await table("1");

    await play(one.id);

    const renamed = await editTable(one.id, {
      name: "One",
      tableTypeId: one.tableTypeId,
    });

    expect(renamed.status).toBe(200);
  });

  it("archives a Table, hides it and keeps its row", async () => {
    const { archiveTable, table, names, events, stored } = await venueOfAna();
    const two = await table("2");

    const archived = await archiveTable(two.id);

    expect(archived.status).toBe(204);
    await expect(names()).resolves.toStrictEqual(["1", "3", "4"]);
    expect(events("TableArchived.v1")).toStrictEqual([
      { tableId: two.id, name: "2", tableTypeId: two.tableTypeId },
    ]);
    expect(stored("tables", two.id)).toStrictEqual({ name: "2", archived: 1 });
  });

  it("frees an archived Table's name, and can't edit or archive it again", async () => {
    const { archiveTable, addTable, editTable, table } = await venueOfAna();
    const two = await table("2");

    await archiveTable(two.id);

    const again = await archiveTable(two.id);

    const edited = await editTable(two.id, {
      name: "2",
      tableTypeId: two.tableTypeId,
    });

    const added = await addTable("2", two.tableTypeId);

    expect([again.status, edited.status, added.status]).toStrictEqual([
      404, 404, 200,
    ]);
    await expect(tagOf(again)).resolves.toBe("TableNotFound");
  });

  it("refuses to archive a Table with a running Session", async () => {
    const { archiveTable, table, play, events } = await venueOfAna();
    const three = await table("3");

    await play(three.id);

    const archived = await archiveTable(three.id);

    expect(archived.status).toBe(409);
    await expect(tagOf(archived)).resolves.toBe("TableInPlay");
    expect(events("TableArchived.v1")).toStrictEqual([]);
  });

  it("archives a Table type once its last Table is archived", async () => {
    const { archiveTable, archiveTableType, ids, tableType, list } =
      await venueOfAna();

    const regular = await tableType("Regular");
    const [one, two, three, four] = await ids();

    await archiveTable(String(one));
    await archiveTable(String(two));
    await archiveTable(String(three));
    await archiveTable(String(four));

    const archived = await archiveTableType(regular.id);

    expect(archived.status).toBe(204);
    await expect(list()).resolves.toStrictEqual({
      tableTypes: [],
      tables: [],
    });
  });
});

describe("Reorder Tables", () => {
  it("puts the Tables in the new order", async () => {
    const { reorder, ids, names, events } = await venueOfAna();
    const before = await ids();
    const order = [before[3], before[0], before[1], before[2]].map(String);

    const reordered = await reorder(order);

    expect(reordered.status).toBe(200);
    await expect(names()).resolves.toStrictEqual(["4", "1", "2", "3"]);
    expect(events("TablesReordered.v1")).toStrictEqual([
      { tableIds: order, previous: before },
    ]);
  });

  it("keeps the order after a Table is archived, and adds new ones last", async () => {
    const { reorder, ids, names, archiveTable, addTable, table } =
      await venueOfAna();

    const [one, two, three, four] = await ids();

    await reorder([three, two, one, four].map(String));
    await archiveTable(String(two));
    const { tableTypeId } = await table("1");
    await addTable("5", tableTypeId);

    await expect(names()).resolves.toStrictEqual(["3", "1", "4", "5"]);
  });

  it("reorders the Tables right after one is archived", async () => {
    const { reorder, ids, names, archiveTable, venueObject } =
      await venueOfAna();

    const [one, two, three, four] = await ids();

    await archiveTable(String(one));

    // 3 keeps the middle place, but not its stored position.
    const reordered = await reorder([four, three, two].map(String));

    expect(reordered.status).toBe(200);
    await expect(names()).resolves.toStrictEqual(["4", "3", "2"]);
    expect(
      venueObject.sqlite
        .prepare(
          "SELECT name, position FROM tables WHERE archived_at IS NULL ORDER BY position"
        )
        .all()
        .map((row) => ({ ...row }))
    ).toStrictEqual([
      { name: "4", position: 0 },
      { name: "3", position: 1 },
      { name: "2", position: 2 },
    ]);
  });

  it("writes nothing for the same order", async () => {
    const { reorder, ids, events } = await venueOfAna();

    const reordered = await reorder(await ids());

    expect(reordered.status).toBe(200);
    expect(events("TablesReordered.v1")).toStrictEqual([]);
  });

  it.each([
    {
      why: "leaves a Table out",
      order: (all: readonly string[]) => all.slice(1),
    },
    {
      why: "names a Table twice",
      order: (all: readonly string[]) => [...all.slice(1), all[1] ?? ""],
    },
    {
      why: "names a Table it doesn't know",
      order: (all: readonly string[]) => [...all.slice(1), "table-unknown"],
    },
  ])("refuses an order that $why", async ({ order }) => {
    const { reorder, ids, events } = await venueOfAna();

    const reordered = await reorder(order(await ids()));

    expect(reordered.status).toBe(409);
    await expect(tagOf(reordered)).resolves.toBe("TableOrderStale");
    expect(events("TablesReordered.v1")).toStrictEqual([]);
  });

  it("refuses an order that still names an archived Table", async () => {
    const { reorder, ids, archiveTable } = await venueOfAna();
    const all = await ids();

    await archiveTable(String(all[0]));
    const reordered = await reorder(all);

    expect(reordered.status).toBe(409);
  });
});

describe("Permissions", () => {
  it.each([
    [
      "add a Table type",
      "POST",
      "/table-types",
      { name: "VIP", hourlyRate: null },
    ],
    ["rename a Table type", "PUT", "/table-types/TYPE", { name: "VIP" }],
    ["archive a Table type", "POST", "/table-types/TYPE/archive", undefined],
    ["add a Table", "POST", "/tables", { name: "9", tableTypeId: "TYPE" }],
    [
      "edit a Table",
      "PUT",
      "/tables/TABLE",
      { name: "9", tableTypeId: "TYPE" },
    ],
    ["archive a Table", "POST", "/tables/TABLE/archive", undefined],
    ["reorder Tables", "PUT", "/table-order", { tableIds: [] }],
  ] as const)(
    "refuses a Member without manage-tables to %s with 403",
    async (_what, method, path, body) => {
      const { app, venue, memberWith, table, events } = await venueOfAna();
      const cashier = await memberWith("budi@example.com", "Cashier");
      const one = await table("1");

      const url = `/api/venues/${venue.id}${path
        .replace("TYPE", one.tableTypeId)
        .replace("TABLE", one.id)}`;

      const response = await app.call(
        url,
        body === undefined
          ? { cookie: cashier, method }
          : {
              cookie: cashier,
              method,
              body:
                "tableTypeId" in body
                  ? { ...body, tableTypeId: one.tableTypeId }
                  : body,
            }
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toStrictEqual({
        _tag: "NotAllowed",
        reason: "missing-permission",
        permission: "manage-tables",
      });
      expect(events("TableTypeSaved.v1")).toHaveLength(1);
      expect(events("TableSaved.v1")).toHaveLength(4);
    }
  );

  it("refuses in the VenueObject too, when D1 still says the Member may", async () => {
    const { memberWith, venueObject, addTableType, events } =
      await venueOfAna();

    const admin = await memberWith("budi@example.com", "Admin");

    // The Role lost manage-tables in the VenueObject; D1's copy is behind.
    venueObject.sqlite
      .prepare(
        "UPDATE roles SET permissions = '[\"start-sessions\"]' WHERE name = 'Admin'"
      )
      .run();

    const added = await addTableType("VIP", admin);

    expect(added.status).toBe(403);
    expect(events("TableTypeSaved.v1")).toHaveLength(1);
  });
});
