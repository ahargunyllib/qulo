import { Board, ReservedTable, StartedSession, VenueTables } from "@qulo/api";
import {
  Membership,
  Package,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBoard = Schema.decodeUnknownSync(Board);
const decodePackage = Schema.decodeUnknownSync(Package);
const decodeReserved = Schema.decodeUnknownSync(ReservedTable);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);

const decodeError = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const tagOf = async (response: Response) =>
  decodeError(await response.json())._tag;

/** 19:05 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1905 = "2026-12-11T12:05:00Z";

/**
 * Ana signs in and creates a Venue with the suggested setup: Regular Tables
 * 1 to 4, in Asia/Jakarta. She is its Owner, so she holds every Permission.
 */
const venueOfAna = async () => {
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
    body: {
      name: "Rack & Roll",
      settings: suggested,
      tableTypes: [
        { name: "Regular", tables: ["1", "2", "3", "4"], hourlyRate: 30_000 },
      ],
    },
  });

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  /** Makes a Role with these Permissions, and a Member who holds it. */
  const memberHolding = async (email: string, permissions: string[]) => {
    const name = `Role of ${email}`;

    const made = await app.call(`${base}/roles`, {
      cookie: ana,
      body: { name, permissions },
    });

    expect(made.status).toBe(200);

    const cookie = await signIn(email);
    const me = await app.call("/api/auth/me", { cookie });

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
        await me.json()
      ).user.id,
      roleName: name,
    });

    return cookie;
  };

  /** The id of the active Table of this name. */
  const tableId = async (name: string) => {
    const response = await app.call(`${base}/tables`, { cookie: ana });
    const { tables } = decodeTables(await response.json());
    const found = tables.find((table) => table.name === name);

    if (found === undefined) {
      throw new Error(`No Table named ${name}`);
    }

    return found.id;
  };

  const reserve = async (table: string, note: string | null, cookie = ana) =>
    await app.call(`${base}/tables/${table}/reservation`, {
      cookie,
      body: { note },
      method: "PUT",
    });

  /** Reserves the Table, which must succeed, and answers the flag. */
  const reserved = async (table: string, note: string | null) => {
    const response = await reserve(table, note);

    expect(response.status).toBe(200);

    return decodeReserved(await response.json());
  };

  const clear = async (table: string, cookie = ana) =>
    await app.call(`${base}/tables/${table}/reservation`, {
      cookie,
      method: "DELETE",
    });

  const start = async (table: string) => {
    const response = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: table },
    });

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  const board = async () => {
    const response = await app.call(`${base}/board`, { cookie: ana });

    expect(response.status).toBe(200);

    return decodeBoard(await response.json());
  };

  /**
   * Each Table on the Board as `name status`, with `reserved` and its note
   * when it is Reserved, in order.
   */
  const flags = async () => {
    const read = await board();

    return read.tables.map((table) =>
      Option.match(table.reservation, {
        onNone: () => `${table.name} ${table.status}`,
        onSome: (reservation) =>
          `${table.name} ${table.status} reserved${Option.match(
            reservation.note,
            { onNone: () => "", onSome: (note) => ` "${note}"` }
          )}`,
      })
    );
  };

  /** The payloads of the Events of this type, oldest first. */
  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** Every Event's type and correlation id, in the order they were written. */
  const log = () =>
    venueObject.sqlite
      .prepare("SELECT type, correlation_id FROM events ORDER BY rowid")
      .all()
      .map((row) => ({
        type: String(row.type),
        correlationId: String(row.correlation_id),
      }));

  return {
    app,
    base,
    ana,
    venueObject,
    signIn,
    memberHolding,
    tableId,
    reserve,
    reserved,
    clear,
    start,
    board,
    flags,
    events,
    log,
  };
};

