import { Board, StartedSession, StoppedSession, VenueTables } from "@qulo/api";
import {
  Membership,
  suggestedVenueSettings,
  User,
  VenueSettings,
  weekdays,
} from "@qulo/domain";
import type { WeeklyInput } from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { WatchBoard } from "../src/venue/board-feed.ts";
import { ReadBoard } from "../src/venue/session-commands.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
const decodeStopped = Schema.decodeUnknownSync(StoppedSession);
const decodeTables = Schema.decodeUnknownSync(VenueTables);

const decodeError = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const tagOf = async (response: Response) =>
  decodeError(await response.json())._tag;

/** The worked example's rates: Rp30,000 from 10:00 to 18:00, else Rp40,000. */
const dayAndNight = [
  { days: weekdays, start: 10 * 60, end: 18 * 60, hourlyRate: 30_000 },
  { days: weekdays, start: 18 * 60, end: 10 * 60, hourlyRate: 40_000 },
];

/** 17:30 on Friday 11 December 2026 in Jakarta (UTC+7). */
const at1730 = "2026-12-11T10:30:00Z";

/**
 * Ana signs in and creates a Venue with the suggested setup: Regular Tables
 * 1 to 4 at Rp30,000 an hour all week, in Asia/Jakarta.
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

  const regularId = async () => {
    const { tableTypes } = await tables();
    const found = tableTypes.find((type) => type.name === "Regular");

    if (found === undefined) {
      throw new Error("No Regular Table type");
    }

    return found.id;
  };

  const setRates = async (weekly: typeof WeeklyInput.Encoded) => {
    const saved = await app.call(
      `${base}/table-types/${await regularId()}/rate-rules`,
      { cookie: ana, body: { weekly }, method: "PUT" }
    );

    expect(saved.status).toBe(200);
  };

  const start = async (table: string, cookie = ana) =>
    await app.call(`${base}/sessions`, { cookie, body: { tableId: table } });

  /** Starts a Session on the Table, which must start, and answers it. */
  const started = async (table: string) => {
    const response = await start(table);

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  const stop = async (sessionId: string, cookie = ana) =>
    await app.call(`${base}/sessions/${sessionId}/stop`, {
      cookie,
      method: "POST",
    });

  /** Stops the Session, which must stop, and answers it priced. */
  const stopped = async (sessionId: string) => {
    const response = await stop(sessionId);

    expect(response.status).toBe(200);

    return decodeStopped(await response.json());
  };

  const board = async (cookie = ana) => {
    const response = await app.call(`${base}/board`, { cookie });

    expect(response.status).toBe(200);

    return decodeBoard(await response.json());
  };

  /** Each Table on the Board as `name status`, in order. */
  const statuses = async () => {
    const read = await board();

    return read.tables.map((table) => `${table.name} ${table.status}`);
  };

  /** The payloads of the Events of this type, oldest first. */
  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** The envelopes' times of the Events of this type, oldest first. */
  const occurredAt = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT occurred_at FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => String(row.occurred_at));

  return {
    app,
    base,
    venue,
    venueObject,
    ana,
    signIn,
    memberHolding,
    tableId,
    regularId,
    setRates,
    start,
    started,
    stop,
    stopped,
    board,
    statuses,
    events,
    occurredAt,
  };
};

