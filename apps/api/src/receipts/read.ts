import { D1Client } from "@effect/sql-d1";
import type { Receipt, ReceiptToken } from "@qulo/domain";
import { ReceiptEntry, ReceiptSnapshot } from "@qulo/domain";
import { Effect, Option, Schema } from "effect";
import { SqlSchema } from "effect/sql";

const ReceiptRow = Schema.Struct({
  venueId: Schema.String,
  billId: Schema.String,
  snapshot: Schema.fromJsonString(ReceiptSnapshot),
});

const EntryRow = Schema.Struct({ entry: Schema.fromJsonString(ReceiptEntry) });

/**
 * Reads the Receipt with this token from D1: its snapshot, then its
 * history, oldest first. None when no Receipt has the token, or its Venue
 * was deleted: the VenueObject marks the Venue's D1 row deleted at once,
 * and the `cleanup` Handler erases its Receipts later. It reads the
 * Receipt's row, its Venue's and one row per history entry, and never asks
 * the VenueObject.
 */
export const readReceipt = Effect.fn("Receipts.readReceipt")(function* (
  token: ReceiptToken
) {
  const d1 = yield* D1Client.D1Client;

  const found = yield* SqlSchema.findOneOption({
    Request: Schema.String,
    Result: ReceiptRow,
    execute: (key) =>
      d1`SELECT receipts.venue_id, receipts.bill_id, receipts.snapshot
         FROM receipts
         JOIN venues ON venues.id = receipts.venue_id
           AND venues.deleted_at IS NULL
         WHERE receipts.token = ${key}`,
  })(token);

  if (Option.isNone(found)) {
    return Option.none<Receipt>();
  }

  const { venueId, billId, snapshot } = found.value;

  const history = yield* SqlSchema.findAll({
    Request: Schema.Struct({ venueId: Schema.String, billId: Schema.String }),
    Result: EntryRow,
    execute: (bill) =>
      d1`SELECT entry FROM receipt_history
         WHERE venue_id = ${bill.venueId} AND bill_id = ${bill.billId}
         ORDER BY event_id`,
  })({ venueId, billId });

  return Option.some<Receipt>({
    ...snapshot,
    history: history.map((row) => row.entry),
  });
});
