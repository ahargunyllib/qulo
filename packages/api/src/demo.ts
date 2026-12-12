import { VenueId } from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { HumanCheckFailed } from "./auth.ts";

/** This address asked for too many Demo venues in the last minute. */
export class TooManyDemoRequests extends Schema.TaggedError<TooManyDemoRequests>()(
  "TooManyDemoRequests",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("TooManyRequests") }
) {}

/**
 * Visitors made as many Demo venues in the last 24 hours as the Free plan
 * leaves room for. The next one frees up when the oldest is deleted.
 */
export class DemoUnavailable extends Schema.TaggedError<DemoUnavailable>()(
  "DemoUnavailable",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("ServiceUnavailable") }
) {}

export class DemoApiGroup extends HttpApiGroup.make("demo")
  .add(
    // Creates a Demo venue from seed data and signs the visitor in as its
    // Owner until it is deleted, 24 hours later. No sign-up.
    HttpApiEndpoint.post("create", "/", {
      payload: Schema.Struct({
        /** From the Turnstile widget. Needed when the sign-in options give a site key. */
        turnstileToken: Schema.String.pipe(Schema.optional),
      }),
      success: Schema.Struct({ venueId: VenueId }),
      error: [TooManyDemoRequests, HumanCheckFailed, DemoUnavailable],
    })
  )
  .prefix("/api/demo") {}