describe("Reserve Table", () => {
  it("marks a Free Table as Reserved with a note, by the server clock", async () => {
    const { venueObject, tableId, reserved, flags, events } =
      await venueOfAna();

    venueObject.clock.set(at1905);

    const two = await tableId("2");
    const flag = await reserved(two, "  Budi, 20:00 ");

    expect({
      tableId: flag.tableId,
      note: flag.note,
      reservedAt: DateTime.formatIso(flag.reservedAt),
    }).toStrictEqual({
      tableId: two,
      note: Option.some("Budi, 20:00"),
      reservedAt: "2026-12-11T12:05:00.000Z",
    });
    await expect(flags()).resolves.toStrictEqual([
      "1 free",
      '2 free reserved "Budi, 20:00"',
      "3 free",
      "4 free",
    ]);
    expect(events("TableReserved.v1")).toStrictEqual([
      { tableId: two, note: "Budi, 20:00", previous: null },
    ]);
  });

  it("marks a Table as Reserved without a note", async () => {
    const { tableId, reserved, flags, events, board } = await venueOfAna();
    const three = await tableId("3");

    const flag = await reserved(three, null);

    expect(flag.note).toStrictEqual(Option.none());
    await expect(flags()).resolves.toStrictEqual([
      "1 free",
      "2 free",
      "3 free reserved",
      "4 free",
    ]);

    const read = await board();

    expect(
      read.tables.find((table) => table.id === three)?.reservation
    ).toStrictEqual(
      Option.some({ note: Option.none(), reservedAt: flag.reservedAt })
    );
    expect(events("TableReserved.v1")).toStrictEqual([
      { tableId: three, note: null, previous: null },
    ]);
  });

  it("changes the note of a Table already Reserved, and keeps its time", async () => {
    const { venueObject, tableId, reserved, flags, events } =
      await venueOfAna();

    const one = await tableId("1");

    venueObject.clock.set(at1905);
    await reserved(one, "Budi, 20:00");
    venueObject.clock.advance(10);

    const changed = await reserved(one, "Budi, 20:30");

    expect(DateTime.formatIso(changed.reservedAt)).toBe(
      "2026-12-11T12:05:00.000Z"
    );
    await reserved(one, null);
    await expect(flags()).resolves.toStrictEqual([
      "1 free reserved",
      "2 free",
      "3 free",
      "4 free",
    ]);
    expect(events("TableReserved.v1")).toStrictEqual([
      { tableId: one, note: "Budi, 20:00", previous: null },
      {
        tableId: one,
        note: "Budi, 20:30",
        previous: { note: "Budi, 20:00" },
      },
      { tableId: one, note: null, previous: { note: "Budi, 20:30" } },
    ]);
  });

  it("writes nothing when the note is the same", async () => {
    const { tableId, reserved, events } = await venueOfAna();
    const one = await tableId("1");

    await reserved(one, "Budi, 20:00");
    await reserved(one, "Budi, 20:00 ");

    expect(events("TableReserved.v1")).toHaveLength(1);
  });

  it("refuses a blank note, or one longer than 40 characters", async () => {
    const { tableId, reserve, events } = await venueOfAna();
    const one = await tableId("1");

    const blank = await reserve(one, "   ");
    const long = await reserve(one, "x".repeat(41));
    const longest = await reserve(one, "x".repeat(40));

    expect([blank.status, long.status, longest.status]).toStrictEqual([
      400, 400, 200,
    ]);
    expect(events("TableReserved.v1")).toHaveLength(1);
  });

  it("reserves a Playing Table for after its Session, which keeps the flag when it stops", async () => {
    const { app, base, ana, tableId, start, reserved, flags, events } =
      await venueOfAna();

    const one = await tableId("1");
    const session = await start(one);

    await reserved(one, "Citra, 21:00");
    await expect(flags()).resolves.toStrictEqual([
      '1 playing reserved "Citra, 21:00"',
      "2 free",
      "3 free",
      "4 free",
    ]);

    const stopped = await app.call(
      `${base}/sessions/${session.sessionId}/stop`,
      { cookie: ana, method: "POST" }
    );

    expect(stopped.status).toBe(200);
    await expect(flags()).resolves.toStrictEqual([
      '1 free reserved "Citra, 21:00"',
      "2 free",
      "3 free",
      "4 free",
    ]);
    expect(events("TableReservationCleared.v1")).toStrictEqual([]);
  });

  it("refuses an archived Table, or one that doesn't exist", async () => {
    const { app, base, ana, tableId, reserve, clear, events } =
      await venueOfAna();

    const four = await tableId("4");

    const archived = await app.call(`${base}/tables/${four}/archive`, {
      cookie: ana,
      method: "POST",
    });

    expect(archived.status).toBe(204);

    const responses = [
      await reserve(four, "Budi"),
      await clear(four),
      await reserve("no-such-table", null),
      await clear("no-such-table"),
    ];

    expect(responses.map((response) => response.status)).toStrictEqual([
      404, 404, 404, 404,
    ]);
    await expect(
      Promise.all(responses.map(async (response) => await tagOf(response)))
    ).resolves.toStrictEqual([
      "TableNotFound",
      "TableNotFound",
      "TableNotFound",
      "TableNotFound",
    ]);
    expect(events("TableReserved.v1")).toStrictEqual([]);
  });
});

