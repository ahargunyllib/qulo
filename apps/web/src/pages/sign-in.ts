import { SignInErrorCode } from "@qulo/api";
import { EmailInput } from "@qulo/domain";
import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetSignInOptions, SendMagicLink } from "../api/auth.ts";
import { TurnstileWidget } from "../components/turnstile.ts";

const decodeEmail = Schema.decodeUnknownOption(EmailInput);

/** Why a send didn't go out. */
const Problem = Schema.Literals([
  "unavailable",
  "limited",
  "human-check",
  "failed",
]);

type Problem = typeof Problem.Type;

const Status = Schema.Literals([
  "editing",
  "checking",
  "sending",
  "sent",
  ...Problem.literals,
]);

const problemOf = (error: { readonly _tag: string }): Problem => {
  switch (error._tag) {
    case "EmailSignInUnavailable": {
      return "unavailable";
    }

    case "TooManySignInRequests": {
      return "limited";
    }

    case "HumanCheckFailed": {
      return "human-check";
    }

    default: {
      return "failed";
    }
  }
};

export const SignInMessage = UiSchema.TaggedEnum({
  UpdatedEmail: { value: Schema.String },
  PressedSend: {},
  Sent: {},
  Failed: { problem: Problem },
  /** The Turnstile widget has a new token, or none while there's no good one. */
  ChangedTurnstileToken: { token: Schema.NullOr(Schema.String) },
  PressedChangeEmail: {},
});

const Message = SignInMessage;

const EMAIL_ERROR_ID = "sign-in-email-error";

const isSignInErrorCode = Schema.is(SignInErrorCode);

const googleErrorText: Record<SignInErrorCode, string> = {
  google_cancelled:
    "Google sign-in was cancelled. Try again, or use your email instead.",
  google_failed:
    "Google sign-in didn’t work. Try again, or use your email instead.",
  google_unavailable:
    "Google sign-in isn’t available right now. Use your email instead.",
  google_email_unverified:
    "Your Google account’s email isn’t verified yet. Verify it with Google, or use your email instead.",
};

const statusText = {
  checking: "Wait for the security check to finish, then send again.",
  unavailable:
    "Email sign-in isn’t available right now. Try again later, or sign in with Google.",
  limited:
    "Too many sign-in links were asked for. Check your email for one we already sent, or try again in an hour.",
  "human-check":
    "We couldn’t check that you’re a person. Wait for the check above to finish, then send again.",
  failed:
    "We couldn’t send the link. Check your internet connection and try again.",
} as const;

const hasStatusText = (
  status: typeof Status.Type
): status is keyof typeof statusText => Object.hasOwn(statusText, status);

/**
 * The sign-in page: Google, or type an email and get a Magic link. It says
 * the same thing whether or not the email has an account. The wordmark goes
 * back to the landing page, and the Terms and Privacy Policy are linked.
 */
