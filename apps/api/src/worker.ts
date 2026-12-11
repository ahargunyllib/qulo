import * as Cloudflare from "@alchemy.run/cloudflare";
import * as SQL from "@alchemy.run/cloudflare/D1/SQL";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Str from "effect/String";

import * as Api from "./api.ts";
import * as Auth from "./auth/auth.ts";
import * as Consumer from "./events/consumer.ts";
import * as Mailer from "./mail/mailer.ts";
import { VenueObject } from "./venue/venue-object.ts";

/** Shared data: users, auth sessions, memberships, venues, receipts and read models. */
export const Database = Cloudflare.D1.Database("Database", {
  name: "qulo",
  primaryLocationHint: "apac",
  // Append-only once merged (docs/engineering/releases.md).
  migrations: "./migrations",
});

/** Every Venue's Events, sent in batches by each VenueObject's alarm (ADR 0003). */
export const Events = Cloudflare.Queues.Queue("Events", {
  name: "qulo-events",
});

/** Messages that failed every retry. Kept for a person to inspect and replay. */
export const DeadEvents = Cloudflare.Queues.Queue("DeadEvents", {
  name: "qulo-events-dlq",
});

/** The Venue that `/api/health` pings. It never holds real data. */
const healthVenue = "health";

export default Cloudflare.Worker(
  "Worker",
  {
    main: import.meta.url,
    dev: {
      port: 3200,
    },
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
        persist: true,
        invocationLogs: true,
      },
    },
    compatibility: {
      date: "2026-08-04",
    },
    workersDev: {
      enabled: false,
      previewsEnabled: false,
    },
    domain: {
      name: "qulo.ahargunyllib.dev",
    },
    // The web app, built by `vp run build` in apps/web before deploy and dev.
    // `/api/*` runs the Worker first; any other path that is not a file gets
    // the app's index.html, and the app routes on the client.
    assets: {
      directory: "../web/dist",
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
  },
  Effect.gen(function* () {
    const d1 = yield* Cloudflare.D1.QueryDatabase(Database);
    const venues = yield* VenueObject;
    const events = yield* Events;
    const deadEvents = yield* DeadEvents;
    const authOptions = yield* Auth.config;
    const mailerOptions = yield* Mailer.config;

    yield* Consumer.consume(events, deadEvents);

    return {
      fetch: yield* HttpRouter.toHttpEffect(
        Api.layer.pipe(
          Layer.provide(
            Layer.succeed(Api.VenuePing)(() =>
              venues.getByName(healthVenue).ping()
            )
          ),
          Layer.provide(Auth.layer(authOptions)),
          Layer.provide(Mailer.resend(mailerOptions)),
          Layer.provide([
            HttpPlatform.layer,
            Etag.layer,
            FetchHttpClient.layer,
            SecureRandom.layerWebCrypto,
            Digest.layerWebCrypto,
          ]),
          Layer.provide(
            SQL.D1Layer(d1, {
              transformQueryNames: Str.camelToSnake,
              transformResultNames: Str.snakeToCamel,
            })
          )
        )
      ),
    };
  }).pipe(
    Effect.provide([
      Cloudflare.Telemetry({
        enabled: true,
        headSamplingRate: 1,
        persist: true,
      }),
      Cloudflare.D1.QueryDatabaseBinding,
      Cloudflare.Queues.EventSourceLive,
    ])
  )
);
