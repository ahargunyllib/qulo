import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  BusinessDayCutoff,
  CorrelationId,
  suggestedVenueSettings,
  UserId,
  VenueId,
  VenueSettings,
} from "@qulo/domain";
import { DateTime, Effect, Layer, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import {
  maxEventsPerMessage,
  maxMessageBytes,
  packMessages,
} from "../src/events/message.ts";
import * as Resend from "../src/events/resend.ts";
import {
  ChangeSettings,
  CreateVenue,
  ReadSettings,
} from "../src/venue/commands.ts";
import { DeleteVenue } from "../src/venue/delete-venue.ts";
import { ResendEvents } from "../src/venue/outbox.ts";
import { makeDatabase } from "./support/sqlite-d1.ts";
import { makeVenueObject } from "./support/venue-object.ts";

const ana = UserId.make("user-ana");
const venueId = VenueId.make("venue-1");

/** 16:00 on Saturday 12 December 2026 in Jakarta. */
const now = "2026-12-12T09:00:00.000Z";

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

const deleteVenue = new DeleteVenue({
  venueId,
  actorId: ana,
  correlationId: CorrelationId.make("correlation-delete"),
  typedName: "Rack & Roll",
});

/** A D1 with Ana's User in it, and her VenueObject for venue-1, with no Venue yet. */
const blank = () => {
  const d1 = makeDatabase();
  d1.sqlite
    .prepare(
      "INSERT INTO users (id, email, created_at) VALUES (?, ?, '2026-12-11T00:00:00Z')"
    )
    .run(ana, "ana@example.com");

  const venue = makeVenueObject(d1);
  venue.clock.set(now);

  return { d1, venue };
};

/** Rack & Roll, created at `now`. Its Events wait for the alarm. */
const setUp = async () => {
  const world = blank();

  await world.venue.createVenue(createVenue);

  return world;
};

type Venue = Awaited<ReturnType<typeof setUp>>["venue"];

/** The ids in the object's log, oldest first, of every Event or only the unsent ones. */
const idsIn = (venue: Venue, which: "all" | "unsent") =>
  venue.sqlite
    .prepare(
      which === "all"
        ? "SELECT id FROM events ORDER BY id"
        : "SELECT id FROM events WHERE sent_at IS NULL ORDER BY id"
    )
    .all()
    .map((row) => String(row.id));

/** The ids of every Event the queue accepted, in the order it got them. */
const sentIds = (venue: Venue) =>
  venue.queue
    .messages()
    .flatMap((message) => message.events.map((event) => event.id));

/** The outbox's own row: failed sends in a row, and whether D1 lists it. */
const outboxOf = (venue: Venue) => ({
  ...venue.sqlite.prepare("SELECT attempts, listed FROM outbox").get(),
});

/** D1's list of Venues with old unsent Events. */
const listed = (d1: ReturnType<typeof makeDatabase>) =>
  d1.sqlite
    .prepare("SELECT venue_id, since FROM outboxes_behind ORDER BY venue_id")
    .all()
    .map((row) => ({ ...row }));

/** A UUIDv7 from mid-2024, so it sorts before every Event the test writes. */
const oldEventId = (n: number) =>
  `01900000-0000-7000-8000-${String(n).padStart(12, "0")}`;

/**
 * Copies the Venue's first Event of `type` `count` times, with older ids,
 * unsent: Events the Venue wrote before the alarm sent any.
 */
const writeOldEvents = (venue: Venue, type: string, count: number) => {
  const row = venue.sqlite
    .prepare(
      "SELECT type, venue_id, actor_id, correlation_id, occurred_at, payload FROM events WHERE type = ? ORDER BY id LIMIT 1"
    )
    .get(type);

  const insert = venue.sqlite.prepare(
    "INSERT INTO events (id, type, venue_id, actor_id, correlation_id, occurred_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );

  for (let n = 1; n <= count; n += 1) {
    insert.run(
      oldEventId(n),
      String(row?.type),
      String(row?.venue_id),
      String(row?.actor_id),
      String(row?.correlation_id),
      String(row?.occurred_at),
      String(row?.payload)
    );
  }
};

/** Runs the alarm while it is set, as Cloudflare would, up to `limit` times. */
const drain = async (venue: Venue, limit = 20) => {
  let runs = 0;

  while (Option.isSome(venue.nextAlarm()) && runs < limit) {
    runs += 1;
    // oxlint-disable-next-line no-await-in-loop -- each alarm runs after the last
    await venue.alarm();
  }

  return runs;
};

/** Moves the Business day's cutoff to `minutes` after midnight. */
const changeSettings = (correlationId: string, minutes: number) =>
  new ChangeSettings({
    venueId,
    actorId: ana,
    correlationId: CorrelationId.make(correlationId),
    settings: {
      ...suggestedVenueSettings,
      businessDayCutoff: BusinessDayCutoff.make(minutes),
    },
  });

const atNow = (seconds: number) =>
  DateTime.addDuration(DateTime.makeUnsafe(now), `${seconds} seconds`);

/** A D1 listing Venues `venue-1` to `venue-<count>`, and what cron woke. */
const listedVenues = (count: number) => {
  const d1 = makeDatabase();

  const insert = d1.sqlite.prepare(
    "INSERT INTO outboxes_behind (venue_id, since) VALUES (?, ?)"
  );

  for (let n = 1; n <= count; n += 1) {
    insert.run(`venue-${n}`, `2026-12-12T0${String(n % 10)}:00:00.000Z`);
  }

  const woken: string[] = [];

  const run = async () => {
    await Effect.runPromise(
      Resend.resendMissed().pipe(
        Effect.provide(
          Layer.merge(
            d1.layer,
            Layer.succeed(Resend.VenueOutboxes)({
              resend: (id) =>
                Effect.sync(() => {
                  woken.push(id);
                }),
            })
          )
        )
      )
    );
  };

  return { d1, woken, run };
};

/** An Event-like value whose JSON is about `bytes` long. */
const fakeEvent = (n: number, bytes: number) => ({
  id: `event-${n}`,
  payload: "x".repeat(bytes),
});

/** Applies the migrations in `dir` that `until` picks, in order. */
const migrate = (
  db: DatabaseSync,
  dir: string,
  until: (file: string) => boolean
) => {
  for (const file of readdirSync(dir).toSorted().filter(until)) {
    db.exec(readFileSync(path.join(dir, file), "utf-8"));
  }
};

/** The outbox row of a migrated object. */
const outboxRow = (db: DatabaseSync) => ({
  ...db.prepare("SELECT attempts, listed FROM outbox").get(),
});

describe("A Command that writes Events", () => {
  it("sets the alarm to send them within 10 seconds", async () => {
    const { venue } = await setUp();

    expect(venue.nextAlarm()).toStrictEqual(Option.some(atNow(10)));
  });

  it("keeps an earlier alarm, so Events of a busy minute share one", async () => {
    const { venue } = await setUp();

    venue.clock.set("2026-12-12T09:00:05.000Z");
    await venue.changeSettings(changeSettings("correlation-cutoff", 5));

    expect(venue.nextAlarm()).toStrictEqual(Option.some(atNow(10)));
  });

  it("sets no alarm for a read", async () => {
    const { venue } = await setUp();
    await venue.alarm();
    const asked = venue.alarms.length;

    await venue.getSettings(new ReadSettings({ venueId, actorId: ana }));

    expect({
      alarms: venue.alarms.length,
      next: venue.nextAlarm(),
    }).toStrictEqual({ alarms: asked, next: Option.none() });
  });
});

describe("The alarm", () => {
  it("sends every unsent Event in order, in one message, and marks them sent", async () => {
    const { venue } = await setUp();
    await venue.changeSettings(changeSettings("correlation-cutoff", 5));

    await venue.alarm();

    expect({
      sends: venue.queue.sends.map((send) => send.length),
      sent: sentIds(venue),
      unsent: idsIn(venue, "unsent"),
      sentAt: venue.sqlite
        .prepare("SELECT DISTINCT sent_at FROM events")
        .all()
        .map((row) => row.sent_at),
      next: venue.nextAlarm(),
    }).toStrictEqual({
      sends: [1],
      sent: idsIn(venue, "all"),
      unsent: [],
      sentAt: [now],
      next: Option.none(),
    });
    // The log's order is the ids' order: UUIDv7s sort by time.
    expect(venue.queue.messages()[0]?.events.at(-1)?.type).toBe(
      "VenueSettingsChanged.v1"
    );
  });

  it("sends nothing when every Event is sent", async () => {
    const { venue } = await setUp();
    await venue.alarm();

    await venue.alarm();

    expect(venue.queue.sends).toHaveLength(1);
  });

  it("names the Venue on each message, and its Events decode as the consumer decodes them", async () => {
    const { venue } = await setUp();

    await venue.alarm();

    // `messages()` decodes each one with `EventMessage`, as the consumer does.
    expect(
      venue.queue.messages().map((message) => ({
        venueId: message.venueId,
        venues: [...new Set(message.events.map((event) => event.venueId))],
      }))
    ).toStrictEqual([{ venueId, venues: [venueId] }]);
  });

  it("splits Events over messages of up to 64 KB, keeping their order", async () => {
    const { venue } = await setUp();
    // About 2 KB each, so 60 of them need two messages.
    writeOldEvents(venue, "VenueCreated.v2", 60);
    const all = idsIn(venue, "all");

    await venue.alarm();

    const sizes = venue.queue.sizes();

    expect(sizes.length).toBeGreaterThan(1);
    expect(sizes.every((bytes) => bytes <= maxMessageBytes)).toBeTruthy();
    expect({
      sent: sentIds(venue),
      unsent: idsIn(venue, "unsent"),
    }).toStrictEqual({
      sent: all,
      unsent: [],
    });
  });

  it("sends a long outbox over several alarms, each with at most 200 Events in up to 4 messages", async () => {
    const { venue, d1 } = await setUp();
    // Small Events: 200 fit in 64 KB, so the 50 a message holds split them.
    writeOldEvents(venue, "TableTypeSaved.v1", 450);
    const all = idsIn(venue, "all");

    await venue.alarm();

    expect({
      sent: venue.queue.sends.map((send) => send.length),
      unsent: idsIn(venue, "unsent").length,
      // At once: the next alarm sends the rest with its own CPU.
      next: venue.nextAlarm(),
    }).toStrictEqual({
      sent: [4],
      unsent: all.length - 200,
      next: Option.some(DateTime.makeUnsafe(now)),
    });

    const runs = await drain(venue);

    expect({ runs, sent: sentIds(venue), d1: listed(d1) }).toStrictEqual({
      runs: 2,
      sent: all,
      d1: [],
    });
  });

  it("sends at most 4 messages in one alarm", async () => {
    const { venue } = await setUp();
    // About 2 KB each: 190 of them fill more than 4 messages.
    writeOldEvents(venue, "VenueCreated.v2", 190);
    const all = idsIn(venue, "all");

    await venue.alarm();

    expect({
      first: venue.queue.sends[0]?.length,
      next: venue.nextAlarm(),
    }).toStrictEqual({
      first: 4,
      next: Option.some(DateTime.makeUnsafe(now)),
    });

    await drain(venue);

    expect({
      sends: venue.queue.sends.every((send) => send.length <= 4),
      sent: sentIds(venue),
    }).toStrictEqual({ sends: true, sent: all });
  });

  describe("when the queue refuses a send", () => {
    it("marks nothing sent, retries with backoff, and lists the Venue in D1", async () => {
      const { venue, d1 } = await setUp();
      venue.queue.outage.sends = true;

      await venue.alarm();
      const firstRetry = venue.nextAlarm();
      await venue.alarm();

      expect({
        unsent: idsIn(venue, "unsent"),
        outbox: outboxOf(venue),
        retries: [firstRetry, venue.nextAlarm()],
        d1: listed(d1),
      }).toStrictEqual({
        unsent: idsIn(venue, "all"),
        outbox: { attempts: 2, listed: 1 },
        retries: [Option.some(atNow(60)), Option.some(atNow(120))],
        d1: [{ venue_id: venueId, since: now }],
      });
    });

    it("sends everything once the queue is back, and takes the Venue off D1's list", async () => {
      const { venue, d1 } = await setUp();
      venue.queue.outage.sends = true;
      await venue.alarm();

      venue.queue.outage.sends = false;
      await venue.alarm();

      expect({
        sent: sentIds(venue),
        unsent: idsIn(venue, "unsent"),
        outbox: outboxOf(venue),
        d1: listed(d1),
      }).toStrictEqual({
        sent: idsIn(venue, "all"),
        unsent: [],
        outbox: { attempts: 0, listed: 0 },
        d1: [],
      });
    });

    it("still retries when D1 is down too, and lists the Venue later", async () => {
      const { venue, d1 } = await setUp();
      venue.queue.outage.sends = true;
      d1.outage.batches = true;

      await venue.alarm();

      expect({
        outbox: outboxOf(venue),
        next: venue.nextAlarm(),
        d1: listed(d1),
      }).toStrictEqual({
        outbox: { attempts: 1, listed: 0 },
        next: Option.some(atNow(60)),
        d1: [],
      });

      d1.outage.batches = false;
      await venue.alarm();

      expect(listed(d1)).toStrictEqual([{ venue_id: venueId, since: now }]);
    });
  });

  it("sends the same Events again if the object stopped before marking them sent", async () => {
    const { venue } = await setUp();
    await venue.alarm();

    // The queue accepted them, but the object stopped before the mark.
    venue.sqlite.exec("UPDATE events SET sent_at = NULL");
    await venue.alarm();

    const [first, again] = venue.queue.messages();

    // The same Events, ids and all, so each Handler can skip what it has seen.
    expect(again).toStrictEqual(first);
  });

  it("sends a Demo venue's Events the same way", async () => {
    const { venue } = await setUp();
    venue.sqlite.exec("UPDATE venue SET demo = 1");
    await venue.changeSettings(changeSettings("correlation-demo", 5));

    await venue.alarm();

    expect({
      sent: sentIds(venue),
      unsent: idsIn(venue, "unsent"),
    }).toStrictEqual({
      sent: idsIn(venue, "all"),
      unsent: [],
    });
  });

  it("keeps a deleted Venue's storage until the queue has VenueDeleted.v1", async () => {
    const { venue } = await setUp();
    venue.queue.outage.sends = true;

    await venue.deleteVenue(deleteVenue);
    await venue.alarm();

    expect(venue.erased()).toBeFalsy();

    venue.queue.outage.sends = false;
    await venue.alarm();

    expect({
      last: venue.queue.messages().at(-1)?.events.at(-1)?.type,
      erased: venue.erased(),
    }).toStrictEqual({ last: "VenueDeleted.v1", erased: true });
  });
});

describe("Cron's wake", () => {
  it("sets the alarm for now on an object with unsent Events, and the alarm takes it off D1's list", async () => {
    const { venue, d1 } = await setUp();
    d1.sqlite
      .prepare("INSERT INTO outboxes_behind (venue_id, since) VALUES (?, ?)")
      .run(venueId, now);

    await venue.resendEvents(new ResendEvents({ venueId }));

    expect({
      next: venue.nextAlarm(),
      outbox: outboxOf(venue),
    }).toStrictEqual({
      next: Option.some(DateTime.makeUnsafe(now)),
      outbox: { attempts: 0, listed: 1 },
    });

    await venue.alarm();

    expect({ unsent: idsIn(venue, "unsent"), d1: listed(d1) }).toStrictEqual({
      unsent: [],
      d1: [],
    });
  });

  it("takes an object with nothing unsent off D1's list at once", async () => {
    const { venue, d1 } = await setUp();
    await venue.alarm();
    d1.sqlite
      .prepare("INSERT INTO outboxes_behind (venue_id, since) VALUES (?, ?)")
      .run(venueId, now);
    const asked = venue.alarms.length;

    await venue.resendEvents(new ResendEvents({ venueId }));

    expect({ d1: listed(d1), alarms: venue.alarms.length }).toStrictEqual({
      d1: [],
      alarms: asked,
    });
  });

  it("takes an erased Venue off D1's list", async () => {
    const { venue, d1 } = await setUp();
    await venue.deleteVenue(deleteVenue);
    await venue.alarm();
    d1.sqlite
      .prepare("INSERT INTO outboxes_behind (venue_id, since) VALUES (?, ?)")
      .run(venueId, now);

    await venue.resendEvents(new ResendEvents({ venueId }));

    expect({ erased: venue.erased(), d1: listed(d1) }).toStrictEqual({
      erased: true,
      d1: [],
    });
  });
});

describe("Cron's resend", () => {
  it("wakes only the Venues D1 lists", async () => {
    const { d1, woken, run } = listedVenues(2);
    d1.sqlite.exec(
      "INSERT INTO users (id, email, created_at) VALUES ('user-ana', 'ana@example.com', '2026-12-11T00:00:00Z')"
    );
    d1.sqlite.exec(
      "INSERT INTO venues (id, name, owner_id, created_at) VALUES ('venue-3', 'Cue Club', 'user-ana', '2026-12-11T00:00:00Z')"
    );

    await run();

    expect(woken.toSorted()).toStrictEqual(["venue-1", "venue-2"]);
  });

  it("wakes nothing when nothing is listed", async () => {
    const { woken, run } = listedVenues(0);

    await run();

    expect(woken).toStrictEqual([]);
  });

  it("wakes at most 20 Venues a run, the least recently woken first", async () => {
    const { woken, run } = listedVenues(25);

    await run();
    const first = [...woken];
    woken.splice(0);
    await run();

    const all = Array.from({ length: 25 }, (_, n) => `venue-${n + 1}`);
    const never = all.filter((id) => !first.includes(id));

    expect({
      first: first.length,
      second: woken.length,
      // The 5 the first run left come first in the second.
      neverFirst: never.every((id) => woken.includes(id)),
    }).toStrictEqual({ first: 20, second: 20, neverFirst: true });
  });
});

describe("Packing messages", () => {
  it("puts nothing in no message", () => {
    expect(packMessages(venueId, [])).toStrictEqual([]);
  });

  it("fills each message as far as it goes, and measures it as JSON", () => {
    const events = [fakeEvent(1, 400), fakeEvent(2, 400), fakeEvent(3, 400)];
    // Room for two Events and the comma between them, not three.
    const two = JSON.stringify({ venueId, events: events.slice(0, 2) }).length;

    const packed = packMessages(venueId, events, two);

    expect(
      packed.map((message) => ({
        ids: message.body.events.map((each) => each.id),
        bytes: message.bytes,
        exact: message.bytes === JSON.stringify(message.body).length,
      }))
    ).toStrictEqual([
      { ids: ["event-1", "event-2"], bytes: two, exact: true },
      {
        ids: ["event-3"],
        bytes: JSON.stringify({ venueId, events: [events[2]] }).length,
        exact: true,
      },
    ]);
  });

  it("counts bytes, not characters", () => {
    const packed = packMessages(venueId, [
      { id: "event-1", payload: "Rp30.000 · é" },
    ]);

    expect(packed[0]?.bytes).toBe(
      Buffer.byteLength(JSON.stringify(packed[0]?.body))
    );
  });

  it("puts at most 50 Events in a message, however small they are", () => {
    const events = Array.from({ length: 120 }, (_, index) =>
      fakeEvent(index + 1, 10)
    );

    expect(
      packMessages(venueId, events).map((message) => message.body.events.length)
    ).toStrictEqual([maxEventsPerMessage, maxEventsPerMessage, 20]);
  });

  it("sends an Event larger than a message alone", () => {
    const packed = packMessages(
      venueId,
      [fakeEvent(1, 100), fakeEvent(2, maxMessageBytes), fakeEvent(3, 100)],
      maxMessageBytes
    );

    expect(
      packed.map((message) => message.body.events.map((each) => each.id))
    ).toStrictEqual([["event-1"], ["event-2"], ["event-3"]]);
  });
});

describe("The migrations", () => {
  const venueMigrations = path.join(import.meta.dirname, "../venue-migrations");
  const d1Migrations = path.join(import.meta.dirname, "../migrations");

  it("start an object that held a Venue listed, and a new one not", () => {
    const held = new DatabaseSync(":memory:");
    const fresh = new DatabaseSync(":memory:");

    migrate(held, venueMigrations, (file) => file < "0018");
    held.exec(
      "INSERT INTO venue (id, name, owner_id, created_at) VALUES ('venue-1', 'Rack & Roll', 'user-ana', '2026-12-01T00:00:00Z')"
    );
    migrate(held, venueMigrations, (file) => file >= "0018");
    migrate(fresh, venueMigrations, () => true);

    expect([outboxRow(held), outboxRow(fresh)]).toStrictEqual([
      { attempts: 0, listed: 1 },
      { attempts: 0, listed: 0 },
    ]);
  });

  it("list every Venue in D1, since its Events before this were never sent", () => {
    const db = new DatabaseSync(":memory:");

    migrate(db, d1Migrations, (file) => file < "0008");
    db.exec(
      "INSERT INTO users (id, email, created_at) VALUES ('user-ana', 'ana@example.com', '2026-12-01T00:00:00Z')"
    );
    db.exec(
      "INSERT INTO venues (id, name, owner_id, created_at) VALUES ('venue-1', 'Rack & Roll', 'user-ana', '2026-12-01T00:00:00Z')"
    );
    migrate(db, d1Migrations, (file) => file >= "0008");

    expect(
      db
        .prepare("SELECT venue_id, since, woken_at FROM outboxes_behind")
        .all()
        .map((row) => ({ ...row }))
    ).toStrictEqual([
      { venue_id: "venue-1", since: "2026-12-01T00:00:00Z", woken_at: null },
    ]);
  });
});
