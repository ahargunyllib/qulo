import { VenueRates } from "@qulo/api";
import type { SetupTableType } from "@qulo/domain";
import {
  Membership,
  suggestedTableSetup,
  suggestedVenueSettings,
  TableType,
  TableTypeRates,
  User,
  VenueSettings,
  weekdays,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

/** Every Venue setting at its suggested answer, as setup sends them. */
const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeRates = Schema.decodeUnknownSync(VenueRates);
const decodeTableTypeRates = Schema.decodeUnknownSync(TableTypeRates);
const encodeTableTypeRates = Schema.encodeSync(TableTypeRates);
const decodeTableType = Schema.decodeUnknownSync(TableType);

const decodePayload = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
);

const decodeProblems = Schema.decodeUnknownSync(
  Schema.Struct({
    _tag: Schema.String,
    problems: Schema.Array(Schema.Struct({ message: Schema.String })),
  })
);

const decodeTag = Schema.decodeUnknownSync(
  Schema.Struct({ _tag: Schema.String })
);

/** `HH:MM` as minutes after midnight. */
const hm = (time: string) => {
  const [hours = 0, minutes = 0] = time.split(":").map(Number);

  return hours * 60 + minutes;
};

/** A weekly window, every day unless days are given. */
const daily = (
  start: string,
  end: string,
  hourlyRate: number,
  days: readonly string[] = weekdays
) => ({ days, start: hm(start), end: hm(end), hourlyRate });

/** A window on a Special date. */
const onDate = (start: string, end: string, hourlyRate: number) => ({
  start: hm(start),
  end: hm(end),
  hourlyRate,
});

const dayAndNight = [
  daily("10:00", "18:00", 30_000),
  daily("18:00", "10:00", 40_000),
];

const wholeWeek = (hourlyRate: number) => [daily("00:00", "00:00", hourlyRate)];

/**
 * Ana signs in and creates a Venue with `setup` for its Table types, so she
 * is its Owner. Anyone else can sign in later and be made a Member with one
 * of the Venue's Roles.
 */
const venueOfAna = async (
  setup: readonly (typeof SetupTableType.Encoded)[] = suggestedTableSetup
) => {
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

  expect(created.status).toBe(200);

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  const userId = async (cookie: string) => {
    const response = await app.call("/api/auth/me", { cookie });

    return Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await response.json()
    ).user.id;
  };

  /**
   * Signs the email in and makes them a Member with the Role. With
   * `permissions`, the Role holds those instead, in the VenueObject and D1.
   */
  const memberWith = async (
    email: string,
    roleName: string,
    permissions?: readonly string[]
  ) => {
    const cookie = await signIn(email);

    if (permissions !== undefined) {
      for (const sqlite of [venueObject.sqlite, app.sqlite]) {
        sqlite
          .prepare("UPDATE roles SET permissions = ? WHERE name = ?")
          .run(JSON.stringify(permissions), roleName);
      }
    }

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
    const response = await app.call(`${base}/rates`, { cookie });

    expect(response.status).toBe(200);

    return decodeRates(await response.json());
  };

  /** The Table type of this name. */
  const tableType = async (name: string) => {
    const { tableTypes } = await list();
    const found = tableTypes.find((type) => type.name === name);

    if (found === undefined) {
      throw new Error(`No active Table type named ${name}`);
    }

    return found;
  };

  /** The current Rate rules of the Table type of this name, if it has any. */
  const ratesOf = async (name: string) => {
    const { id } = await tableType(name);
    const { rates } = await list();

    return Option.fromNullishOr(rates.find((one) => one.tableTypeId === id));
  };

  const saveWeek = async (
    tableTypeId: string,
    weekly: readonly unknown[],
    cookie = ana
  ) =>
    await app.call(`${base}/table-types/${tableTypeId}/rate-rules`, {
      cookie,
      body: { weekly },
      method: "PUT",
    });

  const addDate = async (
    tableTypeId: string,
    body: {
      readonly date: string;
      readonly name: string | null;
      readonly windows: readonly unknown[];
    },
    cookie = ana
  ) =>
    await app.call(`${base}/table-types/${tableTypeId}/special-dates`, {
      cookie,
      body,
    });

  const editDate = async (
    tableTypeId: string,
    specialDateId: string,
    body: {
      readonly date: string;
      readonly name: string | null;
      readonly windows: readonly unknown[];
    },
    cookie = ana
  ) =>
    await app.call(
      `${base}/table-types/${tableTypeId}/special-dates/${specialDateId}`,
      { cookie, body, method: "PUT" }
    );

  const removeDate = async (
    tableTypeId: string,
    specialDateId: string,
    cookie = ana
  ) =>
    await app.call(
      `${base}/table-types/${tableTypeId}/special-dates/${specialDateId}`,
      { cookie, method: "DELETE" }
    );

  const addTableType = async (
    name: string,
    hourlyRate: number | null,
    cookie = ana
  ) =>
    await app.call(`${base}/table-types`, {
      cookie,
      body: { name, hourlyRate },
    });

  /** The payloads of the Events of this type, oldest first. */
  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** The versions kept for a Table type, oldest first. */
  const versions = (tableTypeId: string) =>
    venueObject.sqlite
      .prepare(
        "SELECT version FROM rate_rules WHERE table_type_id = ? ORDER BY version"
      )
      .all(tableTypeId)
      .map((row) => Number(row.version));

  return {
    app,
    venue,
    venueObject,
    ana,
    memberWith,
    list,
    tableType,
    ratesOf,
    saveWeek,
    addDate,
    editDate,
    removeDate,
    addTableType,
    events,
    versions,
  };
};

