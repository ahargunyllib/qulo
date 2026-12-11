import {
  Board,
  BoardPushJson,
  SessionTimes,
  StartedSession,
  StoppedSession,
  VenueTables,
} from "@qulo/api";
import {
  Membership,
  Package,
  suggestedVenueSettings,
  User,
  VenueSettings,
  weekdays,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";
import type { BoardSocketStandIn } from "./support/venue-object.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeStopped = Schema.decodeUnknownSync(StoppedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);
const decodePackage = Schema.decodeUnknownSync(Package);
const decodeTimes = Schema.decodeUnknownSync(SessionTimes);
const decodePush = Schema.decodeUnknownSync(BoardPushJson);

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const decodeTag = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

const decodeRefused = Schema.decodeUnknownSync(
  Schema.Struct({
    _tag: Schema.String,
    problem: Schema.String,
    message: Schema.String,
  })
);

const decodeSessionRow = Schema.decodeUnknownSync(
  Schema.Struct({
    started_at: Schema.String,
    stopped_at: Schema.NullOr(Schema.String),
  })
);

/** One time to change, as the API takes it. */
interface ChangeBody {
  readonly segmentId: string;
  readonly edge: string;
  readonly at: string;
}

/** What a Member sends to fix times. Without `reason`, it is missing. */
interface OverrideBody {
  readonly changes: readonly ChangeBody[];
  readonly reason?: string;
}

/** A Segment's times as `start–end` in UTC, with no end while it runs. */
const span = (start: DateTime.Utc, end: Option.Option<DateTime.Utc>) =>
  `${DateTime.formatIso(start).slice(11, 16)}–${Option.match(end, {
    onNone: () => "",
    onSome: (instant) => DateTime.formatIso(instant).slice(11, 16),
  })}`;

/** One rate for the whole week: Rp500 a minute at Rp30,000 an hour. */
const allWeek = (hourlyRate: number) => [
  { days: weekdays, start: 0, end: 0, hourlyRate },
];

/** 16:00 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1600 = "2026-12-11T09:00:00Z";

/** An instant on 11 December 2026, from `HH:MM` or `HH:MM:SS` in UTC. */
const utc = (time: string) =>
  `2026-12-11T${time.length === 5 ? `${time}:00` : time}.000Z`;

const iso = (instant: DateTime.Utc) => DateTime.formatIso(instant);

/**
 * Ana signs in and creates a Venue with the suggested settings, in
 * Asia/Jakarta: Regular Tables 1 to 4 at Rp30,000 an hour, and a VIP Table,
 * V1, at Rp60,000 an hour.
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

  const tableId = async (name: string) => {
    const { tables: active } = await tables();
    const found = active.find((table) => table.name === name);

    if (found === undefined) {
      throw new Error(`No Table named ${name}`);
    }

    return found.id;
  };

  const tableTypeId = async (name: string) => {
    const { tableTypes } = await tables();

    const found = tableTypes.find((type) => type.name === name);

    if (found === undefined) {
      throw new Error(`No Table type named ${name}`);
    }

    return found.id;
  };

  const setRates = async (tableType: string, hourlyRate: number) => {
    const saved = await app.call(
      `${base}/table-types/${await tableTypeId(tableType)}/rate-rules`,
      { cookie: ana, body: { weekly: allWeek(hourlyRate) }, method: "PUT" }
    );

    expect(saved.status).toBe(200);
  };

  const addedVip = await app.call(`${base}/table-types`, {
    cookie: ana,
    body: { name: "VIP", hourlyRate: 60_000 },
  });

  expect(addedVip.status).toBe(200);

  const addedV1 = await app.call(`${base}/tables`, {
    cookie: ana,
    body: { name: "V1", tableTypeId: await tableTypeId("VIP") },
  });

  expect(addedV1.status).toBe(200);

  /** Adds "2 hours for Rp50,000" to Regular. */
  const newPackage = async () => {
    const response = await app.call(`${base}/packages`, {
      cookie: ana,
      body: {
        tableTypeId: await tableTypeId("Regular"),
        name: "2 hours",
        minutes: 120,
        price: 50_000,
        hourlyRate: 20_000,
      },
    });

    expect(response.status).toBe(200);

    return decodePackage(await response.json());
  };

  const changeSettings = async (changes: Partial<typeof suggested>) => {
    const changed = await app.call(`${base}/settings`, {
      cookie: ana,
      body: { ...suggested, ...changes },
      method: "PUT",
    });

    expect(changed.status).toBe(200);
  };

  const started = async (table: string, packageId: string | null = null) => {
    const response = await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: await tableId(table), packageId },
    });

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  const moved = async (sessionId: string, table: string) => {
    const response = await app.call(`${base}/sessions/${sessionId}/move`, {
      cookie: ana,
      body: { tableId: await tableId(table) },
    });

    expect(response.status).toBe(200);
  };

  const stopped = async (sessionId: string) => {
    const response = await app.call(`${base}/sessions/${sessionId}/stop`, {
      cookie: ana,
      method: "POST",
    });

    expect(response.status).toBe(200);

    return decodeStopped(await response.json());
  };

  /** Sends an Override of a Session's times, as it comes. */
  const override = async (
    sessionId: string,
    body: OverrideBody,
    cookie = ana
  ) => await app.call(`${base}/sessions/${sessionId}/times`, { cookie, body });

  /** An Override that must go through, with the Session's times after it. */
  const overridden = async (
    sessionId: string,
    changes: readonly ChangeBody[],
    reason = "Started late"
  ) => {
    const response = await override(sessionId, { changes, reason });

    expect(response.status).toBe(200);

    return decodeTimes(await response.json());
  };

  const times = async (sessionId: string, cookie = ana) => {
    const response = await app.call(`${base}/sessions/${sessionId}/times`, {
      cookie,
    });

    expect(response.status).toBe(200);

    return decodeTimes(await response.json());
  };

  const board = async () => {
    const response = await app.call(`${base}/board`, { cookie: ana });

    expect(response.status).toBe(200);

    return decodeBoard(await response.json());
  };

  const onBoard = async (name: string) => {
    const { tables: shown } = await board();
    const found = shown.find((table) => table.name === name);

    if (found === undefined) {
      throw new Error(`No Table named ${name} on the Board`);
    }

    return found;
  };

  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** A Session's recorded Segments, as `table start–end` in UTC. */
  const recorded = (sessionId: string) =>
    venueObject.sqlite
      .prepare(
        `SELECT t.name, g.started_at, g.ended_at
         FROM segments g JOIN tables t ON t.id = g.table_id
         WHERE g.session_id = ? ORDER BY g.position`
      )
      .all(sessionId)
      .map(
        (row) =>
          `${String(row.name)} ${String(row.started_at).slice(11, 16)}–${
            row.ended_at === null ? "" : String(row.ended_at).slice(11, 16)
          }`
      );

  /** The `sessions` row's recorded start and stop. */
  const sessionRow = (sessionId: string) =>
    decodeSessionRow(
      venueObject.sqlite
        .prepare("SELECT started_at, stopped_at FROM sessions WHERE id = ?")
        .get(sessionId)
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

  /** Opens a Board socket, as a tablet does. */
  const watch = async (cookie: string) => {
    const before = venueObject.sockets.length;
    const response = await app.openBoard(venue.id, { cookie });

    expect(response.status).toBe(200);

    const socket = venueObject.sockets[before];

    if (socket === undefined) {
      throw new Error("No socket opened");
    }

    return socket;
  };

  await setRates("Regular", 30_000);
  venueObject.clock.set(at1600);

  return {
    ana,
    venueObject,
    setRates,
    newPackage,
    changeSettings,
    started,
    moved,
    stopped,
    override,
    overridden,
    times,
    board,
    onBoard,
    events,
    recorded,
    sessionRow,
    memberHolding,
    watch,
  };
};

