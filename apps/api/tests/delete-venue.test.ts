/// <reference types="node" />
import { setTimeout as sleep } from "node:timers/promises";

import {
  Membership,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";

import * as Cleanup from "../src/cleanup/handler.ts";
import * as Mailer from "../src/mail/mailer.ts";
import { cookieFrom, makeApp } from "./support/app.ts";
import { deliverOutbox, makeConsumer } from "./support/consumer.ts";
import { seedMember } from "./support/members.ts";

/** Every Venue setting at its suggested answer, as setup sends them. */
const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const decodeMembership = Schema.decodeUnknownSync(Membership);
const decodeMemberships = Schema.decodeUnknownSync(Schema.Array(Membership));

const tokenIn = (pattern: RegExp, text: string) =>
  Option.fromNullishOr(pattern.exec(text)?.groups?.token).pipe(
    Option.getOrThrow
  );

/**
 * Ana creates Rack & Roll, so she is its Owner. Budi is its Admin, Cici its
 * Cashier, and there is one pending Invite.
 */
const venueOfAna = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  const signIn = async (email: string) => {
    await app.call("/api/auth/magic-link", { body: { email } });

    const token = tokenIn(
      /sign-in\/link\?token=(?<token>[\w-]+)/u,
      mail.sent.at(-1)?.text ?? ""
    );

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
    body: { name: "Rack & Roll", settings: suggested, tableTypes: [] },
  });

  const { venue } = decodeMembership(await created.json());
  const venueObject = app.venueObject(venue.id);
  const base = `/api/venues/${venue.id}`;

  const roleId = (name: string) =>
    String(
      venueObject.sqlite
        .prepare("SELECT id FROM roles WHERE name = ?")
        .get(name)?.id
    );

  const memberWith = async (email: string, roleName: string) => {
    const cookie = await signIn(email);
    const id = await userId(cookie);

    seedMember({
      venueObject: venueObject.sqlite,
      d1: app.sqlite,
      venueId: venue.id,
      userId: id,
      roleName,
    });

    return { cookie, id };
  };

  const budi = await memberWith("budi@example.com", "Admin");
  const cici = await memberWith("cici@example.com", "Cashier");

  const invited = await app.call(`${base}/invites`, {
    cookie: ana,
    body: { email: "dodi@example.com", roleId: roleId("Cashier") },
  });

  const { link } = Schema.decodeUnknownSync(
    Schema.Struct({ link: Schema.String })
  )(await invited.json());

  const inviteToken = tokenIn(/invite\?token=(?<token>[\w-]+)/u, link);

  const deleteVenue = async (cookie: string, name: string) =>
    await app.call(base, { cookie, method: "DELETE", body: { name } });

  /** How many rows of each table D1 holds for the Venue. */
  const count = (query: string) =>
    Number(app.sqlite.prepare(query).get(venue.id)?.count);

  const d1Rows = () => ({
    venues: count("SELECT COUNT(*) AS count FROM venues WHERE id = ?"),
    memberships: count(
      "SELECT COUNT(*) AS count FROM memberships WHERE venue_id = ?"
    ),
    invites: count("SELECT COUNT(*) AS count FROM invites WHERE venue_id = ?"),
    roles: count("SELECT COUNT(*) AS count FROM roles WHERE venue_id = ?"),
  });

  /** Whether D1's `venues` row says the Venue is deleted. */
  const markedDeleted = () =>
    count(
      "SELECT COUNT(*) AS count FROM venues WHERE id = ? AND deleted_at IS NOT NULL"
    ) === 1;

  // The queue consumer with the cleanup Handler, over the same D1.
  const consumer = makeConsumer(app.database, (client) => [
    Cleanup.make(client),
  ]);

  /** Sends the Venue's Events on, as its alarm does, to the cleanup Handler. */
  const cleanUp = async () => await deliverOutbox(venueObject, consumer);

  /** The tables left in the VenueObject's storage. */
  const storedTables = () =>
    venueObject.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name));

  const venuesOf = async (cookie: string) => {
    const response = await app.call("/api/venues", { cookie });

    return decodeMemberships(await response.json());
  };

  return {
    app,
    signIn,
    venue,
    venueObject,
    base,
    ana,
    budi,
    cici,
    inviteId: () =>
      String(venueObject.sqlite.prepare("SELECT id FROM invites").get()?.id),
    inviteToken,
    roleId,
    deleteVenue,
    d1Rows,
    markedDeleted,
    cleanUp,
    storedTables,
    venuesOf,
  };
};