/** The response's Rate rules, which must have been saved. */
const savedRates = async (response: Response) => {
  expect(response.status).toBe(200);

  return decodeTableTypeRates(await response.json());
};

/** The plain-word messages of a 422 refusal. */
const refusedWith = async (response: Response) => {
  expect(response.status).toBe(422);

  const body = decodeProblems(await response.json());

  expect(body._tag).toBe("RateRulesNotCovered");

  return body.problems.map((problem) => problem.message);
};

const tagOf = async (response: Response) =>
  decodeTag(await response.json())._tag;

/** The Rate rules without their time of saving, to compare. */
const shape = (rates: TableTypeRates) => {
  const {
    savedAt: _savedAt,
    tableTypeId: _id,
    ...rest
  } = encodeTableTypeRates(rates);

  return rest;
};

describe("Setup", () => {
  it("gives the suggested Table type the suggested rate all week", async () => {
    const { ratesOf, events } = await venueOfAna();

    const rates = Option.getOrThrow(await ratesOf("Regular"));

    expect(shape(rates)).toStrictEqual({
      version: 1,
      weekly: wholeWeek(30_000),
      specialDates: [],
    });
    expect(
      events("RateRulesChanged.v1").map((payload) => ({
        version: payload.version,
        weekly: payload.weekly,
        previous: payload.previous,
      }))
    ).toStrictEqual([
      { version: 1, weekly: wholeWeek(30_000), previous: null },
    ]);
  });

  it("gives each Table type the rate the Venue picked", async () => {
    const { list } = await venueOfAna([
      { name: "Regular", tables: ["1"], hourlyRate: 25_000 },
      { name: "VIP", tables: ["2"], hourlyRate: 60_000 },
    ]);

    const { tableTypes, rates } = await list();

    expect(
      tableTypes.map((type) => ({
        name: type.name,
        weekly: rates.find((one) => one.tableTypeId === type.id)?.weekly,
      }))
    ).toStrictEqual([
      { name: "Regular", weekly: wholeWeek(25_000) },
      { name: "VIP", weekly: wholeWeek(60_000) },
    ]);
  });

  it("refuses setup without a rate for a Table type", async () => {
    const mail = Mailer.memory();
    const app = makeApp({ mailer: mail.layer });

    await app.call("/api/auth/magic-link", {
      body: { email: "ana@example.com" },
    });

    const token = /token=(?<token>[\w-]+)/u.exec(mail.sent.at(-1)?.text ?? "")
      ?.groups?.token;

    const cookie = cookieFrom(
      await app.call("/api/auth/magic-link/redeem", { body: { token } })
    );

    const created = await app.call("/api/venues", {
      cookie,
      body: {
        name: "Rack & Roll",
        settings: suggested,
        tableTypes: [{ name: "Regular", tables: ["1"] }],
      },
    });

    expect(created.status).toBe(400);
    expect(app.sqlite.prepare("SELECT id FROM venues").all()).toStrictEqual([]);
  });
});

