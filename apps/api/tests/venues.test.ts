import { Membership } from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import type { App } from "./support/app.ts";
import { cookieFrom, makeApp } from "./support/app.ts";

/** Setup answers as a browser sends them, valid or not. */
interface SetupBody {
  readonly name: string;
  readonly settings?: {
    readonly timeZone: string;
    readonly businessDayCutoff: number;
  };
}

const setup: SetupBody = {
  name: "  Rack & Roll ",
  settings: { timeZone: "Asia/Jakarta", businessDayCutoff: 360 },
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
    });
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
    {
      name: "   ",
      settings: { timeZone: "Asia/Jakarta", businessDayCutoff: 360 },
    },
    {
      name: "Rack & Roll",
      settings: { timeZone: "Mars/Olympus", businessDayCutoff: 360 },
    },
    {
      name: "Rack & Roll",
      settings: { timeZone: "Asia/Jakarta", businessDayCutoff: 1440 },
    },
    { name: "Rack & Roll" },
  ])("refuses setup answers like %j", async (body) => {
    const { app, signIn } = makeSignedInApp();
    const cookie = await signIn("ana@example.com");

    const created = await createVenue(app, cookie, body);

    expect(created.status).toBe(400);
  });

  it.each([
    ["create", "/api/venues", setup],
    ["list", "/api/venues", undefined],
    ["get", "/api/venues/venue-1", undefined],
  ] as const)("needs a signed-in User to %s", async (_, path, body) => {
    const { app } = makeSignedInApp();

    const response = await app.call(path, body === undefined ? {} : { body });

    expect(response.status).toBe(401);
  });
});
