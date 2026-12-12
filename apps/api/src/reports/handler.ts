import type { D1Client } from "@effect/sql-d1";
import type {
  BillCorrected,
  BillPaid,
  BillPaidV1,
  Revenue,
  SessionMoved,
  SessionStarted,
  SessionStopped,
  SessionTimesOverridden,
  TableArchived,
  TableSaved,
  VenueEvent,
} from "@qulo/domain";
import {
  itemSalesOf,
  playedMinuteOf,
  revenueOfBillPaid,
  revenueOfCollection,
  revenueOfWriteOff,
} from "@qulo/domain";
import { DateTime, Effect, Match, Option } from "effect";
import type { Statement } from "effect/sql";

import type { Handler } from "../events/handlers.ts";

type Statements = readonly Statement.Statement<unknown>[];

/**
 * The Events the reports Handler builds its read models from. Item sales
 * come from the billed Orders `BillPaid.v1` and `BillPaid.v2` carry, so
 * `OrderAdded.v1` and `OrderVoided.v1` aren't needed. Table names come from the setup Events,
 * because the read models are read without the VenueObject.
 */
const wants: ReadonlySet<VenueEvent["type"]> = new Set([
  "TableSaved.v1",
  "TableArchived.v1",
  "SessionStarted.v1",
  "SessionMoved.v1",
  "SessionStopped.v1",
  "SessionTimesOverridden.v1",
  "BillPaid.v1",
  "BillPaid.v2",
  "BalanceOwedCollected.v1",
  "BalanceOwedWrittenOff.v1",
  "BillCorrected.v1",
]);

/**
 * The `reports` Handler (#102): revenue, item sales, Corrections and table
 * usage per Venue and Business day, in D1, from the Events alone.
 *
 * Every write is safe to repeat and to get out of order. The sums per
 * Business day only add, and the consumer commits them in one batch with
 * the Event's `handled_events` row, so a repeat is skipped before it adds
 * again. Everything else is keyed by an id from the Event. Table usage
 * joins Events of one Session that may come in any order, so each of them
 * stores its part and works the Session's usage out again from every part
 * stored so far, in the same batch: the last to arrive sees them all.
 */