describe("List Rates", () => {
  it("lets a Member whose Role holds manage-rates see them", async () => {
    const { memberWith, list } = await venueOfAna();
    const admin = await memberWith("budi@example.com", "Admin");

    const { tableTypes, rates } = await list(admin);

    expect(tableTypes.map((type) => type.name)).toStrictEqual(["Regular"]);
    expect(rates).toHaveLength(1);
  });

  it("answers a Venue the User isn't a Member of with 404", async () => {
    const { venue } = await venueOfAna();
    const other = await venueOfAna();

    const response = await other.app.call(`/api/venues/${venue.id}/rates`, {
      cookie: other.ana,
    });

    expect(response.status).toBe(404);
  });
});

describe("Save Rate rules", () => {
  it("saves day and night windows as a new version", async () => {
    const { tableType, saveWeek, ratesOf, events, versions } =
      await venueOfAna();

    const regular = await tableType("Regular");
    const saved = await savedRates(await saveWeek(regular.id, dayAndNight));

    expect(shape(saved)).toStrictEqual({
      version: 2,
      weekly: dayAndNight,
      specialDates: [],
    });
    expect(Option.map(await ratesOf("Regular"), shape)).toStrictEqual(
      Option.some(shape(saved))
    );
    expect(events("RateRulesChanged.v1").at(-1)).toStrictEqual({
      tableTypeId: regular.id,
      version: 2,
      weekly: dayAndNight,
      previous: { weekly: wholeWeek(30_000) },
    });
    // The first version stays, so a Session played under it keeps its price.
    expect(versions(regular.id)).toStrictEqual([1, 2]);
  });

  it("writes nothing when the windows are the same", async () => {
    const { tableType, saveWeek, events, versions } = await venueOfAna();
    const regular = await tableType("Regular");

    const saved = await savedRates(
      await saveWeek(regular.id, wholeWeek(30_000))
    );

    expect(saved.version).toBe(1);
    expect(events("RateRulesChanged.v1")).toHaveLength(1);
    expect(versions(regular.id)).toStrictEqual([1]);
  });

  it("refuses a gap, naming the uncovered times", async () => {
    const { tableType, saveWeek, ratesOf, events } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await saveWeek(regular.id, [
      daily("10:00", "18:00", 30_000),
      daily("18:00", "06:00", 40_000),
    ]);

    const messages = await refusedWith(response);

    expect(messages).toHaveLength(7);
    expect(messages[0]).toBe("No rate on Monday from 06:00 to 10:00.");
    expect(messages[6]).toBe("No rate on Sunday from 06:00 to 10:00.");
    expect(Option.map(await ratesOf("Regular"), shape)).toStrictEqual(
      Option.some({ version: 1, weekly: wholeWeek(30_000), specialDates: [] })
    );
    expect(events("RateRulesChanged.v1")).toHaveLength(1);
  });

  it("refuses an overlap, naming the times with two rates", async () => {
    const { tableType, saveWeek } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await saveWeek(regular.id, [
      daily("00:00", "00:00", 30_000),
      daily("19:00", "23:00", 40_000, ["saturday"]),
    ]);

    await expect(refusedWith(response)).resolves.toStrictEqual([
      "More than one rate on Saturday from 19:00 to 23:00.",
    ]);
  });

  it("refuses a week that only covers some days", async () => {
    const { tableType, saveWeek } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await saveWeek(regular.id, [
      daily("00:00", "00:00", 30_000, weekdays.slice(0, 5)),
    ]);

    await expect(refusedWith(response)).resolves.toStrictEqual([
      "No rate on Saturday all day.",
      "No rate on Sunday all day.",
    ]);
  });

  it.each([
    { why: "no windows", weekly: [] },
    {
      why: "a window with no days",
      weekly: [daily("00:00", "00:00", 30_000, [])],
    },
    {
      why: "a time past 23:59",
      weekly: [{ ...daily("00:00", "00:00", 30_000), end: 1440 }],
    },
    {
      why: "a rate in part rupiah",
      weekly: [daily("00:00", "00:00", 30_000.5)],
    },
  ])("refuses $why with 400", async ({ weekly }) => {
    const { tableType, saveWeek } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await saveWeek(regular.id, weekly);

    expect(response.status).toBe(400);
  });

  it("answers a Table type that doesn't exist with 404", async () => {
    const { saveWeek } = await venueOfAna();

    const response = await saveWeek("no-such-type", wholeWeek(30_000));

    expect(response.status).toBe(404);
    await expect(tagOf(response)).resolves.toBe("TableTypeNotFound");
  });

  it("keeps the Special dates when the week changes", async () => {
    const { tableType, saveWeek, addDate } = await venueOfAna();
    const regular = await tableType("Regular");

    await savedRates(
      await addDate(regular.id, {
        date: "2026-12-25",
        name: "Christmas",
        windows: [onDate("00:00", "00:00", 50_000)],
      })
    );

    const saved = await savedRates(await saveWeek(regular.id, dayAndNight));

    expect(saved.specialDates.map((special) => special.date)).toStrictEqual([
      "2026-12-25",
    ]);
  });
});

