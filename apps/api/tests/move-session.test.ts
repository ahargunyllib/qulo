import {
  Board,
  MovedSession,
  StartedSession,
  StoppedSession,
  VenueTables,
} from "@qulo/api";
import {
  Membership,
  Package,
  suggestedVenueSettings,
  TableType,
  User,
  VenueSettings,
  weekdays,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeMoved = Schema.decodeUnknownSync(MovedSession);
const decodeStopped = Schema.decodeUnknownSync(StoppedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);
const decodePackage = Schema.decodeUnknownSync(Package);
const decodeTableType = Schema.decodeUnknownSync(TableType);

const decodeError = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const tagOf = async (response: Response) =>
  decodeError(await response.json())._tag;

/** Rp30,000 an hour from 10:00 to 18:00 every day, else Rp40,000. */
const dayAndNight = [
  { days: weekdays, start: 10 * 60, end: 18 * 60, hourlyRate: 30_000 },
  { days: weekdays, start: 18 * 60, end: 10 * 60, hourlyRate: 40_000 },
];

/** One rate for the whole week. */
const allWeek = (hourlyRate: number) => [
  { days: weekdays, start: 0, end: 0, hourlyRate },
];

/** 16:00 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1600 = "2026-12-11T09:00:00Z";

/** "2 hours for Rp50,000", and Rp20,000 an hour after it. */
const twoHours = {
  name: "2 hours",
  minutes: 120,
  price: 50_000,
  hourlyRate: 20_000,
};

/**
 * Ana signs in and creates a Venue with the suggested setup, in
 * Asia/Jakarta: Regular Tables 1 to 4 at the day and night rates, and VIP
 * Tables V1 and V2 at Rp50,000 an hour.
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

    return cookieFrom(
      await app.call("/api/auth/magic-link/redeem", { body: { token } })
    );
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

  const tables = async () => {
    const response = await app.call(`${base}/tables`, { cookie: ana });

    return decodeTables(await response.json());
  };

  /** The id of the active Table of this name. */
  const tableId = async (name: string) => {
    const { tables: active } = await tables();
    const found = active.find((table) => table.name === name);

    if (found === undefined) {
      throw new Error(`No Table named ${name}`);
    }

    return found.id;
  };

  /** The id of the active Table type of this name. */
  const tableTypeId = async (name: string) => {
    const { tableTypes } = await tables();
    const found = tableTypes.find((type) => type.name === name);

    if (found === undefined) {
      throw new Error(`No Table type named ${name}`);
    }

    return found.id;
  };

  const setRates = async (
    tableType: string,
    weekly: readonly (typeof dayAndNight)[number][]
  ) => {
    const saved = await app.call(
      `${base}/table-types/${await tableTypeId(tableType)}/rate-rules`,
      { cookie: ana, body: { weekly }, method: "PUT" }
    );

    expect(saved.status).toBe(200);
  };

  /** Adds a Table to the Table type of this name. */
  const addTable = async (name: string, tableType: string) => {
    const response = await app.call(`${base}/tables`, {
      cookie: ana,
      body: { name, tableTypeId: await tableTypeId(tableType) },
    });

    expect(response.status).toBe(200);
  };

  /** Adds a Table type with one Table, at this rate or with no Rate rules. */
  const addTableType = async (
    name: string,
    hourlyRate: number | null,
    table: string
  ) => {
    const added = await app.call(`${base}/table-types`, {
      cookie: ana,
      body: { name, hourlyRate },
    });

    expect(added.status).toBe(200);
    expect(decodeTableType(await added.json()).name).toBe(name);

    await addTable(table, name);
  };

  await setRates("Regular", dayAndNight);
  await addTableType("VIP", 50_000, "V1");
  await addTable("V2", "VIP");

  /** Adds the "2 hours" Package to Regular. */
  const newPackage = async () => {
    const response = await app.call(`${base}/packages`, {
      cookie: ana,
      body: { tableTypeId: await tableTypeId("Regular"), ...twoHours },
    });

    expect(response.status).toBe(200);

    return decodePackage(await response.json());
  };

  /** Changes these Venue settings, keeping the suggested answers for the rest. */
  const changeSettings = async (changes: Partial<typeof suggested>) => {
    const changed = await app.call(`${base}/settings`, {
      cookie: ana,
      body: { ...suggested, ...changes },
      method: "PUT",
    });

    expect(changed.status).toBe(200);
  };

  /** Starts a Session on the Table of this name, which must start. */
  const started = async (table: string, packageId: string | null = null) => {
    const response = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: await tableId(table), packageId },
    });

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  const move = async (sessionId: string, table: string, cookie = ana) =>
    await app.call(`${base}/sessions/${sessionId}/move`, {
      cookie,
      body: { tableId: table },
    });

  /** Moves the Session to the Table of this name, which must work. */
  const moved = async (sessionId: string, table: string) => {
    const response = await move(sessionId, await tableId(table));

    expect(response.status).toBe(200);

    return decodeMoved(await response.json());
  };

  /** Stops the Session, which must stop, and answers it priced. */
  const stopped = async (sessionId: string) => {
    const response = await app.call(`${base}/sessions/${sessionId}/stop`, {
      cookie: ana,
      method: "POST",
    });

    expect(response.status).toBe(200);

    return decodeStopped(await response.json());
  };

  const board = async () => {
    const response = await app.call(`${base}/board`, { cookie: ana });

    expect(response.status).toBe(200);

    return decodeBoard(await response.json());
  };

  /** Each Table on the Board that isn't Free, as `name status`, in order. */
  const playing = async () => {
    const { tables: shown } = await board();

    return shown.flatMap((table) =>
      table.status === "free" ? [] : [`${table.name} ${table.status}`]
    );
  };

  /** The Table of this name on the Board. */
  const onBoard = async (name: string) => {
    const { tables: shown } = await board();
    const found = shown.find((table) => table.name === name);

    if (found === undefined) {
      throw new Error(`No Table named ${name} on the Board`);
    }

    return found;
  };

  /** The payloads of the Events of this type, oldest first. */
  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** A Session's Segments, as `table start–end (version)` in UTC. */
  const segmentsOf = (sessionId: string) =>
    venueObject.sqlite
      .prepare(
        `SELECT t.name, g.started_at, g.ended_at, g.rate_rules_version
         FROM segments g JOIN tables t ON t.id = g.table_id
         WHERE g.session_id = ? ORDER BY g.position`
      )
      .all(sessionId)
      .map(
        (row) =>
          `${String(row.name)} ${String(row.started_at).slice(11, 16)}–${
            row.ended_at === null ? "" : String(row.ended_at).slice(11, 16)
          } (v${String(row.rate_rules_version)})`
      );

  const userId = async (cookie: string) => {
    const response = await app.call("/api/auth/me", { cookie });

    return Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await response.json()
    ).user.id;
  };

  /** Makes a Role with these Permissions, and a Member who holds it. */
  const memberHolding = async (email: string, permissions: string[]) => {
    const name = `Role of ${email}`;

    const made = await app.call(`${base}/roles`, {
      cookie: ana,
      body: { name, permissions },
    });

    expect(made.status).toBe(200);

    const cookie = await signIn(email);

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: await userId(cookie),
      roleName: name,
    });

    return cookie;
  };

  return {
    app,
    base,
    ana,
    venueObject,
    tableId,
    tableTypeId,
    setRates,
    addTableType,
    newPackage,
    changeSettings,
    started,
    move,
    moved,
    stopped,
    board,
    playing,
    onBoard,
    events,
    segmentsOf,
    memberHolding,
  };
};

