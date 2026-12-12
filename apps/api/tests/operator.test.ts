import type { D1Client } from "@effect/sql-d1";
import { DeadLetter, DeadLetters } from "@qulo/api";
import type { VenueEvent } from "@qulo/domain";
import {
  Membership,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { ConfigProvider, Effect, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import type { Handler } from "../src/events/handlers.ts";
import { HandlerFailed } from "../src/events/handlers.ts";
import type { MessageBody } from "../src/events/message.ts";
import * as Mailer from "../src/mail/mailer.ts";
import * as Operator from "../src/operator/http.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { delivery, makeConsumer } from "./support/consumer.ts";

const decodeLetters = Schema.decodeUnknownSync(DeadLetters);
const decodeLetter = Schema.decodeUnknownSync(DeadLetter);
const decodeMe = Schema.decodeUnknownSync(Schema.Struct({ user: User }));
const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

/** What the first message says about itself: its Venue and Events. */
const decodeSummary = Schema.decodeUnknownSync(
  Schema.Struct({
    venueId: Schema.String,
    events: Schema.Array(
      Schema.Struct({ id: Schema.String, type: Schema.String })
    ),
  })
);

/** Reads `OPERATOR_USER_IDS` from this environment. */
const readOperators = async (env: Record<string, string>) =>
  await Effect.runPromise(
    Operator.config.parse(ConfigProvider.fromUnknown(env))
  );

/** A dead letter id no row has. */
const unknownId = "a".repeat(64);

/**
 * The app with Ana and Ben signed in, and Rack & Roll's first message as its
 * alarm sent it. `operators` is the list in `OPERATOR_USER_IDS`: empty until
 * a test adds a User id.
 */
const setUp = async () => {
  const mail = Mailer.memory();
  const operators: string[] = [];
  const app = makeApp({ mailer: mail.layer, operators });

  const signIn = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = Option.fromNullishOr(
      /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(
        mail.sent.at(-1)?.text ?? ""
      )?.groups?.token
    ).pipe(Option.getOrThrow);

    const cookie = cookieFrom(
      await app.call("/api/auth/magic-link/redeem", { body: { token } })
    );

    const me = await app.call("/api/auth/me", { cookie });

    return { cookie, id: decodeMe(await me.json()).user.id };
  };

  const ana = await signIn("ana@example.com");
  const ben = await signIn("ben@example.com");

  const created = await app.call("/api/venues", {
    cookie: ana.cookie,
    body: {
      name: "Rack & Roll",
      settings: Schema.encodeSync(VenueSettings)(suggestedVenueSettings),
      tableTypes: [{ name: "Regular", tables: ["1", "2"], hourlyRate: 30_000 }],
    },
  });

  const { venue } = Schema.decodeUnknownSync(Membership)(await created.json());
  const venueObject = app.venueObject(venue.id);

  await venueObject.alarm();

  const body: MessageBody = decodeBody(venueObject.queue.sends.flat()[0]);

  /** Opens the list, signed out or with a cookie. */
  const list = async (cookie?: string) =>
    await app.call(
      "/api/operator/dead-letters",
      cookie === undefined ? {} : { cookie }
    );

  /** Presses Replay, signed out or with a cookie. */
  const replay = async (id: string, cookie?: string) =>
    await app.call(
      `/api/operator/dead-letters/${id}/replay`,
      cookie === undefined ? { method: "POST" } : { method: "POST", cookie }
    );

  return { app, operators, ana, ben, body, list, replay };
};

type World = Awaited<ReturnType<typeof setUp>>;

/**
 * A consumer over the app's D1 with one Handler that wants
 * `VenueCreated.v2` and counts each Event in a `tally` table, so a repeat
 * shows as a second row. While `broken.now` is true it fails instead.
 */
const tallying = (world: World) => {
  world.app.sqlite.exec("CREATE TABLE tally (event_id TEXT NOT NULL)");

  const broken = { now: false };

  const make = (d1: D1Client.D1Client): Handler => ({
    name: "tally",
    wants: new Set<VenueEvent["type"]>(["VenueCreated.v2"]),
    handle: (event) =>
      broken.now
        ? Effect.fail(new HandlerFailed({ message: "Broken on purpose" }))
        : Effect.succeed([
            d1`INSERT INTO tally (event_id) VALUES (${event.id})`,
          ]),
  });

  return {
    consumer: makeConsumer(world.app.database, (d1) => [make(d1)]),
    broken,
  };
};

/** How many times the tally Handler's writes committed, per Event. */
const tallyOf = (world: World) =>
  world.app.sqlite
    .prepare("SELECT COUNT(*) AS times FROM tally GROUP BY event_id")
    .all()
    .map((row) => ({ ...row }));

const handledOf = (world: World) =>
  world.app.sqlite
    .prepare("SELECT event_id, handler FROM handled_events ORDER BY event_id")
    .all()
    .map((row) => ({ ...row }));

/** Stores `body` as a dead letter, as the dead-letter queue's consumer does. */
const killed = async (world: World, body: MessageBody) => {
  await makeConsumer(world.app.database, () => []).receiveDead(delivery(body));
};

/** The operator page's list, as Ana, who must be an Operator. */
const pageOf = async (world: World) => {
  const response = await world.list(world.ana.cookie);

  expect(response.status).toBe(200);

  return decodeLetters(await response.json());
};

const lettersOf = async (world: World) => {
  const { letters } = await pageOf(world);

  return letters;
};

/** The id of the newest dead letter. */
const newestId = async (world: World) => {
  const [letter] = await lettersOf(world);

  return letter?.id ?? "";
};

describe("The operator page", () => {
  it("is 404 for everyone while no Operator is set", async () => {
    const world = await setUp();
    await killed(world, world.body);

    const answers = await Promise.all([
      world.list(),
      world.list(world.ana.cookie),
      world.replay(unknownId, world.ana.cookie),
    ]);

    expect(answers.map((response) => response.status)).toStrictEqual([
      404, 404, 404,
    ]);
  });

  it("opens only for a User whose id is listed, and is 404 for the rest", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);

    const [signedOut, ben, ana] = await Promise.all([
      world.list(),
      world.list(world.ben.cookie),
      world.list(world.ana.cookie),
    ]);

    const [signedOutBody, benBody] = await Promise.all([
      signedOut.text(),
      ben.text(),
    ]);

    expect([signedOut.status, ben.status, ana.status]).toStrictEqual([
      404, 404, 200,
    ]);
    // Signed out or signed in, the answer is the same: no hint the page exists.
    expect(benBody).toBe(signedOutBody);
  });

  it("is 404 on replay for anyone else, whatever the id", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);
    await killed(world, world.body);
    const id = await newestId(world);

    const answers = await Promise.all([
      world.replay(id, world.ben.cookie),
      world.replay("not-an-id", world.ben.cookie),
      world.replay(id),
    ]);

    expect(answers.map((response) => response.status)).toStrictEqual([
      404, 404, 404,
    ]);
    expect(world.app.replays).toStrictEqual([]);
  });

  it("lists the dead letters, newest first, with what each holds", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);
    await killed(world, world.body);
    await killed(world, { not: "a message" });
    world.app.sqlite.exec(
      "UPDATE failed_messages SET dead_at = '2026-12-12T01:00:00.000Z' WHERE venue_id IS NOT NULL"
    );
    world.app.sqlite.exec(
      "UPDATE failed_messages SET dead_at = '2026-12-12T02:00:00.000Z' WHERE venue_id IS NULL"
    );

    const { letters, more } = await pageOf(world);
    const sent = decodeSummary(world.body);

    expect(more).toBeFalsy();
    expect(letters.map((letter) => letter.venueId)).toStrictEqual([
      Option.none(),
      Option.some(sent.venueId),
    ]);
    expect(letters[1]).toMatchObject({
      events: sent.events.length,
      eventTypes: [...new Set(sent.events.map((event) => event.type))],
      firstEventId: Option.some(sent.events[0]?.id),
      lastEventId: Option.some(sent.events.at(-1)?.id),
      attempts: Option.none(),
      error: Option.none(),
      replayedAt: Option.none(),
    });
  });

  it("shows the 50 newest, and says there are more", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);

    for (let n = 0; n < 51; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one dead letter at a time
      await killed(world, { not: "a message", n });
    }

    const { letters, more } = await pageOf(world);

    expect([letters.length, more]).toStrictEqual([50, true]);
  });
});

