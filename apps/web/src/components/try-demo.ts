import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Mount, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetSignInOptions } from "../api/auth.ts";
import { StartDemo } from "../api/demo.ts";
import { AppRoute } from "../routes.ts";
import { TurnstileWidget } from "./turnstile.ts";

const AppNavigation = Router.navigable(AppRoute);

/** Why a demo didn't start. */
const Problem = Schema.Literals([
  "limited",
  "unavailable",
  "human-check",
  "failed",
]);

type Problem = typeof Problem.Type;

const Status = Schema.Literals([
  "idle",
  "checking",
  "starting",
  "opening",
  ...Problem.literals,
]);

type Status = typeof Status.Type;

const problemOf = (error: { readonly _tag: string }): Problem => {
  switch (error._tag) {
    case "TooManyDemoRequests": {
      return "limited";
    }

    case "DemoUnavailable": {
      return "unavailable";
    }

    case "HumanCheckFailed": {
      return "human-check";
    }

    default: {
      return "failed";
    }
  }
};

const problemText: Record<Problem, string> = {
  limited:
    "You started several demos in a short time. Wait a minute, then try again.",
  unavailable:
    "Today’s demos are all taken. Try again later, or sign in and set up your own Venue.",
  "human-check":
    "We couldn’t check that you’re a person. Finish the check below, then try again.",
  failed:
    "The demo didn’t start. Check your internet connection and try again.",
};

const isProblem = Schema.is(Problem);

/** The button's words: what pressing it does now. */
const buttonText = (status: Status) => {
  if (busy(status)) {
    return "Opening the demo…";
  }

  return isProblem(status) ? "Try the demo again" : "Try the demo";
};

const busy = (status: Status) =>
  status === "checking" || status === "starting" || status === "opening";

export const TryDemoMessage = UiSchema.TaggedEnum({
  Pressed: {},
  /** The Turnstile widget has a new token, or none while there's no good one. */
  ChangedTurnstileToken: { token: Schema.NullOr(Schema.String) },
  Started: { venueId: Schema.String },
  Failed: { problem: Problem },
  Navigated: {},
});

const Message = TryDemoMessage;

/** The Turnstile site key, once the sign-in options are in, if there is one. */
const siteKeyOf = (
  options: AsyncResult.AsyncResult<
    { readonly turnstileSiteKey: Option.Option<string> },
    unknown
  >
) =>
  Option.flatMap(AsyncResult.value(options), (found) => found.turnstileSiteKey);

/** Asks for a Demo venue, with the Turnstile token if there is one. */
const startDemo = (token: string | null) =>
  StartDemo.make({ payload: { turnstileToken: token ?? undefined } }).pipe(
    Command.match({
      onSuccess: ({ venueId }) => Message.Started({ venueId }),
      onFailure: (error) => Message.Failed({ problem: problemOf(error) }),
    })
  );

/**
 * "Try the demo", the landing page's main action. It makes a Demo venue and
 * opens its Board, with no sign-up. The Turnstile check runs as soon as the
 * page opens and shows only if the visitor has to do something, so a press
 * usually starts the demo at once. A press before the check is done waits
 * for it.
 *
 * Its wrapper takes no box (`display: contents`), so the button sits in the
 * landing page's row of actions, and the note and the check under the row.
 */
export const TryDemoNoDeps = Html.component({
  name: "TryDemo",
  props: Schema.Struct({}),
  model: Schema.Struct({
    status: Status,
    turnstileToken: Schema.NullOr(Schema.String),
    /** Raised after each try, because a token works once. */
    turnstileResets: Schema.Number,
  }),
  message: TryDemoMessage,
  queries: { options: { query: GetSignInOptions, args: () => ({}) } },
}).make({
  init: () => ({
    status: "idle" as const,
    turnstileToken: null,
    turnstileResets: 0,
  }),
  update: {
    Pressed: ($) => {
      if (busy($.model.status)) {
        return $.model;
      }

      // The check hasn't passed yet: start once it has.
      const waiting =
        Option.isSome(siteKeyOf($.queries.options)) &&
        $.model.turnstileToken === null;

      return waiting
        ? $.evolve({ status: "checking" })
        : $.evolve({ status: "starting" }).run(
            startDemo($.model.turnstileToken)
          );
    },
    ChangedTurnstileToken: ($, { token }) =>
      // A press that waited for the check goes on now.
      $.model.status === "checking" && token !== null
        ? $.evolve({ turnstileToken: token, status: "starting" }).run(
            startDemo(token)
          )
        : $.evolve({ turnstileToken: token }),
    Started: ($, { venueId }) =>
      $.evolve({ status: "opening" }).run(
        AppNavigation.Venue.push({ params: { venueId } }).pipe(
          Command.map(() => Message.Navigated())
        )
      ),
    Failed: ($, { problem }) =>
      $.evolve({
        status: problem,
        turnstileToken: null,
        turnstileResets: $.model.turnstileResets + 1,
      }),
    Navigated: ($) => $.model,
  },
  view: (h, model) =>
    h.div.class("try-demo").children(
      h.button
        .class("button button-primary try-demo-button")
        .attrs({
          type: "button",
          "aria-busy": busy(model.status) ? "true" : undefined,
        })
        .on("click", Message.Pressed())
        .children(buttonText(model.status)),
      isProblem(model.status)
        ? h.p
            .class("alert try-demo-note")
            .attr("role", "alert")
            .children(problemText[model.status])
        : h.p
            .class("muted try-demo-note")
            .attr("role", "status")
            .children(
              model.status === "checking"
                ? "Checking that you’re a person…"
                : "No sign-up. A hall that’s already busy, yours for 24 hours."
            ),
      Option.match(siteKeyOf(h.queries.options), {
        onNone: () => null,
        onSome: (siteKey) =>
          h.div.class("try-demo-check").onMount(
            TurnstileWidget({
              siteKey,
              resets: model.turnstileResets,
              appearance: "interaction-only",
            }).pipe(
              Mount.map((token) =>
                Message.ChangedTurnstileToken({
                  token: Option.getOrNull(token),
                })
              )
            )
          ),
      })
    ),
});

export const TryDemo = TryDemoNoDeps.pipe(
  Component.provide(StartDemo.layer),
  Component.provide(GetSignInOptions.layer)
);