/** A stopped Session's Lines, as `kind label (Table) amount`. */
const linesOf = (priced: StoppedSession) =>
  priced.lines.map(
    (line) =>
      `${line.kind} ${line.label}${Option.match(line.tableName, {
        onNone: () => "",
        onSome: (name) => ` (${name})`,
      })} ${line.amount}`
  );

/** A running Package session's Package on the Board, at a glance. */
const packageOn = (table: Board["tables"][number]) =>
  Option.map(
    Option.flatMap(table.session, (session) => session.package),
    (running) => ({
      status: table.status,
      phase: running.phase,
      runsOutAt: DateTime.formatIso(running.runsOutAt),
      endedAtMove: running.endedAtMove,
    })
  );

describe("Move an Open session", () => {
  it("ends one Segment and starts the next at the same server instant", async () => {
    const {
      venueObject,
      tableId,
      tableTypeId,
      started,
      moved,
      events,
      segmentsOf,
      playing,
      onBoard,
    } = await venueOfAna();

    venueObject.clock.set(at1600);

    const session = await started("1");

    venueObject.clock.advance(40);

    const move = await moved(session.sessionId, "2");

    expect({
      fromTableId: move.fromTableId,
      tableId: move.tableId,
      movedAt: DateTime.formatIso(move.movedAt),
    }).toStrictEqual({
      fromTableId: await tableId("1"),
      tableId: await tableId("2"),
      movedAt: "2026-12-11T09:40:00.000Z",
    });
    expect(events("SessionMoved.v1")).toStrictEqual([
      {
        sessionId: session.sessionId,
        endedSegmentId: session.segmentId,
        fromTableId: await tableId("1"),
        segmentId: move.segmentId,
        tableId: await tableId("2"),
        tableTypeId: await tableTypeId("Regular"),
        rateRulesVersion: 2,
      },
    ]);
    expect(segmentsOf(session.sessionId)).toStrictEqual([
      "1 09:00–09:40 (v2)",
      "2 09:40– (v2)",
    ]);
    await expect(playing()).resolves.toStrictEqual(["2 playing"]);

    // The Board counts the Session from its start, on its new Table.
    const { session: shown } = await onBoard("2");
    const running = Option.getOrThrow(shown);

    expect({
      sessionId: running.sessionId,
      startedAt: DateTime.formatIso(running.startedAt),
    }).toStrictEqual({
      sessionId: session.sessionId,
      startedAt: "2026-12-11T09:00:00.000Z",
    });
  });

  it("prices each Segment on its own table time Line", async () => {
    const { venueObject, tableId, started, moved, stopped, events, playing } =
      await venueOfAna();

    venueObject.clock.set(at1600);

    const session = await started("1");

    venueObject.clock.advance(40);

    const move = await moved(session.sessionId, "2");

    venueObject.clock.advance(50);

    const priced = await stopped(session.sessionId);

    expect(linesOf(priced)).toStrictEqual([
      "table-time Table time (1) 20000",
      "table-time Table time (2) 25000",
    ]);
    expect({
      tableName: priced.tableName,
      minutes: priced.minutes,
      tableTime: priced.tableTime,
    }).toStrictEqual({ tableName: "2", minutes: 90, tableTime: 45_000 });
    expect(events("SessionStopped.v1")).toMatchObject([
      { segmentId: move.segmentId, tableId: await tableId("2") },
    ]);
    await expect(playing()).resolves.toStrictEqual([]);
  });

  it("moves to another Table type, priced by its Rate rules in force at the move", async () => {
    const { venueObject, started, moved, stopped, setRates, segmentsOf } =
      await venueOfAna();

    venueObject.clock.set(at1600);

    const session = await started("1");

    // VIP's rate changes before the move, and again after it.
    venueObject.clock.advance(10);
    await setRates("VIP", allWeek(60_000));
    venueObject.clock.advance(20);
    await moved(session.sessionId, "V1");
    await setRates("VIP", allWeek(90_000));
    venueObject.clock.advance(45);

    expect(segmentsOf(session.sessionId)).toStrictEqual([
      "1 09:00–09:30 (v2)",
      "V1 09:30– (v2)",
    ]);

    const priced = await stopped(session.sessionId);

    // 30 minutes at Rp30,000 an hour, then 45 at VIP's Rp60,000.
    expect(linesOf(priced)).toStrictEqual([
      "table-time Table time (1) 15000",
      "table-time Table time (V1) 45000",
    ]);
    expect(priced.tableTime).toBe(60_000);
  });

  it("rounds the whole Session once, on its last Segment", async () => {
    const { venueObject, started, moved, stopped } = await venueOfAna();

    venueObject.clock.set(at1600);

    const session = await started("1");

    venueObject.clock.advance(20);
    await moved(session.sessionId, "V1");
    venueObject.clock.advance(22);

    const priced = await stopped(session.sessionId);

    // 42 minutes round up to 45: the 3 extra are billed on V1.
    expect(
      priced.lines.map((line) => `${line.minutes}/${line.billedMinutes}`)
    ).toStrictEqual(["20/20", "22/25"]);
    expect(priced.tableTime).toBe(10_000 + 20_833);
  });
});

