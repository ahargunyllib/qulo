import {
  Board,
  boardClosed,
  BoardPushJson,
  estimateAt,
  StartedSession,
} from "@qulo/api";
import {
  Membership,
  suggestedVenueSettings,
  User,
  VenueSettings,
  weekdays,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { seedMember } from "./support/members.ts";
import type { BoardSocketStandIn } from "./support/venue-object.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodePush = Schema.decodeUnknownSync(BoardPushJson);
const decodeBoard = Schema.decodeUnknownSync(Board);
const decodeStarted = Schema.decodeUnknownSync(StartedSession);

/** The worked example's rates: Rp30,000 from 10:00 to 18:00, else Rp40,000. */
const dayAndNight = [
  { days: weekdays, start: 10 * 60, end: 18 * 60, hourlyRate: 30_000 },
  { days: weekdays, start: 18 * 60, end: 10 * 60, hourlyRate: 40_000 },
];

/** The Board in a socket's last message. */
const lastBoard = (socket: BoardSocketStandIn) => {
  const text = socket.received.at(-1);

  if (text === undefined) {
    throw new Error("The socket got nothing");
  }

  return decodePush(text).board;
};

/** Each Table on a socket's last Board as `name status`, in order. */
const statusesOn = (socket: BoardSocketStandIn) =>
  lastBoard(socket).tables.map((table) => `${table.name} ${table.status}`);

/** The id of the Table of this name on a socket's last Board. */
const tableId = (name: string, socket: BoardSocketStandIn) => {
  const found = lastBoard(socket).tables.find((table) => table.name === name);

  if (found === undefined) {
    throw new Error(`No Table named ${name}`);
  }

  return found.id;
};

/** Statements that read what the Board is built from. */
const boardReads = (statements: readonly string[]) =>
  statements.filter((statement) => statement.includes("FROM segments")).length;

/**
 * Ana signs in and creates a Venue with Regular Tables 1 to 4 at Rp30,000 an
 * hour, in Asia/Jakarta. Budi is a Member with the Cashier Role.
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

  const userId = async (cookie: string) => {
    const response = await app.call("/api/auth/me", { cookie });

    return Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
      await response.json()
    ).user.id;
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

  const budi = await signIn("budi@example.com");
  const budiId = await userId(budi);

  seedMember({
    venueObject: venueObject.sqlite,
    d1: app.sqlite,
    venueId: venue.id,
    userId: budiId,
    roleName: "Cashier",
  });

  /** Opens a Board socket for this cookie, which must open, and answers it. */
  const watch = async (cookie: string) => {
    const before = venueObject.sockets.length;
    const response = await app.openBoard(venue.id, { cookie });

    expect(response.status).toBe(200);

    const socket = venueObject.sockets[before];

    if (socket === undefined) {
      throw new Error("No socket opened");
    }

    return socket;
  };

  const start = async (table: string, cookie = ana) => {
    const response = await app.call(`${base}/sessions`, {
      cookie,
      body: { tableId: table },
    });

    expect(response.status).toBe(200);

    return decodeStarted(await response.json());
  };

  return {
    app,
    venue,
    venueObject,
    base,
    ana,
    budi,
    budiId,
    signIn,
    watch,
    start,
  };
};