describe("Special dates", () => {
  it("adds Special dates and lists them by date", async () => {
    const { tableType, addDate, ratesOf, events } = await venueOfAna();
    const regular = await tableType("Regular");

    await savedRates(
      await addDate(regular.id, {
        date: "2027-01-01",
        name: " New Year ",
        windows: [onDate("00:00", "00:00", 50_000)],
      })
    );

    const saved = await savedRates(
      await addDate(regular.id, {
        date: "2026-12-31",
        name: null,
        windows: [
          onDate("06:00", "18:00", 40_000),
          onDate("18:00", "06:00", 60_000),
        ],
      })
    );

    expect(saved.version).toBe(3);

    const rates = Option.getOrThrow(await ratesOf("Regular"));

    expect(
      rates.specialDates.map((special) => ({
        date: special.date,
        name: Option.getOrNull(special.name),
        windows: special.windows.length,
      }))
    ).toStrictEqual([
      { date: "2026-12-31", name: null, windows: 2 },
      { date: "2027-01-01", name: "New Year", windows: 1 },
    ]);
    expect(
      events("SpecialDateSaved.v1").map((payload) => ({
        date: payload.date,
        name: payload.name,
        version: payload.version,
        previous: payload.previous,
      }))
    ).toStrictEqual([
      { date: "2027-01-01", name: "New Year", version: 2, previous: null },
      { date: "2026-12-31", name: null, version: 3, previous: null },
    ]);
  });

  it("edits a Special date's date, name and windows", async () => {
    const { tableType, addDate, editDate, events } = await venueOfAna();
    const regular = await tableType("Regular");

    const added = await savedRates(
      await addDate(regular.id, {
        date: "2026-12-25",
        name: "Christmas",
        windows: [onDate("00:00", "00:00", 50_000)],
      })
    );

    const id = added.specialDates[0]?.id ?? "";

    const edited = await savedRates(
      await editDate(regular.id, id, {
        date: "2026-12-26",
        name: null,
        windows: [
          onDate("00:00", "12:00", 45_000),
          onDate("12:00", "00:00", 55_000),
        ],
      })
    );

    expect(
      edited.specialDates.map((special) => ({
        id: special.id,
        date: special.date,
        name: Option.getOrNull(special.name),
        windows: special.windows,
      }))
    ).toStrictEqual([
      {
        id,
        date: "2026-12-26",
        name: null,
        windows: [
          onDate("00:00", "12:00", 45_000),
          onDate("12:00", "00:00", 55_000),
        ],
      },
    ]);
    expect(events("SpecialDateSaved.v1").at(-1)?.previous).toStrictEqual({
      date: "2026-12-25",
      name: "Christmas",
      windows: [onDate("00:00", "00:00", 50_000)],
    });
  });

  it("writes nothing for an edit that changes nothing", async () => {
    const { tableType, addDate, editDate, events } = await venueOfAna();
    const regular = await tableType("Regular");

    const body = {
      date: "2026-12-25",
      name: "Christmas",
      windows: [onDate("00:00", "00:00", 50_000)],
    };

    const added = await savedRates(await addDate(regular.id, body));
    const id = added.specialDates[0]?.id ?? "";

    const edited = await savedRates(await editDate(regular.id, id, body));

    expect(edited.version).toBe(added.version);
    expect(events("SpecialDateSaved.v1")).toHaveLength(1);
  });

  it("removes a Special date and keeps the version that had it", async () => {
    const { tableType, addDate, removeDate, events, versions } =
      await venueOfAna();

    const regular = await tableType("Regular");

    const added = await savedRates(
      await addDate(regular.id, {
        date: "2026-12-25",
        name: "Christmas",
        windows: [onDate("00:00", "00:00", 50_000)],
      })
    );

    const id = added.specialDates[0]?.id ?? "";
    const removed = await savedRates(await removeDate(regular.id, id));

    expect(removed.specialDates).toStrictEqual([]);
    expect(events("SpecialDateRemoved.v1")).toStrictEqual([
      {
        tableTypeId: regular.id,
        version: 3,
        specialDateId: id,
        date: "2026-12-25",
        name: "Christmas",
      },
    ]);
    expect(versions(regular.id)).toStrictEqual([1, 2, 3]);
  });

  it("refuses a gap on a Special date, naming it", async () => {
    const { tableType, addDate, events } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await addDate(regular.id, {
      date: "2026-12-25",
      name: "Christmas",
      windows: [onDate("10:00", "22:00", 50_000)],
    });

    await expect(refusedWith(response)).resolves.toStrictEqual([
      "No rate on 25 December 2026 from 00:00 to 10:00.",
      "No rate on 25 December 2026 from 22:00 to midnight.",
    ]);
    expect(events("SpecialDateSaved.v1")).toStrictEqual([]);
  });

  it("refuses an overlap on a Special date, naming it", async () => {
    const { tableType, addDate } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await addDate(regular.id, {
      date: "2026-12-25",
      name: null,
      windows: [
        onDate("00:00", "00:00", 50_000),
        onDate("20:00", "22:00", 70_000),
      ],
    });

    await expect(refusedWith(response)).resolves.toStrictEqual([
      "More than one rate on 25 December 2026 from 20:00 to 22:00.",
    ]);
  });

  it("refuses an edit that leaves a gap, and keeps the Special date", async () => {
    const { tableType, addDate, editDate, ratesOf } = await venueOfAna();
    const regular = await tableType("Regular");

    const added = await savedRates(
      await addDate(regular.id, {
        date: "2026-12-25",
        name: "Christmas",
        windows: [onDate("00:00", "00:00", 50_000)],
      })
    );

    const id = added.specialDates[0]?.id ?? "";

    const response = await editDate(regular.id, id, {
      date: "2026-12-25",
      name: "Christmas",
      windows: [onDate("00:00", "23:00", 50_000)],
    });

    await expect(refusedWith(response)).resolves.toStrictEqual([
      "No rate on 25 December 2026 from 23:00 to midnight.",
    ]);
    expect(
      Option.map(await ratesOf("Regular"), (rates) => rates.version)
    ).toStrictEqual(Option.some(added.version));
  });

  it("refuses a second Special date on the same date", async () => {
    const { tableType, addDate } = await venueOfAna();
    const regular = await tableType("Regular");

    const body = {
      date: "2026-12-25",
      name: null,
      windows: [onDate("00:00", "00:00", 50_000)],
    };

    await savedRates(await addDate(regular.id, body));

    const response = await addDate(regular.id, body);

    expect(response.status).toBe(409);
    await expect(tagOf(response)).resolves.toBe("SpecialDateTaken");
  });

  it("refuses a Special date on a Table type without Rate rules", async () => {
    const { addTableType, addDate } = await venueOfAna();

    const added = await addTableType("Snooker", null);
    const snooker = decodeTableType(await added.json());

    const response = await addDate(snooker.id, {
      date: "2026-12-25",
      name: null,
      windows: [onDate("00:00", "00:00", 50_000)],
    });

    expect(response.status).toBe(409);
    await expect(tagOf(response)).resolves.toBe("RateRulesMissing");
  });

  it("answers an edit of a Special date that doesn't exist with 404", async () => {
    const { tableType, editDate } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await editDate(regular.id, "no-such-date", {
      date: "2026-12-25",
      name: null,
      windows: [onDate("00:00", "00:00", 50_000)],
    });

    expect(response.status).toBe(404);
    await expect(tagOf(response)).resolves.toBe("SpecialDateNotFound");
  });

  it("answers removing a Special date that doesn't exist with 404", async () => {
    const { tableType, removeDate } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await removeDate(regular.id, "no-such-date");

    expect(response.status).toBe(404);
    await expect(tagOf(response)).resolves.toBe("SpecialDateNotFound");
  });

  it("refuses a date that doesn't exist with 400", async () => {
    const { tableType, addDate } = await venueOfAna();
    const regular = await tableType("Regular");

    const response = await addDate(regular.id, {
      date: "2026-02-30",
      name: null,
      windows: [onDate("00:00", "00:00", 50_000)],
    });

    expect(response.status).toBe(400);
  });
});

