import type { BillView } from "@qulo/api";
import type { BillLineView } from "@qulo/domain";
import { BillId, SessionId, VenueId } from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetCounterSaleBill, GetSessionBill } from "../api/bills.ts";
import { rupiahText } from "./rate-windows.ts";

/** Minutes as people say them: "45 min", "1 h", "1 h 17 min". */
export const minutesText = (minutes: number) => {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;

  if (hours === 0) {
    return `${rest} min`;
  }

  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
};

/** A time in the Venue's time zone, such as `17:30`. */
export const timeIn = (timeZone: DateTime.TimeZone) => {
  const format = new Intl.DateTimeFormat("en-GB", {
    timeZone: DateTime.zoneToString(timeZone),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  return (instant: DateTime.Utc) =>
    format.format(DateTime.toEpochMillis(instant));
};

/** An amount that may take money off, such as a discount: "−Rp1,200". */
const signedText = (amount: number) =>
  amount < 0 ? `−${rupiahText(-amount)}` : rupiahText(amount);

/** Whose Bill the panel shows: a Session's, or a Counter sale's. */
export const BillOf = Schema.Union([
  Schema.TaggedStruct("Session", { sessionId: Schema.String }),
  Schema.TaggedStruct("CounterSale", { billId: Schema.String }),
]);

export type BillOf = typeof BillOf.Type;

export const BillMessage = UiSchema.TaggedEnum({
  /** Shows or hides how each table time Line was priced. */
  PressedDetails: {},
});

const Message = BillMessage;

/**
 * The Bill of a Session or a Counter sale, opened from a Playing Table's
 * card, a Session awaiting payment or an open Counter sale, for every
 * Member who may see the Board. Each Line has its amount in one column,
 * so they line up on a tablet and a phone: table time per Segment (or the
 * Package and its overtime), the Minimum charge, each Order, then discount,
 * service charge, tax and rounding, and the total. While the Session runs
 * it is an estimate, read again every minute.
 */
export const BillPanelNoDeps = Html.component({
  name: "BillPanel",
  props: Schema.Struct({
    venueId: Schema.String,
    bill: BillOf,
    /** The Venue's time zone, such as `Asia/Jakarta`. */
    timeZone: Schema.String,
  }),
  model: Schema.Struct({ details: Schema.Boolean }),
  message: BillMessage,
  queries: {
    // Only the query of the panel's kind of Bill runs.
    sessionBill: {
      query: GetSessionBill,
      args: ($) =>
        $.props.bill._tag === "Session"
          ? {
              params: {
                venueId: VenueId.make($.props.venueId),
                sessionId: SessionId.make($.props.bill.sessionId),
              },
            }
          : undefined,
    },
    counterSaleBill: {
      query: GetCounterSaleBill,
      args: ($) =>
        $.props.bill._tag === "CounterSale"
          ? {
              params: {
                venueId: VenueId.make($.props.venueId),
                billId: BillId.make($.props.bill.billId),
              },
            }
          : undefined,
    },
  },
}).make({
  init: () => ({ details: false }),
  update: {
    PressedDetails: ($) => $.evolve({ details: !$.model.details }),
  },
  view: (h, model) => {
    const time = timeIn(DateTime.zoneMakeNamedUnsafe(h.props.timeZone));

    /**
     * One row: a label, a detail under it, and the amount on the right,
     * then any notes, such as how table time was priced.
     */
    const row = (
      kind: string,
      label: string,
      detail: string | null,
      amount: string,
      notes: readonly string[] = []
    ) =>
      h.li
        .class("bill-line")
        .attr("data-kind", kind)
        .children(
          h.span.class("bill-label").children(label),
          h.span.class("money bill-amount").children(amount),
          detail === null
            ? null
            : h.span.class("muted bill-detail").children(detail),
          ...notes.map((note) => h.p.class("muted bill-piece").children(note))
        );

    const lineView = (line: BillLineView, moved: boolean) => {
      switch (line.kind) {
        case "table-time": {
          const label = moved
            ? Option.match(line.tableName, {
                onNone: () => line.label,
                onSome: (name) => `${line.label}, Table ${name}`,
              })
            : line.label;

          const billed =
            line.billedMinutes === line.minutes
              ? minutesText(line.minutes)
              : `${minutesText(line.billedMinutes)} billed, ${minutesText(
                  line.minutes
                )} played`;

          return row(
            line.kind,
            label,
            billed,
            rupiahText(line.amount),
            model.details
              ? line.pieces.map(
                  (piece) =>
                    `${time(piece.startedAt)}–${time(piece.endedAt)}: ${minutesText(
                      piece.billedMinutes
                    )} at ${rupiahText(piece.hourlyRate)} an hour`
                )
              : []
          );
        }

        case "package": {
          return row(
            line.kind,
            line.label,
            `${minutesText(line.minutes)} of play`,
            rupiahText(line.amount)
          );
        }

        case "minimum-charge": {
          return row(
            line.kind,
            line.label,
            "Tops table time up to the minimum",
            rupiahText(line.amount)
          );
        }

        case "order": {
          return row(
            line.kind,
            line.label,
            `${line.quantity} × ${rupiahText(line.unitPrice)}`,
            rupiahText(line.amount)
          );
        }

        case "discount": {
          return row(line.kind, line.label, null, signedText(line.amount));
        }

        case "service-charge": {
          return row(
            line.kind,
            line.label,
            `On ${rupiahText(line.base)}`,
            rupiahText(line.amount)
          );
        }

        case "tax": {
          return line.included
            ? row(
                line.kind,
                line.label,
                `Already inside the prices, on ${rupiahText(line.base)}`,
                `(${rupiahText(line.amount)})`
              )
            : row(
                line.kind,
                line.label,
                `On ${rupiahText(line.base)}`,
                rupiahText(line.amount)
              );
        }

        case "total-rounding": {
          return row(line.kind, line.label, null, signedText(line.amount));
        }

        default: {
          return line satisfies never;
        }
      }
    };

    const billView = (bill: BillView) => {
      // A Session that moved has one table time Line per Segment: name each
      // one's Table.
      const moved =
        new Set(
          bill.lines.flatMap((line) =>
            line.kind === "table-time" ? Option.toArray(line.tableName) : []
          )
        ).size > 1;

      const played = bill.lines.filter(
        (line) =>
          line.kind === "table-time" ||
          line.kind === "package" ||
          line.kind === "minimum-charge" ||
          line.kind === "order"
      );

      const charges = bill.lines.filter((line) => !played.includes(line));
      const hasPieces = bill.lines.some((line) => line.kind === "table-time");

      return h.div.class("stack-tight bill").children(
        h.p
          .class("muted bill-status")
          .children(
            bill.estimate
              ? `Estimate up to ${time(bill.pricedAt)}. Table time counts until the Session stops.`
              : `Priced at ${time(bill.pricedAt)}. Food and drinks, service charge, tax and rounding follow the Venue settings until it’s paid.`
          ),
        played.length === 0
          ? h.p.class("muted").children("Nothing to pay yet.")
          : null,
        h.ul.class("bill-lines").children(
          ...played.map((line) => lineView(line, moved)),
          charges.length > 0
            ? row(
                "subtotal",
                "Subtotal",
                null,
                rupiahText(bill.tableTime + bill.orders)
              )
            : null,
          ...charges.map((line) => lineView(line, moved)),
          h.li
            .class("bill-line bill-total")
            .attr("data-kind", "total")
            .children(
              h.span
                .class("bill-label")
                .children(bill.estimate ? "Total so far" : "Total"),
              h.span.class("money bill-amount").children(rupiahText(bill.total))
            )
        ),
        hasPieces
          ? h.button
              .class("button button-quiet bill-details")
              .attrs({
                type: "button",
                "aria-expanded": model.details ? "true" : "false",
              })
              .on("click", Message.PressedDetails())
              .children(
                model.details
                  ? "Hide how table time was priced"
                  : "Show how table time was priced"
              )
          : null
      );
    };

    const loaded = {
      onInitial: () => h.p.class("loading").children("Loading the Bill…"),
      onFailure: () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "Qulo couldn’t load the Bill. Check your internet connection and try again."
          ),
      onSuccess: ({ value }: { readonly value: BillView }) => billView(value),
    };

    return h.props.bill._tag === "Session"
      ? AsyncResult.match(h.queries.sessionBill, loaded)
      : AsyncResult.match(h.queries.counterSaleBill, loaded);
  },
});

export const BillPanel = BillPanelNoDeps.pipe(
  Component.provide(GetSessionBill.layer),
  Component.provide(GetCounterSaleBill.layer)
);