describe("Clear Reservation", () => {
  it("clears a Table's Reserved flag by hand", async () => {
    const { tableId, reserved, clear, flags, events } = await venueOfAna();
    const two = await tableId("2");

    await reserved(two, "Budi, 20:00");

    const cleared = await clear(two);

    expect(cleared.status).toBe(204);
    await expect(flags()).resolves.toStrictEqual([
      "1 free",
      "2 free",
      "3 free",
      "4 free",
    ]);
    expect(events("TableReservationCleared.v1")).toStrictEqual([
      { tableId: two, note: "Budi, 20:00", sessionId: null },
    ]);
  });

  it("leaves a Table that isn't Reserved as it is, and writes nothing", async () => {
    const { tableId, reserved, clear, events } = await venueOfAna();
    const two = await tableId("2");

    await reserved(two, null);

    const first = await clear(two);
    const again = await clear(two);
    const never = await clear(await tableId("3"));

    expect([first.status, again.status, never.status]).toStrictEqual([
      204, 204, 204,
    ]);
    expect(events("TableReservationCleared.v1")).toStrictEqual([
      { tableId: two, note: null, sessionId: null },
    ]);
  });

  it("is cleared by starting a Session on the Table, in the same transaction", async () => {
    const { tableId, reserved, start, flags, events, log } = await venueOfAna();
    const one = await tableId("1");

    await reserved(one, "Budi, 20:00");

    const session = await start(one);

    await expect(flags()).resolves.toStrictEqual([
      "1 playing",
      "2 free",
      "3 free",
      "4 free",
    ]);
    expect(events("TableReservationCleared.v1")).toStrictEqual([
      { tableId: one, note: "Budi, 20:00", sessionId: session.sessionId },
    ]);

    // One Command: the start and the clear share its correlation id.
    const [started, cleared] = log().slice(-2);

    expect([started?.type, cleared?.type]).toStrictEqual([
      "SessionStarted.v1",
      "TableReservationCleared.v1",
    ]);
    expect(cleared?.correlationId).toBe(started?.correlationId);
  });

  it("is cleared by starting a Package session on the Table", async () => {
    const { app, base, ana, tableId, reserved, board, flags, events, log } =
      await venueOfAna();

    const listed = await app.call(`${base}/tables`, { cookie: ana });

    const regular = decodeTables(await listed.json()).tableTypes.find(
      (type) => type.name === "Regular"
    );

    // A refused add or start fails to decode, so the test fails there.
    const added = await app.call(`${base}/packages`, {
      cookie: ana,
      body: {
        tableTypeId: regular?.id,
        name: "2 hours",
        minutes: 120,
        price: 50_000,
        hourlyRate: 20_000,
      },
    });

    const offered = decodePackage(await added.json());
    const one = await tableId("1");

    await reserved(one, "Budi, 20:00");

    const response = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: one, packageId: offered.id },
    });

    const session = decodeStarted(await response.json());
    const read = await board();

    await expect(flags()).resolves.toStrictEqual([
      "1 playing",
      "2 free",
      "3 free",
      "4 free",
    ]);
    expect(
      Option.fromNullishOr(read.tables[0]).pipe(
        Option.flatMap((table) => table.session),
        Option.flatMap((running) => running.package),
        Option.map((running) => `${running.packageName} ${running.phase}`)
      )
    ).toStrictEqual(Option.some("2 hours counting"));
    expect(events("TableReservationCleared.v1")).toStrictEqual([
      { tableId: one, note: "Budi, 20:00", sessionId: session.sessionId },
    ]);
    expect(
      log()
        .slice(-2)
        .map((event) => event.type)
    ).toStrictEqual(["SessionStarted.v1", "TableReservationCleared.v1"]);
  });

  it("writes no clear when a Session starts on a Table that isn't Reserved", async () => {
    const { tableId, reserved, start, flags, events } = await venueOfAna();

    await reserved(await tableId("2"), "Budi, 20:00");
    await start(await tableId("1"));

    await expect(flags()).resolves.toStrictEqual([
      "1 playing",
      '2 free reserved "Budi, 20:00"',
      "3 free",
      "4 free",
    ]);
    expect(events("TableReservationCleared.v1")).toStrictEqual([]);
  });
});