describe("the live Board", () => {
  it("opens for a Member and sends the whole Board first", async () => {
    const { watch, ana } = await venueOfAna();

    const socket = await watch(ana);

    expect(socket.received).toHaveLength(1);
    expect(statusesOn(socket)).toStrictEqual([
      "1 free",
      "2 free",
      "3 free",
      "4 free",
    ]);
    expect(socket.closed).toBeNull();
  });

  it("refuses a browser that isn't signed in, or a User who isn't a Member", async () => {
    const { app, venue, venueObject, signIn } = await venueOfAna();

    const anonymous = await app.openBoard(venue.id);
    const cici = await signIn("cici@example.com");
    const stranger = await app.openBoard(venue.id, { cookie: cici });

    const forged = await app.openBoard(venue.id, {
      cookie: "qulo_auth=not-a-token",
    });

    expect(anonymous.status).toBe(401);
    expect(forged.status).toBe(401);
    // The same answer as a Venue that doesn't exist.
    expect(stranger.status).toBe(404);
    expect(venueObject.sockets).toHaveLength(0);
  });

  it("refuses a handshake from another site's page, or a plain request", async () => {
    const { app, venue, venueObject, ana } = await venueOfAna();

    const elsewhere = await app.openBoard(venue.id, {
      cookie: ana,
      origin: "https://evil.example",
    });

    const plain = await app.call(`/api/venues/${venue.id}/board/live`, {
      cookie: ana,
    });

    expect(elsewhere.status).toBe(403);
    expect(plain.status).toBe(426);
    expect(venueObject.sockets).toHaveLength(0);
  });

  it("checks the membership again in the VenueObject", async () => {
    const { app, venue, venueObject, budi, budiId } = await venueOfAna();

    // D1 still lists Budi, but the VenueObject's own tables don't.
    venueObject.sqlite
      .prepare("DELETE FROM members WHERE user_id = ?")
      .run(budiId);

    const refused = await app.openBoard(venue.id, { cookie: budi });

    expect(refused.status).toBe(403);
    expect(venueObject.sockets).toHaveLength(0);
  });

  it("pushes a start on one tablet to every other tablet", async () => {
    const { watch, ana, budi, start } = await venueOfAna();

    const anasTablet = await watch(ana);
    const budisTablet = await watch(budi);

    // Budi starts from his tablet over HTTP. The push goes out before the
    // start answers, so every tablet has it by then.
    await start(tableId("2", budisTablet), budi);

    for (const tablet of [anasTablet, budisTablet]) {
      expect(tablet.received).toHaveLength(2);
      expect(statusesOn(tablet)).toStrictEqual([
        "1 free",
        "2 playing",
        "3 free",
        "4 free",
      ]);
    }
  });

  it("pushes a stop, and a Table's change", async () => {
    const { app, base, watch, ana, start } = await venueOfAna();

    const tablet = await watch(ana);
    const started = await start(tableId("1", tablet));

    await app.call(`${base}/sessions/${started.sessionId}/stop`, {
      cookie: ana,
      method: "POST",
    });

    expect(statusesOn(tablet)[0]).toBe("1 free");
    expect(lastBoard(tablet).awaitingPayment).toHaveLength(1);

    const renamed = await app.call(`${base}/tables/${tableId("4", tablet)}`, {
      cookie: ana,
      method: "PUT",
      body: {
        name: "VIP 4",
        tableTypeId: lastBoard(tablet).tableTypes[0]?.id,
      },
    });

    expect(renamed.status).toBe(200);
    expect(statusesOn(tablet).at(-1)).toBe("VIP 4 free");
  });

  it("sends the whole Board again to a tablet that reconnects", async () => {
    const { watch, ana, budi, start } = await venueOfAna();

    const first = await watch(budi);
    const tableThree = tableId("3", first);

    // Budi's tablet drops. Ana starts Table 3 meanwhile.
    first.closed = { code: 1006, reason: "Wi-Fi dropped" };
    await start(tableThree, ana);

    expect(first.received).toHaveLength(1);

    const again = await watch(budi);

    expect(again.received).toHaveLength(1);
    expect(statusesOn(again)).toStrictEqual([
      "1 free",
      "2 free",
      "3 playing",
      "4 free",
    ]);
  });

  it("closes a removed Member's socket and keeps the others", async () => {
    const { app, base, watch, ana, budi, budiId } = await venueOfAna();

    const anasTablet = await watch(ana);
    const budisTablet = await watch(budi);

    const removed = await app.call(`${base}/members/${budiId}`, {
      cookie: ana,
      method: "DELETE",
    });

    expect(removed.status).toBe(204);
    expect(budisTablet.closed?.code).toBe(boardClosed.notAllowed);
    expect(anasTablet.closed).toBeNull();
    // The Board didn't change, so nothing was pushed.
    expect(anasTablet.received).toHaveLength(1);
  });

  it("keeps a Member's socket open when their Role changes, since any Member may see the Board", async () => {
    const { app, base, venueObject, watch, ana, budi, budiId } =
      await venueOfAna();

    const budisTablet = await watch(budi);

    const admin = venueObject.sqlite
      .prepare("SELECT id FROM roles WHERE name = 'Admin'")
      .get();

    const changed = await app.call(`${base}/members/${budiId}/role`, {
      cookie: ana,
      method: "PUT",
      body: { roleId: String(admin?.id) },
    });

    expect(changed.status).toBe(204);
    expect(budisTablet.closed).toBeNull();
  });

  it("closes every socket when the Venue is deleted", async () => {
    const { app, base, venue, watch, ana, budi } = await venueOfAna();

    const anasTablet = await watch(ana);
    const budisTablet = await watch(budi);

    const deleted = await app.call(base, {
      cookie: ana,
      method: "DELETE",
      body: { name: venue.name },
    });

    expect(deleted.status).toBe(204);
    expect(anasTablet.closed?.code).toBe(boardClosed.venueGone);
    expect(budisTablet.closed?.code).toBe(boardClosed.venueGone);

    const again = await app.openBoard(venue.id, { cookie: budi });

    expect(again.status).toBe(404);
  });

  it("builds the Board from SQLite once per change, and serves reads and reconnects from memory", async () => {
    const { app, base, venueObject, watch, ana, budi, start } =
      await venueOfAna();

    const anasTablet = await watch(ana);
    const afterFirst = boardReads(venueObject.statements);

    expect(afterFirst).toBeGreaterThan(0);

    // A second tablet and an HTTP read come from memory.
    await watch(budi);
    await app.call(`${base}/board`, { cookie: ana });

    expect(boardReads(venueObject.statements)).toBe(afterFirst);

    // A start changes the Board: it is built again, once, and pushed.
    await start(tableId("1", anasTablet));
    const afterStart = boardReads(venueObject.statements);

    expect(afterStart).toBeGreaterThan(afterFirst);

    await app.call(`${base}/board`, { cookie: ana });
    await watch(budi);

    expect(boardReads(venueObject.statements)).toBe(afterStart);

    // Hibernation drops the memory: the next read builds it again.
    await venueObject.hibernate();
    await app.call(`${base}/board`, { cookie: ana });

    expect(boardReads(venueObject.statements)).toBeGreaterThan(afterStart);
  });

  it("doesn't build the Board after a Command when no tablet watches", async () => {
    const { app, base, venueObject, ana } = await venueOfAna();

    const read = await app.call(`${base}/board`, { cookie: ana });

    const { tables } = Schema.decodeUnknownSync(
      Schema.Struct({
        tables: Schema.Array(Schema.Struct({ id: Schema.String })),
      })
    )(await read.json());

    const before = boardReads(venueObject.statements);

    await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: tables[0]?.id },
    });

    // The start's own check reads `segments`, but no Board is built.
    expect(boardReads(venueObject.statements)).toBe(before + 1);
  });

  it("lets a tablet price a running Session as the server does, as time passes", async () => {
    const { app, base, venueObject, watch, ana, start } = await venueOfAna();

    const tablet = await watch(ana);
    const regular = lastBoard(tablet).tableTypes[0]?.id;

    const saved = await app.call(`${base}/table-types/${regular}/rate-rules`, {
      cookie: ana,
      method: "PUT",
      body: { weekly: dayAndNight },
    });

    expect(saved.status).toBe(200);

    // 17:30 in Jakarta.
    venueObject.clock.set("2026-12-11T10:30:00Z");
    await start(tableId("1", tablet));

    const pushed = lastBoard(tablet);

    const session = Option.getOrThrow(
      pushed.tables[0]?.session ?? Option.none()
    );

    // At 18:47 the tablet prices Rp55,000 with no new push, as the product
    // example says, and as the server's own read does then.
    const at1847 = DateTime.makeUnsafe("2026-12-11T11:47:00Z");

    venueObject.clock.set(at1847);
    const read = await app.call(`${base}/board`, { cookie: ana });

    const server = decodeBoard(await read.json());

    const serverSession = Option.getOrThrow(
      server.tables[0]?.session ?? Option.none()
    );

    expect(estimateAt(pushed, session, at1847).amount).toBe(55_000);
    expect(serverSession.estimate).toBe(55_000);
  });

  it("pushes a new Package to the start picker, and shows Time's up from memory when it runs out", async () => {
    const { app, base, venueObject, watch, ana, budi } = await venueOfAna();

    const anasTablet = await watch(ana);
    const budisTablet = await watch(budi);
    const regular = lastBoard(anasTablet).tableTypes[0]?.id;

    const offered = await app.call(`${base}/packages`, {
      cookie: ana,
      body: {
        tableTypeId: regular,
        name: "2 hours",
        minutes: 120,
        price: 50_000,
        hourlyRate: 20_000,
      },
    });

    expect(offered.status).toBe(200);
    expect(
      lastBoard(budisTablet).packages.map((found) => found.name)
    ).toStrictEqual(["2 hours"]);

    const packageId = lastBoard(budisTablet).packages[0]?.id;

    venueObject.clock.set("2026-12-11T09:00:00Z");
    await app.call(`${base}/sessions`, {
      cookie: ana,
      body: { tableId: tableId("1", anasTablet), packageId },
    });

    const builds = boardReads(venueObject.statements);

    // Two hours later the Package runs out. No Command ran, so the read
    // comes from memory, and still says Time's up.
    venueObject.clock.set("2026-12-11T11:00:00Z");
    const read = await app.call(`${base}/board`, { cookie: ana });
    const board = decodeBoard(await read.json());

    expect(board.tables.map((table) => table.status)).toStrictEqual([
      "times-up",
      "free",
      "free",
      "free",
    ]);
    expect(boardReads(venueObject.statements)).toBe(builds);
  });

  it("pushes a Reserved flag, and its clear when a Session starts there", async () => {
    const { app, base, watch, ana, budi, start } = await venueOfAna();

    await watch(ana);
    const budisTablet = await watch(budi);
    const two = tableId("2", budisTablet);

    /** Table 2's note on Budi's last Board, or `none` when it isn't Reserved. */
    const noteOnTwo = () =>
      Option.match(
        lastBoard(budisTablet).tables.find((table) => table.id === two)
          ?.reservation ?? Option.none(),
        {
          onNone: () => "none",
          onSome: (reservation) => Option.getOrElse(reservation.note, () => ""),
        }
      );

    const reserved = await app.call(`${base}/tables/${two}/reservation`, {
      cookie: ana,
      body: { note: "Budi, 20:00" },
      method: "PUT",
    });

    expect(reserved.status).toBe(200);
    expect(noteOnTwo()).toBe("Budi, 20:00");

    await start(two);

    expect(noteOnTwo()).toBe("none");
    expect(statusesOn(budisTablet)[1]).toBe("2 playing");
  });

  it("pushes a move, with the Reserved flag of the Table it moves to cleared", async () => {
    const { app, base, watch, ana, budi, start } = await venueOfAna();

    const budisTablet = await watch(budi);
    const three = tableId("3", budisTablet);
    const started = await start(tableId("1", budisTablet));

    await app.call(`${base}/tables/${three}/reservation`, {
      cookie: ana,
      body: { note: "Budi, 20:00" },
      method: "PUT",
    });

    const moved = await app.call(`${base}/sessions/${started.sessionId}/move`, {
      cookie: ana,
      body: { tableId: three },
    });

    expect(moved.status).toBe(200);
    expect(statusesOn(budisTablet)).toStrictEqual([
      "1 free",
      "2 free",
      "3 playing",
      "4 free",
    ]);
    expect(
      lastBoard(budisTablet).tables.map((table) =>
        Option.isSome(table.reservation)
      )
    ).toStrictEqual([false, false, false, false]);
  });
});
