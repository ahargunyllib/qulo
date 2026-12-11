import { VenuePackages } from "@qulo/api";
import {
  Membership,
  Package,
  suggestedVenueSettings,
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

const decodePackages = Schema.decodeUnknownSync(VenuePackages);
const decodePackage = Schema.decodeUnknownSync(Package);
const decodeTableType = Schema.decodeUnknownSync(TableType);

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

const tagOf = async (response: Response) =>
  decodeTag(await response.json())._tag;

/** What a Member sends for a Package, besides its Table type. */
interface Draft {
  readonly name: string;
  readonly minutes: number;
  readonly price: number;
  readonly hourlyRate: number;
}

/** A Package request's body, which a test may make invalid on purpose. */
type PackageBody = Readonly<
  Partial<
    Record<
      "name" | "tableTypeId" | "minutes" | "price" | "hourlyRate",
      string | number
    >
  >
>;

const twoHours: Draft = {
  name: "2 hours",
  minutes: 120,
  price: 50_000,
  hourlyRate: 25_000,
};

/**
 * Ana signs in and creates a Venue with the suggested setup: one Table type,
 * Regular, with Tables 1 to 4, and no Packages. She is its Owner. Anyone else
 * can sign in later and be made a Member with one of the Venue's Roles.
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

  /** Signs the email in and makes them a Member with the Role. */
  const memberWith = async (email: string, roleName: string) => {
    const cookie = await signIn(email);
    const me = await app.call("/api/auth/me", { cookie });

    const { user } = Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await me.json()
    );

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: user.id,
      roleName,
    });

    return cookie;
  };

  const list = async (cookie = ana) => {
    const response = await app.call(`${base}/packages`, { cookie });

    expect(response.status).toBe(200);

    return decodePackages(await response.json());
  };

  /** The active Packages as `Table type: name (minutes, price, hourly rate)`. */
  const listed = async () => {
    const { tableTypes, packages } = await list();

    return packages.map((found) => {
      const type = tableTypes.find(
        (candidate) => candidate.id === found.terms.tableTypeId
      );

      return `${type?.name}: ${found.name} (${found.terms.minutes}, ${found.terms.price}, ${found.terms.hourlyRate})`;
    });
  };

  const tableTypeNamed = async (name: string) => {
    const { tableTypes } = await list();
    const found = tableTypes.find((type) => type.name === name);

    if (found === undefined) {
      throw new Error(`No active Table type named ${name}`);
    }

    return found;
  };

  const regular = await tableTypeNamed("Regular");

  const addPackage = async (body: PackageBody, cookie: string = ana) =>
    await app.call(`${base}/packages`, {
      cookie,
      body: { tableTypeId: regular.id, ...body },
    });

  const editPackage = async (
    id: string,
    body: PackageBody,
    cookie: string = ana
  ) =>
    await app.call(`${base}/packages/${id}`, {
      cookie,
      body: { tableTypeId: regular.id, ...body },
      method: "PUT",
    });

  const archivePackage = async (id: string, cookie: string = ana) =>
    await app.call(`${base}/packages/${id}/archive`, {
      cookie,
      method: "POST",
    });

  /** Adds a Package that must be saved, and answers it. */
  const newPackage = async (body: PackageBody = twoHours) => {
    const response = await addPackage(body);

    expect(response.status).toBe(200);

    return decodePackage(await response.json());
  };

  /** Adds a Table type with no Tables, through the Tables page. */
  const newTableType = async (name: string) => {
    const response = await app.call(`${base}/table-types`, {
      cookie: ana,
      body: { name, hourlyRate: null },
    });

    expect(response.status).toBe(200);

    return decodeTableType(await response.json());
  };

  const archiveTableType = async (id: string) => {
    const response = await app.call(`${base}/table-types/${id}/archive`, {
      cookie: ana,
      method: "POST",
    });

    expect(response.status).toBe(204);
  };

  /** The payloads of the Events of this type, oldest first. */
  const events = (type: string) =>
    venueObject.sqlite
      .prepare("SELECT payload FROM events WHERE type = ? ORDER BY id")
      .all(type)
      .map((row) => decodePayload(String(row.payload)));

  /** A Package's row, by id: its name and whether it is archived. */
  const stored = (id: string) => ({
    ...venueObject.sqlite
      .prepare(
        "SELECT name, archived_at IS NOT NULL AS archived FROM packages WHERE id = ?"
      )
      .get(id),
  });

  return {
    app,
    venue,
    venueObject,
    ana,
    base,
    regular,
    memberWith,
    list,
    listed,
    addPackage,
    editPackage,
    archivePackage,
    newPackage,
    newTableType,
    archiveTableType,
    events,
    stored,
  };
};