export const make = (d1: D1Client.D1Client): Handler => {
  /** Adds to the Business day's revenue. */
  const addRevenue = (
    venueId: string,
    businessDay: string,
    revenue: Revenue
  ) => d1`INSERT INTO report_daily_revenue (
      venue_id, business_day, bills, table_time, food_and_drinks, discount,
      service_charge, tax, included_tax, rounding, total, tips,
      owed_at_close, written_off_at_close, collected, written_off_later
    ) VALUES (
      ${venueId}, ${businessDay}, ${revenue.bills}, ${revenue.tableTime},
      ${revenue.foodAndDrinks}, ${revenue.discount}, ${revenue.serviceCharge},
      ${revenue.tax}, ${revenue.includedTax}, ${revenue.rounding},
      ${revenue.total}, ${revenue.tips}, ${revenue.owedAtClose},
      ${revenue.writtenOffAtClose}, ${revenue.collected},
      ${revenue.writtenOffLater}
    )
    ON CONFLICT (venue_id, business_day) DO UPDATE SET
      bills = bills + excluded.bills,
      table_time = table_time + excluded.table_time,
      food_and_drinks = food_and_drinks + excluded.food_and_drinks,
      discount = discount + excluded.discount,
      service_charge = service_charge + excluded.service_charge,
      tax = tax + excluded.tax,
      included_tax = included_tax + excluded.included_tax,
      rounding = rounding + excluded.rounding,
      total = total + excluded.total,
      tips = tips + excluded.tips,
      owed_at_close = owed_at_close + excluded.owed_at_close,
      written_off_at_close = written_off_at_close + excluded.written_off_at_close,
      collected = collected + excluded.collected,
      written_off_later = written_off_later + excluded.written_off_later`;

  /**
   * Works out again the minutes a Session played on each Table, from every
   * part of it stored so far, once all of them are there: each Segment's
   * start, its end (the next Segment's start, or the stop for the last),
   * and the paid Bill. An Override's newest time replaces a recorded one,
   * as `effectiveTimes` in `packages/domain` does: a move is the start of
   * the Segment after it, and a stop the end of the last Segment.
   */
  const tableUsageOf = (venueId: string, sessionId: string): Statements => [
    d1`DELETE FROM report_table_usage
       WHERE venue_id = ${venueId} AND session_id = ${sessionId}`,
    d1`WITH segments AS (
         SELECT s.segment_id, s.table_id, s.next_segment_id,
           COALESCE(
             (SELECT o.at_minute FROM report_time_overrides o
              WHERE o.venue_id = s.venue_id AND o.segment_id = s.segment_id
                AND o.edge = 'start'
              ORDER BY o.event_id DESC LIMIT 1),
             s.started_minute) AS started,
           COALESCE(
             (SELECT o.at_minute FROM report_time_overrides o
              WHERE o.venue_id = s.venue_id AND o.segment_id = s.segment_id
                AND o.edge = 'end'
              ORDER BY o.event_id DESC LIMIT 1),
             s.ended_minute) AS stopped
         FROM report_segments s
         WHERE s.venue_id = ${venueId} AND s.session_id = ${sessionId}
       ),
       played AS (
         SELECT segments.table_id, segments.started,
           CASE WHEN segments.next_segment_id IS NULL THEN segments.stopped
             ELSE (SELECT following.started FROM segments following
                   WHERE following.segment_id = segments.next_segment_id)
           END AS ended
         FROM segments
       )
       INSERT INTO report_table_usage
         (venue_id, session_id, table_id, business_day, minutes)
       SELECT paid.venue_id, paid.session_id, played.table_id,
         paid.business_day, SUM(played.ended - played.started)
       FROM played
       JOIN report_paid_sessions paid
         ON paid.venue_id = ${venueId} AND paid.session_id = ${sessionId}
       WHERE NOT EXISTS (
         SELECT 1 FROM played gap
         WHERE gap.started IS NULL OR gap.ended IS NULL
       )
       GROUP BY played.table_id`,
  ];

  /** A Segment started: the Session's start, or a move's. */
  const segmentStarted = (
    venueId: string,
    started: {
      readonly sessionId: string;
      readonly segmentId: string;
      readonly tableId: string;
      readonly at: DateTime.Utc;
    }
  ) => d1`INSERT INTO report_segments
      (venue_id, segment_id, session_id, table_id, started_minute)
    VALUES (${venueId}, ${started.segmentId}, ${started.sessionId},
            ${started.tableId}, ${playedMinuteOf(started.at)})
    ON CONFLICT (venue_id, segment_id) DO UPDATE SET
      started_minute = excluded.started_minute`;

  const sessionStarted = ({ venueId, occurredAt, payload }: SessionStarted) => [
    segmentStarted(venueId, { ...payload, at: occurredAt }),
    ...tableUsageOf(venueId, payload.sessionId),
  ];

  const sessionMoved = ({ venueId, occurredAt, payload }: SessionMoved) => [
    d1`INSERT INTO report_segments
         (venue_id, segment_id, session_id, table_id, next_segment_id)
       VALUES (${venueId}, ${payload.endedSegmentId}, ${payload.sessionId},
               ${payload.fromTableId}, ${payload.segmentId})
       ON CONFLICT (venue_id, segment_id) DO UPDATE SET
         next_segment_id = excluded.next_segment_id`,
    segmentStarted(venueId, { ...payload, at: occurredAt }),
    ...tableUsageOf(venueId, payload.sessionId),
  ];

  const sessionStopped = ({ venueId, occurredAt, payload }: SessionStopped) => [
    d1`INSERT INTO report_segments
         (venue_id, segment_id, session_id, table_id, ended_minute)
       VALUES (${venueId}, ${payload.segmentId}, ${payload.sessionId},
               ${payload.tableId}, ${playedMinuteOf(occurredAt)})
       ON CONFLICT (venue_id, segment_id) DO UPDATE SET
         ended_minute = excluded.ended_minute`,
    ...tableUsageOf(venueId, payload.sessionId),
  ];

  // A list from the payload goes in as one JSON value, so an Event with
  // many changes or Menu items is still one statement: see
  // `maxStatementsPerEvent`.
  const timesOverridden = ({
    id,
    venueId,
    payload,
  }: SessionTimesOverridden) => [
    d1`INSERT INTO report_time_overrides
         (venue_id, segment_id, edge, event_id, at_minute)
       SELECT ${venueId}, json_extract(change.value, '$.segmentId'),
         json_extract(change.value, '$.edge'), ${id},
         json_extract(change.value, '$.atMinute')
       FROM json_each(${JSON.stringify(
         payload.changes.map((change) => ({
           segmentId: change.segmentId,
           edge: change.edge,
           atMinute: playedMinuteOf(change.at),
         }))
       )}) change
       WHERE true
       ON CONFLICT (venue_id, segment_id, edge, event_id) DO NOTHING`,
    ...tableUsageOf(venueId, payload.sessionId),
  ];

  // `BillPaid.v2` adds only the Receipt to `.v1`, which reports don't need.
  const billPaid = ({ id, venueId, payload }: BillPaid | BillPaidV1) => [
    addRevenue(venueId, payload.businessDay, revenueOfBillPaid(payload)),
    // `WHERE true` tells SQLite the ON CONFLICT belongs to the INSERT.
    d1`INSERT INTO report_item_sales (
         venue_id, business_day, menu_item_id, name, named_by, quantity,
         amount
       )
       SELECT ${venueId}, ${payload.businessDay},
         json_extract(sale.value, '$.menuItemId'),
         json_extract(sale.value, '$.name'), ${id},
         json_extract(sale.value, '$.quantity'),
         json_extract(sale.value, '$.amount')
       FROM json_each(${JSON.stringify(itemSalesOf(payload.orders))}) sale
       WHERE true
       ON CONFLICT (venue_id, business_day, menu_item_id) DO UPDATE SET
         quantity = quantity + excluded.quantity,
         amount = amount + excluded.amount,
         name = CASE WHEN excluded.named_by > named_by
           THEN excluded.name ELSE name END,
         named_by = MAX(named_by, excluded.named_by)`,
    ...Option.match(payload.sessionId, {
      onNone: () => [],
      onSome: (sessionId) => [
        d1`INSERT INTO report_paid_sessions
             (venue_id, session_id, bill_id, business_day)
           VALUES (${venueId}, ${sessionId}, ${payload.billId},
                   ${payload.businessDay})
           ON CONFLICT (venue_id, session_id) DO NOTHING`,
        ...tableUsageOf(venueId, sessionId),
      ],
    }),
  ];

  const billCorrected = ({ venueId, occurredAt, payload }: BillCorrected) => {
    const { correction } = payload;

    const method = correction.kind === "price-fix" ? null : correction.method;

    const previous =
      correction.kind === "payment-method" ? correction.previous : null;

    return [
      d1`INSERT INTO report_corrections (
           venue_id, correction_id, business_day, bill_id, bill_business_day,
           kind, amount, method, previous_method, total, occurred_at
         ) VALUES (
           ${venueId}, ${payload.correctionId}, ${payload.businessDay},
           ${payload.billId}, ${payload.billBusinessDay}, ${correction.kind},
           ${correction.amount}, ${method}, ${previous}, ${payload.total},
           ${DateTime.formatIso(occurredAt)}
         )
         ON CONFLICT (venue_id, correction_id) DO NOTHING`,
    ];
  };

  /** A Table's name, unless a newer Event named it already. */
  const tableNamed = ({ id, venueId, payload }: TableSaved | TableArchived) => [
    d1`INSERT INTO report_tables (venue_id, table_id, name, named_by)
       VALUES (${venueId}, ${payload.tableId}, ${payload.name}, ${id})
       ON CONFLICT (venue_id, table_id) DO UPDATE SET
         name = excluded.name,
         named_by = excluded.named_by
       WHERE excluded.named_by > report_tables.named_by`,
  ];

  const writesOf = Match.type<VenueEvent>().pipe(
    Match.discriminators("type")({
      "TableSaved.v1": tableNamed,
      "TableArchived.v1": tableNamed,
      "SessionStarted.v1": sessionStarted,
      "SessionMoved.v1": sessionMoved,
      "SessionStopped.v1": sessionStopped,
      "SessionTimesOverridden.v1": timesOverridden,
      "BillPaid.v1": billPaid,
      "BillPaid.v2": billPaid,
      "BalanceOwedCollected.v1": ({ venueId, payload }) => [
        addRevenue(venueId, payload.businessDay, revenueOfCollection(payload)),
      ],
      "BalanceOwedWrittenOff.v1": ({ venueId, payload }) => [
        addRevenue(venueId, payload.businessDay, revenueOfWriteOff(payload)),
      ],
      "BillCorrected.v1": billCorrected,
    }),
    Match.orElse((): Statements => [])
  );

  return {
    name: "reports",
    wants,
    handle: (event) => Effect.sync((): Statements => writesOf(event)),
  };
};
