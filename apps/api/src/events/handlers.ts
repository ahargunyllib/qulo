import { D1Client } from "@effect/sql-d1";
import type { VenueEvent } from "@qulo/domain";
import { Context, Effect, Layer, Schema } from "effect";
import type { Statement } from "effect/sql";

import * as Receipts from "../receipts/handler.ts";
import * as Reports from "../reports/handler.ts";

/** A Handler couldn't handle an Event. The message is tried again. */
export class HandlerFailed extends Schema.TaggedError<HandlerFailed>()(
  "HandlerFailed",
  { message: Schema.String }
) {}

/**
 * Code that reacts to Events from the queue (ADR 0003). It names the Event
 * types it wants, and for each one it is given, it answers the D1 writes
 * that Event makes. It writes nothing itself: the consumer runs those
 * writes in one D1 batch with the `handled_events` row, so both commit or
 * neither does, and an Event seen twice is skipped.
 *
 * A Handler must not rely on the order of Events inside one Command: they go
 * out in id order, which can differ from the order they were written.
 */
export interface Handler {
  /** Its name in `handled_events`, such as `reports`. Never rename it. */
  readonly name: string;
  /** The Event types it wants. Every version it accepts, such as `BillPaid.v1`. */
  readonly wants: ReadonlySet<VenueEvent["type"]>;
  /** The D1 writes for one Event. Empty when the Event changes nothing. */
  readonly handle: (
    event: VenueEvent
  ) => Effect.Effect<readonly Statement.Statement<unknown>[], HandlerFailed>;
}

/**
 * The most D1 statements a Handler answers for one Event. With the
 * `handled_events` row, a Handler's batch for a message holds at most
 * `maxEventsPerMessage` times one more than this: 300 statements. A list
 * in a payload, such as a Bill's Orders, goes into one statement as JSON,
 * so a long one never adds statements.
 */
export const maxStatementsPerEvent = 5;

/** Every Handler, in the order the consumer runs them. */
export class Handlers extends Context.Service<Handlers, readonly Handler[]>()(
  "api/events/Handlers"
) {}

/**
 * The Handlers the Worker runs, each writing through D1: `reports` (#102)
 * and `receipts` (#103). The email and cleanup Handlers (#104) add
 * themselves here.
 */
export const layer = Layer.effect(
  Handlers,
  Effect.map(D1Client.D1Client, (d1): readonly Handler[] => [
    Reports.make(d1),
    Receipts.make(d1),
  ])
);
