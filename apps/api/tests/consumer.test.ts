import type { D1Client } from "@effect/sql-d1";
import {
  suggestedVenueSettings,
  UserId,
  VenueId,
  VenueSettings,
} from "@qulo/domain";
import type { VenueEvent } from "@qulo/domain";
import { Effect, Layer, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { retryDelaySeconds } from "../src/events/consumer.ts";
import type { Handler } from "../src/events/handler.ts";
import { HandlerFailed } from "../src/events/handler.ts";
import * as Handlers from "../src/events/handlers.ts";
import type { MessageBody } from "../src/events/message.ts";
import * as Mailer from "../src/mail/mailer.ts";
import { CreateVenue } from "../src/venue/commands.ts";
import { appUrl, testInviteSeal } from "./support/app.ts";
import { delivery, makeConsumer } from "./support/consumer.ts";
import { makeDatabase } from "./support/sqlite-d1.ts";
import { makeVenueObject } from "./support/venue-object.ts";

const ana = UserId.make("user-ana");
const venueId = VenueId.make("venue-1");

const createVenue = Schema.decodeSync(CreateVenue)({
  venueId,
  actorId: ana,
  correlationId: "correlation-create",
  ownsAVenue: false,
  name: "Rack & Roll",
  settings: Schema.encodeSync(VenueSettings)(suggestedVenueSettings),
  tableTypes: [
    { name: "Regular", tables: ["1", "2", "3", "4"], hourlyRate: 30_000 },
  ],
});

/** A message's Events, each as the JSON it went out as. */
const decodeSent = Schema.decodeUnknownSync(
  Schema.Struct({ venueId: Schema.String, events: Schema.Array(Schema.Json) })
);

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/**
 * Rack & Roll's first message, as the alarm sent it: `VenueCreated.v2`, a
 * `TableTypeSaved.v1`, a `RateRulesChanged.v1` and 4 `TableSaved.v1`. And
 * a D1 with a `tally` table that the test Handlers write to: one row each
 * time a Handler's writes commit, so a repeat shows as a second row.
 */
const setUp = async () => {
  const d1 = makeDatabase();
  d1.sqlite
    .prepare(
      "INSERT INTO users (id, email, created_at) VALUES (?, ?, '2026-12-11T00:00:00Z')"
    )
    .run(ana, "ana@example.com");
  d1.sqlite.exec(
    "CREATE TABLE tally (handler TEXT NOT NULL, event_id TEXT NOT NULL)"
  );

  const venue = makeVenueObject(d1);
  venue.clock.set("2026-12-12T09:00:00.000Z");
  await venue.createVenue(createVenue);
  await venue.alarm();

  const [json] = venue.queue.sends.flat();

  if (json === undefined) {
    throw new Error("The alarm sent nothing");
  }

  const body: MessageBody = decodeBody(json);

  return { d1, body, events: venue.queue.messages()[0]?.events ?? [] };
};

type World = Awaited<ReturnType<typeof setUp>>;

/** What a test Handler does with an Event besides tallying it. */
type Behaviour = (event: VenueEvent) => "tally" | "fail" | "die" | "bad-sql";

/**
 * A Handler that wants `types` and tallies each Event it is given. Its
 * `behaviour` can make it fail on an Event instead, die, or answer a write
 * D1 refuses. `seen` lists every Event it was given, repeats included.
 */
const tallying = (
  name: string,
  types: readonly VenueEvent["type"][],
  behaviour: Behaviour = () => "tally"
) => {
  const seen: string[] = [];

  const make = (d1: D1Client.D1Client): Handler => ({
    name,
    wants: new Set(types),
    handle: (event) => {
      seen.push(event.id);

      const tally = d1`INSERT INTO tally (handler, event_id)
                       VALUES (${name}, ${event.id})`;

      const outcomes = {
        tally: () => Effect.succeed([tally]),
        fail: () =>
          Effect.fail(new HandlerFailed({ message: "Broken on purpose" })),
        die: () => Effect.die(new Error("A bug")),
        // The second write fails, so D1 must drop the first too.
        "bad-sql": () =>
          Effect.succeed([tally, d1`INSERT INTO no_such_table (x) VALUES (1)`]),
      };

      return outcomes[behaviour(event)]();
    },
  });

  return { name, seen, make };
};

type Tallying = ReturnType<typeof tallying>;

const consumerFor = (world: World, handlers: readonly Tallying[]) =>
  makeConsumer(world.d1, (d1) => handlers.map((handler) => handler.make(d1)));

/** The tally: how many times each Handler's writes committed for each Event. */
const tallyOf = (world: World) =>
  world.d1.sqlite
    .prepare(
      "SELECT handler, event_id, COUNT(*) AS times FROM tally GROUP BY handler, event_id ORDER BY handler, event_id"
    )
    .all()
    .map((row) => ({ ...row }));

const handledOf = (world: World) =>
  world.d1.sqlite
    .prepare(
      "SELECT handler, event_id FROM handled_events ORDER BY handler, event_id"
    )
    .all()
    .map((row) => ({ ...row }));

/**
 * The `failed_messages` rows, with whether each has its failure times, is
 * dead and is replayed, as 1 or 0.
 */
const failedOf = (world: World) =>
  world.d1.sqlite
    .prepare(
      `SELECT venue_id, events, event_types, attempts, error,
              first_failed_at <= last_failed_at AS timed,
              dead_at IS NOT NULL AS dead,
              replayed_at IS NOT NULL AS replayed
       FROM failed_messages`
    )
    .all()
    .map((row) => ({ ...row }));

/** The last error the consumer recorded for the only failed message. */
const errorOf = (world: World) => String(failedOf(world)[0]?.error);

const idsOf = (world: World, type: VenueEvent["type"]) =>
  world.events.filter((event) => event.type === type).map((event) => event.id);

const rows = (handler: string, ids: readonly string[], times = 1) =>
  ids
    .map((id) => ({ handler, event_id: id, times }))
    .toSorted((a, b) => a.event_id.localeCompare(b.event_id));

const handledRows = (handler: string, ids: readonly string[]) =>
  rows(handler, ids).map(({ times: _, ...row }) => row);

describe("The Handler registry", () => {
  it("runs the reports, receipts, email and cleanup Handlers", async () => {
    const handlers = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          return yield* Handlers.Handlers;
        }),
        Handlers.layer({ appUrl }).pipe(
          Layer.provide([
            makeDatabase().layer,
            Mailer.memory().layer,
            testInviteSeal,
          ])
        )
      )
    );

    expect(handlers.map((handler) => handler.name)).toStrictEqual([
      "reports",
      "receipts",
      "email",
      "cleanup",
    ]);
  });

  it("gives each Handler only the Event types it wants", async () => {
    const world = await setUp();
    const tables = tallying("tables", ["TableSaved.v1"]);
    const venues = tallying("venues", ["VenueCreated.v2", "VenueCreated.v1"]);
    const consumer = consumerFor(world, [tables, venues]);

    const message = await consumer.receive(delivery(world.body));

    expect(message.retries).toStrictEqual([]);
    expect(tables.seen).toStrictEqual(idsOf(world, "TableSaved.v1"));
    expect(venues.seen).toStrictEqual(idsOf(world, "VenueCreated.v2"));
    expect(handledOf(world)).toStrictEqual([
      ...handledRows("tables", idsOf(world, "TableSaved.v1")),
      ...handledRows("venues", idsOf(world, "VenueCreated.v2")),
    ]);
  });

  it("handles a message no Handler wants without writing to D1", async () => {
    const world = await setUp();
    const consumer = consumerFor(world, [tallying("none", ["BillPaid.v1"])]);

    // D1 refuses every batch: nothing is asked of it.
    world.d1.outage.batches = true;
    const message = await consumer.receive(delivery(world.body));

    expect(message.retries).toStrictEqual([]);
    expect(handledOf(world)).toStrictEqual([]);
    expect(failedOf(world)).toStrictEqual([]);
  });
});

