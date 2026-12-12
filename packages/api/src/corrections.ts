import {
  BillId,
  BusinessDay,
  BusinessDayInput,
  CorrectBillInput,
  CorrectionProblem,
  Rupiah,
  Timestamp,
  UserId,
  VenueId,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { BalanceOwedFor } from "./balances-owed.ts";
import { BillNotFound, BillView } from "./bills.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * The Bill has more Corrections than the Member saw: another tablet
 * corrected it meanwhile. Read the Bill again.
 */
export class BillCorrectionsChanged extends Schema.TaggedError<BillCorrectionsChanged>()(
  "BillCorrectionsChanged",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Correction can't be made, as `problem` says, in plain words in
 * `message`.
 */
export class CorrectionRefused extends Schema.TaggedError<CorrectionRefused>()(
  "CorrectionRefused",
  { problem: CorrectionProblem, message: Schema.String },
  { httpApiStatus: HttpStatus.fromLiteral("UnprocessableEntity") }
) {}

/**
 * One paid Bill on the Paid Bills page: what it was for, a Session's by its
 * last Table or a Counter sale's by its label, who closed it when, the
 * total it was paid at, and the total after its Corrections, with how many
 * there are.
 */
export const PaidBillSummary = Schema.Struct({
  billId: BillId,
  for: BalanceOwedFor,
  paidAt: Timestamp,
  paidBy: UserId,
  /** Their name, or email without one. Empty for a deleted account. */
  paidByName: Schema.OptionFromNullOr(Schema.String),
  total: Rupiah,
  correctedTotal: Rupiah,
  corrections: Schema.Int,
});

export type PaidBillSummary = typeof PaidBillSummary.Type;

/**
 * The Bills that closed on one Business day, newest first, at most 200,
 * and whether there are more. `today` is the Venue's Business day now, by
 * its time zone and cutoff, and `timeZone` shows each time.
 */
export const PaidBills = Schema.Struct({
  timeZone: Schema.TimeZoneNamedFromString,
  businessDay: BusinessDay,
  today: BusinessDay,
  bills: Schema.Array(PaidBillSummary),
  more: Schema.Boolean,
});

export type PaidBills = typeof PaidBills.Type;

/**
 * Paid Bills and their Corrections. Any Member reads the paid Bills of a
 * Business day, as they read a paid Bill. Correcting one needs
 * `correct-bills`.
 */
export class CorrectionsApiGroup extends HttpApiGroup.make("corrections")
  .add(
    // The Bills paid on a Business day, today's without one.
    HttpApiEndpoint.get("paidBills", "/:venueId/paid-bills", {
      params: { venueId: VenueId },
      query: Schema.Struct({
        businessDay: BusinessDayInput.pipe(Schema.optionalKey),
      }),
      success: PaidBills,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Adds a Correction to a paid Bill, with a reason. Answers the Bill.
    HttpApiEndpoint.post("correctBill", "/:venueId/bills/:billId/corrections", {
      params: { venueId: VenueId, billId: BillId },
      payload: CorrectBillInput,
      success: BillView,
      error: [
        VenueNotFound,
        NotAllowed,
        BillNotFound,
        BillCorrectionsChanged,
        CorrectionRefused,
      ],
    })
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
