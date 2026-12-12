import type { Receipt, ReceiptEntry, ReceiptLine } from "@qulo/domain";
import { receiptStandingOf } from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Head, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";

import { CheckReceiptAgain, GetReceipt, PrintPage } from "../api/receipts.ts";
import { minutesText } from "../components/bill.ts";
import { rupiahText } from "../components/rate-windows.ts";

export const ReceiptPageMessage = UiSchema.TaggedEnum({
  PressedCheckAgain: {},
  PressedPrint: {},
  Done: {},
});

const Message = ReceiptPageMessage;

/** An amount that may take money off, such as a discount: "−Rp1,200". */
const signedText = (amount: number) =>
  amount < 0 ? `−${rupiahText(-amount)}` : rupiahText(amount);

/** Times in the Venue's time zone, as its Receipt prints them. */
const clockOf = (timeZone: DateTime.TimeZone) => {
  const zone = DateTime.zoneToString(timeZone);

  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

  const day = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  });

  return {
    /** "20:00" */
    time: (at: DateTime.Utc) => time.format(DateTime.toEpochMillis(at)),
    /** "Fri, 11 Dec 2026, 20:00" */
    moment: (at: DateTime.Utc) =>
      `${day.format(DateTime.toEpochMillis(at))}, ${time.format(
        DateTime.toEpochMillis(at)
      )}`,
  };
};

/** The kinds of Line a customer played or ordered, before the charges. */
const played = new Set<ReceiptLine["kind"]>([
  "table-time",
  "package",
  "minimum-charge",
  "order",
]);

/**
 * A Receipt, for anyone with its link: no sign-in (ADR 0012). It shows one
 * paid Bill as it was paid, then what happened since: collections of a
 * Balance owed, a Write-off of the rest, and each Correction. Narrow, so it
 * prints on a receipt printer, and it prints on A4 too. Until the Receipt
 * arrives, a few seconds after the Bill is paid, it says so, and an unknown
 * link gets the same words.
 */