describe("An Event seen twice", () => {
  it("is handled once: a repeated message changes nothing", async () => {
    const world = await setUp();
    const tables = tallying("tables", ["TableSaved.v1"]);
    const consumer = consumerFor(world, [tables]);

    await consumer.receive(delivery(world.body));
    const before = { tally: tallyOf(world), handled: handledOf(world) };
    const again = await consumer.receive(delivery(world.body));

    expect(again.retries).toStrictEqual([]);
    expect(tables.seen).toHaveLength(4);
    expect({ tally: tallyOf(world), handled: handledOf(world) }).toStrictEqual(
      before
    );
    expect(before.tally).toStrictEqual(
      rows("tables", idsOf(world, "TableSaved.v1"))
    );
  });

  it("is handled once when it comes again in another message", async () => {
    const world = await setUp();
    const tables = tallying("tables", ["TableSaved.v1"]);
    const consumer = consumerFor(world, [tables]);
    const sent = decodeSent(world.body);
    const lastTable = sent.events.slice(-1);

    // A resend packs the same Events differently: the last alone, then all.
    await consumer.receive(delivery({ venueId, events: lastTable }));
    await consumer.receive(delivery(world.body));

    expect(lastTable).toHaveLength(1);
    expect(tallyOf(world)).toStrictEqual(
      rows("tables", idsOf(world, "TableSaved.v1"))
    );
  });

  it("counts as seen when another delivery commits it first", async () => {
    const world = await setUp();
    const tableIds = idsOf(world, "TableSaved.v1");

    // While this delivery runs the Handler, another one commits the same
    // Events: its `handled_events` rows land before this batch does.
    const racing = tallying("tables", ["TableSaved.v1"], (event) => {
      world.d1.sqlite
        .prepare(
          "INSERT OR IGNORE INTO handled_events (event_id, handler, handled_at) VALUES (?, 'tables', '2026-12-12T09:00:00Z')"
        )
        .run(event.id);

      return "tally";
    });

    const consumer = consumerFor(world, [racing]);

    const message = await consumer.receive(delivery(world.body));

    expect(message.retries).toStrictEqual([]);
    // The batch failed as a whole, so none of this delivery's writes stayed.
    expect(tallyOf(world)).toStrictEqual([]);
    expect(handledOf(world)).toStrictEqual(handledRows("tables", tableIds));
  });
});

