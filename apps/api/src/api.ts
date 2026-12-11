import { Api, Healthy, Unhealthy } from "@qulo/api";
import { Context } from "effect";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Layer from "effect/Layer";
import { SqlClient } from "effect/sql";

/** Asks a VenueObject to answer. The Worker provides it from the binding. */
export class VenuePing extends Context.Service<
  VenuePing,
  () => Effect.Effect<"pong", unknown>
>()("api/VenuePing") {}

const check = <E>(effect: Effect.Effect<unknown, E>) =>
  effect.pipe(
    Effect.as("ok" as const),
    Effect.timeout("2 seconds"),
    Effect.catchCause((cause) =>
      Effect.logWarning("health check failed", cause).pipe(
        Effect.as("failing" as const)
      )
    )
  );

const SystemApiGroupHandlers = HttpApiBuilder.group(
  Api,
  "system",
  Effect.fnUntraced(function* (handlers) {
    const sql = yield* SqlClient.SqlClient;
    const ping = yield* VenuePing;

    return handlers.handleAll({
      health: Effect.fn("SystemApiHandlers.health")(function* () {
        const [database, venueObject] = yield* Effect.all(
          [check(sql`select 1`), check(ping())],
          { concurrency: "unbounded" }
        );

        return database === "ok" && venueObject === "ok"
          ? new Healthy({ database, venueObject })
          : yield* new Unhealthy({ database, venueObject });
      }),
    });
  })
);

export const layer = HttpApiBuilder.layer(Api).pipe(
  Layer.provide(SystemApiGroupHandlers)
);