const noRows = { venues: 0, memberships: 0, invites: 0, roles: 0 };

/** The status of each response. */
const statusesOf = async (calls: readonly Promise<Response>[]) =>
  await Promise.all(
    calls.map(async (call) => {
      const response = await call;

      return response.status;
    })
  );

/** The status and body of a response. */
const answerOf = async (response: Response) => ({
  status: response.status,
  body: Schema.decodeUnknownSync(Schema.Unknown)(await response.json()),
});

/** Ana deletes her Venue while every D1 batch fails. */
const deletedInOutage = async () => {
  const venue = await venueOfAna();

  venue.app.d1Outage.batches = true;

  const response = await venue.deleteVenue(venue.ana, "Rack & Roll");

  return { ...venue, response };
};

/** The types of the Events still behind. */
const behind = (venue: Awaited<ReturnType<typeof deletedInOutage>>) =>
  venue.venueObject.sqlite
    .prepare(
      "SELECT e.type FROM d1_behind b JOIN events e ON e.id = b.event_id"
    )
    .all()
    .map((row) => String(row.type));

/** Every D1 row the Venue had before the delete. */
const allRows = { venues: 1, memberships: 3, invites: 1, roles: 2 };

describe("Delete Venue", () => {
  it("marks the Venue deleted in D1, sends its Events, then erases its storage", async () => {
    const {
      deleteVenue,
      ana,
      d1Rows,
      markedDeleted,
      storedTables,
      venueObject,
    } = await venueOfAna();

    expect({ d1: d1Rows(), marked: markedDeleted() }).toStrictEqual({
      d1: allRows,
      marked: false,
    });

    // Spaces around the typed name don't count.
    const response = await deleteVenue(ana, "  Rack & Roll ");

    expect(response.status).toBe(204);
    // The rows wait for the cleanup Handler, and the storage until the
    // queue has VenueDeleted.v1.
    expect({
      d1: d1Rows(),
      marked: markedDeleted(),
      erased: venueObject.erased(),
    }).toStrictEqual({ d1: allRows, marked: true, erased: false });

    await venueObject.alarm();

    expect(
      venueObject.queue
        .messages()
        .flatMap((message) => message.events)
        .at(-1)?.type
    ).toBe("VenueDeleted.v1");
    expect({
      tables: storedTables(),
      erased: venueObject.erased(),
      alarms: venueObject.alarms,
    }).toStrictEqual({ tables: [], erased: true, alarms: [] });
  });

  it("erases the Venue's D1 rows through the cleanup Handler", async () => {
    const { deleteVenue, ana, d1Rows, cleanUp } = await venueOfAna();

    await deleteVenue(ana, "Rack & Roll");
    const deliveries = await cleanUp();

    expect({
      d1: d1Rows(),
      retries: deliveries.flatMap((delivered) => delivered.retries),
    }).toStrictEqual({ d1: noRows, retries: [] });
  });

  it("refuses a Member who isn't the Owner, even one with every Permission", async () => {
    const { deleteVenue, budi, cici, d1Rows } = await venueOfAna();

    const answers = await Promise.all(
      [budi, cici].map(
        async (member) =>
          await answerOf(await deleteVenue(member.cookie, "Rack & Roll"))
      )
    );

    expect(answers).toMatchObject([
      { status: 403, body: { reason: "owner-only" } },
      { status: 403, body: { reason: "owner-only" } },
    ]);
    expect(d1Rows().venues).toBe(1);
  });

  it("refuses a User who isn't a Member with a 404", async () => {
    const { deleteVenue, signIn, d1Rows } = await venueOfAna();
    const stranger = await signIn("eko@example.com");

    const response = await deleteVenue(stranger, "Rack & Roll");

    expect(response.status).toBe(404);
    expect(d1Rows().venues).toBe(1);
  });

  it.each(["Rack and Roll", "rack & roll", ""])(
    "deletes nothing when the Owner types %j",
    async (typed) => {
      const { deleteVenue, ana, d1Rows, venueObject } = await venueOfAna();

      const response = await deleteVenue(ana, typed);

      await expect(answerOf(response)).resolves.toStrictEqual({
        status: 400,
        body: { _tag: "VenueNameMismatch" },
      });
      expect(d1Rows().venues).toBe(1);
      expect({
        erased: venueObject.erased(),
        deletedAt: venueObject.sqlite
          .prepare("SELECT deleted_at FROM venue")
          .get()?.deleted_at,
      }).toStrictEqual({ erased: false, deletedAt: null });
    }
  );

  it("answers a repeat delete with 404", async () => {
    const { deleteVenue, ana } = await venueOfAna();

    await deleteVenue(ana, "Rack & Roll");
    const again = await deleteVenue(ana, "Rack & Roll");

    expect(again.status).toBe(404);
  });

  it("answers every Command and read after it with 404", async () => {
    const { app, base, ana, budi, cici, deleteVenue, roleId, inviteId } =
      await venueOfAna();

    const cashier = roleId("Cashier");
    const invite = inviteId();

    await deleteVenue(ana, "Rack & Roll");

    const everyCall = (cookie: string) => [
      app.call(base, { cookie }),
      app.call(`${base}/settings`, { cookie }),
      app.call(`${base}/settings`, { cookie, method: "PUT", body: suggested }),
      app.call(`${base}/invites`, { cookie }),
      app.call(`${base}/invites`, {
        cookie,
        body: { email: "eko@example.com", roleId: cashier },
      }),
      app.call(`${base}/invites/${invite}`, { cookie, method: "DELETE" }),
      app.call(`${base}/roles`, { cookie }),
      app.call(`${base}/roles`, {
        cookie,
        body: { name: "Waiter", permissions: [] },
      }),
      app.call(`${base}/roles/${cashier}`, {
        cookie,
        method: "PUT",
        body: { name: "Kasir", permissions: [] },
      }),
      app.call(`${base}/roles/${cashier}`, { cookie, method: "DELETE" }),
      app.call(`${base}/members`, { cookie }),
      app.call(`${base}/members/${cici.id}/role`, {
        cookie,
        method: "PUT",
        body: { roleId: cashier },
      }),
      app.call(`${base}/members/${cici.id}`, { cookie, method: "DELETE" }),
      app.call(`${base}/leave`, { cookie, method: "POST" }),
      app.call(`${base}/owner`, {
        cookie,
        body: { to: cici.id, keepRoleId: cashier },
      }),
      deleteVenue(cookie, "Rack & Roll"),
    ];

    const calls = [...everyCall(ana), ...everyCall(budi.cookie)];

    await expect(statusesOf(calls)).resolves.toStrictEqual(
      calls.map(() => 404)
    );
  });

  it("lists no Venue for its Members at once, and its Invite link stops working", async () => {
    const { app, ana, budi, signIn, inviteToken, venuesOf, deleteVenue } =
      await venueOfAna();

    // No Event has reached the cleanup Handler yet.
    await deleteVenue(ana, "Rack & Roll");

    await expect(venuesOf(ana)).resolves.toStrictEqual([]);
    await expect(venuesOf(budi.cookie)).resolves.toStrictEqual([]);

    const dodi = await signIn("dodi@example.com");

    const answers = await Promise.all(
      ["/api/invites/preview", "/api/invites/accept"].map(
        async (path) =>
          await answerOf(
            await app.call(path, { cookie: dodi, body: { token: inviteToken } })
          )
      )
    );

    expect(answers).toMatchObject([
      { status: 400, body: { problem: "unknown" } },
      { status: 400, body: { problem: "unknown" } },
    ]);
  });

  it("lets the former Owner create a new Venue at once", async () => {
    const { app, ana, deleteVenue, venuesOf } = await venueOfAna();

    await deleteVenue(ana, "Rack & Roll");

    const created = await app.call("/api/venues", {
      cookie: ana,
      body: { name: "Cue Club", settings: suggested, tableTypes: [] },
    });

    expect(created.status).toBe(200);

    const venues = await venuesOf(ana);

    expect(
      venues.map((membership) => ({
        name: membership.venue.name,
        role: membership.role.name,
      }))
    ).toStrictEqual([{ name: "Cue Club", role: "Owner" }]);
  });

  describe("when the D1 delete fails", () => {
    it("deletes the Venue, and keeps D1 and the storage for the alarm", async () => {
      const venue = await deletedInOutage();

      expect(venue.response.status).toBe(204);
      expect({
        marked: venue.markedDeleted(),
        erased: venue.venueObject.erased(),
        behind: behind(venue),
      }).toStrictEqual({
        marked: false,
        erased: false,
        behind: ["VenueDeleted.v1"],
      });
    });

    it("refuses every Command while D1 still lists the Venue, and writes nothing", async () => {
      const { app, base, ana, cici, roleId, venueObject } =
        await deletedInOutage();

      const statuses = await statusesOf([
        app.call(`${base}/settings`, { cookie: ana }),
        app.call(`${base}/members/${cici.id}/role`, {
          cookie: ana,
          method: "PUT",
          body: { roleId: roleId("Admin") },
        }),
      ]);

      expect(statuses).toStrictEqual([404, 404]);
      expect(
        venueObject.sqlite
          .prepare("SELECT COUNT(*) AS count FROM events WHERE type = ?")
          .get("MemberRoleChanged.v1")?.count
      ).toBe(0);
    });

    it("finishes from the alarm once D1 is back", async () => {
      const { app, d1Rows, markedDeleted, cleanUp, venueObject } =
        await deletedInOutage();

      // D1 is still down: the alarm tries again later.
      await venueObject.alarm();

      expect({
        marked: markedDeleted(),
        erased: venueObject.erased(),
        retries: venueObject.alarms.length > 1,
      }).toStrictEqual({ marked: false, erased: false, retries: true });

      app.d1Outage.batches = false;
      await venueObject.alarm();

      expect({
        marked: markedDeleted(),
        erased: venueObject.erased(),
      }).toStrictEqual({ marked: true, erased: true });

      // An alarm after the erase finds nothing to do.
      await venueObject.alarm();
      await cleanUp();

      expect(d1Rows()).toStrictEqual(noRows);
    });
  });

  it("drops D1 writes still behind, so none brings a row back", async () => {
    const { app, base, ana, cici, deleteVenue, d1Rows, roleId, cleanUp } =
      await venueOfAna();

    // Cici's new Role doesn't reach D1, so it stays behind.
    app.d1Outage.batches = true;
    await app.call(`${base}/members/${cici.id}/role`, {
      cookie: ana,
      method: "PUT",
      body: { roleId: roleId("Admin") },
    });
    app.d1Outage.batches = false;

    await deleteVenue(ana, "Rack & Roll");
    await cleanUp();

    expect(d1Rows()).toStrictEqual(noRows);
  });

  it("marks D1 only after a write already on its way lands", async () => {
    const {
      app,
      ana,
      deleteVenue,
      d1Rows,
      markedDeleted,
      cleanUp,
      venueObject,
    } = await venueOfAna();

    // The object stopped after writing VenueCreated to D1 but before
    // forgetting it, so the alarm writes it again.
    venueObject.sqlite
      .prepare(
        "INSERT INTO d1_behind (event_id) SELECT id FROM events WHERE type = 'VenueCreated.v2'"
      )
      .run();

    const hold = app.holdNextD1Batch();
    const alarm = venueObject.alarm();
    await hold.reached;

    // The delete comes while the alarm's write is still on its way. It
    // marks the Venue deleted, then gets as far as it can before the write
    // lands.
    const deleted = deleteVenue(ana, "Rack & Roll");

    await vi.waitFor(() => {
      expect(
        venueObject.erased() ||
          venueObject.sqlite.prepare("SELECT deleted_at FROM venue").get()
            ?.deleted_at !== null
      ).toBeTruthy();
    });
    await sleep(20);
    hold.release();

    const [response] = await Promise.all([deleted, alarm]);

    expect(response.status).toBe(204);

    // The next alarm sends VenueDeleted.v1, then erases.
    await venueObject.alarm();

    expect({
      marked: markedDeleted(),
      erased: venueObject.erased(),
    }).toStrictEqual({ marked: true, erased: true });

    await cleanUp();

    expect(d1Rows()).toStrictEqual(noRows);
  });
});