describe("Add Table type with a rate", () => {
  it("gives the new Table type its rate all week", async () => {
    const { addTableType, ratesOf, events } = await venueOfAna();

    const added = await addTableType("VIP", 60_000);

    expect(added.status).toBe(200);
    expect(Option.map(await ratesOf("VIP"), shape)).toStrictEqual(
      Option.some({ version: 1, weekly: wholeWeek(60_000), specialDates: [] })
    );
    expect(events("RateRulesChanged.v1")).toHaveLength(2);
  });

  it("adds a Table type without Rate rules when no rate is given", async () => {
    const { addTableType, ratesOf } = await venueOfAna();

    const added = await addTableType("Snooker", null);

    expect(added.status).toBe(200);
    await expect(ratesOf("Snooker")).resolves.toStrictEqual(Option.none());
  });

  it("refuses a rate from a Member without manage-rates with 403", async () => {
    const { memberWith, addTableType, events } = await venueOfAna();

    const floor = await memberWith("budi@example.com", "Cashier", [
      "manage-tables",
    ]);

    const response = await addTableType("VIP", 60_000, floor);

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toStrictEqual({
      _tag: "NotAllowed",
      reason: "missing-permission",
      permission: "manage-rates",
    });
    expect(events("TableTypeSaved.v1")).toHaveLength(1);

    // Without a rate, the same Member may add it.
    const withoutRate = await addTableType("VIP", null, floor);

    expect(withoutRate.status).toBe(200);
  });
});

