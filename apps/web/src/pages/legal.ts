import { Schema } from "effect";
import { Head, UiSchema } from "effect/ui";
import { Html, Markdown } from "effect/ui/html";

import { siteFooter, siteHeader } from "../components/site.ts";
import privacy from "../legal/privacy.md";
import terms from "../legal/terms.md";

export const LegalMessage = UiSchema.TaggedEnum({});

const Document = Schema.Literals(["privacy", "terms"]);

const documents = {
  privacy: { title: "Privacy Policy", body: privacy },
  terms: { title: "Terms", body: terms },
} as const;

/**
 * The Privacy Policy or the Terms, for anyone, signed in or not. The text
 * is Markdown in `src/legal`, compiled at build time. It reads as one
 * column and prints without the links around it.
 */
export const LegalPage = Html.component({
  name: "LegalPage",
  props: Schema.Struct({ document: Document }),
  model: Schema.Struct({}),
  message: LegalMessage,
}).make({
  init: () => ({}),
  update: {},
  head: ($) => [Head.title(`${documents[$.props.document].title} · Qulo`)],
  view: (h) =>
    h.div
      .class("site")
      .children(
        siteHeader(h),
        h.main
          .class("site-main legal")
          .children(
            Markdown.view(
              h,
              Markdown.decodeDocument(documents[h.props.document].body)
            ).class("legal-text")
          ),
        siteFooter(h)
      ),
});