describe("List Packages", () => {
  it("starts with no Packages, the active Table types and the overtime setting", async () => {
    const { list, regular } = await venueOfAna();

    await expect(list()).resolves.toStrictEqual({
      tableTypes: [regular],
      packages: [],
      packageOvertime: "rate-rules",
    });
  });

  it("says when the Venue prices time after a Package at its own hourly rate", async () => {
    const { list, venueObject } = await venueOfAna();

    venueObject.sqlite
      .prepare(
        "UPDATE settings SET value = '\"package-rate\"' WHERE key = 'packageOvertime'"
      )
      .run();

    await expect(list()).resolves.toMatchObject({
      packageOvertime: "package-rate",
    });
  });

  it("lists shortest first, then cheapest, then by name", async () => {
    const { newPackage, listed } = await venueOfAna();

    await newPackage({ ...twoHours, name: "Night", minutes: 180 });
    await newPackage(twoHours);
    await newPackage({ ...twoHours, name: "Happy hour", price: 40_000 });
    await newPackage({ ...twoHours, name: "1 hour", minutes: 60 });

    await expect(listed()).resolves.toStrictEqual([
      "Regular: 1 hour (60, 50000, 25000)",
      "Regular: Happy hour (120, 40000, 25000)",
      "Regular: 2 hours (120, 50000, 25000)",
      "Regular: Night (180, 50000, 25000)",
    ]);
  });

  it("lets a Member whose Role holds manage-rates see them", async () => {
    const { memberWith, list, newPackage } = await venueOfAna();
    const admin = await memberWith("budi@example.com", "Admin");

    await newPackage();

    await expect(list(admin)).resolves.toMatchObject({
      packages: [{ name: "2 hours" }],
    });
  });

  it("answers a request without an auth session with 401", async () => {
    const { app, base } = await venueOfAna();

    const response = await app.call(`${base}/packages`);

    expect(response.status).toBe(401);
  });

  it("answers a Venue the User isn't a Member of with 404", async () => {
    const { base } = await venueOfAna();
    const other = await venueOfAna();

    const response = await other.app.call(`${base}/packages`, {
      cookie: other.ana,
    });

    expect(response.status).toBe(404);
  });
});