describe("Move a Package session", () => {
  it("keeps counting across Table types by default", async () => {
    const { venueObject, newPackage, started, moved, stopped, onBoard } =
      await venueOfAna();

    venueObject.clock.set(at1600);

    const offered = await newPackage();
    const session = await started("1", offered.id);

    venueObject.clock.advance(60);
    await moved(session.sessionId, "V1");
    venueObject.clock.advance(30);

    expect(packageOn(await onBoard("V1"))).toStrictEqual(
      Option.some({
        status: "playing",
        phase: "counting",
        runsOutAt: "2026-12-11T11:00:00.000Z",
        endedAtMove: false,
      })
    );

    venueObject.clock.advance(40);

    const { status } = await onBoard("V1");

    expect(status).toBe("times-up");

    const priced = await stopped(session.sessionId);

    // 18:00 to 18:10 on V1, rounded up to 15 minutes at Rp50,000 an hour.
    expect(linesOf(priced)).toStrictEqual([
      "package Package 50000",
      "table-time Overtime (V1) 12500",
    ]);
    expect(priced.tableTime).toBe(62_500);
  });

  it("refuses another Table type when the Venue says same Table type only", async () => {
    const {
      venueObject,
      changeSettings,
      newPackage,
      started,
      move,
      tableId,
      events,
      segmentsOf,
    } = await venueOfAna();

    venueObject.clock.set(at1600);
    await changeSettings({ packageOnMove: "same-type-only" });

    const offered = await newPackage();
    const session = await started("1", offered.id);

    venueObject.clock.advance(30);

    const refused = await move(session.sessionId, await tableId("V1"));

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "PackageStaysOnTableType",
      tableTypeName: "Regular",
    });
    expect(events("SessionMoved.v1")).toStrictEqual([]);
    expect(segmentsOf(session.sessionId)).toStrictEqual(["1 09:00– (v2)"]);
  });

  it("moves within the Table type when the Venue says same Table type only", async () => {
    const {
      venueObject,
      changeSettings,
      newPackage,
      started,
      moved,
      stopped,
      board,
      onBoard,
    } = await venueOfAna();

    venueObject.clock.set(at1600);
    await changeSettings({ packageOnMove: "same-type-only" });

    const offered = await newPackage();
    const session = await started("1", offered.id);

    venueObject.clock.advance(30);
    await moved(session.sessionId, "2");

    // An Open session may still change Table type.
    const open = await started("3");

    await moved(open.sessionId, "V1");

    expect(packageOn(await onBoard("2"))).toStrictEqual(
      Option.some({
        status: "playing",
        phase: "counting",
        runsOutAt: "2026-12-11T11:00:00.000Z",
        endedAtMove: false,
      })
    );

    // The move picker reads the setting from the Board.
    const { pricing } = await board();

    expect(pricing.packageOnMove).toBe("same-type-only");

    venueObject.clock.advance(100);

    const priced = await stopped(session.sessionId);

    // 18:00 to 18:10 on Table 2, rounded up to 15 minutes at the night rate.
    expect(linesOf(priced)).toStrictEqual([
      "package Package 50000",
      "table-time Overtime (2) 10000",
    ]);
  });

  it("ends the Package at the first move to another Table type when the Venue says so", async () => {
    const {
      venueObject,
      changeSettings,
      newPackage,
      started,
      moved,
      stopped,
      onBoard,
    } = await venueOfAna();

    venueObject.clock.set(at1600);
    await changeSettings({ packageOnMove: "ends-at-move" });

    const offered = await newPackage();
    const session = await started("1", offered.id);

    // A move within Regular keeps counting.
    venueObject.clock.advance(20);
    await moved(session.sessionId, "2");

    expect(packageOn(await onBoard("2"))).toStrictEqual(
      Option.some({
        status: "playing",
        phase: "counting",
        runsOutAt: "2026-12-11T11:00:00.000Z",
        endedAtMove: false,
      })
    );

    venueObject.clock.advance(10);
    await moved(session.sessionId, "V1");
    venueObject.clock.advance(15);

    expect(packageOn(await onBoard("V1"))).toStrictEqual(
      Option.some({
        status: "times-up",
        phase: "times-up",
        runsOutAt: "2026-12-11T09:30:00.000Z",
        endedAtMove: true,
      })
    );

    venueObject.clock.advance(15);

    const priced = await stopped(session.sessionId);

    // The Package covers 16:00 to 16:30. Then 30 minutes at VIP's Rp50,000.
    expect(linesOf(priced)).toStrictEqual([
      "package Package 50000",
      "table-time Overtime (V1) 25000",
    ]);
    expect(priced.tableTime).toBe(75_000);
  });
});

