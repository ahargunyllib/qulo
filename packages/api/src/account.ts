import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApiSchema } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { NotAllowed } from "./venues.ts";

/**
 * The email typed to confirm deleting the account isn't the User's own, so
 * nothing was deleted.
 */
export class AccountEmailMismatch extends Schema.TaggedError<AccountEmailMismatch>()(
  "AccountEmailMismatch",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("BadRequest") }
) {}

/**
 * The User couldn't leave every Venue, so nothing about the account was
 * deleted yet. `remaining`: the Venues they are still a Member of. Trying
 * again finishes the job, because the Venues they left stay left.
 */
export class AccountNotDeleted extends Schema.TaggedError<AccountNotDeleted>()(
  "AccountNotDeleted",
  { remaining: Schema.Int },
  { httpApiStatus: HttpStatus.fromLiteral("ServiceUnavailable") }
) {}

/** The signed-in User's own account. */
export class AccountApiGroup extends HttpApiGroup.make("account")
  .add(
    // Deletes the account, after the User types their own email. They leave
    // every Venue, every auth session ends, and the cookie is cleared. An
    // Owner hands over the Owner Role or deletes the Venue first.
    HttpApiEndpoint.delete("delete", "/", {
      payload: Schema.Struct({ email: Schema.String }),
      success: HttpApiSchema.NoContent,
      error: [NotAllowed, AccountEmailMismatch, AccountNotDeleted],
    })
  )
  .middleware(RequireAuth)
  .prefix("/api/account") {}
