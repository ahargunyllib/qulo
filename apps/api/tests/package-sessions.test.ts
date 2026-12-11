import { Board, StartedSession, StoppedSession, VenueTables } from "@qulo/api";
import {
  Membership,
  Package,
  suggestedVenueSettings,
  TableType,
  VenueSettings,
  weekdays,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);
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

/** Rp30,000 an hour from 10:00 to 18:00 on weekdays, else Rp40,000. */
const dayAndNight = [
  { days: weekdays, start: 10 * 60, end: 18 * 60, hourlyRate: 30_000 },
  { days: weekdays, start: 18 * 60, end: 10 * 60, hourlyRate: 40_000 },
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
 * Ana signs in and creates a Venue with the suggested setup: Regular Tables
 * 1 to 4, in Asia/Jakarta, with the day and night rates.
 */
const venueOfAna = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  await app.call("/api/auth/magic-link", {
    body: { email: "ana@example.com" },
  });

  const token = Option.fromNullishOr(
    /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(mail.sent.at(-1)?.text ?? "")
      ?.groups?.token
  ).pipe(Option.getOrThrow);

  const ana = cookieFrom(
    await app.call("/api/auth/magic-link/redeem", { body: { token } })
  );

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

  const regularId = async () => {
    const { tableTypes } = await tables();
    const found = tableTypes.find((type) => type.name === "Regular");

    if (found === undefined) {
      throw new Error("No Regular Table type");
    }

    return found.id;
  };

  const saved = await app.call(
    `${base}/table-types/${await regularId()}/rate-rules`,
    { cookie: ana, body: { weekly: dayAndNight }, method: "PUT" }
  );

  expect(saved.status).toBe(200);

  /** Adds a Package, to Regular unless another Table type is given. */
  const newPackage = async (
    body: typeof twoHours = twoHours,
    tableTypeId?: string
  ) => {
    const response = await app.call(`${base}/packages`, {
      cookie: ana,
      body: { tableTypeId: tableTypeId ?? (await regularId()), ...body },
    });

    expect(response.status).toBe(200);

    return decodePackage(await response.json());
  };

  /** Adds a Table type at Rp50,000 an hour, with one Table. */
  const newTableTypeWithTable = async (name: string, table: string) => {
    const added = await app.call(`${base}/table-types`, {
      cookie: ana,
      body: { name, hourlyRate: 50_000 },
    });

    expect(added.status).toBe(200);

    const tableType = decodeTableType(await added.json());

    const tableAdded = await app.call(`${base}/tables`, {
      cookie: ana,
      body: { name: table, tableTypeId: tableType.id },
    });

    expect(tableAdded.status).toBe(200);

    return tableType;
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

  const start = async (table: string, packageId: string | null) =>
    await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: table, packageId },
    });

  /** Starts a Session that must start, and answers it. */
  const started = async (table: string, packageId: string | null) => {
    const response = await start(table, packageId);

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  /** Adds the "2 hours" Package, and starts a Session with it on Table 1. */
  const startedWithTwoHours = async () => {
    const offered = await newPackage();

    return await started(await tableId("1"), offered.id);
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

  const sessionCount = () =>
    venueObject.sqlite.prepare("SELECT id FROM sessions").all().length;

  return {
    app,
    base,
    ana,
    venueObject,
    tableId,
    regularId,
    newPackage,
    newTableTypeWithTable,
    changeSettings,
    start,
    started,
    startedWithTwoHours,
    stopped,
    board,
    onBoard,
    events,
    sessionCount,
  };
};

/** A stopped Session's Lines, as `kind label amount`. */
const linesOf = (priced: StoppedSession) =>
  priced.lines.map((line) => `${line.kind} ${line.label} ${line.amount}`);

describe("Start a Package session", () => {
  it("starts with a Package of the Table's Table type and copies its terms", async () => {
    const {
      venueObject,
      tableId,
      regularId,
      newPackage,
      started,
      onBoard,
      board,
      events,
    } = await venueOfAna();

    venueObject.clock.set(at1600);

    const offered = await newPackage();
    const one = await tableId("1");
    const session = await started(one, offered.id);
    const regular = await regularId();

    const terms = {
      tableTypeId: regular,
      minutes: 120,
      price: 50_000,
      hourlyRate: 20_000,
    };

    expect(events("SessionStarted.v1")).toStrictEqual([
      {
        sessionId: session.sessionId,
        segmentId: session.segmentId,
        tableId: one,
        tableTypeId: regular,
        rateRulesVersion: 2,
        session: {
          kind: "package",
          packageId: offered.id,
          packageName: "2 hours",
          package: terms,
        },
      },
    ]);
    expect({
      ...venueObject.sqlite
        .prepare("SELECT kind, package FROM sessions WHERE id = ?")
        .get(session.sessionId),
    }).toStrictEqual({
      kind: "package",
      package: JSON.stringify({
        packageId: offered.id,
        packageName: "2 hours",
        package: terms,
      }),
    });

    const table = await onBoard("1");
    const running = Option.getOrThrow(table.session);
    const runningPackage = Option.getOrThrow(running.package);

    expect(table.status).toBe("playing");
    expect({
      kind: running.kind,
      estimate: running.estimate,
      packageName: runningPackage.packageName,
      minutes: runningPackage.minutes,
      runsOutAt: DateTime.formatIso(runningPackage.runsOutAt),
      warnsAt: Option.map(runningPackage.warnsAt, DateTime.formatIso),
      phase: runningPackage.phase,
    }).toStrictEqual({
      kind: "package",
      estimate: 50_000,
      packageName: "2 hours",
      minutes: 120,
      runsOutAt: "2026-12-11T11:00:00.000Z",
      warnsAt: Option.some("2026-12-11T10:55:00.000Z"),
      phase: "counting",
    });
    await expect(
      board().then((read) => read.packages.map((found) => found.name))
    ).resolves.toStrictEqual(["2 hours"]);
  });

  it("still starts an Open session without a Package", async () => {
    const { tableId, newPackage, started, start, onBoard } = await venueOfAna();

    await newPackage();
    await started(await tableId("1"), null);

    const withoutKey = await start(await tableId("2"), null);

    expect(withoutKey.status).toBe(200);

    const table = await onBoard("1");

    expect(
      Option.map(table.session, (running) => ({
        kind: running.kind,
        package: running.package,
      }))
    ).toStrictEqual(Option.some({ kind: "open", package: Option.none() }));
  });

  it("refuses an archived Package with 404, and starts nothing", async () => {
    const { app, base, ana, tableId, newPackage, start, events, sessionCount } =
      await venueOfAna();

    const offered = await newPackage();

    const archived = await app.call(`${base}/packages/${offered.id}/archive`, {
      cookie: ana,
      method: "POST",
    });

    expect(archived.status).toBe(204);

    const response = await start(await tableId("1"), offered.id);
    const unknown = await start(await tableId("1"), "no-such-package");

    expect([response.status, unknown.status]).toStrictEqual([404, 404]);
    await expect(tagOf(response)).resolves.toBe("PackageNotFound");
    expect(events("SessionStarted.v1")).toStrictEqual([]);
    expect(sessionCount()).toBe(0);
  });

  it("refuses a Package of another Table type with 409, and names the Table's", async () => {
    const {
      tableId,
      newPackage,
      newTableTypeWithTable,
      start,
      events,
      sessionCount,
    } = await venueOfAna();

    const vip = await newTableTypeWithTable("VIP", "V1");

    const vipPackage = await newPackage(
      { ...twoHours, name: "VIP 2 hours" },
      vip.id
    );

    const regularPackage = await newPackage();

    const onRegular = await start(await tableId("1"), vipPackage.id);
    const onVip = await start(await tableId("V1"), regularPackage.id);

    expect([onRegular.status, onVip.status]).toStrictEqual([409, 409]);
    await expect(onRegular.json()).resolves.toStrictEqual({
      _tag: "PackageNotForTableType",
      tableTypeName: "Regular",
    });
    await expect(onVip.json()).resolves.toStrictEqual({
      _tag: "PackageNotForTableType",
      tableTypeName: "VIP",
    });
    expect(events("SessionStarted.v1")).toStrictEqual([]);
    expect(sessionCount()).toBe(0);
  });

  it("keeps the copied terms when the Package is edited or archived after the start", async () => {
    const {
      app,
      base,
      ana,
      venueObject,
      tableId,
      regularId,
      newPackage,
      started,
      stopped,
      onBoard,
    } = await venueOfAna();

    venueObject.clock.set(at1600);

    const offered = await newPackage();
    const session = await started(await tableId("1"), offered.id);

    const edited = await app.call(`${base}/packages/${offered.id}`, {
      cookie: ana,
      body: {
        tableTypeId: await regularId(),
        name: "1 hour",
        minutes: 60,
        price: 99_000,
        hourlyRate: 90_000,
      },
      method: "PUT",
    });

    expect(edited.status).toBe(200);

    venueObject.clock.advance(90);

    const { session: playing } = await onBoard("1");

    const running = Option.getOrThrow(
      Option.flatMap(playing, (found) => found.package)
    );

    expect({
      packageName: running.packageName,
      minutes: running.minutes,
      runsOutAt: DateTime.formatIso(running.runsOutAt),
      phase: running.phase,
    }).toStrictEqual({
      packageName: "2 hours",
      minutes: 120,
      runsOutAt: "2026-12-11T11:00:00.000Z",
      phase: "counting",
    });

    const archived = await app.call(`${base}/packages/${offered.id}/archive`, {
      cookie: ana,
      method: "POST",
    });

    expect(archived.status).toBe(204);

    venueObject.clock.advance(40);

    // 130 minutes: the Package's 120 for Rp50,000, then 10 minutes of
    // overtime from 18:00, rounded up to 15, at the night rate of Rp40,000.
    const priced = await stopped(session.sessionId);

    expect(linesOf(priced)).toStrictEqual([
      "package Package 50000",
      "table-time Overtime 10000",
    ]);
    expect(priced.tableTime).toBe(60_000);
  });
});

describe("Stop a Package session", () => {
  it.each([
    {
      packageOvertime: "rate-rules",
      // 10 minutes from 18:00, rounded up to 15, at the night rate.
      overtime: "15 min at 40000: 10000",
      tableTime: 60_000,
    },
    {
      packageOvertime: "package-rate",
      // 10 minutes rounded up to 15, at the Package's own Rp20,000 an hour.
      overtime: "15 min at 20000: 5000",
      tableTime: 55_000,
    },
  ] as const)(
    "prices overtime by $packageOvertime",
    async ({ packageOvertime, overtime, tableTime }) => {
      const {
        venueObject,
        changeSettings,
        startedWithTwoHours,
        stopped,
        events,
      } = await venueOfAna();

      await changeSettings({ packageOvertime });
      venueObject.clock.set(at1600);

      const session = await startedWithTwoHours();

      venueObject.clock.advance(130);

      const priced = await stopped(session.sessionId);

      expect({
        minutes: priced.minutes,
        billedMinutes: priced.billedMinutes,
        tableTime: priced.tableTime,
        lines: priced.lines.map((line) => ({
          kind: line.kind,
          amount: line.amount,
          minutes: line.minutes,
          pieces: line.pieces.map(
            (piece) =>
              `${piece.billedMinutes} min at ${piece.hourlyRate}: ${piece.amount}`
          ),
        })),
      }).toStrictEqual({
        minutes: 130,
        billedMinutes: 15,
        tableTime,
        lines: [
          { kind: "package", amount: 50_000, minutes: 120, pieces: [] },
          {
            kind: "table-time",
            amount: tableTime - 50_000,
            minutes: 10,
            pieces: [overtime],
          },
        ],
      });
      expect(events("SessionStopped.v1")).toMatchObject([
        { tableTime, settings: { packageOvertime } },
      ]);
    }
  );

  it("bills only the Package when it stops before time is up", async () => {
    const { venueObject, startedWithTwoHours, stopped } = await venueOfAna();

    venueObject.clock.set(at1600);

    const session = await startedWithTwoHours();

    venueObject.clock.advance(120);

    const priced = await stopped(session.sessionId);

    expect(linesOf(priced)).toStrictEqual(["package Package 50000"]);
    expect(priced.tableTime).toBe(50_000);
  });

  it.each([
    {
      minimumChargeAppliesTo: "open-sessions",
      lines: ["package Package 50000"],
    },
    {
      minimumChargeAppliesTo: "all-sessions",
      lines: ["package Package 50000", "minimum-charge Minimum charge 30000"],
    },
  ] as const)(
    "applies the Minimum charge to $minimumChargeAppliesTo",
    async ({ minimumChargeAppliesTo, lines }) => {
      const { venueObject, changeSettings, startedWithTwoHours, stopped } =
        await venueOfAna();

      await changeSettings({ minimumCharge: 80_000, minimumChargeAppliesTo });
      venueObject.clock.set(at1600);

      const session = await startedWithTwoHours();

      venueObject.clock.advance(30);

      const priced = await stopped(session.sessionId);

      expect(linesOf(priced)).toStrictEqual(lines);
      expect(priced.tableTime).toBe(
        minimumChargeAppliesTo === "all-sessions" ? 80_000 : 50_000
      );
    }
  );
});

/** The Table's status and its Package's phase and estimate at `instant`. */
const boardAt = async (
  venue: Awaited<ReturnType<typeof venueOfAna>>,
  instant: string
) => {
  venue.venueObject.clock.set(instant);

  const table = await venue.onBoard("1");

  return Option.match(table.session, {
    onNone: () => table.status,
    onSome: (running) =>
      `${table.status} ${Option.match(running.package, {
        onNone: () => "open",
        onSome: (found) => found.phase,
      })} ${running.estimate}`,
  });
};

/**
 * The Board at each instant, read one after another because each read sets
 * the server clock, as `instant: status phase estimate`.
 */
const boardsAt = async (
  venue: Awaited<ReturnType<typeof venueOfAna>>,
  instants: readonly string[]
): Promise<readonly string[]> => {
  const [instant, ...rest] = instants;

  if (instant === undefined) {
    return [];
  }

  const shown = await boardAt(venue, instant);

  return [
    `${instant.slice(11, 19)}: ${shown}`,
    ...(await boardsAt(venue, rest)),
  ];
};

describe("The Board with a Package session", () => {
  it("warns 5 minutes before time is up, then shows Time's up, by the server clock", async () => {
    const venue = await venueOfAna();

    venue.venueObject.clock.set(at1600);
    await venue.startedWithTwoHours();

    // The Package runs out at 18:00 Jakarta time, 11:00 UTC. Qulo never stops
    // it: at 11:07, 7 minutes of overtime round up to 15, at the night rate.
    await expect(
      boardsAt(venue, [
        "2026-12-11T10:54:59Z",
        "2026-12-11T10:55:00Z",
        "2026-12-11T10:59:59Z",
        "2026-12-11T11:00:00Z",
        "2026-12-11T11:07:00Z",
      ])
    ).resolves.toStrictEqual([
      "10:54:59: playing counting 50000",
      "10:55:00: playing warning 50000",
      "10:59:59: playing warning 50000",
      "11:00:00: times-up times-up 50000",
      "11:07:00: times-up times-up 60000",
    ]);
    expect(venue.events("SessionStopped.v1")).toStrictEqual([]);

    const { tables } = await venue.board();

    expect(tables.map((table) => table.status)).toStrictEqual([
      "times-up",
      "free",
      "free",
      "free",
    ]);
  });

  it("follows the warning setting, and 0 means no warning", async () => {
    const venue = await venueOfAna();

    await venue.changeSettings({ packageWarningMinutes: 15 });
    venue.venueObject.clock.set(at1600);
    await venue.startedWithTwoHours();

    await expect(
      boardsAt(venue, ["2026-12-11T10:44:00Z", "2026-12-11T10:45:00Z"])
    ).resolves.toStrictEqual([
      "10:44:00: playing counting 50000",
      "10:45:00: playing warning 50000",
    ]);

    await venue.changeSettings({ packageWarningMinutes: 0 });

    await expect(
      boardsAt(venue, ["2026-12-11T10:59:00Z", "2026-12-11T11:00:00Z"])
    ).resolves.toStrictEqual([
      "10:59:00: playing counting 50000",
      "11:00:00: times-up times-up 50000",
    ]);

    const { session: playing } = await venue.onBoard("1");

    expect(
      Option.flatMap(playing, (running) =>
        Option.flatMap(running.package, (found) => found.warnsAt)
      )
    ).toStrictEqual(Option.none());
  });
});
