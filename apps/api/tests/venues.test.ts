import {
  Membership,
  permissions,
  starterRoles,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import type { App } from "./support/app.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";

/** A setting as a browser sends it, valid or not. */
type Sent = string | number | boolean | null | readonly Sent[];

/** Venue settings as a browser sends them, valid or not. */
type SettingsBody = Readonly<Record<string, Sent>>;

/** Every Venue setting as a browser sends it: the suggested answers. */
const suggested: SettingsBody = Schema.encodeSync(VenueSettings)(
  suggestedVenueSettings
);

/** Setup answers as a browser sends them, valid or not. */
interface SetupBody {
  readonly name: string;
  readonly settings?: SettingsBody;
  readonly tableTypes?: readonly unknown[];
}

const setup: SetupBody = {
  name: "  Rack & Roll ",
  settings: suggested,
  tableTypes: [],
};

/** An app with a way to sign people in through a Magic link. */
const makeSignedInApp = () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  const signIn = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = Option.fromNullishOr(
      /token=(?<token>[\w-]+)/u.exec(mail.sent.at(-1)?.text ?? "")?.groups
        ?.token
    ).pipe(Option.getOrThrow);

    const redeemed = await app.call("/api/auth/magic-link/redeem", {
      body: { token },
    });

    return cookieFrom(redeemed);
  };

  return { app, signIn };
};

const createVenue = async (app: App, cookie: string, body: SetupBody = setup) =>
  await app.call("/api/venues", { cookie, body });

const membershipOf = async (response: Response) =>
  Schema.decodeUnknownSync(Membership)(await response.json());

const listedFor = async (app: App, cookie: string) => {
  const response = await app.call("/api/venues", { cookie });

  return Schema.decodeUnknownSync(Schema.Array(Membership))(
    await response.json()
  );
};

describe("Venues", () => {
  it("creates a Venue with the signed-in User as its Owner", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");

    const created = await createVenue(app, cookie);

    expect(created.status).toBe(200);
    await expect(created.json()).resolves.toMatchObject({
      venue: { name: "Rack & Roll" },
      role: { id: "owner", name: "Owner" },
      permissions,
    });
  });

  it("saves every setup answer", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");
    const answers = { ...suggested, tax: 1100, paymentMethods: ["Cash"] };

    const { venue } = await membershipOf(
      await createVenue(app, cookie, {
        name: "Rack & Roll",
        settings: answers,
        tableTypes: [],
      })
    );

    const got = await app.call(`/api/venues/${venue.id}/settings`, { cookie });

    await expect(got.json()).resolves.toStrictEqual(answers);
  });

  it("refuses a second Venue for the same User", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");
    await createVenue(app, cookie);

    const second = await createVenue(app, cookie, { ...setup, name: "Two" });

    expect(second.status).toBe(409);
    await expect(listedFor(app, cookie)).resolves.toHaveLength(1);
  });

  it("sends the write to the Venue's own VenueObject", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");

    const { venue } = await membershipOf(await createVenue(app, cookie));
    const venueObject = app.venueObject(venue.id);

    expect(
      venueObject.sqlite.prepare("SELECT name FROM venue").all()
    ).toHaveLength(1);
    expect(
      venueObject.sqlite.prepare("SELECT type FROM events").all()
    ).toHaveLength(1);
  });

  it("lists no Venues for a new User", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");

    const listed = await app.call("/api/venues", { cookie });

    expect(listed.status).toBe(200);
    await expect(listed.json()).resolves.toStrictEqual([]);
  });

  it("lists and gets the Venues the User is a Member of", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");
    const { venue } = await membershipOf(await createVenue(app, cookie));

    const listed = await app.call("/api/venues", { cookie });
    const got = await app.call(`/api/venues/${venue.id}`, { cookie });

    await expect(listed.json()).resolves.toMatchObject([
      { venue: { id: venue.id, name: "Rack & Roll" }, role: { name: "Owner" } },
    ]);
    expect(got.status).toBe(200);
    await expect(got.json()).resolves.toMatchObject({
      venue: { id: venue.id, name: "Rack & Roll" },
      role: { id: "owner", name: "Owner" },
    });
  });

  it("hides a Venue from a User who isn't its Member", async () => {
    const { app, signIn } = makeSignedInApp();
    const ana = await signIn("ana@example.com");
    const budi = await signIn("budi@example.com");
    const { venue } = await membershipOf(await createVenue(app, ana));

    const got = await app.call(`/api/venues/${venue.id}`, { cookie: budi });
    const listed = await app.call("/api/venues", { cookie: budi });

    expect(got.status).toBe(404);
    await expect(got.json()).resolves.toMatchObject({ _tag: "VenueNotFound" });
    await expect(listed.json()).resolves.toStrictEqual([]);
  });

  it("answers a Venue that doesn't exist the same way", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");

    const got = await app.call("/api/venues/no-such-venue", { cookie });

    expect(got.status).toBe(404);
  });

  it("still creates the Venue when D1 is down, and lists it once the alarm runs", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");

    app.d1Outage.batches = true;
    const created = await createVenue(app, cookie);
    app.d1Outage.batches = false;

    expect(created.status).toBe(200);
    const { venue } = await membershipOf(created);
    await expect(listedFor(app, cookie)).resolves.toStrictEqual([]);

    await app.venueObject(venue.id).alarm();

    const listed = await listedFor(app, cookie);
    expect(listed.map((membership) => membership.venue.id)).toStrictEqual([
      venue.id,
    ]);
  });

  it.each<SetupBody>([
    { name: "   ", settings: suggested, tableTypes: [] },
    {
      name: "Rack & Roll",
      settings: { ...suggested, timeZone: "Mars/Olympus" },
    },
    {
      name: "Rack & Roll",
      settings: { ...suggested, businessDayCutoff: 1440 },
    },
    { name: "Rack & Roll", settings: { ...suggested, roundingStep: 0 } },
    { name: "Rack & Roll", settings: { ...suggested, paymentMethods: [] } },
    {
      name: "Rack & Roll",
      settings: { timeZone: "Asia/Jakarta", businessDayCutoff: 360 },
    },
    { name: "Rack & Roll" },
  ])("refuses setup answers like %j", async (body) => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");

    const created = await createVenue(app, cookie, body);

    expect(created.status).toBe(400);
  });

  it("answers invalid setup answers with each problem", async () => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");

    const created = await createVenue(app, cookie, {
      name: "",
      settings: { ...suggested, tax: -1 },
      tableTypes: [],
    });

    expect(created.status).toBe(400);
    const body = Schema.decodeUnknownSync(Problems)(await created.json());
    expect(body.issues.map((issue) => issue.path)).toStrictEqual([
      ["name"],
      ["settings", "tax"],
    ]);
  });

  it.each([
    ["create", "/api/venues", "POST", setup],
    ["list", "/api/venues", "GET", undefined],
    ["get", "/api/venues/venue-1", "GET", undefined],
    ["get the settings of", "/api/venues/venue-1/settings", "GET", undefined],
    [
      "change the settings of",
      "/api/venues/venue-1/settings",
      "PUT",
      suggested,
    ],
    [
      "send invalid settings to",
      "/api/venues/venue-1/settings",
      "PUT",
      { tax: -1 },
    ],
  ] as const)(
    "needs a signed-in User to %s a Venue",
    async (_, path, method, body) => {
      const { app } = makeSignedInApp();

      const response = await app.call(path, { method, body });

      expect(response.status).toBe(401);
    }
  );
});