export const ReceiptPageNoDeps = Html.component({
  name: "ReceiptPage",
  props: Schema.Struct({ token: Schema.String }),
  model: Schema.Struct({}),
  message: ReceiptPageMessage,
  queries: {
    receipt: {
      query: GetReceipt,
      args: ($) => ({ params: { token: $.props.token } }),
    },
  },
}).make({
  init: () => ({}),
  update: {
    PressedCheckAgain: ($) =>
      $.run(CheckReceiptAgain.make({}).pipe(Command.map(() => Message.Done()))),
    PressedPrint: ($) =>
      $.run(PrintPage.make({}).pipe(Command.map(() => Message.Done()))),
    Done: ($) => $.model,
  },
  head: ($) => [
    Head.title(
      Option.match(AsyncResult.value($.queries.receipt), {
        onNone: () => "Receipt · Qulo",
        onSome: (receipt) => `Receipt · ${receipt.venue.name}`,
      })
    ),
    // A Receipt is for the customer, not for search engines, and its link
    // is its only key: never send it on as a Referer.
    HtmlHead.meta({ name: "robots", content: "noindex, nofollow" }),
    HtmlHead.meta({ name: "referrer", content: "no-referrer" }),
  ],
  view: (h) => {
    const row = (
      kind: string,
      label: string,
      detail: string | null,
      amount: string | null
    ) =>
      h.li
        .class("bill-line receipt-line")
        .attr("data-kind", kind)
        .children(
          h.span.class("bill-label").children(label),
          amount === null
            ? null
            : h.span.class("money bill-amount").children(amount),
          detail === null
            ? null
            : h.span.class("muted bill-detail").children(detail)
        );

    const receiptView = (receipt: Receipt) => {
      const clock = clockOf(receipt.timeZone);

      const lineRow = (line: ReceiptLine) => {
        switch (line.kind) {
          case "table-time": {
            const table = Option.map(line.tableName, (name) => `Table ${name}`);

            const span = Option.map(
              Option.all([line.startedAt, line.endedAt]),
              ([from, to]) => `${clock.time(from)}–${clock.time(to)}`
            );

            const minutes =
              line.billedMinutes === line.minutes
                ? minutesText(line.minutes)
                : `${minutesText(line.minutes)} played, ${minutesText(
                    line.billedMinutes
                  )} billed`;

            return row(
              line.kind,
              line.label,
              [...Option.toArray(table), ...Option.toArray(span), minutes].join(
                " · "
              ),
              rupiahText(line.amount)
            );
          }

          case "package": {
            return row(
              line.kind,
              line.label,
              minutesText(line.minutes),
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

          case "tax": {
            return row(
              line.kind,
              line.label,
              line.included ? "Already in the prices" : null,
              rupiahText(line.amount)
            );
          }

          case "minimum-charge":
          case "service-charge":
          case "discount":
          case "total-rounding": {
            return row(line.kind, line.label, null, signedText(line.amount));
          }

          default: {
            return line satisfies never;
          }
        }
      };

      const entryRow = (entry: ReceiptEntry) => {
        const when = clock.moment(entry.at);

        switch (entry.kind) {
          case "collected": {
            return row(
              entry.kind,
              `Paid toward the balance, ${entry.method}`,
              `${when} · ${rupiahText(entry.left)} left to pay`,
              rupiahText(entry.amount)
            );
          }

          case "written-off": {
            return row(
              entry.kind,
              "Rest of the balance written off",
              when,
              rupiahText(entry.amount)
            );
          }

          case "refund": {
            return row(
              entry.kind,
              `Refund, ${entry.method}`,
              when,
              signedText(-entry.amount)
            );
          }

          case "extra-payment": {
            return row(
              entry.kind,
              `Paid later, ${entry.method}`,
              when,
              rupiahText(entry.amount)
            );
          }

          case "payment-method": {
            return row(
              entry.kind,
              `${entry.previous} changed to ${entry.method}`,
              `${when} · a ${rupiahText(entry.amount)} Payment`,
              null
            );
          }

          case "price-fix": {
            return row(
              entry.kind,
              "Price corrected",
              `${when} · total now ${rupiahText(entry.total)}`,
              signedText(entry.amount)
            );
          }

          default: {
            return entry satisfies never;
          }
        }
      };

      const lines = receipt.lines.filter((line) => played.has(line.kind));
      const charges = receipt.lines.filter((line) => !played.has(line.kind));
      const standing = receiptStandingOf(receipt);
      const corrected = receipt.history.some((entry) => "total" in entry);

      return h.article
        .class("receipt")
        .attr("aria-label", "Receipt")
        .children(
          h.header
            .class("receipt-head")
            .children(
              h.h1.class("receipt-venue").children(receipt.venue.name),
              ...Option.toArray(
                Option.map(receipt.venue.address, (address) =>
                  h.p.class("receipt-address").children(address)
                )
              ),
              ...Option.toArray(
                Option.map(receipt.venue.taxId, (taxId) =>
                  h.p.children(`Tax ID ${taxId}`)
                )
              ),
              h.p
                .class("muted receipt-paid")
                .children(`Paid ${clock.moment(receipt.paidAt)}`)
            ),
          h.ul.class("bill-lines receipt-lines").children(
            ...lines.map(lineRow),
            charges.length > 0
              ? row(
                  "subtotal",
                  "Subtotal",
                  null,
                  rupiahText(lines.reduce((sum, line) => sum + line.amount, 0))
                )
              : null,
            ...charges.map(lineRow),
            h.li
              .class("bill-line bill-total")
              .attr("data-kind", "total")
              .children(
                h.span.class("bill-label").children("Total"),
                h.span
                  .class("money bill-amount")
                  .children(rupiahText(receipt.total))
              )
          ),
          h.ul
            .class("bill-lines receipt-lines receipt-payments")
            .attr("aria-label", "Payments")
            .children(
              ...receipt.payments.map((payment) =>
                row("payment", payment.method, null, rupiahText(payment.amount))
              ),
              receipt.change > 0
                ? row("change", "Change", null, rupiahText(receipt.change))
                : null,
              receipt.tip > 0
                ? row("tip", "Tip", null, rupiahText(receipt.tip))
                : null,
              ...Option.toArray(
                Option.map(receipt.balanceOwed, (amount) =>
                  row("balance-owed", "Left to pay", null, rupiahText(amount))
                )
              ),
              ...Option.toArray(
                Option.map(receipt.writeOff, (amount) =>
                  row("write-off", "Written off", null, rupiahText(amount))
                )
              )
            ),
          receipt.history.length === 0
            ? null
            : h.section
                .class("stack-tight receipt-history")
                .attr("aria-label", "Since it was paid")
                .children(
                  h.h2.class("receipt-title").children("Since it was paid"),
                  h.ul.class("bill-lines receipt-lines").children(
                    ...receipt.history.map(entryRow),
                    corrected
                      ? h.li
                          .class("bill-line bill-total")
                          .attr("data-kind", "corrected-total")
                          .children(
                            h.span
                              .class("bill-label")
                              .children("Corrected total"),
                            h.span
                              .class("money bill-amount")
                              .children(rupiahText(standing.total))
                          )
                      : null,
                    ...Option.toArray(
                      Option.map(standing.owed, (owed) =>
                        row(
                          "still-owed",
                          owed === 0 ? "Nothing left to pay" : "Left to pay",
                          null,
                          owed === 0 ? null : rupiahText(owed)
                        )
                      )
                    )
                  )
                ),
          ...Option.toArray(
            Option.map(receipt.venue.footer, (footer) =>
              h.p.class("receipt-footer").children(footer)
            )
          ),
          h.p.class("muted receipt-by").children("Receipt by Qulo")
        );
    };

    const waiting = (title: string, text: string) =>
      h.section
        .class("card stack receipt-waiting")
        .children(
          h.h1.children(title),
          h.p.class("muted").children(text),
          h.div
            .class("venue-actions")
            .children(
              h.button
                .class("button button-primary")
                .attr("type", "button")
                .on("click", Message.PressedCheckAgain())
                .children("Check again")
            )
        );

    return h.main.class("receipt-page").children(
      AsyncResult.match(h.queries.receipt, {
        onInitial: () => h.p.class("loading").children("Loading the Receipt…"),
        onFailure: (failure) =>
          Option.exists(
            AsyncResult.error(failure),
            (found) => found._tag === "ReceiptNotFound"
          )
            ? waiting(
                "This Receipt is on its way",
                "A Receipt arrives a few seconds after the Bill is paid. Check again in a moment. If it still isn’t here, ask the venue for the link again."
              )
            : waiting(
                "Qulo couldn’t load this Receipt",
                "Check your internet connection and try again."
              ),
        onSuccess: ({ value }) =>
          h.div
            .class("stack receipt-sheet")
            .children(
              receiptView(value),
              h.div
                .class("venue-actions receipt-actions")
                .children(
                  h.button
                    .class("button")
                    .attr("type", "button")
                    .on("click", Message.PressedPrint())
                    .children("Print")
                )
            ),
      })
    );
  },
});

export const ReceiptPage = ReceiptPageNoDeps.pipe(
  Component.provide(GetReceipt.layer),
  Component.provide(CheckReceiptAgain.layer),
  Component.provide(PrintPage.layer)
);