describe("Permissions", () => {
  it.each([
    ["list Rate rules", "GET", "/rates", undefined],
    [
      "save Rate rules",
      "PUT",
      "/table-types/TYPE/rate-rules",
      { weekly: wholeWeek(30_000) },
    ],
    [
      "add a Special date",
      "POST",
      "/table-types/TYPE/special-dates",
      {
        date: "2026-12-25",
        name: null,
        windows: [onDate("00:00", "00:00", 50_000)],
      },
    ],
    [
      "edit a Special date",
      "PUT",
      "/table-types/TYPE/special-dates/DATE",
      {
        date: "2026-12-25",
        name: null,
        windows: [onDate("00:00", "00:00", 50_000)],
      },
    ],
    [
      "remove a Special date",
      "DELETE",
      "/table-types/TYPE/special-dates/DATE",
      undefined,
    ],
  ] as const)(
    "refuses a Member without manage-rates to %s with 403",
    async (_what, method, path, body) => {
      const { app, venue, memberWith, tableType, events } = await venueOfAna();
      const regular = await tableType("Regular");

      // Tables, but not rates.
      const floor = await memberWith("budi@example.com", "Cashier", [
        "manage-tables",
      ]);

      const url = `/api/venues/${venue.id}${path
        .replace("TYPE", regular.id)
        .replace("DATE", "some-date")}`;

      const response = await app.call(
        url,
        body === undefined
          ? { cookie: floor, method }
          : { cookie: floor, method, body }
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toStrictEqual({
        _tag: "NotAllowed",
        reason: "missing-permission",
        permission: "manage-rates",
      });
      expect(events("RateRulesChanged.v1")).toHaveLength(1);
      expect(events("SpecialDateSaved.v1")).toStrictEqual([]);
    }
  );

  it("refuses in the VenueObject too, when D1 still says the Member may", async () => {
    const { memberWith, venueObject, tableType, saveWeek, events } =
      await venueOfAna();

    const regular = await tableType("Regular");
    const admin = await memberWith("budi@example.com", "Admin");

    // The Role lost manage-rates in the VenueObject; D1's copy is behind.
    venueObject.sqlite
      .prepare(
        "UPDATE roles SET permissions = '[\"start-sessions\"]' WHERE name = 'Admin'"
      )
      .run();

    const response = await saveWeek(regular.id, dayAndNight, admin);

    expect(response.status).toBe(403);
    expect(events("RateRulesChanged.v1")).toHaveLength(1);
  });

  it("answers a request without an auth session with 401", async () => {
    const { app, venue } = await venueOfAna();

    const response = await app.call(`/api/venues/${venue.id}/rates`);

    expect(response.status).toBe(401);
  });
});