export const SignInPageNoDeps = Html.component({
  name: "SignInPage",
  props: Schema.Struct({
    signInError: Schema.optional(Schema.String),
    /** `account-deleted`: the User just deleted their account here. */
    notice: Schema.optional(Schema.String),
    /** A page to open after sign-in, such as the Invite the visitor opened. */
    returnTo: Schema.optional(Schema.String),
  }),
  model: Schema.Struct({
    email: Schema.String,
    status: Status,
    invalid: Schema.Boolean,
    /** Whether the Turnstile widget is on the page. */
    turnstileShown: Schema.Boolean,
    turnstileToken: Schema.NullOr(Schema.String),
    /** Raised after each send, because a token works once. */
    turnstileResets: Schema.Number,
  }),
  message: SignInMessage,
  queries: { options: { query: GetSignInOptions, args: () => ({}) } },
}).make({
  init: () => ({
    email: "",
    status: "editing" as const,
    invalid: false,
    turnstileShown: false,
    turnstileToken: null,
    turnstileResets: 0,
  }),
  update: {
    UpdatedEmail: ($, { value }) =>
      $.evolve({ email: value, invalid: false, status: "editing" }),
    PressedSend: ($) => {
      if ($.model.status === "sending") {
        return $.model;
      }

      const token = $.model.turnstileToken;

      return Option.match(decodeEmail($.model.email), {
        onNone: () => $.evolve({ invalid: true }),
        onSome: (email) =>
          $.model.turnstileShown && token === null
            ? $.evolve({ status: "checking", invalid: false })
            : $.evolve({ status: "sending", invalid: false }).run(
                SendMagicLink.make({
                  payload: {
                    email,
                    turnstileToken: token ?? undefined,
                    returnTo: $.props.returnTo,
                  },
                }).pipe(
                  Command.match({
                    onSuccess: () => Message.Sent(),
                    onFailure: (error) =>
                      Message.Failed({ problem: problemOf(error) }),
                  })
                )
              ),
      });
    },
    Sent: ($) =>
      $.evolve({
        status: "sent",
        turnstileToken: null,
        turnstileResets: $.model.turnstileResets + 1,
      }),
    Failed: ($, { problem }) =>
      $.evolve({
        status: problem,
        turnstileToken: null,
        turnstileResets: $.model.turnstileResets + 1,
      }),
    ChangedTurnstileToken: ($, { token }) =>
      $.evolve({
        turnstileShown: true,
        turnstileToken: token,
        status: $.model.status === "checking" ? "editing" : $.model.status,
      }),
    PressedChangeEmail: ($) => $.evolve({ status: "editing" }),
  },
  view: (h, model) =>
    h.main.class("sign-in").children(
      h.div.class("card sign-in-card").children(
        h.h1
          .class("wordmark")
          .children(h.a.class("site-home").attr("href", "/").children("Qulo")),
        model.status === "sent"
          ? h.div
              .attr("role", "status")
              .children(
                h.h2.children("Check your email"),
                h.p.children(
                  `We sent a sign-in link to ${model.email.trim().toLowerCase()}. It works once, for 15 minutes.`
                ),
                h.button
                  .class("button button-quiet")
                  .attr("type", "button")
                  .on("click", Message.PressedChangeEmail())
                  .children("Use a different email")
              )
          : h.form
              .class("stack")
              .attr("novalidate", "")
              .on("submit", Message.PressedSend(), { preventDefault: true })
              .children(
                h.props.notice === "account-deleted"
                  ? h.p
                      .class("notice")
                      .attr("role", "status")
                      .children(
                        "Your account is deleted, and you’re signed out. You can sign up again with the same email any time, as a new account."
                      )
                  : null,
                h.props.returnTo?.startsWith("/invite") === true
                  ? h.p
                      .class("notice")
                      .children(
                        "You’re invited to join a Venue. Sign in with the email address the Invite was sent to. There’s no password."
                      )
                  : h.p
                      .class("muted")
                      .children(
                        "Sign in to run your billiard hall. There’s no password."
                      ),
                isSignInErrorCode(h.props.signInError)
                  ? h.p
                      .class("alert")
                      .attr("role", "alert")
                      .children(googleErrorText[h.props.signInError])
                  : null,
                h.a
                  .class("button button-quiet button-large")
                  // `external`: a full page load, so the Worker can redirect to Google.
                  .attrs({
                    href:
                      h.props.returnTo === undefined
                        ? "/api/auth/google"
                        : `/api/auth/google?${new URLSearchParams({ returnTo: h.props.returnTo }).toString()}`,
                    rel: "external",
                  })
                  .children("Continue with Google"),
                h.p.class("divider").children("or"),
                h.div.class("field").children(
                  h.label
                    .class("field-label")
                    .attr("for", "sign-in-email")
                    .children("Email"),
                  h.input
                    .class("input")
                    .attrs({
                      id: "sign-in-email",
                      type: "email",
                      autocomplete: "email",
                      inputmode: "email",
                      enterkeyhint: "send",
                      "aria-invalid": model.invalid ? "true" : undefined,
                      "aria-describedby": model.invalid
                        ? EMAIL_ERROR_ID
                        : undefined,
                    })
                    .value(model.email)
                    .on("input", ({ value }) =>
                      Message.UpdatedEmail({ value })
                    ),
                  model.invalid
                    ? h.p
                        .class("field-error")
                        .attrs({ id: EMAIL_ERROR_ID, role: "alert" })
                        .children(
                          "Enter an email address, like ana@example.com."
                        )
                    : null
                ),
                Option.match(
                  Option.flatMap(
                    AsyncResult.value(h.queries.options),
                    (options) => options.turnstileSiteKey
                  ),
                  {
                    onNone: () => null,
                    onSome: (siteKey) =>
                      h.div.class("turnstile").onMount(
                        TurnstileWidget({
                          siteKey,
                          resets: model.turnstileResets,
                          appearance: "always",
                        }).pipe(
                          Mount.map((token) =>
                            Message.ChangedTurnstileToken({
                              token: Option.getOrNull(token),
                            })
                          )
                        )
                      ),
                  }
                ),
                hasStatusText(model.status)
                  ? h.p
                      .class("alert")
                      .attr("role", "alert")
                      .children(statusText[model.status])
                  : null,
                h.button
                  .class("button button-primary button-large")
                  .attr("type", "submit")
                  .children(
                    model.status === "sending"
                      ? "Sending…"
                      : "Email me a sign-in link"
                  )
              ),
        h.p
          .class("muted sign-in-legal")
          .children(
            "By signing in, you agree to the ",
            h.a.class("site-link").attr("href", "/terms").children("Terms"),
            ". The ",
            h.a
              .class("site-link")
              .attr("href", "/privacy")
              .children("Privacy Policy"),
            " says what Qulo keeps about you."
          )
      )
    ),
});

export const SignInPage = SignInPageNoDeps.pipe(
  Component.provide(SendMagicLink.layer),
  Component.provide(GetSignInOptions.layer)
);