/** A running Session on the Board, at a glance. */
const runningOn = (table: Board["tables"][number]) =>
  Option.map(table.session, (session) => ({
    startedAt: iso(session.startedAt),
    minutes: session.minutes,
    estimate: session.estimate,
    timesOverridden: session.timesOverridden,
  }));

/** Each Segment's recorded and effective times, as `table recorded → effective`. */
const timesOf = (read: SessionTimes) =>
  read.segments.map(
    (segment) =>
      `${segment.tableName} ${span(
        segment.recordedStartedAt,
        segment.recordedEndedAt
      )} → ${span(segment.startedAt, segment.endedAt)}`
  );

/** A Session's Overrides, at a glance. */
const historyOf = (read: SessionTimes) =>
  read.overrides.map((one) => ({
    overriddenAt: iso(one.overriddenAt),
    actorName: one.actorName,
    reason: one.reason,
    changes: one.changes.map(
      (change) => `${change.edge} ${iso(change.previous)} → ${iso(change.at)}`
    ),
  }));

describe("Override a running Session's start", () => {
  it("moves the Board's clock and estimate, and writes SessionTimesOverridden.v1", async () => {
    const { venueObject, started, overridden, onBoard, events } =
      await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(30);

    expect(runningOn(await onBoard("1"))).toStrictEqual(
      Option.some({
        startedAt: utc("09:00"),
        minutes: 30,
        estimate: 15_000,
        timesOverridden: false,
      })
    );

    await overridden(
      session.sessionId,
      [{ segmentId: session.segmentId, edge: "start", at: utc("08:30") }],
      "  Forgot to press Start  "
    );

    expect(runningOn(await onBoard("1"))).toStrictEqual(
      Option.some({
        startedAt: utc("08:30"),
        minutes: 60,
        estimate: 30_000,
        timesOverridden: true,
      })
    );
    expect(events("SessionTimesOverridden.v1")).toStrictEqual([
      {
        sessionId: session.sessionId,
        reason: "Forgot to press Start",
        changes: [
          {
            segmentId: session.segmentId,
            edge: "start",
            previous: utc("09:00"),
            at: utc("08:30"),
          },
        ],
        repriced: null,
      },
    ]);
  });

  it("keeps the recorded times, and shows both with who fixed them and why", async () => {
    const { venueObject, started, overridden, times, recorded, sessionRow } =
      await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(30);

    await overridden(session.sessionId, [
      { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
    ]);

    expect({
      segments: recorded(session.sessionId),
      session: sessionRow(session.sessionId),
    }).toStrictEqual({
      segments: ["1 09:00–"],
      session: { started_at: utc("09:00"), stopped_at: null },
    });

    const read = await times(session.sessionId);

    expect({
      times: timesOf(read),
      running: read.running,
      tableTime: read.tableTime,
    }).toStrictEqual({
      times: ["1 09:00– → 08:30–"],
      running: true,
      tableTime: Option.none(),
    });
    expect(historyOf(read)).toStrictEqual([
      {
        overriddenAt: utc("09:30"),
        actorName: Option.some("ana@example.com"),
        reason: "Started late",
        changes: [`start ${utc("09:00")} → ${utc("08:30")}`],
      },
    ]);
  });

  it("builds a second Override on the first", async () => {
    const { venueObject, started, overridden, times, onBoard, events } =
      await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(30);

    await overridden(
      session.sessionId,
      [{ segmentId: session.segmentId, edge: "start", at: utc("08:30") }],
      "Started late"
    );

    venueObject.clock.advance(5);

    await overridden(
      session.sessionId,
      [{ segmentId: session.segmentId, edge: "start", at: utc("08:45") }],
      "Not that late: the group came at 15:45"
    );

    expect(events("SessionTimesOverridden.v1")).toMatchObject([
      { changes: [{ previous: utc("09:00"), at: utc("08:30") }] },
      { changes: [{ previous: utc("08:30"), at: utc("08:45") }] },
    ]);
    const read = await times(session.sessionId);

    expect({
      times: timesOf(read),
      reasons: read.overrides.map((one) => one.reason),
    }).toStrictEqual({
      times: ["1 09:00– → 08:45–"],
      reasons: ["Started late", "Not that late: the group came at 15:45"],
    });
    expect(runningOn(await onBoard("1"))).toMatchObject(
      Option.some({ startedAt: utc("08:45"), minutes: 50 })
    );
  });

  it("prices the stop with the overridden start", async () => {
    const { venueObject, started, overridden, stopped } = await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(30);

    await overridden(session.sessionId, [
      { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
    ]);

    const priced = await stopped(session.sessionId);

    expect({
      startedAt: iso(priced.startedAt),
      minutes: priced.minutes,
      tableTime: priced.tableTime,
    }).toStrictEqual({
      startedAt: utc("08:30"),
      minutes: 60,
      tableTime: 30_000,
    });
  });

  it("moves a Package session's Time's up with its start", async () => {
    const { venueObject, newPackage, started, overridden, onBoard } =
      await venueOfAna();

    const twoHours = await newPackage();
    const session = await started("1", twoHours.id);

    venueObject.clock.advance(60);

    const packageOf = async () => {
      const table = await onBoard("1");

      return Option.map(
        Option.flatMap(table.session, (one) => one.package),
        (running) => ({
          status: table.status,
          runsOutAt: iso(running.runsOutAt),
          phase: running.phase,
        })
      );
    };

    await expect(packageOf()).resolves.toStrictEqual(
      Option.some({
        status: "playing",
        runsOutAt: utc("11:00"),
        phase: "counting",
      })
    );

    await overridden(session.sessionId, [
      { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
    ]);

    await expect(packageOf()).resolves.toStrictEqual(
      Option.some({
        status: "playing",
        runsOutAt: utc("10:30"),
        phase: "counting",
      })
    );

    await overridden(session.sessionId, [
      { segmentId: session.segmentId, edge: "start", at: utc("07:55") },
    ]);

    await expect(packageOf()).resolves.toStrictEqual(
      Option.some({
        status: "times-up",
        runsOutAt: utc("09:55"),
        phase: "times-up",
      })
    );
  });
});

describe("Override a stopped Session's times", () => {
  it("reprices the stop, and the Awaiting payment list shows it", async () => {
    const { venueObject, started, stopped, overridden, board, events } =
      await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(90);

    const priced = await stopped(session.sessionId);

    venueObject.clock.advance(10);

    const read = await overridden(
      session.sessionId,
      [{ segmentId: session.segmentId, edge: "end", at: utc("10:00") }],
      "Forgot to press Stop"
    );

    expect({
      before: priced.tableTime,
      after: read.tableTime,
      times: timesOf(read),
    }).toStrictEqual({
      before: 45_000,
      after: Option.some({ minutes: 60, billedMinutes: 60, tableTime: 30_000 }),
      times: ["1 09:00–10:30 → 09:00–10:00"],
    });

    const { awaitingPayment } = await board();
    const [awaiting] = awaitingPayment;

    expect({
      startedAt: awaiting === undefined ? null : iso(awaiting.startedAt),
      stoppedAt: awaiting === undefined ? null : iso(awaiting.stoppedAt),
      minutes: awaiting?.minutes,
      tableTime: awaiting?.tableTime,
      timesOverridden: awaiting?.timesOverridden,
    }).toStrictEqual({
      startedAt: utc("09:00"),
      stoppedAt: utc("10:00"),
      minutes: 60,
      tableTime: 30_000,
      timesOverridden: true,
    });
    expect(events("SessionTimesOverridden.v1")).toMatchObject([
      {
        changes: [
          {
            segmentId: session.segmentId,
            edge: "end",
            previous: utc("10:30"),
            at: utc("10:00"),
          },
        ],
        repriced: { minutes: 60, billedMinutes: 60, tableTime: 30_000 },
      },
    ]);
  });

  it("reprices with each Segment's Rate rules version and the pricing settings now", async () => {
    const {
      venueObject,
      setRates,
      changeSettings,
      started,
      stopped,
      overridden,
    } = await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(90);
    await stopped(session.sessionId);

    // A rate change after the start never reprices the Segment.
    await setRates("Regular", 90_000);
    await changeSettings({ roundingStep: 60 });

    const read = await overridden(session.sessionId, [
      { segmentId: session.segmentId, edge: "end", at: utc("10:10") },
    ]);

    // 70 minutes, rounded up to 120 at Rp30,000 an hour.
    expect(read.tableTime).toStrictEqual(
      Option.some({ minutes: 70, billedMinutes: 120, tableTime: 60_000 })
    );
  });

  it("moves a move's two sides together", async () => {
    const {
      venueObject,
      started,
      moved,
      stopped,
      overridden,
      recorded,
      sessionRow,
    } = await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(40);
    await moved(session.sessionId, "V1");
    venueObject.clock.advance(50);

    const priced = await stopped(session.sessionId);

    // 40 minutes at Rp30,000 an hour, and 50 at Rp60,000.
    expect(priced.tableTime).toBe(70_000);

    // A Segment's end before the last is the next one's start.
    const read = await overridden(session.sessionId, [
      { segmentId: session.segmentId, edge: "end", at: utc("09:30") },
    ]);

    expect(timesOf(read)).toStrictEqual([
      "1 09:00–09:40 → 09:00–09:30",
      "V1 09:40–10:30 → 09:30–10:30",
    ]);
    // 30 minutes at Rp30,000 an hour, and 60 at Rp60,000.
    expect(read.tableTime).toMatchObject(
      Option.some({ minutes: 90, tableTime: 75_000 })
    );
    expect(read.overrides[0]?.changes).toMatchObject([
      {
        segmentId: read.segments[1]?.segmentId,
        edge: "start",
      },
    ]);
    expect({
      segments: recorded(session.sessionId),
      stoppedAt: sessionRow(session.sessionId).stopped_at,
    }).toStrictEqual({
      segments: ["1 09:00–09:40", "V1 09:40–10:30"],
      stoppedAt: utc("10:30"),
    });
  });
});

/**
 * A Session that played Table 1 from 09:00, moved to Table 2 at 09:40 and
 * stopped at 10:30, read at 10:40.
 */
const movedAndStopped = async () => {
  const venue = await venueOfAna();
  const session = await venue.started("1");

  venue.venueObject.clock.advance(40);
  await venue.moved(session.sessionId, "2");
  venue.venueObject.clock.advance(50);
  await venue.stopped(session.sessionId);
  venue.venueObject.clock.advance(10);

  const read = await venue.times(session.sessionId);
  const second = read.segments[1]?.segmentId ?? "";

  return { ...venue, session, first: session.segmentId, second };
};

describe("Refused Overrides", () => {
  it.each([
    {
      name: "a start after its stop",
      segment: "first",
      edge: "start",
      at: utc("09:45"),
      problem: "start-after-stop",
    },
    {
      name: "a stop before its start",
      segment: "second",
      edge: "end",
      at: utc("09:35"),
      problem: "start-after-stop",
    },
    {
      name: "a move before the start before it",
      segment: "second",
      edge: "start",
      at: utc("08:50"),
      problem: "move-out-of-order",
    },
    {
      name: "a move after the stop after it",
      segment: "first",
      edge: "end",
      at: utc("10:35"),
      problem: "move-out-of-order",
    },
    {
      name: "a stop in the future",
      segment: "second",
      edge: "end",
      at: utc("10:41"),
      problem: "stop-in-future",
    },
    {
      name: "a start in the future",
      segment: "first",
      edge: "start",
      at: utc("10:45"),
      problem: "start-in-future",
    },
    {
      name: "a Segment under one whole minute",
      segment: "second",
      edge: "end",
      at: utc("09:40:30"),
      problem: "too-short",
    },
    {
      name: "a time more than 24 hours from the one recorded",
      segment: "first",
      edge: "start",
      at: "2026-12-10T08:00:00.000Z",
      problem: "too-far",
    },
  ])(
    "refuses $name with 422 and a plain message, and writes nothing",
    async ({ segment, edge, at, problem }) => {
      const { override, session, first, second, events, times } =
        await movedAndStopped();

      const refused = await override(session.sessionId, {
        changes: [
          { segmentId: segment === "first" ? first : second, edge, at },
        ],
        reason: "Fixing",
      });

      const body = decodeRefused(await refused.json());

      expect({
        status: refused.status,
        tag: body._tag,
        problem: body.problem,
      }).toStrictEqual({ status: 422, tag: "SessionTimesRefused", problem });
      expect(body.message).not.toBe("");
      expect(events("SessionTimesOverridden.v1")).toStrictEqual([]);

      const read = await times(session.sessionId);

      expect(read.overrides).toStrictEqual([]);
    }
  );

  it("refuses a stop on a running Session", async () => {
    const { started, override, venueObject } = await venueOfAna();
    const session = await started("1");

    venueObject.clock.advance(30);

    const refused = await override(session.sessionId, {
      changes: [
        { segmentId: session.segmentId, edge: "end", at: utc("09:20") },
      ],
      reason: "Fixing",
    });

    expect(refused.status).toBe(422);
    await expect(refused.json()).resolves.toMatchObject({
      problem: "not-stopped",
    });
  });

  it.each([
    { name: "a missing reason", reason: undefined },
    { name: "a blank reason", reason: "   " },
    { name: "a reason over 200 characters", reason: "x".repeat(201) },
  ])("refuses $name with 400", async ({ reason }) => {
    const { started, override, venueObject, events } = await venueOfAna();
    const session = await started("1");

    venueObject.clock.advance(30);

    const changes = [
      { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
    ];

    const body: OverrideBody =
      reason === undefined ? { changes } : { changes, reason };

    const refused = await override(session.sessionId, body);
    const { _tag } = decodeTag(await refused.json());

    expect({ status: refused.status, tag: _tag }).toStrictEqual({
      status: 400,
      tag: "InvalidRequest",
    });
    expect(events("SessionTimesOverridden.v1")).toStrictEqual([]);
  });

  it("refuses no changes with 400, and an unknown Session with 404", async () => {
    const { started, override } = await venueOfAna();
    const session = await started("1");

    const empty = await override(session.sessionId, {
      changes: [],
      reason: "Fixing",
    });

    const unknown = await override("no-such-session", {
      changes: [
        { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
      ],
      reason: "Fixing",
    });

    const { _tag } = decodeTag(await unknown.json());

    expect([empty.status, unknown.status, _tag]).toStrictEqual([
      400,
      404,
      "SessionNotFound",
    ]);
  });

  it("refuses a Member without override-session-times with 403, who may still read the history", async () => {
    const { started, override, memberHolding, times, events, venueObject } =
      await venueOfAna();

    const cookie = await memberHolding("budi@example.com", [
      "start-sessions",
      "stop-sessions",
    ]);

    const session = await started("1");

    venueObject.clock.advance(30);

    const refused = await override(
      session.sessionId,
      {
        changes: [
          { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
        ],
        reason: "Fixing",
      },
      cookie
    );

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "override-session-times",
    });
    expect(events("SessionTimesOverridden.v1")).toStrictEqual([]);

    const read = await times(session.sessionId, cookie);

    expect(read.sessionId).toBe(session.sessionId);
  });

  it("refuses a Member whose Role lost the Permission in the VenueObject", async () => {
    const { started, override, memberHolding, venueObject } =
      await venueOfAna();

    const cookie = await memberHolding("budi@example.com", [
      "override-session-times",
    ]);

    // The D1 copy still says the Role holds it; the VenueObject is the truth.
    venueObject.sqlite
      .prepare("UPDATE roles SET permissions = '[]' WHERE name = ?")
      .run("Role of budi@example.com");

    const session = await started("1");

    venueObject.clock.advance(30);

    const refused = await override(
      session.sessionId,
      {
        changes: [
          { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
        ],
        reason: "Fixing",
      },
      cookie
    );

    expect(refused.status).toBe(403);
  });

  it("lets a Member with the Permission fix times", async () => {
    const { started, override, memberHolding, venueObject } =
      await venueOfAna();

    const cookie = await memberHolding("budi@example.com", [
      "override-session-times",
    ]);

    const session = await started("1");

    venueObject.clock.advance(30);

    const response = await override(
      session.sessionId,
      {
        changes: [
          { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
        ],
        reason: "Fixing",
      },
      cookie
    );

    expect(response.status).toBe(200);
  });
});

/** The Board in a tablet socket's last message. */
const lastBoard = (socket: BoardSocketStandIn) =>
  decodePush(socket.received.at(-1) ?? "").board;

describe("the live Board after an Override", () => {
  it("pushes the Board with the effective times to every tablet", async () => {
    const { ana, watch, started, overridden, venueObject } = await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(30);

    const tablet = await watch(ana);

    expect(tablet.received).toHaveLength(1);

    await overridden(session.sessionId, [
      { segmentId: session.segmentId, edge: "start", at: utc("08:30") },
    ]);

    expect(tablet.received).toHaveLength(2);

    const [table] = lastBoard(tablet).tables;

    expect(
      table === undefined ? Option.none() : runningOn(table)
    ).toStrictEqual(
      Option.some({
        startedAt: utc("08:30"),
        minutes: 60,
        estimate: 30_000,
        timesOverridden: true,
      })
    );
  });

  it("pushes nothing after a refused Override", async () => {
    const { ana, watch, started, override, venueObject } = await venueOfAna();

    const session = await started("1");

    venueObject.clock.advance(30);

    const tablet = await watch(ana);

    await override(session.sessionId, {
      changes: [
        { segmentId: session.segmentId, edge: "start", at: utc("09:45") },
      ],
      reason: "Fixing",
    });

    expect(tablet.received).toHaveLength(1);
  });
});
