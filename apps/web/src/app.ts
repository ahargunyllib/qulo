import { Schema } from "effect";
import { Head } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";

/**
 * The placeholder page until M5 builds the landing page. It says what Qulo
 * is and where to follow along.
 */
export const App = Html.component({
  name: "App",
  model: Schema.Struct({}),
  message: Schema.Never,
}).make({
  init: () => ({}),
  update: ($) => $.model,
  head: () => [Head.title("Qulo"), HtmlHead.lang("en")],
  view: (h) =>
    h.main
      .class("placeholder")
      .children(
        h.h1.class("wordmark").children("Qulo"),
        h.p
          .class("lede")
          .children(
            "Run your billiard hall from a tablet: tables, food and drinks, checkout and reports."
          ),
        h.p
          .class("status")
          .children("Qulo is being built. Nothing to try yet."),
        h.a
          .class("link")
          .attr("href", "https://github.com/ahargunyllib/qulo")
          .children("Follow along on GitHub")
      ),
});
