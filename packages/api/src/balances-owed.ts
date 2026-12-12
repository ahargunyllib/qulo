import {
  BalanceOwedId,
  BalanceOwedNote,
  BillId,
  BusinessDay,
  CollectBalanceOwedInput,
  CollectionProblem,
  CounterSaleLabel,
  CustomerName,
  PaymentAmount,
  PaymentId,
  PaymentMethodName,
  Rupiah,
  SessionId,
  TableName,
  Timestamp,
  UserId,
  VenueId,
  WriteOffBalanceOwedInput,
  WriteOffReason,
} from "@qulo/domain";
import { Schema } from "effect";
import { HttpStatus } from "effect/http";
import { HttpApi } from "effect/http-api";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import { RequireAuth } from "./auth.ts";
import { ExplainInvalidRequest, NotAllowed, VenueNotFound } from "./venues.ts";

/** The Venue has no Balance owed with this id. */
export class BalanceOwedNotFound extends Schema.TaggedError<BalanceOwedNotFound>()(
  "BalanceOwedNotFound",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("NotFound") }
) {}

/**
 * The customer owes nothing more: the Balance owed was collected in full or
 * written off, maybe on another tablet. It stays on its Bill's history.
 */
export class BalanceOwedSettled extends Schema.TaggedError<BalanceOwedSettled>()(
  "BalanceOwedSettled",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * What is left isn't what the Member saw: another tablet recorded a Payment
 * for it meanwhile. Read it again.
 */
export class BalanceOwedChanged extends Schema.TaggedError<BalanceOwedChanged>()(
  "BalanceOwedChanged",
  {},
  { httpApiStatus: HttpStatus.fromLiteral("Conflict") }
) {}

/**
 * The Payment can't go toward the Balance owed, as `problem` says, in plain
 * words in `message`.
 */
export class CollectionRefused extends Schema.TaggedError<CollectionRefused>()(
  "CollectionRefused",
  { problem: CollectionProblem, message: Schema.String },
  { httpApiStatus: HttpStatus.fromLiteral("UnprocessableEntity") }
) {}

/** Their name, or email without one. Empty for a deleted account. */
const ActorName = Schema.OptionFromNullOr(Schema.String);

/**
 * One Payment toward a Balance owed: its Payment method's name as it was
 * then, the amount, the Business day it counts toward as collected, and who
 * recorded it when, by the server clock.
 */
export const CollectionView = Schema.Struct({
  paymentId: PaymentId,
  method: PaymentMethodName,
  amount: PaymentAmount,
  businessDay: BusinessDay,
  collectedAt: Timestamp,
  collectedBy: UserId,
  collectedByName: ActorName,
});

export type CollectionView = typeof CollectionView.Type;

/** What was left of a Balance owed when a Member gave it up, and why. */
export const BalanceWriteOffView = Schema.Struct({
  amount: Rupiah,
  reason: WriteOffReason,
  businessDay: BusinessDay,
  writtenOffAt: Timestamp,
  writtenOffBy: UserId,
  writtenOffByName: ActorName,
});

export type BalanceWriteOffView = typeof BalanceWriteOffView.Type;

/**
 * A Balance owed and its history: the customer's name and note, `amount`
 * as it was when the Bill closed, each collection, oldest first, any
 * Write-off of the rest, and `left`, what the customer still owes. Once
 * `left` is 0, `settledAt` says when.
 */
export const BalanceOwedHistory = Schema.Struct({
  balanceOwedId: BalanceOwedId,
  customerName: CustomerName,
  note: Schema.OptionFromNullOr(BalanceOwedNote),
  amount: Rupiah,
  left: Rupiah,
  collections: Schema.Array(CollectionView),
  writeOff: Schema.OptionFromNullOr(BalanceWriteOffView),
  settledAt: Schema.OptionFromNullOr(Timestamp),
});

export type BalanceOwedHistory = typeof BalanceOwedHistory.Type;

/** Whose Bill a Balance owed is on: a Session's, by its last Table, or a Counter sale's. */
export const BalanceOwedFor = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("session"),
    sessionId: SessionId,
    tableName: TableName,
  }),
  Schema.Struct({
    kind: Schema.Literal("counter-sale"),
    label: Schema.OptionFromNullOr(CounterSaleLabel),
  }),
]);

export type BalanceOwedFor = typeof BalanceOwedFor.Type;

/**
 * A Balance owed with its Bill: what the Bill was for, the Business day it
 * closed on, and who closed it when.
 */
export const BalanceOwedView = Schema.Struct({
  ...BalanceOwedHistory.fields,
  billId: BillId,
  for: BalanceOwedFor,
  businessDay: BusinessDay,
  recordedAt: Timestamp,
  recordedBy: UserId,
  recordedByName: ActorName,
});

export type BalanceOwedView = typeof BalanceOwedView.Type;

/**
 * The open Balances owed, newest first, at most 100, and whether there are
 * more. `timeZone` is the Venue's, to show each time, and `paymentMethods`
 * the ones it accepts now, in its order, for the Member who collects: a
 * Cashier can't read the settings.
 */
export const BalancesOwed = Schema.Struct({
  timeZone: Schema.TimeZoneNamedFromString,
  paymentMethods: Schema.Array(PaymentMethodName),
  balancesOwed: Schema.Array(BalanceOwedView),
  more: Schema.Boolean,
});

export type BalancesOwed = typeof BalancesOwed.Type;

/**
 * Balances owed: any Member reads the open ones, as they read a paid Bill.
 * Recording a Payment for one needs `collect-balances-owed`, and writing
 * off what is left needs `record-write-offs`.
 */
export class BalancesOwedApiGroup extends HttpApiGroup.make("balancesOwed")
  .add(
    HttpApiEndpoint.get("list", "/:venueId/balances-owed", {
      params: { venueId: VenueId },
      success: BalancesOwed,
      error: [VenueNotFound, NotAllowed],
    })
  )
  .add(
    // Records a Payment for a Balance owed, in full or in part. Answers it.
    HttpApiEndpoint.post(
      "collect",
      "/:venueId/balances-owed/:balanceOwedId/collect",
      {
        params: { venueId: VenueId, balanceOwedId: BalanceOwedId },
        payload: CollectBalanceOwedInput,
        success: BalanceOwedView,
        error: [
          VenueNotFound,
          NotAllowed,
          BalanceOwedNotFound,
          BalanceOwedSettled,
          BalanceOwedChanged,
          CollectionRefused,
        ],
      }
    )
  )
  .add(
    // Gives up what is left of a Balance owed, with a reason. Answers it.
    HttpApiEndpoint.post(
      "writeOff",
      "/:venueId/balances-owed/:balanceOwedId/write-off",
      {
        params: { venueId: VenueId, balanceOwedId: BalanceOwedId },
        payload: WriteOffBalanceOwedInput,
        success: BalanceOwedView,
        error: [
          VenueNotFound,
          NotAllowed,
          BalanceOwedNotFound,
          BalanceOwedSettled,
          BalanceOwedChanged,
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