describe("Who can reserve", () => {
  it("refuses a Member without reserve-tables with 403", async () => {
    const { memberHolding, tableId, reserved, reserve, clear, events } =
      await venueOfAna();

    const cookie = await memberHolding("budi@example.com", [
      "start-sessions",
      "stop-sessions",
    ]);

    const one = await tableId("1");

    await reserved(one, "Budi, 20:00");

    const refused = [
      await reserve(one, "Mine", cookie),
      await clear(one, cookie),
    ];

    expect(refused.map((response) => response.status)).toStrictEqual([
      403, 403,
    ]);
    await expect(refused[0]?.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "reserve-tables",
    });
    expect(events("TableReserved.v1")).toHaveLength(1);
    expect(events("TableReservationCleared.v1")).toStrictEqual([]);
  });

  it("lets a Member with only reserve-tables reserve and clear", async () => {
    const { memberHolding, tableId, reserve, clear } = await venueOfAna();
    const cookie = await memberHolding("citra@example.com", ["reserve-tables"]);
    const one = await tableId("1");

    const reserving = await reserve(one, "Dewi, 22:00", cookie);
    const clearing = await clear(one, cookie);

    expect([reserving.status, clearing.status]).toStrictEqual([200, 204]);
  });

  it("refuses a Member whose Role lost reserve-tables in the VenueObject", async () => {
    const { venueObject, memberHolding, tableId, reserve } = await venueOfAna();
    const cookie = await memberHolding("budi@example.com", ["reserve-tables"]);

    // The D1 copy still says the Role holds it; the VenueObject is the truth.
    venueObject.sqlite
      .prepare("UPDATE roles SET permissions = '[]' WHERE name = ?")
      .run("Role of budi@example.com");

    const refused = await reserve(await tableId("1"), null, cookie);

    expect(refused.status).toBe(403);
  });

  it("answers 404 to a User who isn't a Member", async () => {
    const { signIn, tableId, reserve } = await venueOfAna();
    const stranger = await signIn("eko@example.com");

    const refused = await reserve(await tableId("1"), null, stranger);

    expect(refused.status).toBe(404);
    await expect(tagOf(refused)).resolves.toBe("VenueNotFound");
  });
});