describe("Refuse a move", () => {
  it("refuses a Table that is playing, archived or unknown, or the same Table", async () => {
    const { app, base, ana, tableId, started, move, events, segmentsOf } =
      await venueOfAna();

    const session = await started("1");
    const four = await tableId("4");

    await started("2");
    await app.call(`${base}/tables/${four}/archive`, {
      cookie: ana,
      method: "POST",
    });

    const busy = await move(session.sessionId, await tableId("2"));
    const archived = await move(session.sessionId, four);
    const unknown = await move(session.sessionId, "no-such-table");
    const same = await move(session.sessionId, await tableId("1"));

    expect([
      busy.status,
      archived.status,
      unknown.status,
      same.status,
    ]).toStrictEqual([409, 404, 404, 409]);
    await expect(
      Promise.all([busy, archived, unknown, same].map(tagOf))
    ).resolves.toStrictEqual([
      "TableAlreadyPlaying",
      "TableNotFound",
      "TableNotFound",
      "AlreadyOnTable",
    ]);
    expect(events("SessionMoved.v1")).toStrictEqual([]);
    expect(segmentsOf(session.sessionId)).toHaveLength(1);
  });

  it("clears the Reserved flag of the Table it moves to", async () => {
    const {
      app,
      base,
      ana,
      venueObject,
      tableId,
      started,
      moved,
      onBoard,
      events,
    } = await venueOfAna();

    const three = await tableId("3");

    const reserved = await app.call(`${base}/tables/${three}/reservation`, {
      cookie: ana,
      body: { note: "Budi, 20:00" },
      method: "PUT",
    });

    expect(reserved.status).toBe(200);

    const session = await started("1");

    await moved(session.sessionId, "3");

    const { reservation } = await onBoard("3");

    expect(reservation).toStrictEqual(Option.none());
    expect(events("TableReservationCleared.v1")).toStrictEqual([
      { tableId: three, note: "Budi, 20:00", sessionId: session.sessionId },
    ]);
    // The clear comes right after the move, in its transaction.
    expect(
      venueObject.sqlite
        .prepare("SELECT type FROM events ORDER BY id DESC LIMIT 2")
        .all()
        .map((row) => String(row.type))
    ).toStrictEqual(["TableReservationCleared.v1", "SessionMoved.v1"]);
  });

  it("refuses a Table type with no Rate rules, and names it", async () => {
    const { addTableType, tableId, started, move, events } = await venueOfAna();

    await addTableType("Snooker", null, "S1");

    const session = await started("1");
    const refused = await move(session.sessionId, await tableId("S1"));

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NoRateRules",
      tableTypeName: "Snooker",
    });
    expect(events("SessionMoved.v1")).toStrictEqual([]);
  });

  it("refuses a Session that stopped, or doesn't exist", async () => {
    const { tableId, started, move, stopped } = await venueOfAna();
    const session = await started("1");

    await stopped(session.sessionId);

    const ended = await move(session.sessionId, await tableId("2"));
    const unknown = await move("no-such-session", await tableId("2"));

    expect([ended.status, unknown.status]).toStrictEqual([409, 404]);
    await expect(tagOf(ended)).resolves.toBe("SessionNotRunning");
    await expect(tagOf(unknown)).resolves.toBe("SessionNotFound");
  });

  it("lets only one of two moves to the same Table through", async () => {
    const { tableId, started, move, playing, events } = await venueOfAna();
    const one = await started("1");
    const two = await started("2");
    const three = await tableId("3");

    const responses = await Promise.all([
      move(one.sessionId, three),
      move(two.sessionId, three),
    ]);

    expect(
      responses.map((response) => response.status).toSorted((a, b) => a - b)
    ).toStrictEqual([200, 409]);

    const refused = responses.find((response) => response.status === 409);

    await expect(
      tagOf(Option.getOrThrow(Option.fromNullishOr(refused)))
    ).resolves.toBe("TableAlreadyPlaying");
    expect(events("SessionMoved.v1")).toHaveLength(1);

    const shown = await playing();

    expect(shown).toHaveLength(2);
    expect(shown).toContain("3 playing");
  });

  it("refuses a Member without move-sessions with 403", async () => {
    const { memberHolding, tableId, started, move, events } =
      await venueOfAna();

    const cookie = await memberHolding("budi@example.com", [
      "start-sessions",
      "stop-sessions",
    ]);

    const session = await started("1");
    const refused = await move(session.sessionId, await tableId("2"), cookie);

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "move-sessions",
    });
    expect(events("SessionMoved.v1")).toStrictEqual([]);
  });

  it("refuses a Member whose Role lost move-sessions in the VenueObject", async () => {
    const { venueObject, memberHolding, tableId, started, move } =
      await venueOfAna();

    const cookie = await memberHolding("budi@example.com", ["move-sessions"]);

    // The D1 copy still says the Role holds it; the VenueObject is the truth.
    venueObject.sqlite
      .prepare("UPDATE roles SET permissions = '[]' WHERE name = ?")
      .run("Role of budi@example.com");

    const session = await started("1");
    const refused = await move(session.sessionId, await tableId("2"), cookie);

    expect(refused.status).toBe(403);
  });
});