describe("Add Package", () => {
  it("adds a Package with a trimmed name and its terms", async () => {
    const { addPackage, regular, listed, events } = await venueOfAna();

    const added = await addPackage({ ...twoHours, name: "  2 hours " });

    expect(added.status).toBe(200);

    const saved = decodePackage(await added.json());

    expect({ name: saved.name, terms: saved.terms }).toStrictEqual({
      name: "2 hours",
      terms: {
        tableTypeId: regular.id,
        minutes: 120,
        price: 50_000,
        hourlyRate: 25_000,
      },
    });
    await expect(listed()).resolves.toStrictEqual([
      "Regular: 2 hours (120, 50000, 25000)",
    ]);
    expect(events("PackageSaved.v1")).toStrictEqual([
      {
        packageId: saved.id,
        name: "2 hours",
        terms: {
          tableTypeId: regular.id,
          minutes: 120,
          price: 50_000,
          hourlyRate: 25_000,
        },
        previous: null,
      },
    ]);
  });

  it("takes a free Package and no rate after it", async () => {
    const { addPackage } = await venueOfAna();

    const added = await addPackage({ ...twoHours, price: 0, hourlyRate: 0 });

    expect(added.status).toBe(200);
  });

  it("leaves no D1 rows behind: only the VenueObject reads Packages", async () => {
    const { newPackage, archivePackage, venueObject } = await venueOfAna();
    const saved = await newPackage();

    await archivePackage(saved.id);

    const behind = venueObject.sqlite
      .prepare("SELECT COUNT(*) AS count FROM d1_behind")
      .get();

    expect(Number(behind?.count)).toBe(0);
  });

  it("refuses a name another active Package of the Table type has, without case", async () => {
    const { newPackage, addPackage, events } = await venueOfAna();

    await newPackage();

    const added = await addPackage({ ...twoHours, name: " 2 HOURS" });

    expect(added.status).toBe(409);
    await expect(tagOf(added)).resolves.toBe("PackageNameTaken");
    expect(events("PackageSaved.v1")).toHaveLength(1);
  });

  it("lets another Table type use the same name", async () => {
    const { newPackage, newTableType, listed } = await venueOfAna();
    const vip = await newTableType("VIP");

    await newPackage();
    await newPackage({ ...twoHours, tableTypeId: vip.id, price: 90_000 });

    await expect(listed()).resolves.toStrictEqual([
      "Regular: 2 hours (120, 50000, 25000)",
      "VIP: 2 hours (120, 90000, 25000)",
    ]);
  });

  it("refuses an archived Table type", async () => {
    const { addPackage, newTableType, archiveTableType, events } =
      await venueOfAna();

    const snooker = await newTableType("Snooker");

    await archiveTableType(snooker.id);

    const added = await addPackage({ ...twoHours, tableTypeId: snooker.id });

    expect(added.status).toBe(404);
    await expect(tagOf(added)).resolves.toBe("TableTypeNotFound");
    expect(events("PackageSaved.v1")).toStrictEqual([]);
  });

  it("refuses a Table type it doesn't know", async () => {
    const { addPackage } = await venueOfAna();

    const added = await addPackage({ ...twoHours, tableTypeId: "type-none" });

    expect(added.status).toBe(404);
    await expect(tagOf(added)).resolves.toBe("TableTypeNotFound");
  });

  it.each([
    { field: "minutes", value: 0 },
    { field: "minutes", value: -60 },
    { field: "minutes", value: 90.5 },
    { field: "minutes", value: 1441 },
    { field: "price", value: -1 },
    { field: "price", value: 100_000_001 },
    { field: "hourlyRate", value: -1 },
    { field: "hourlyRate", value: "25000" },
    { field: "name", value: "   " },
    { field: "name", value: "x".repeat(41) },
  ])(
    "refuses $field $value with 400, naming the field",
    async ({ field, value }) => {
      const { addPackage, events } = await venueOfAna();

      const added = await addPackage({ ...twoHours, [field]: value });

      expect(added.status).toBe(400);

      const body = decodeIssues(await added.json());

      expect({
        tag: body._tag,
        fields: [...new Set(body.issues.map((issue) => issue.path[0]))],
      }).toStrictEqual({ tag: "InvalidRequest", fields: [field] });
      expect(events("PackageSaved.v1")).toStrictEqual([]);
    }
  );

  it("names every invalid field at once", async () => {
    const { addPackage } = await venueOfAna();

    const added = await addPackage({ name: "", minutes: 0, price: -5 });

    const body = decodeIssues(await added.json());

    expect(
      [...new Set(body.issues.map((issue) => issue.path[0]))].toSorted()
    ).toStrictEqual(["hourlyRate", "minutes", "name", "price"]);
  });
});

