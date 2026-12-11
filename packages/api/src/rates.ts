import {
  DateWindowsInput,
  LocalDate,
  RateRuleProblem,
  SpecialDateId,
  SpecialDateNameInput,
  TableType,
  TableTypeId,
  TableTypeRates,
  VenueId,
  WeeklyInput,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { TableTypeNotFound } from "./tables.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/**
 * The Time windows leave a gap or overlap, in the week or on a Special date,
 * so they weren't saved. Names each one, in plain words too.
 */
export class RateRulesNotCovered extends Schema.TaggedError<RateRulesNotCovered>()(
  "RateRulesNotCovered",
  { problems: Schema.Array(RateRuleProblem) },
  { httpApiStatus: HttpStatus.fromLiteral("UnprocessableEntity") }
) {}

/**
 * The Table type has no Rate rules yet, so it can't have Special dates. Set
 * the week's Rate rules first.
 */
export class RateRulesMissing extends Schema.TaggedError<RateRulesMissing>()(
  "RateRulesMissing",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The Table type has no Special date with this id. It may be removed. */
export class SpecialDateNotFound extends Schema.TaggedError<SpecialDateNotFound>()(
  "SpecialDateNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/** The Table type already has a Special date on this date. Edit that one. */
export class SpecialDateTaken extends Schema.TaggedError<SpecialDateTaken>()(
  "SpecialDateTaken",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/** The Table type has as many Special dates as it can keep. Remove a past one. */
export class TooManySpecialDates extends Schema.TaggedError<TooManySpecialDates>()(
  "TooManySpecialDates",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The active Table types, oldest first, and the current Rate rules of each
 * one that has them. A Table type missing from `rates` has none yet.
 */
export const VenueRates = Schema.Struct({
  tableTypes: Schema.Array(TableType),
  rates: Schema.Array(TableTypeRates),
});

export type VenueRates = typeof VenueRates.Type;

/** A Table type's weekly Time windows, as a Member saves them. */
export const RateRulesInput = Schema.Struct({ weekly: WeeklyInput });

/** A Special date as a Member saves it: its date, an optional name and its Time windows. */
export const SpecialDateInput = Schema.Struct({
  date: LocalDate,
  name: Schema.OptionFromNullOr(SpecialDateNameInput),
  windows: DateWindowsInput,
});

const tableTypeParams = { venueId: VenueId, tableTypeId: TableTypeId };

const specialDateParams = { ...tableTypeParams, specialDateId: SpecialDateId };

/** For a Member with `manage-rates`: each Table type's Rate rules and Special dates. */
export class RatesApiGroup extends HttpApiGroup.make("rates")
  .add(
    // The active Table types and their current Rate rules.
    HttpApiEndpoint.get("list", "/:venueId/rates", {
      params: { venueId: VenueId },
      success: VenueRates,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Sets a Table type's weekly Time windows, which must cover the week once.
    HttpApiEndpoint.put(
      "saveRateRules",
      "/:venueId/table-types/:tableTypeId/rate-rules",
      {
        params: tableTypeParams,
        payload: RateRulesInput,
        success: TableTypeRates,
        error: [
          VenueNotFound,
          NotAllowed,
          TableTypeNotFound,
          RateRulesNotCovered,
        ],
      }
    )
  )
  .add(
    // Adds a Special date to a Table type.
    HttpApiEndpoint.post(
      "addSpecialDate",
      "/:venueId/table-types/:tableTypeId/special-dates",
      {
        params: tableTypeParams,
        payload: SpecialDateInput,
        success: TableTypeRates,
        error: [
          VenueNotFound,
          NotAllowed,
          TableTypeNotFound,
          RateRulesMissing,
          SpecialDateTaken,
          TooManySpecialDates,
          RateRulesNotCovered,
        ],
      }
    )
  )
  .add(
    // Changes a Special date's date, name or Time windows.
    HttpApiEndpoint.put(
      "editSpecialDate",
      "/:venueId/table-types/:tableTypeId/special-dates/:specialDateId",
      {
        params: specialDateParams,
        payload: SpecialDateInput,
        success: TableTypeRates,
        error: [
          VenueNotFound,
          NotAllowed,
          TableTypeNotFound,
          SpecialDateNotFound,
          SpecialDateTaken,
          RateRulesNotCovered,
        ],
      }
    )
  )
  .add(
    // Removes a Special date, so the weekly windows price its date again.
    HttpApiEndpoint.delete(
      "removeSpecialDate",
      "/:venueId/table-types/:tableTypeId/special-dates/:specialDateId",
      {
        params: specialDateParams,
        success: TableTypeRates,
        error: [
          VenueNotFound,
          NotAllowed,
          TableTypeNotFound,
          SpecialDateNotFound,
        ],
      }
    )
  )
  // Report every invalid value, not only the first.
  .annotate(HttpApi.PayloadParseOptions, { errors: "all" })
  // After the endpoints: middleware applies only to endpoints added before it.
  .middleware(ExplainInvalidRequest)
  .middleware(RequireAuth)
  .prefix("/api/venues") {}
