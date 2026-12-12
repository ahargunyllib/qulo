import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { renderSVG } from "uqr";

import { CopyText } from "./copy-text.ts";

/** The Receipt's link on this app, such as `https://…/receipts/<token>`. */
export const receiptUrl = (token: string) =>
  new URL(`/receipts/${token}`, globalThis.location.origin).href;

// One QR code per link: a Bill shows again often, its link never changes.
const qrCodes = new Map<string, string>();

/**
 * A QR code of `text` as an SVG image URL, black on white so it scans on a
 * dark screen too. Medium error correction survives a scratched screen.
 */
const qrCodeOf = (text: string) => {
  const known = qrCodes.get(text);

  if (known !== undefined) {
    return known;
  }

  const url = `data:image/svg+xml,${encodeURIComponent(
    renderSVG(text, { ecc: "M", border: 2, pixelSize: 6 })
  )}`;

  qrCodes.set(text, url);

  return url;
};

export const ReceiptLinkMessage = UiSchema.TaggedEnum({
  PressedCopy: {},
  Copied: { copied: Schema.Boolean },
});

const Message = ReceiptLinkMessage;

/**
 * A paid Bill's Receipt: a QR code the customer scans, the link, and Copy
 * link to send it in a chat. Anyone with the link sees the Receipt, so it
 * shows this paid Bill only.
 */
export const ReceiptLinkNoDeps = Html.component({
  name: "ReceiptLink",
  props: Schema.Struct({ token: Schema.String }),
  model: Schema.Struct({ copied: Schema.NullOr(Schema.Boolean) }),
  message: ReceiptLinkMessage,
}).make({
  init: () => ({ copied: null }),
  update: {
    PressedCopy: ($) =>
      $.run(
        CopyText.make({ text: receiptUrl($.props.token) }).pipe(
          Command.map((copied) => Message.Copied({ copied }))
        )
      ),
    Copied: ($, { copied }) => $.evolve({ copied }),
  },
  view: (h, model) => {
    const url = receiptUrl(h.props.token);

    return h.div
      .class("receipt-link")
      .attr("aria-label", "Receipt")
      .children(
        h.img.class("receipt-qr").attrs({
          src: qrCodeOf(url),
          alt: "QR code of the Receipt’s link",
          width: "144",
          height: "144",
        }),
        h.div.class("stack-tight receipt-link-text").children(
          h.h4.class("bill-corrections-title").children("Receipt"),
          h.p
            .class("muted")
            .children(
              "The customer scans the code to open the Receipt, or you send them the link. Anyone with it sees this Bill, and only this Bill."
            ),
          h.a
            .class("receipt-url")
            .attrs({ href: url, target: "_blank", rel: "noopener" })
            .children(url),
          h.div.class("venue-actions").children(
            h.button
              .class("button")
              .attr("type", "button")
              .on("click", Message.PressedCopy())
              .children(model.copied === true ? "Copied" : "Copy link")
          ),
          model.copied === false
            ? h.p
                .class("alert")
                .attr("role", "alert")
                .children(
                  "Your browser didn’t allow copying. Select the link and copy it yourself."
                )
            : null
        )
      );
  },
});

export const ReceiptLink = ReceiptLinkNoDeps.pipe(
  Component.provide(CopyText.layer)
);