/** The body of a 400: each value the request can't take. */
const Problems = Schema.Struct({
  _tag: Schema.Literal("InvalidRequest"),
  issues: Schema.Array(
    Schema.Struct({ path: Schema.Array(Schema.String), message: Schema.String })
  ),
});

const userOf = async (app: App, cookie: string) => {
  const response = await app.call("/api/auth/me", { cookie });

  return Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
    await response.json()
  ).user;
};

/**
 * Ana owns a Venue. Budi is a Member with the named Role, if any, and Citra is
 * signed in but no Member.
 */
const venueWithStaff = async (roleName?: string) => {
  const { app, signIn } = makeSignedInApp();
  const ana = await signIn("ana@example.com");
  const budi = await signIn("budi@example.com");
  const citra = await signIn("citra@example.com");
  const { venue } = await membershipOf(await createVenue(app, ana));

  if (roleName !== undefined) {
    const member = await userOf(app, budi);

    seedMember({
      venueObject: app.venueObject(venue.id).sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: member.id,
      roleName,
    });
  }

  const settingsOf = async (cookie: string) =>
    await app.call(`/api/venues/${venue.id}/settings`, { cookie });

  /** The settings the API answers with, checked and encoded again as JSON. */
  const savedSettings = async (cookie: string) => {
    const response = await settingsOf(cookie);

    return Schema.encodeSync(VenueSettings)(
      Schema.decodeUnknownSync(VenueSettings)(await response.json())
    );
  };

  const changeSettings = async (cookie: string, body: SettingsBody) =>
    await app.call(`/api/venues/${venue.id}/settings`, {
      cookie,
      method: "PUT",
      body,
    });

  return {
    app,
    venue,
    ana,
    budi,
    citra,
    settingsOf,
    savedSettings,
    changeSettings,
  };
};

const notAllowed = {
  _tag: "NotAllowed",
  reason: "missing-permission",
  permission: "manage-settings",
};