describe("A Handler that fails", () => {
  it("retries the message later, and records the try and its error", async () => {
    const world = await setUp();
    const broken = tallying("broken", ["TableSaved.v1"], () => "fail");
    const consumer = consumerFor(world, [broken]);

    const message = await consumer.receive(delivery(world.body, 2));

    expect(message.retries).toStrictEqual([retryDelaySeconds(2)]);
    expect(failedOf(world)).toStrictEqual([
      {
        venue_id: venueId,
        events: 7,
        // Each type once, in the order it first comes.
        event_types: JSON.stringify([
          ...new Set(world.events.map((event) => event.type)),
        ]),
        attempts: 2,
        error: `broken: TableSaved.v1 ${idsOf(world, "TableSaved.v1")[0]}: Broken on purpose`,
        timed: 1,
        dead: 0,
        replayed: 0,
      },
    ]);
  });

  it("waits 30 seconds, then twice as long each try", () => {
    expect([1, 2, 3, 4, 5].map(retryDelaySeconds)).toStrictEqual([
      30, 60, 120, 240, 480,
    ]);
  });

  it("keeps the Events it handled before the one it failed on", async () => {
    const world = await setUp();
    const tableIds = idsOf(world, "TableSaved.v1");
    const third = tableIds.at(2);

    const halfway = tallying("halfway", ["TableSaved.v1"], (event) =>
      event.id === third ? "fail" : "tally"
    );

    const consumer = consumerFor(world, [halfway]);

    const message = await consumer.receive(delivery(world.body));

    expect(message.retries).toHaveLength(1);
    expect(tallyOf(world)).toStrictEqual(rows("halfway", tableIds.slice(0, 2)));
    expect(handledOf(world)).toStrictEqual(
      handledRows("halfway", tableIds.slice(0, 2))
    );
  });

  it("doesn't stop the other Handlers, and the next try skips what they did", async () => {
    const world = await setUp();
    const tableIds = idsOf(world, "TableSaved.v1");
    const state = { broken: true };
    const tables = tallying("tables", ["TableSaved.v1"]);

    const flaky = tallying("flaky", ["TableSaved.v1", "VenueCreated.v2"], () =>
      state.broken ? "die" : "tally"
    );

    const consumer = consumerFor(world, [flaky, tables]);

    const first = await consumer.receive(delivery(world.body, 1));

    expect(first.retries).toHaveLength(1);
    expect(tallyOf(world)).toStrictEqual(rows("tables", tableIds));

    // Fixed: the next try handles flaky's Events, and only those.
    state.broken = false;
    const second = await consumer.receive(delivery(world.body, 2));

    expect(second.retries).toStrictEqual([]);
    expect(tables.seen).toHaveLength(4);
    expect(
      tallyOf(world).filter((row) => row.handler === "flaky")
    ).toStrictEqual(
      rows("flaky", [...idsOf(world, "VenueCreated.v2"), ...tableIds]).toSorted(
        (a, b) => a.event_id.localeCompare(b.event_id)
      )
    );
  });

  it("forgets the failed tries once a later try works", async () => {
    const world = await setUp();
    const state = { broken: true };

    const flaky = tallying("flaky", ["VenueCreated.v2"], () =>
      state.broken ? "fail" : "tally"
    );

    const consumer = consumerFor(world, [flaky]);

    await consumer.receive(delivery(world.body, 1));

    expect(failedOf(world)).toHaveLength(1);

    state.broken = false;
    await consumer.receive(delivery(world.body, 2));

    expect(failedOf(world)).toStrictEqual([]);
  });

  it("commits none of an Event's writes when D1 refuses one", async () => {
    const world = await setUp();

    const consumer = consumerFor(world, [
      tallying("bad", ["VenueCreated.v2"], () => "bad-sql"),
    ]);

    const message = await consumer.receive(delivery(world.body));

    expect(message.retries).toHaveLength(1);
    expect(tallyOf(world)).toStrictEqual([]);
    expect(handledOf(world)).toStrictEqual([]);
    expect(errorOf(world)).toMatch(/^bad: Writing to D1 failed/u);
  });

  it("retries a message that doesn't decode", async () => {
    const world = await setUp();

    const consumer = consumerFor(world, [
      tallying("tables", ["TableSaved.v1"]),
    ]);

    const message = await consumer.receive(delivery({ venueId, events: [] }));

    expect(message.retries).toStrictEqual([30]);
    expect(failedOf(world)).toMatchObject([
      { venue_id: venueId, events: 0, attempts: 1 },
    ]);
    expect(errorOf(world)).toMatch(/^The message doesn't decode/u);
  });

  it("still retries when D1 can't record the failure", async () => {
    const world = await setUp();

    const consumer = consumerFor(world, [
      tallying("bad", ["VenueCreated.v2"], () => "fail"),
    ]);

    world.d1.sqlite.exec("DROP TABLE failed_messages");
    const message = await consumer.receive(delivery(world.body));

    expect(message.retries).toHaveLength(1);
  });
});

describe("The dead-letter queue's consumer", () => {
  it("stores a message that failed every try, with its tries and error", async () => {
    const world = await setUp();

    const consumer = consumerFor(world, [
      tallying("broken", ["VenueCreated.v2"], () => "fail"),
    ]);

    for (const attempts of [1, 2, 3, 4, 5]) {
      // oxlint-disable-next-line no-await-in-loop -- each try after the last
      await consumer.receive(delivery(world.body, attempts));
    }

    const dead = await consumer.receiveDead(delivery(world.body));

    expect(dead.retries).toStrictEqual([]);
    expect(failedOf(world)).toMatchObject([
      { venue_id: venueId, events: 7, attempts: 5, dead: 1, replayed: 0 },
    ]);
    expect(errorOf(world)).toMatch(/^broken: VenueCreated\.v2 /u);
  });

  it("stores the body as it came", async () => {
    const world = await setUp();
    const consumer = consumerFor(world, []);

    await consumer.receiveDead(delivery(world.body));

    const [row] = world.d1.sqlite
      .prepare("SELECT body FROM failed_messages")
      .all();

    expect(decodeBody(String(row?.body))).toStrictEqual(world.body);
  });

  it("stores one the consumer recorded no failure for, with no tries or error", async () => {
    const world = await setUp();
    const consumer = consumerFor(world, []);

    await consumer.receiveDead(delivery({ not: "a message" }));

    expect(failedOf(world)).toStrictEqual([
      {
        venue_id: null,
        events: 0,
        event_types: "[]",
        attempts: null,
        error: null,
        timed: 1,
        dead: 1,
        replayed: 0,
      },
    ]);
  });

  it("tries again later when D1 can't store it", async () => {
    const world = await setUp();
    const consumer = consumerFor(world, []);

    world.d1.sqlite.exec("DROP TABLE failed_messages");
    const dead = await consumer.receiveDead(delivery(world.body));

    expect(dead.retries).toStrictEqual([3600]);
  });
});
