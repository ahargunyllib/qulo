import {
  Membership,
  suggestedVenueSettings,
  User,
  VenueSettings,
} from "@qulo/domain";
import { Cause, Effect, Exit, Logger, Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as Mailer from "../src/mail/mailer.ts";
import * as WideEvent from "../src/wide-event.ts";
import { cookieFrom, makeApp } from "./support/app.ts";

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

/**
 * Ana signs in with a Magic link and creates a Venue with four Tables, with
 * every request's log line kept.
 */
const venueOfAna = async () => {
  const mail = Mailer.memory();
  const app = makeApp({ mailer: mail.layer });

  await app.call("/api/auth/magic-link", {
    body: { email: "ana@example.com" },
  });

  const token = Option.fromNullishOr(
    /sign-in\/link\?token=(?<token>[\w-]+)/u.exec(mail.sent.at(-1)?.text ?? "")
      ?.groups?.token
  ).pipe(Option.getOrThrow);

  const ana = cookieFrom(
    await app.call("/api/auth/magic-link/redeem", { body: { token } })
  );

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

  const me = await app.call("/api/auth/me", { cookie: ana });

  const { user } = Schema.decodeUnknownSync(Schema.Struct({ user: User }))(
    await me.json()
  );

  return { app, ana, token, venue, user };
};

describe("one log line per HTTP request", () => {
  it("names the route, the status, the User and the Venue", async () => {
    const { app, ana, venue, user } = await venueOfAna();
    const before = app.logLines.length;

    await app.call(`/api/venues/${venue.id}/board`, { cookie: ana });

    expect(app.logLines).toHaveLength(before + 1);
    expect(app.logLines.at(-1)).toMatchObject({
      level: "info",
      line: {
        kind: "http",
        method: "GET",
        route: "/api/venues/:venueId/board",
        status: 200,
        outcome: "ok",
        user_id: user.id,
        venue_id: venue.id,
      },
    });
    expect(app.logLines.at(-1)?.line.duration_ms).toBeTypeOf("number");
  });

  it("carries a Command's correlation ID", async () => {
    const { app, ana, venue } = await venueOfAna();

    const board = await app.call(`/api/venues/${venue.id}/board`, {
      cookie: ana,
    });

    const tableId = Schema.decodeUnknownSync(
      Schema.Struct({
        tables: Schema.Array(Schema.Struct({ id: Schema.String })),
      })
    )(await board.json()).tables[0]?.id;

    await app.call(`/api/venues/${venue.id}/sessions`, {
      cookie: ana,
      body: { tableId, packageId: null },
    });

    const line = app.logLines.at(-1)?.line;

    expect(line).toMatchObject({
      method: "POST",
      route: "/api/venues/:venueId/sessions",
      status: 200,
    });
    expect(line?.correlation_id).toBeTypeOf("string");

    // The VenueObject's line for the same Command: the same correlation ID,
    // and the Event it wrote.
    const command = app.venueObject(venue.id).logLines.at(-1)?.line;

    expect(command).toMatchObject({
      kind: "command",
      command: "StartSession",
      outcome: "ok",
      venue_id: venue.id,
      correlation_id: line?.correlation_id,
      event_types: ["SessionStarted.v1"],
    });
    expect(command?.event_ids).toHaveLength(1);
  });

  it("says why a request was refused", async () => {
    const { app, venue } = await venueOfAna();

    await app.call(`/api/venues/${venue.id}/board`);

    expect(app.logLines.at(-1)?.line).toMatchObject({
      route: "/api/venues/:venueId/board",
      status: 401,
      outcome: "refused",
    });
  });

  it("names a refused Command's refusal and no Events", async () => {
    const { app, ana, venue } = await venueOfAna();

    const started = await app.call(`/api/venues/${venue.id}/sessions`, {
      cookie: ana,
      body: {
        tableId: "01a26956-d3c8-74d5-a9f6-c4b1f2247eac",
        packageId: null,
      },
    });

    expect(started.status).toBe(404);
    expect(app.venueObject(venue.id).logLines.at(-1)?.line).toMatchObject({
      outcome: "refused",
      refusal: "SessionRejected",
    });
    expect(
      app.venueObject(venue.id).logLines.at(-1)?.line.event_ids
    ).toBeUndefined();
  });

  it("never carries an email address, a token or a cookie", async () => {
    const { app, ana, token, venue } = await venueOfAna();
    const receiptToken = "receipt-token-that-must-stay-secret";

    await app.call(`/api/receipts/${receiptToken}`);
    await app.call(`/api/venues/${venue.id}/invites`, {
      cookie: ana,
      body: { email: "budi@example.com", roleId: "not-a-role" },
    });

    const lines = JSON.stringify([
      ...app.logLines,
      ...app.venueObject(venue.id).logLines,
    ]);

    const secrets = [
      "ana@example.com",
      "budi@example.com",
      token,
      ana.split("=")[1] ?? ana,
      receiptToken,
    ];

    expect(secrets.filter((secret) => lines.includes(secret))).toStrictEqual(
      []
    );
    expect(app.logLines.at(-2)?.line.route).toBe("/api/receipts/:token");
  });

  it("names an unknown route", async () => {
    const { app } = await venueOfAna();

    await app.call("/api/nowhere");

    expect(app.logLines.at(-1)?.line).toMatchObject({
      route: "unknown",
      status: 404,
    });
  });
});

/** Runs `effect` and returns what it wrote. */
const linesOf = <A, E>(effect: Effect.Effect<A, E>) => {
  const lines: WideEvent.Line[] = [];

  const exit = Effect.runSyncExit(
    effect.pipe(
      Effect.provideService(WideEvent.CurrentSink, (level, line) => {
        lines.push({ level, line });
      })
    )
  );

  return { lines, exit };
};

describe("a wide event", () => {
  it("folds the work's logs and annotations into its one line", () => {
    const { lines } = linesOf(
      WideEvent.command(
        "saveTable",
        { venueId: "v", actorId: "u", correlationId: "c" },
        Effect.gen(function* () {
          yield* WideEvent.annotate({ table_id: "t" });
          yield* Effect.logInfo("Table saved");

          return { _tag: "Done" };
        }).pipe(Effect.scoped)
      )
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "info",
      line: {
        kind: "command",
        command: "saveTable",
        venue_id: "v",
        actor_id: "u",
        correlation_id: "c",
        table_id: "t",
        logs: ["Table saved"],
        outcome: "ok",
      },
    });
  });

  it("writes an error line for a defect, with the cause", () => {
    const { lines, exit } = linesOf(
      WideEvent.command("payBill", {}, Effect.die(new Error("Disk full")))
    );

    expect(Exit.isFailure(exit)).toBeTruthy();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe("error");
    expect(lines[0]?.line.outcome).toBe("error");
    expect(String(lines[0]?.line.errors)).toContain("Disk full");
  });

  it("keeps the outcome a job named, such as a retry", () => {
    const { lines } = linesOf(
      WideEvent.job(
        "queue",
        {},
        Effect.logError("Event message failed", Cause.fail("down")).pipe(
          Effect.annotateLogs({ outcome: "retry" })
        )
      )
    );

    expect(lines[0]).toMatchObject({
      level: "error",
      line: { kind: "queue", outcome: "retry" },
    });
  });

  it("masks an email address inside a message", () => {
    const { lines } = linesOf(
      WideEvent.job(
        "cron",
        {},
        Effect.logWarning("email not sent", "Invalid `to`: ana@example.com")
      )
    );

    expect(JSON.stringify(lines)).not.toContain("ana@example.com");
    expect(lines[0]?.line.logs).toStrictEqual([
      "email not sent Invalid `to`: [email]",
    ]);
  });

  it("writes a log outside any work as its own line", () => {
    const { lines } = linesOf(
      Effect.logInfo("Cron woke the outbox").pipe(
        Effect.annotateLogs({ venue_id: "v" }),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([WideEvent.logger])
        )
      )
    );

    expect(lines).toStrictEqual([
      {
        level: "info",
        line: { venue_id: "v", message: "Cron woke the outbox" },
      },
    ]);
  });
});
