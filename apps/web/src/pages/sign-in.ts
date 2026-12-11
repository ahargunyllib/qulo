import { SignInErrorCode } from "@qulo/api";
import { EmailInput } from "@qulo/domain";
import { Option, Predicate, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { SendMagicLink } from "../api/auth.ts";

const decodeEmail = Schema.decodeUnknownOption(EmailInput);

const Status = Schema.Literals([
  "editing",
  "sending",
  "sent",
  "unavailable",
  "failed",
]);

export const SignInMessage = UiSchema.TaggedEnum({
  UpdatedEmail: { value: Schema.String },
  PressedSend: {},
  Sent: {},
  Failed: { unavailable: Schema.Boolean },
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
  unavailable:
    "Email sign-in isn’t available right now. Try again later, or sign in with Google.",
  failed:
    "We couldn’t send the link. Check your internet connection and try again.",
} as const;

/**
 * The page a signed-out visitor sees: type an email, get a Magic link.
 * It says the same thing whether or not the email has an account.
 */
export const SignInPageNoDeps = Html.component({
  name: "SignInPage",
  props: Schema.Struct({ signInError: Schema.optional(Schema.String) }),
  model: Schema.Struct({
    email: Schema.String,
    status: Status,
    invalid: Schema.Boolean,
  }),
  message: SignInMessage,
}).make({
  init: () => ({ email: "", status: "editing" as const, invalid: false }),
  update: {
    UpdatedEmail: ($, { value }) =>
      $.evolve({ email: value, invalid: false, status: "editing" }),
    PressedSend: ($) => {
      if ($.model.status === "sending") {
        return $.model;
      }

      return Option.match(decodeEmail($.model.email), {
        onNone: () => $.evolve({ invalid: true }),
        onSome: (email) =>
          $.evolve({ status: "sending", invalid: false }).run(
            SendMagicLink.make({ payload: { email } }).pipe(
              Command.match({
                onSuccess: () => Message.Sent(),
                onFailure: (error) =>
                  Message.Failed({
                    unavailable: Predicate.isTagged(
                      error,
                      "EmailSignInUnavailable"
                    ),
                  }),
              })
            )
          ),
      });
    },
    Sent: ($) => $.evolve({ status: "sent" }),
    Failed: ($, { unavailable }) =>
      $.evolve({ status: unavailable ? "unavailable" : "failed" }),
    PressedChangeEmail: ($) => $.evolve({ status: "editing" }),
  },
  view: (h, model) =>
    h.main.class("sign-in").children(
      h.div.class("card sign-in-card").children(
        h.h1.class("wordmark").children("Qulo"),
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
                h.p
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
                  .attrs({ href: "/api/auth/google", rel: "external" })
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
                model.status === "unavailable" || model.status === "failed"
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
              )
      )
    ),
});

export const SignInPage = SignInPageNoDeps.pipe(
  Component.provide(SendMagicLink.layer)
);