describe("Start Session", () => {
  it("starts an Open session on a Free Table, by the server clock", async () => {
    const {
      venueObject,
      tableId,
      regularId,
      started,
      statuses,
      events,
      occurredAt,
    } = await venueOfAna();

    venueObject.clock.set(at1730);

    const one = await tableId("1");
    const regular = await regularId();
    const session = await started(one);

    expect(DateTime.formatIso(session.startedAt)).toBe(
      "2026-12-11T10:30:00.000Z"
    );
    await expect(statuses()).resolves.toStrictEqual([
      "1 playing",
      "2 free",
      "3 free",
      "4 free",
    ]);
    expect(occurredAt("SessionStarted.v1")).toStrictEqual([
      "2026-12-11T10:30:00.000Z",
    ]);
    expect(events("SessionStarted.v1")).toStrictEqual([
      {
        sessionId: session.sessionId,
        segmentId: session.segmentId,
        tableId: one,
        tableTypeId: regular,
        rateRulesVersion: 1,
        session: { kind: "open" },
      },
    ]);
  });

  it("keeps one Session and one Segment per Table played", async () => {
    const { venueObject, tableId, started } = await venueOfAna();
    const session = await started(await tableId("2"));

    expect(
      venueObject.sqlite
        .prepare("SELECT kind, stopped_at FROM sessions WHERE id = ?")
        .get(session.sessionId)
    ).toMatchObject({ kind: "open", stopped_at: null });
    expect(
      venueObject.sqlite
        .prepare(
          "SELECT position, table_id, rate_rules_version, ended_at FROM segments WHERE session_id = ?"
        )
        .all(session.sessionId)
        .map((row) => ({ ...row }))
    ).toStrictEqual([
      {
        position: 0,
        table_id: await tableId("2"),
        rate_rules_version: 1,
        ended_at: null,
      },
    ]);
  });

  it("lets only one of three starts at once on the same Table through", async () => {
    const { venueObject, tableId, start, events } = await venueOfAna();
    const one = await tableId("1");

    const responses = await Promise.all([start(one), start(one), start(one)]);

    const codes = responses
      .map((response) => response.status)
      .toSorted((left, right) => left - right);

    expect(codes).toStrictEqual([200, 409, 409]);

    const refused = responses.filter((response) => response.status === 409);

    await expect(
      Promise.all(refused.map(async (response) => await tagOf(response)))
    ).resolves.toStrictEqual(["TableAlreadyPlaying", "TableAlreadyPlaying"]);
    expect(events("SessionStarted.v1")).toHaveLength(1);
    expect(
      venueObject.sqlite
        .prepare(
          "SELECT COUNT(*) AS running FROM segments WHERE ended_at IS NULL"
        )
        .get()
    ).toMatchObject({ running: 1 });
  });

  it("starts on two Tables at once", async () => {
    const { tableId, start, statuses } = await venueOfAna();

    const one = await tableId("1");
    const two = await tableId("2");
    const responses = await Promise.all([start(one), start(two)]);

    expect(responses.map((response) => response.status)).toStrictEqual([
      200, 200,
    ]);
    await expect(statuses()).resolves.toStrictEqual([
      "1 playing",
      "2 playing",
      "3 free",
      "4 free",
    ]);
  });

  it("refuses a Table that is already playing", async () => {
    const { tableId, start, started } = await venueOfAna();
    const one = await tableId("1");

    await started(one);

    const again = await start(one);

    expect(again.status).toBe(409);
    await expect(tagOf(again)).resolves.toBe("TableAlreadyPlaying");
  });

  it("refuses an archived Table, or one that doesn't exist", async () => {
    const { app, base, ana, tableId, start, events } = await venueOfAna();
    const four = await tableId("4");

    await app.call(`${base}/tables/${four}/archive`, {
      cookie: ana,
      method: "POST",
    });

    const archived = await start(four);
    const unknown = await start("no-such-table");

    expect([archived.status, unknown.status]).toStrictEqual([404, 404]);
    await expect(tagOf(archived)).resolves.toBe("TableNotFound");
    expect(events("SessionStarted.v1")).toStrictEqual([]);
  });

  it("refuses a Table whose Table type has no Rate rules, and names it", async () => {
    const { app, base, ana, start, board } = await venueOfAna();

    const vip = await app.call(`${base}/table-types`, {
      cookie: ana,
      body: { name: "VIP", hourlyRate: null },
    });

    const { id: vipId } = Schema.decodeUnknownSync(
      Schema.Struct({ id: Schema.String })
    )(await vip.json());

    const table = await app.call(`${base}/tables`, {
      cookie: ana,
      body: { name: "V1", tableTypeId: vipId },
    });

    const { id } = Schema.decodeUnknownSync(
      Schema.Struct({ id: Schema.String })
    )(await table.json());

    const refused = await start(id);

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NoRateRules",
      tableTypeName: "VIP",
    });
    const read = await board();

    expect(
      read.tableTypes.map((type) => `${type.name} ${String(type.hasRateRules)}`)
    ).toStrictEqual(["Regular true", "VIP false"]);
  });

  it("refuses a Member without start-sessions with 403", async () => {
    const { memberHolding, tableId, start, events } = await venueOfAna();
    const cookie = await memberHolding("budi@example.com", ["stop-sessions"]);

    const refused = await start(await tableId("1"), cookie);

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "start-sessions",
    });
    expect(events("SessionStarted.v1")).toStrictEqual([]);
  });

  it("refuses a Member whose Role lost start-sessions in the VenueObject", async () => {
    const { venueObject, memberHolding, tableId, start } = await venueOfAna();
    const cookie = await memberHolding("budi@example.com", ["start-sessions"]);

    // The D1 copy still says the Role holds it; the VenueObject is the truth.
    venueObject.sqlite
      .prepare("UPDATE roles SET permissions = '[]' WHERE name = ?")
      .run("Role of budi@example.com");

    const refused = await start(await tableId("1"), cookie);

    expect(refused.status).toBe(403);
  });
});