describe("Edit Package", () => {
  it("changes the name and terms, and records what they were", async () => {
    const { newPackage, editPackage, listed, events } = await venueOfAna();
    const saved = await newPackage();

    const edited = await editPackage(saved.id, {
      name: "2 hours weekend",
      minutes: 120,
      price: 60_000,
      hourlyRate: 30_000,
    });

    expect(edited.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual([
      "Regular: 2 hours weekend (120, 60000, 30000)",
    ]);
    expect(events("PackageSaved.v1").at(-1)).toMatchObject({
      packageId: saved.id,
      name: "2 hours weekend",
      terms: { price: 60_000, hourlyRate: 30_000 },
      previous: {
        name: "2 hours",
        terms: { minutes: 120, price: 50_000, hourlyRate: 25_000 },
      },
    });
  });

  it("moves a Package to another Table type", async () => {
    const { newPackage, editPackage, newTableType, listed } =
      await venueOfAna();

    const vip = await newTableType("VIP");
    const saved = await newPackage();

    const edited = await editPackage(saved.id, {
      ...twoHours,
      tableTypeId: vip.id,
    });

    expect(edited.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual([
      "VIP: 2 hours (120, 50000, 25000)",
    ]);
  });

  it("writes nothing when nothing changes", async () => {
    const { newPackage, editPackage, events } = await venueOfAna();
    const saved = await newPackage();

    const edited = await editPackage(saved.id, {
      ...twoHours,
      name: " 2 hours ",
    });

    expect(edited.status).toBe(200);
    expect(events("PackageSaved.v1")).toHaveLength(1);
  });

  it("lets a Package change the case of its own name", async () => {
    const { newPackage, editPackage, listed } = await venueOfAna();
    const saved = await newPackage();

    const edited = await editPackage(saved.id, {
      ...twoHours,
      name: "2 HOURS",
    });

    expect(edited.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual([
      "Regular: 2 HOURS (120, 50000, 25000)",
    ]);
  });

  it("refuses another Package's name in the Table type", async () => {
    const { newPackage, editPackage } = await venueOfAna();

    await newPackage();

    const night = await newPackage({ ...twoHours, name: "Night" });

    const edited = await editPackage(night.id, {
      ...twoHours,
      name: "2 Hours",
    });

    expect(edited.status).toBe(409);
    await expect(tagOf(edited)).resolves.toBe("PackageNameTaken");
  });

  it("refuses a move to an archived Table type", async () => {
    const { newPackage, editPackage, newTableType, archiveTableType } =
      await venueOfAna();

    const saved = await newPackage();
    const snooker = await newTableType("Snooker");

    await archiveTableType(snooker.id);

    const edited = await editPackage(saved.id, {
      ...twoHours,
      tableTypeId: snooker.id,
    });

    expect(edited.status).toBe(404);
    await expect(tagOf(edited)).resolves.toBe("TableTypeNotFound");
  });

  it("answers a Package it doesn't know with 404", async () => {
    const { editPackage, archivePackage } = await venueOfAna();

    const edited = await editPackage("package-none", twoHours);
    const archived = await archivePackage("package-none");

    expect([edited.status, archived.status]).toStrictEqual([404, 404]);
    await expect(tagOf(edited)).resolves.toBe("PackageNotFound");
    await expect(tagOf(archived)).resolves.toBe("PackageNotFound");
  });

  it("refuses invalid terms with 400", async () => {
    const { newPackage, editPackage, events } = await venueOfAna();
    const saved = await newPackage();

    const edited = await editPackage(saved.id, { ...twoHours, minutes: 0 });

    expect(edited.status).toBe(400);
    await expect(tagOf(edited)).resolves.toBe("InvalidRequest");
    expect(events("PackageSaved.v1")).toHaveLength(1);
  });
});

describe("Archive Package", () => {
  it("hides the Package, keeps its row and records it", async () => {
    const { newPackage, archivePackage, list, stored, events, regular } =
      await venueOfAna();

    const saved = await newPackage();

    const archived = await archivePackage(saved.id);

    expect(archived.status).toBe(204);
    await expect(list()).resolves.toMatchObject({ packages: [] });
    expect(stored(saved.id)).toStrictEqual({ name: "2 hours", archived: 1 });
    expect(events("PackageArchived.v1")).toStrictEqual([
      { packageId: saved.id, name: "2 hours", tableTypeId: regular.id },
    ]);
  });

  it("can't edit or archive an archived Package", async () => {
    const { newPackage, archivePackage, editPackage, events } =
      await venueOfAna();

    const saved = await newPackage();

    await archivePackage(saved.id);

    const edited = await editPackage(saved.id, twoHours);
    const again = await archivePackage(saved.id);

    expect([edited.status, again.status]).toStrictEqual([404, 404]);
    expect(events("PackageArchived.v1")).toHaveLength(1);
    expect(events("PackageSaved.v1")).toHaveLength(1);
  });

  it("frees an archived Package's name", async () => {
    const { newPackage, archivePackage, addPackage, listed } =
      await venueOfAna();

    const saved = await newPackage();

    await archivePackage(saved.id);

    const added = await addPackage({ ...twoHours, price: 55_000 });

    expect(added.status).toBe(200);
    await expect(listed()).resolves.toStrictEqual([
      "Regular: 2 hours (120, 55000, 25000)",
    ]);
  });

  it("hides the Packages of an archived Table type with it", async () => {
    const { app, base, ana, newPackage, newTableType, list } =
      await venueOfAna();

    const vip = await newTableType("VIP");

    await newPackage({ ...twoHours, tableTypeId: vip.id });

    const archived = await app.call(`${base}/table-types/${vip.id}/archive`, {
      cookie: ana,
      method: "POST",
    });

    expect(archived.status).toBe(204);
    await expect(list()).resolves.toMatchObject({ packages: [] });
  });
});

describe("Permissions", () => {
  it.each([
    ["list Packages", "GET", "/packages", undefined],
    ["add a Package", "POST", "/packages", twoHours],
    ["edit a Package", "PUT", "/packages/PACKAGE", twoHours],
    ["archive a Package", "POST", "/packages/PACKAGE/archive", undefined],
  ] as const)(
    "refuses a Member without manage-rates to %s with 403",
    async (_what, method, path, body) => {
      const { app, base, memberWith, newPackage, regular, events } =
        await venueOfAna();

      const cashier = await memberWith("budi@example.com", "Cashier");
      const saved = await newPackage();

      const response = await app.call(
        `${base}${path.replace("PACKAGE", saved.id)}`,
        body === undefined
          ? { cookie: cashier, method }
          : {
              cookie: cashier,
              method,
              body: { ...body, tableTypeId: regular.id },
            }
      );

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toStrictEqual({
        _tag: "NotAllowed",
        reason: "missing-permission",
        permission: "manage-rates",
      });
      expect(events("PackageSaved.v1")).toHaveLength(1);
      expect(events("PackageArchived.v1")).toStrictEqual([]);
    }
  );

  it("lets a Role with manage-rates but not manage-tables see Table types and add Packages", async () => {
    const { app, memberWith, venueObject, addPackage, list, regular } =
      await venueOfAna();

    const lead = await memberWith("budi@example.com", "Admin");

    for (const database of [venueObject.sqlite, app.sqlite]) {
      database
        .prepare(
          "UPDATE roles SET permissions = '[\"manage-rates\"]' WHERE name = 'Admin'"
        )
        .run();
    }

    const added = await addPackage(twoHours, lead);

    expect(added.status).toBe(200);
    await expect(list(lead)).resolves.toMatchObject({
      tableTypes: [regular],
      packages: [{ name: "2 hours" }],
    });
  });

  it("refuses in the VenueObject too, when D1 still says the Member may", async () => {
    const { memberWith, venueObject, addPackage, events } = await venueOfAna();
    const admin = await memberWith("budi@example.com", "Admin");

    // The Role lost manage-rates in the VenueObject; D1's copy is behind.
    venueObject.sqlite
      .prepare(
        "UPDATE roles SET permissions = '[\"start-sessions\"]' WHERE name = 'Admin'"
      )
      .run();

    const added = await addPackage(twoHours, admin);

    expect(added.status).toBe(403);
    expect(events("PackageSaved.v1")).toStrictEqual([]);
  });
});
