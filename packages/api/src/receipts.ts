import { Receipt } from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

/**
 * No Receipt has this token yet. The same answer for a token that was
 * never made, a Receipt whose Bill was paid seconds ago and hasn't reached
 * D1, and a Receipt of a deleted Venue, so it hints at no token.
 */
export class ReceiptNotFound extends Schema.TaggedError<ReceiptNotFound>()(
  "ReceiptNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/**
 * Receipts, for anyone with the link: no sign-in, no expiry (ADR 0012). A
 * Receipt shows one paid Bill and nothing else of its Venue.
 */
export class ReceiptsApiGroup extends HttpApiGroup.make("receipts")
  .add(
    // The token is any string, so a malformed one gets the same 404 as an
    // unknown one, before anything reads D1.
    HttpApiEndpoint.get("receipt", "/:token", {
      params: { token: Schema.String },
      success: Receipt,
      error: ReceiptNotFound,
    })
  )
  .prefix("/api/receipts") {}