describe("Venue settings", () => {
  it("shows the Owner every setting", async () => {
    const { ana, settingsOf } = await venueWithStaff();

    const got = await settingsOf(ana);

    expect(got.status).toBe(200);
    await expect(got.json()).resolves.toStrictEqual(suggested);
  });

  it("saves the Owner's change and shows it from then on", async () => {
    const { ana, savedSettings, changeSettings } = await venueWithStaff();

    const changed = {
      ...suggested,
      roundingStep: 30,
      serviceCharge: 500,
      paymentMethods: ["Cash", "QRIS", "E-wallet", "Debit card"],
      receiptAddress: "Jl. Sudirman 1, Jakarta",
    };

    const saved = await changeSettings(ana, changed);

    expect(saved.status).toBe(200);
    await expect(saved.json()).resolves.toStrictEqual(changed);
    await expect(savedSettings(ana)).resolves.toStrictEqual(changed);
  });

  it("lets an Admin see and change them", async () => {
    const { budi, settingsOf, changeSettings } = await venueWithStaff("Admin");

    const got = await settingsOf(budi);
    const changed = await changeSettings(budi, { ...suggested, tax: 1100 });

    expect(got.status).toBe(200);
    expect(changed.status).toBe(200);
  });

  it("refuses a Cashier with 403 and the reason from can()", async () => {
    const { ana, budi, settingsOf, savedSettings, changeSettings } =
      await venueWithStaff("Cashier");

    const got = await settingsOf(budi);
    const changed = await changeSettings(budi, { ...suggested, tax: 1100 });

    expect(got.status).toBe(403);
    await expect(got.json()).resolves.toStrictEqual(notAllowed);
    expect(changed.status).toBe(403);
    await expect(changed.json()).resolves.toStrictEqual(notAllowed);
    await expect(savedSettings(ana)).resolves.toStrictEqual(suggested);
  });

  it("answers a User who isn't a Member with 404, like a missing Venue", async () => {
    const { citra, settingsOf, changeSettings } = await venueWithStaff();

    const got = await settingsOf(citra);
    const changed = await changeSettings(citra, suggested);

    expect(got.status).toBe(404);
    await expect(got.json()).resolves.toMatchObject({ _tag: "VenueNotFound" });
    expect(changed.status).toBe(404);
  });

  it("refuses invalid values with 400 and a message for each", async () => {
    const { ana, savedSettings, changeSettings } = await venueWithStaff();

    const changed = await changeSettings(ana, {
      ...suggested,
      roundingStep: 0,
      tax: 10.5,
      totalRounding: 200,
      paymentMethods: ["Cash", "cash"],
      receiptTaxId: "",
    });

    expect(changed.status).toBe(400);
    const body = Schema.decodeUnknownSync(Problems)(await changed.json());
    expect(body.issues.map((issue) => issue.path.join("."))).toStrictEqual([
      "roundingStep",
      "tax",
      "totalRounding",
      "paymentMethods",
      "receiptTaxId",
    ]);
    expect(body.issues.every((issue) => issue.message.length > 0)).toBeTruthy();
    await expect(savedSettings(ana)).resolves.toStrictEqual(suggested);
  });

  it("refuses grace minutes as long as the Rounding step, pointing at grace", async () => {
    const { ana, changeSettings } = await venueWithStaff();

    const changed = await changeSettings(ana, {
      ...suggested,
      roundingStep: 10,
      graceMinutes: 10,
    });

    expect(changed.status).toBe(400);
    await expect(changed.json()).resolves.toStrictEqual({
      _tag: "InvalidRequest",
      issues: [
        {
          path: ["graceMinutes"],
          message: "Grace minutes must be fewer than the Rounding step",
        },
      ],
    });
  });

  it("refuses settings with one missing", async () => {
    const { ana, changeSettings } = await venueWithStaff();
    const { tax: _, ...withoutTax } = suggested;

    const changed = await changeSettings(ana, withoutTax);

    expect(changed.status).toBe(400);
  });
});

describe("a Membership's Permissions", () => {
  it("are every Permission for the Owner", async () => {
    const { app, ana } = await venueWithStaff();

    const [membership] = await listedFor(app, ana);

    expect(membership?.permissions).toStrictEqual(permissions);
  });

  it("are the Role's Permissions for any other Member", async () => {
    const { app, budi, venue } = await venueWithStaff("Cashier");

    const got = await membershipOf(
      await app.call(`/api/venues/${venue.id}`, { cookie: budi })
    );

    expect(got.role.name).toBe("Cashier");
    expect(got.permissions).toStrictEqual(
      starterRoles.find((role) => role.name === "Cashier")?.permissions
    );
    expect(got.permissions).not.toContain("manage-settings");
  });
});
