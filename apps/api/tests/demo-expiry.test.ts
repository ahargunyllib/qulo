import { VenueId } from "@qulo/domain";
import { DateTime, Effect, Layer, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";

import {
  DemoVenues,
  demoVenuesPerRun,
  expireDemoVenues,
} from "../src/demo/expiry.ts";
import type { App } from "./support/app.ts";
import { cookieFrom, makeApp } from "./support/app.ts";

const decodeCreated = Schema.decodeUnknownSync(
  Schema.Struct({ venueId: VenueId })
);

const decodeCount = Schema.decodeUnknownSync(
  Schema.Struct({ count: Schema.Number })
);

const decodeActor = Schema.decodeUnknownSync(
  Schema.Struct({ actorId: Schema.String, ownerId: Schema.String })
);

/** Starts a demo from its own address and answers the Venue's id and cookie. */
const startDemo = async (app: App, ip = "203.0.113.1") => {
  const response = await app.call("/api/demo", { body: {}, ip });

  expect(response.status).toBe(200);

  const { venueId } = decodeCreated(await response.json());

  return { venueId, cookie: cookieFrom(response) };
};

/** Some hours from now: 25 is past the expiry of every demo in a test. */
const hoursOn = (hours: number) =>
  DateTime.add(DateTime.nowUnsafe(), { hours });

/**
 * One cron run of the demo expiry at `at`, with the clock of each listed
 * VenueObject moved there first. Answers the Venues it asked to expire.
 */
const runCron = async (
  app: App,
  at: DateTime.Utc,
  venueIds: readonly VenueId[]
) => {
  for (const venueId of venueIds) {
    app.venueObject(venueId).clock.set(at);
  }

  const asked: VenueId[] = [];

  await Effect.runPromise(
    TestClock.setTime(DateTime.toEpochMillis(at)).pipe(
      Effect.andThen(expireDemoVenues()),
      Effect.provideService(DemoVenues, {
        expire: (command) => {
          asked.push(command.venueId);

          return Effect.promise(
            async () =>
              await app.venueObject(command.venueId).expireDemoVenue(command)
          );
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          app.database.layer,
          SecureRandom.layerWebCrypto,
          TestClock.layer()
        )
      )
    )
  );

  return asked;
};

const countOf = (app: App, query: string, ...values: string[]) =>
  decodeCount(app.sqlite.prepare(query).get(...values)).count;

/** What D1 says about a Venue and the visitors. */
const stateOf = (app: App, venueId: VenueId) => ({
  deleted: countOf(
    app,
    "SELECT COUNT(*) AS count FROM venues WHERE id = ? AND deleted_at IS NOT NULL",
    venueId
  ),
  visitors: countOf(
    app,
    "SELECT COUNT(*) AS count FROM users WHERE expires_at IS NOT NULL"
  ),
  authSessions: countOf(app, "SELECT COUNT(*) AS count FROM auth_sessions"),
  memberships: countOf(
    app,
    "SELECT COUNT(*) AS count FROM memberships WHERE venue_id = ?",
    venueId
  ),
});

/** The `VenueDeleted.v1` Events the VenueObject wrote, with their actor. */
const deletions = (app: App, venueId: VenueId) =>
  app
    .venueObject(venueId)
    .sqlite.prepare(
      `SELECT e.actor_id AS actorId, v.owner_id AS ownerId
       FROM events e, venue v WHERE e.type = 'VenueDeleted.v1'`
    )
    .all()
    .map((row) => decodeActor(row));

describe("Demo venue expiry", () => {
  it("deletes an expired Demo venue and signs its visitor out", async () => {
    const app = makeApp();
    const { venueId, cookie } = await startDemo(app);

    await runCron(app, hoursOn(25), [venueId]);

    const me = await app.call("/api/auth/me", { cookie });

    expect({ ...stateOf(app, venueId), me: me.status }).toStrictEqual({
      deleted: 1,
      visitors: 0,
      authSessions: 0,
      memberships: 0,
      me: 401,
    });
  });

  it("writes VenueDeleted in the Owner's name", async () => {
    const app = makeApp();
    const { venueId } = await startDemo(app);

    await runCron(app, hoursOn(25), [venueId]);

    const [deletion, ...more] = deletions(app, venueId);

    expect({
      more,
      byOwner: deletion?.actorId === deletion?.ownerId,
    }).toStrictEqual({ more: [], byOwner: true });
  });

  it("leaves a Demo venue with time left", async () => {
    const app = makeApp();
    const { venueId } = await startDemo(app);

    const asked = await runCron(app, hoursOn(23), [venueId]);

    expect({ asked, ...stateOf(app, venueId) }).toStrictEqual({
      asked: [],
      deleted: 0,
      visitors: 1,
      authSessions: 1,
      memberships: 1,
    });
  });

  it("never asks about a Venue that isn't a demo", async () => {
    const app = makeApp();
    const past = DateTime.formatIso(DateTime.nowUnsafe());

    app.sqlite
      .prepare(
        "INSERT INTO venues (id, name, owner_id, demo, expires_at, created_at) VALUES ('real', 'Rack & Roll', 'ana', 0, ?, ?)"
      )
      .run(past, past);

    await expect(runCron(app, hoursOn(25), [])).resolves.toStrictEqual([]);
  });

  it("keeps a Venue its VenueObject says is real, whatever D1 says", async () => {
    const app = makeApp();
    const { venueId } = await startDemo(app);

    app.venueObject(venueId).sqlite.prepare("UPDATE venue SET demo = 0").run();

    const asked = await runCron(app, hoursOn(25), [venueId]);

    expect({
      asked,
      deletions: deletions(app, venueId),
      deleted: stateOf(app, venueId).deleted,
    }).toStrictEqual({ asked: [venueId], deletions: [], deleted: 0 });
  });

  it("changes nothing more when it runs again", async () => {
    const app = makeApp();
    const first = await startDemo(app, "203.0.113.1");
    const second = await startDemo(app, "203.0.113.2");
    const venueIds = [first.venueId, second.venueId];
    const at = hoursOn(25);

    await runCron(app, at, venueIds);

    const once = venueIds.map((venueId) => ({
      state: stateOf(app, venueId),
      deletions: deletions(app, venueId).length,
    }));

    const asked = await runCron(
      app,
      DateTime.add(at, { minutes: 15 }),
      venueIds
    );

    expect({
      asked,
      again: venueIds.map((venueId) => ({
        state: stateOf(app, venueId),
        deletions: deletions(app, venueId).length,
      })),
    }).toStrictEqual({ asked: [], again: once });
  });

  it("deletes a few Demo venues a run, the longest expired first", async () => {
    const app = makeApp({ perAddress: 100 });
    const venueIds: VenueId[] = [];

    for (let index = 0; index <= demoVenuesPerRun; index += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one demo after another
      const { venueId } = await startDemo(app, `203.0.113.${index + 1}`);

      venueIds.push(venueId);
      // Each expires a minute after the one before, in D1's list.
      app.sqlite
        .prepare("UPDATE venues SET expires_at = ? WHERE id = ?")
        .run(
          DateTime.formatIso(
            DateTime.add(DateTime.nowUnsafe(), { hours: 24, minutes: index })
          ),
          venueId
        );
    }

    const at = hoursOn(25);
    const firstRun = await runCron(app, at, venueIds);

    const secondRun = await runCron(
      app,
      DateTime.add(at, { minutes: 15 }),
      venueIds
    );

    expect({ firstRun, secondRun }).toStrictEqual({
      firstRun: venueIds.slice(0, demoVenuesPerRun),
      secondRun: venueIds.slice(demoVenuesPerRun),
    });
  });
});