describe("Stop Session", () => {
  it("prices the worked example, 17:30 to 18:47, at Rp55,000", async () => {
    const {
      venueObject,
      setRates,
      tableId,
      started,
      stopped,
      events,
      occurredAt,
      statuses,
    } = await venueOfAna();

    await setRates(dayAndNight);
    venueObject.clock.set(at1730);

    const session = await started(await tableId("1"));

    venueObject.clock.advance(77);

    const priced = await stopped(session.sessionId);

    expect({
      tableName: priced.tableName,
      stoppedAt: DateTime.formatIso(priced.stoppedAt),
      minutes: priced.minutes,
      billedMinutes: priced.billedMinutes,
      tableTime: priced.tableTime,
    }).toStrictEqual({
      tableName: "1",
      stoppedAt: "2026-12-11T11:47:00.000Z",
      minutes: 77,
      billedMinutes: 90,
      tableTime: 55_000,
    });
    expect(
      priced.lines.map((line) => ({
        label: line.label,
        amount: line.amount,
        pieces: line.pieces.map(
          (piece) =>
            `${piece.minutes}/${piece.billedMinutes} min at ${piece.hourlyRate}: ${piece.amount}`
        ),
      }))
    ).toStrictEqual([
      {
        label: "Table time",
        amount: 55_000,
        pieces: ["30/30 min at 30000: 15000", "47/60 min at 40000: 40000"],
      },
    ]);
    expect(occurredAt("SessionStopped.v1")).toStrictEqual([
      "2026-12-11T11:47:00.000Z",
    ]);
    expect(events("SessionStopped.v1")).toMatchObject([
      {
        sessionId: session.sessionId,
        segmentId: session.segmentId,
        minutes: 77,
        billedMinutes: 90,
        tableTime: 55_000,
        settings: { roundingStep: 15, timeZone: "Asia/Jakarta" },
      },
    ]);
    await expect(statuses()).resolves.toStrictEqual([
      "1 free",
      "2 free",
      "3 free",
      "4 free",
    ]);
  });

  it("prices by the Rate rules in force at the start, not a later change", async () => {
    const { venueObject, setRates, tableId, started, stopped } =
      await venueOfAna();

    await setRates(dayAndNight);
    venueObject.clock.set(at1730);

    const before = await started(await tableId("1"));

    venueObject.clock.advance(10);
    await setRates([{ days: weekdays, start: 0, end: 0, hourlyRate: 90_000 }]);

    const after = await started(await tableId("2"));

    venueObject.clock.advance(67);

    await expect(stopped(before.sessionId)).resolves.toMatchObject({
      tableTime: 55_000,
    });
    // 67 minutes rounds to 75, at the new rate.
    await expect(stopped(after.sessionId)).resolves.toMatchObject({
      tableTime: 112_500,
    });
    expect(
      venueObject.sqlite
        .prepare("SELECT rate_rules_version FROM segments ORDER BY started_at")
        .all()
        .map((row) => ({ ...row }))
    ).toStrictEqual([{ rate_rules_version: 2 }, { rate_rules_version: 3 }]);
  });

  it("uses the Venue's pricing settings as they are at the stop", async () => {
    const { app, base, ana, venueObject, tableId, started, stopped } =
      await venueOfAna();

    venueObject.clock.set(at1730);

    const session = await started(await tableId("1"));

    const changed = await app.call(`${base}/settings`, {
      cookie: ana,
      body: { ...suggested, minimumCharge: 50_000 },
      method: "PUT",
    });

    expect(changed.status).toBe(200);

    venueObject.clock.advance(20);

    const priced = await stopped(session.sessionId);

    expect(
      priced.lines.map((line) => `${line.kind} ${line.amount}`)
    ).toStrictEqual(["table-time 15000", "minimum-charge 35000"]);
    expect(priced.tableTime).toBe(50_000);
  });

  it("refuses a Session that already stopped, or doesn't exist", async () => {
    const { tableId, started, stop, stopped, events } = await venueOfAna();
    const session = await started(await tableId("1"));

    await stopped(session.sessionId);

    const again = await stop(session.sessionId);
    const unknown = await stop("no-such-session");

    expect([again.status, unknown.status]).toStrictEqual([409, 404]);
    await expect(tagOf(again)).resolves.toBe("SessionNotRunning");
    await expect(tagOf(unknown)).resolves.toBe("SessionNotFound");
    expect(events("SessionStopped.v1")).toHaveLength(1);
  });

  it("refuses a Member without stop-sessions with 403", async () => {
    const { memberHolding, tableId, started, stop, statuses } =
      await venueOfAna();

    const cookie = await memberHolding("budi@example.com", ["start-sessions"]);
    const session = await started(await tableId("1"));
    const refused = await stop(session.sessionId, cookie);

    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "stop-sessions",
    });
    await expect(statuses()).resolves.toContain("1 playing");
  });

  it("frees the Table, so it can start again and be archived", async () => {
    const { app, base, ana, tableId, started, stopped, start } =
      await venueOfAna();

    const one = await tableId("1");
    const first = await started(one);

    const busy = await app.call(`${base}/tables/${one}/archive`, {
      cookie: ana,
      method: "POST",
    });

    expect(busy.status).toBe(409);
    await expect(tagOf(busy)).resolves.toBe("TableInPlay");

    await stopped(first.sessionId);

    const second = await start(one);

    expect(second.status).toBe(200);

    await stopped(decodeStarted(await second.json()).sessionId);

    const archived = await app.call(`${base}/tables/${one}/archive`, {
      cookie: ana,
      method: "POST",
    });

    expect(archived.status).toBe(204);
  });
});

