import { User } from "@qulo/domain";
import { Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { SignOut } from "../api/auth.ts";
import { HomePage } from "../pages/home.ts";
import { VenuePage } from "../pages/venue.ts";
import { AppRoute } from "../routes.ts";

export const ShellMessage = UiSchema.TaggedEnum({
  PressedSignOut: {},
  SignedOut: {},
  FailedSignOut: {},
});

const Message = ShellMessage;

/** The signed-in frame: who is signed in, the way out, and the page for the route. */
export const ShellNoDeps = Html.component({
  name: "Shell",
  props: Schema.Struct({ user: User, route: AppRoute }),
  model: Schema.Struct({ signingOut: Schema.Boolean, failed: Schema.Boolean }),
  message: ShellMessage,
}).make({
  init: () => ({ signingOut: false, failed: false }),
  update: {
    PressedSignOut: ($) =>
      $.model.signingOut
        ? $.model
        : $.evolve({ signingOut: true, failed: false }).run(
            SignOut.make({}).pipe(
              Command.match({
                onSuccess: () => Message.SignedOut(),
                onFailure: () => Message.FailedSignOut(),
              })
            )
          ),
    // The GetMe query fails next, and the app shows the sign-in page.
    SignedOut: ($) => $.evolve({ signingOut: false }),
    FailedSignOut: ($) => $.evolve({ signingOut: false, failed: true }),
  },
  view: (h, model) =>
    h.div.class("shell").children(
      h.header.class("shell-bar").children(
        h.span.class("wordmark wordmark-small").children("Qulo"),
        h.div.class("shell-account").children(
          h.span.class("muted").children(h.props.user.email),
          h.button
            .class("button button-quiet")
            .attr("type", "button")
            .on("click", Message.PressedSignOut())
            .children(model.signingOut ? "Signing out…" : "Sign out")
        )
      ),
      model.failed
        ? h.p
            .class("alert")
            .attr("role", "alert")
            .children(
              "We couldn’t sign you out. Check your internet connection and try again."
            )
        : null,
      h.main.class("shell-main").children(
        h.props.route._tag === "Venue"
          ? VenuePage(h, {
              key: h.props.route.params.venueId,
              props: { venueId: h.props.route.params.venueId },
            })
          : HomePage(h, {})
      )
    ),
});

export const Shell = ShellNoDeps.pipe(Component.provide(SignOut.layer));
