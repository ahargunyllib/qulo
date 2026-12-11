import type { MagicLinkProblem } from "@qulo/api";
import { MagicLinkProblem as Problem } from "@qulo/api";
import { Option, Schema } from "effect";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { RedeemMagicLink } from "../api/auth.ts";
import { AppRoute } from "../routes.ts";

const AppNavigation = Router.navigable(AppRoute);

export const MagicLinkMessage = UiSchema.TaggedEnum({
  PressedContinue: {},
  Redeemed: {},
  Rejected: { problem: Problem },
  Failed: {},
  Navigated: {},
});

const Message = MagicLinkMessage;

/**
 * Opens `returnTo` if it is a page of the app, such as an Invite, else the
 * home page.
 */
const goOn = (returnTo: string | undefined) =>
  Option.match(
    Option.flatMap(Option.fromNullishOr(returnTo), (path) =>
      path.startsWith("/") && !path.startsWith("//")
        ? AppRoute.parse(path)
        : Option.none()
    ),
    {
      onNone: () => AppNavigation.Home.replace({}),
      onSome: (route) => Router.replace(AppRoute, route),
    }
  ).pipe(Command.map(() => Message.Navigated()));

const problemText: Record<MagicLinkProblem, string> = {
  expired: "This link has expired. A sign-in link works for 15 minutes.",
  used: "This link was already used. Each sign-in link works once.",
  unknown:
    "This link doesn’t work. Open the newest link from the email, or ask for a new one.",
};

/**
 * Where a Magic link email points. The link is used only when the person
 * presses Continue, so a mail scanner that opens links can't use it up.
 */
export const MagicLinkPageNoDeps = Html.component({
  name: "MagicLinkPage",
  props: Schema.Struct({
    token: Schema.optional(Schema.String),
    returnTo: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    state: Schema.Literals(["ready", "signing-in", "rejected", "failed"]),
    problem: Schema.NullOr(Problem),
  }),
  message: MagicLinkMessage,
}).make({
  init: ($) =>
    $.props.token === undefined
      ? { state: "rejected" as const, problem: "unknown" as const }
      : { state: "ready" as const, problem: null },
  update: {
    PressedContinue: ($) =>
      $.props.token === undefined || $.model.state === "signing-in"
        ? $.model
        : $.evolve({ state: "signing-in" }).run(
            RedeemMagicLink.make({ payload: { token: $.props.token } }).pipe(
              Command.match({
                onSuccess: () => Message.Redeemed(),
                onFailure: (error) =>
                  error._tag === "MagicLinkInvalid"
                    ? Message.Rejected({ problem: error.problem })
                    : Message.Failed(),
              })
            )
          ),
    // Signed in: the app shows the Home page from the refreshed GetMe query.
    Redeemed: ($) => $.run(goOn($.props.returnTo)),
    Rejected: ($, { problem }) => $.evolve({ state: "rejected", problem }),
    Failed: ($) => $.evolve({ state: "failed" }),
    Navigated: ($) => $.model,
  },
  view: (h, model) =>
    h.main.class("sign-in").children(
      h.div.class("card sign-in-card stack").children(
        h.h1.class("wordmark").children("Qulo"),
        model.state === "rejected" || model.state === "failed"
          ? h.p
              .class("alert")
              .attr("role", "alert")
              .children(
                model.state === "failed"
                  ? "We couldn’t sign you in. Check your internet connection and try again."
                  : problemText[model.problem ?? "unknown"]
              )
          : h.p.children("Press Continue to finish signing in on this device."),
        model.state === "rejected"
          ? h.a
              .class("button button-primary button-large")
              .attr("href", "/")
              .children("Send a new link")
          : h.button
              .class("button button-primary button-large")
              .attr("type", "button")
              .on("click", Message.PressedContinue())
              .children(
                model.state === "signing-in" ? "Signing in…" : "Continue"
              )
      )
    ),
});

export const MagicLinkPage = MagicLinkPageNoDeps.pipe(
  Component.provide(RedeemMagicLink.layer)
);