describe("Read the Board", () => {
  it("shows every active Table in order, with the running time's estimate", async () => {
    const { venueObject, setRates, tableId, started, board } =
      await venueOfAna();

    await setRates(dayAndNight);
    venueObject.clock.set(at1730);

    const session = await started(await tableId("3"));

    venueObject.clock.advance(77);

    const read = await board();

    expect(DateTime.formatIso(read.now)).toBe("2026-12-11T11:47:00.000Z");
    expect(DateTime.zoneToString(read.timeZone)).toBe("Asia/Jakarta");
    expect(
      read.tables.map((table) => ({
        name: table.name,
        status: table.status,
        session: Option.getOrNull(
          Option.map(table.session, (running) => ({
            sessionId: running.sessionId,
            minutes: running.minutes,
            estimate: running.estimate,
          }))
        ),
      }))
    ).toStrictEqual([
      { name: "1", status: "free", session: null },
      { name: "2", status: "free", session: null },
      {
        name: "3",
        status: "playing",
        session: {
          sessionId: session.sessionId,
          minutes: 77,
          estimate: 55_000,
        },
      },
      { name: "4", status: "free", session: null },
    ]);
  });

  it("lists stopped Sessions awaiting payment, newest first", async () => {
    const { venueObject, tableId, started, stopped, board } =
      await venueOfAna();

    venueObject.clock.set(at1730);

    const one = await started(await tableId("1"));
    const two = await started(await tableId("2"));

    venueObject.clock.advance(60);
    await stopped(one.sessionId);
    venueObject.clock.advance(30);
    await stopped(two.sessionId);

    const read = await board();

    expect(
      read.awaitingPayment.map(
        (session) =>
          `${session.tableName} ${session.minutes} ${session.tableTime}`
      )
    ).toStrictEqual(["2 90 45000", "1 60 30000"]);
    expect(read.moreAwaitingPayment).toBeFalsy();
  });

  it("lists at most 10 Sessions awaiting payment, and says there are more", async () => {
    const { tableId, started, stopped, board } = await venueOfAna();
    const one = await tableId("1");

    /** Plays and stops this many Sessions on Table 1, one after another. */
    const playAndStop = async (left: number): Promise<void> => {
      if (left === 0) {
        return;
      }

      const session = await started(one);

      await stopped(session.sessionId);
      await playAndStop(left - 1);
    };

    await playAndStop(11);

    const read = await board();

    expect(read.awaitingPayment).toHaveLength(10);
    expect(read.moreAwaitingPayment).toBeTruthy();
  });

  it("shows to any Member, even one whose Role holds no Permission", async () => {
    const { memberHolding, board } = await venueOfAna();
    const cookie = await memberHolding("budi@example.com", []);

    const read = await board(cookie);

    expect(read.tables).toHaveLength(4);
  });

  it("is not found for a User who isn't a Member", async () => {
    const { app, base, signIn } = await venueOfAna();
    const stranger = await signIn("cici@example.com");

    const response = await app.call(`${base}/board`, { cookie: stranger });

    expect(response.status).toBe(404);
    await expect(tagOf(response)).resolves.toBe("VenueNotFound");
  });

  it("builds a Board of 30 playing Tables and prices their estimates well inside 10 ms of CPU", async () => {
    const { app, base, ana, venue, venueObject, regularId, setRates, start } =
      await venueOfAna();

    await setRates(dayAndNight);
    venueObject.clock.set(at1730);

    const regular = await regularId();

    const added = await Promise.all(
      Array.from({ length: 26 }, async (_, index) => {
        const response = await app.call(`${base}/tables`, {
          cookie: ana,
          body: { name: `T${index + 5}`, tableTypeId: regular },
        });

        return response.status;
      })
    );

    const listed = await app.call(`${base}/tables`, { cookie: ana });
    const { tables: all } = decodeTables(await listed.json());

    expect(added.filter((status) => status === 200)).toHaveLength(26);
    expect(all).toHaveLength(30);

    const starts = await Promise.all(
      all.map(async (table) => {
        const response = await start(table.id);

        return response.status;
      })
    );

    expect(starts.filter((status) => status === 200)).toHaveLength(30);

    venueObject.clock.advance(77);

    const actorId = String(
      venueObject.sqlite.prepare("SELECT user_id FROM members").get()?.user_id
    );

    const request = Schema.decodeUnknownSync(ReadBoard)({
      venueId: venue.id,
      actorId,
    });

    // Warm up, then time the VenueObject's whole build of the Board: SQL,
    // decoding, and 30 estimates from the pricing engine. Dropping its memory
    // first, as hibernation does, makes every read a build.
    await venueObject.readBoard(request);

    const runs = 20;

    /**
     * Reads the Board this many times, one after another, and returns the
     * fastest read in ms. The fastest is the closest to the read's own cost:
     * other test files share the machine, and a slow run measures them.
     */
    const fastestRead = async (
      left: number,
      cold: boolean,
      fastest = Number.POSITIVE_INFINITY
    ): Promise<number> => {
      if (left === 0) {
        return fastest;
      }

      if (cold) {
        await venueObject.hibernate();
      }

      const startedAt = performance.now();

      await venueObject.readBoard(request);

      const took = performance.now() - startedAt;

      return await fastestRead(left - 1, cold, Math.min(fastest, took));
    };

    const perRead = await fastestRead(runs, true);

    const perWarmRead = await fastestRead(runs, false);

    const watched = await venueObject.watch(
      new WatchBoard({ venueId: request.venueId, actorId: request.actorId })
    );

    const pushBytes =
      "socket" in watched ? (watched.socket.received[0]?.length ?? 0) : 0;

    // Wall time in Node is an upper bound on CPU time. Each figure is the
    // fastest of its runs. Reported in the PR.
    console.info(
      `Board with 30 playing Tables: built in ${perRead.toFixed(2)} ms, from memory in ${perWarmRead.toFixed(2)} ms, pushed as ${pushBytes} bytes`
    );
    expect(perWarmRead).toBeLessThan(perRead);
    expect(perRead).toBeLessThan(10);
  });
});
