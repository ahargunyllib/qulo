import type { D1Client } from "@effect/sql-d1";
import type { BillId, ReceiptEntry, VenueEvent, VenueId } from "@qulo/domain";
import {
  receiptEntryOfCollection,
  receiptEntryOfCorrection,
  receiptEntryOfWriteOff,
  ReceiptEntry as ReceiptEntrySchema,
  ReceiptSnapshot,
  receiptSnapshotOf,
} from "@qulo/domain";
import { DateTime, Effect, Match, Schema } from "effect";
import type { Statement } from "effect/sql";

import type { Handler } from "../events/handlers.ts";

type Statements = readonly Statement.Statement<unknown>[];

const encodeSnapshot = Schema.encodeSync(
  Schema.fromJsonString(ReceiptSnapshot)
);

const encodeEntry = Schema.encodeSync(
  Schema.fromJsonString(ReceiptEntrySchema)
);

/**
 * The Events a Receipt is built from. `BillPaid.v1` carries no token or
 * Receipt details, so a Bill paid before #103 has no Receipt.
 */
const wants: ReadonlySet<VenueEvent["type"]> = new Set([
  "BillPaid.v2",
  "BalanceOwedCollected.v1",
  "BalanceOwedWrittenOff.v1",
  "BillCorrected.v1",
]);

/**
 * The `receipts` Handler (#103): each paid Bill's Receipt in D1, under the
 * token `BillPaid.v2` carries, from the Event payloads alone.
 *
 * One statement per Event, each keyed by ids from the Event, so a repeat
 * changes nothing and the order Events arrive in doesn't matter. The
 * snapshot is written once and never changes. Each collection, later
 * Write-off and Correction adds a row to the Bill's history, keyed by the
 * Bill rather than the token, so one that arrives before `BillPaid.v2`
 * still joins its Receipt.
 */
export const make = (d1: D1Client.D1Client): Handler => {
  const addToHistory = (
    { id, venueId }: { readonly id: string; readonly venueId: VenueId },
    billId: BillId,
    entry: ReceiptEntry
  ): Statements => [
    d1`INSERT INTO receipt_history (venue_id, bill_id, event_id, entry)
       VALUES (${venueId}, ${billId}, ${id}, ${encodeEntry(entry)})
       ON CONFLICT (venue_id, bill_id, event_id) DO NOTHING`,
  ];

  const writesOf = Match.type<VenueEvent>().pipe(
    Match.discriminators("type")({
      // A second token for the same Bill can't happen: the token is kept
      // on the Bill. DO NOTHING covers both keys, so a repeat is a no-op.
      "BillPaid.v2": (paid): Statements => [
        d1`INSERT INTO receipts (token, venue_id, bill_id, paid_at, snapshot)
           VALUES (${paid.payload.receipt.token}, ${paid.venueId},
                   ${paid.payload.billId},
                   ${DateTime.formatIso(paid.occurredAt)},
                   ${encodeSnapshot(receiptSnapshotOf(paid))})
           ON CONFLICT DO NOTHING`,
      ],
      "BalanceOwedCollected.v1": (collected) =>
        addToHistory(
          collected,
          collected.payload.billId,
          receiptEntryOfCollection(collected)
        ),
      "BalanceOwedWrittenOff.v1": (written) =>
        addToHistory(
          written,
          written.payload.billId,
          receiptEntryOfWriteOff(written)
        ),
      "BillCorrected.v1": (corrected) =>
        addToHistory(
          corrected,
          corrected.payload.billId,
          receiptEntryOfCorrection(corrected)
        ),
    }),
    Match.orElse((): Statements => [])
  );

  return {
    name: "receipts",
    wants,
    handle: (event) => Effect.sync((): Statements => writesOf(event)),
  };
};
