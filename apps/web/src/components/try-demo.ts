import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

export const TryDemoMessage = UiSchema.TaggedEnum({});

/**
 * "Try the demo", the landing page's main action, and the line under it.
 * A Demo venue can't be made yet, so for now it opens the sign-in page and
 * the line says so. The demo will check Turnstile, create the Demo venue
 * and open its Board from here, with no sign-up.
 *
 * Its wrapper takes no box (`display: contents`), so the button sits in the
 * landing page's row of actions and the line under the row.
 */
export const TryDemo = Html.component({
  name: "TryDemo",
  props: Schema.Struct({}),
  model: Schema.Struct({}),
  message: TryDemoMessage,
}).make({
  init: () => ({}),
  update: {},
  view: (h) =>
    h.div
      .class("try-demo")
      .children(
        h.a
          .class("button button-primary try-demo-button")
          .attr("href", "/sign-in")
          .children("Try the demo"),
        h.p
          .class("muted try-demo-note")
          .children(
            "The demo opens soon. Until then, sign in and set up your own Venue. It takes a minute."
          )
      ),
});
