import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

const Check = Schema.Literals(["ok", "failing"]);

const checks = { database: Check, venueObject: Check };

/** The Worker is up and reaches D1 and a VenueObject. */
export class Healthy extends Schema.Class<Healthy>("Healthy")(checks) {}

/** The Worker is up, but at least one dependency failed. Each field says which. */
export class Unhealthy extends Schema.TaggedError<Unhealthy>()(
  "Unhealthy",
  checks,
  { httpApiStatus: HttpStatus.fromLiteral("ServiceUnavailable") }
) {}

export class SystemApiGroup extends HttpApiGroup.make("system", {
  topLevel: true,
}).add(
  HttpApiEndpoint.get("health", "/api/health", {
    success: Healthy,
    error: Unhealthy,
  })
) {}