describe("Replay", () => {
  it("sends the message to qulo-events again and marks it replayed", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);
    await killed(world, world.body);

    const response = await world.replay(
      await newestId(world),
      world.ana.cookie
    );

    const replayed = decodeLetter(await response.json());

    expect(response.status).toBe(200);
    expect(world.app.replays).toStrictEqual([world.body]);
    expect(replayed.replayedBy).toStrictEqual(Option.some(world.ana.id));
    expect(Option.isSome(replayed.replayedAt)).toBeTruthy();
    await expect(lettersOf(world)).resolves.toStrictEqual([replayed]);
  });

  it("refuses a second replay, and sends nothing", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);
    await killed(world, world.body);
    const id = await newestId(world);

    await world.replay(id, world.ana.cookie);
    const again = await world.replay(id, world.ana.cookie);

    expect(again.status).toBe(409);
    expect(world.app.replays).toHaveLength(1);
  });

  it("is 404 for a dead letter that doesn't exist", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);

    const answers = await Promise.all([
      world.replay(unknownId, world.ana.cookie),
      world.replay("not-an-id", world.ana.cookie),
    ]);

    expect(answers.map((response) => response.status)).toStrictEqual([
      404, 404,
    ]);
  });

  it("changes nothing when the queue refuses: it can be tried again", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);
    await killed(world, world.body);
    const before = await lettersOf(world);
    const id = await newestId(world);

    world.app.replayOutage.sends = true;
    const refused = await world.replay(id, world.ana.cookie);

    expect(refused.status).toBe(503);
    await expect(lettersOf(world)).resolves.toStrictEqual(before);

    world.app.replayOutage.sends = false;
    const retried = await world.replay(id, world.ana.cookie);

    expect(retried.status).toBe(200);
    expect(world.app.replays).toHaveLength(1);
  });

  it("changes nothing for a message that was already handled", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);
    const { consumer } = tallying(world);

    await consumer.receive(delivery(world.body));
    const before = { tally: tallyOf(world), handled: handledOf(world) };
    await killed(world, world.body);
    await world.replay(await newestId(world), world.ana.cookie);

    const [replayed = null] = world.app.replays;
    const message = await consumer.receive(delivery(replayed));

    expect(message.retries).toStrictEqual([]);
    expect(before.tally).toStrictEqual([{ times: 1 }]);
    expect({ tally: tallyOf(world), handled: handledOf(world) }).toStrictEqual(
      before
    );
  });

  it("gets a message that failed every try handled, once", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);
    const { consumer, broken } = tallying(world);

    broken.now = true;

    for (const attempts of [1, 2, 3, 4, 5]) {
      // oxlint-disable-next-line no-await-in-loop -- each try after the last
      await consumer.receive(delivery(world.body, attempts));
    }

    await consumer.receiveDead(delivery(world.body));
    const [letter] = await lettersOf(world);

    expect(letter?.attempts).toStrictEqual(Option.some(5));
    expect(Option.getOrElse(letter?.error ?? Option.none(), () => "")).toMatch(
      /Broken on purpose$/u
    );

    // Fixed, then replayed: the Handler runs once.
    broken.now = false;
    await world.replay(letter?.id ?? "", world.ana.cookie);
    const [replayed = null] = world.app.replays;
    await consumer.receive(delivery(replayed));

    expect(tallyOf(world)).toStrictEqual([{ times: 1 }]);

    // A dead letter stays listed, marked replayed.
    const [after] = await lettersOf(world);

    expect(Option.isSome(after?.replayedAt ?? Option.none())).toBeTruthy();
  });

  it("lists a replayed message again when it fails every try again", async () => {
    const world = await setUp();
    world.operators.push(world.ana.id);
    await killed(world, world.body);
    const id = await newestId(world);

    await world.replay(id, world.ana.cookie);
    await killed(world, world.body);
    const [again] = await lettersOf(world);
    const replayedAgain = await world.replay(id, world.ana.cookie);

    expect(again?.replayedAt).toStrictEqual(Option.none());
    expect(replayedAgain.status).toBe(200);
  });
});

describe("OPERATOR_USER_IDS", () => {
  it("lists User ids separated by commas, and is empty unset", async () => {
    await expect(readOperators({})).resolves.toStrictEqual([]);
    await expect(
      readOperators({ OPERATOR_USER_IDS: "" })
    ).resolves.toStrictEqual([]);
    await expect(
      readOperators({ OPERATOR_USER_IDS: " user-a, user-b ,," })
    ).resolves.toStrictEqual(["user-a", "user-b"]);
  });
});
