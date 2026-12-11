import { ownerRoleId, User } from "@qulo/domain";
import type { Membership } from "@qulo/domain";
import { Match, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { DeleteAccount } from "../api/account.ts";
import { ListVenues } from "../api/venues.ts";
import { AppRoute } from "../routes.ts";

const AppNavigation = Router.navigable(AppRoute);

export const AccountMessage = UiSchema.TaggedEnum({
  TypedEmail: { value: Schema.String },
  PressedDelete: {},
  Deleted: {},
  NotDeleted: {
    status: Schema.Literals([
      "wrong-email",
      "owns-a-venue",
      "not-finished",
      "failed",
    ]),
    remaining: Schema.Number,
  },
  Navigated: {},
});

const Message = AccountMessage;

const Status = Schema.Literals([
  "editing",
  "deleting",
  "deleted",
  "wrong-email",
  "owns-a-venue",
  "not-finished",
  "failed",
]);

const EMAIL_HINT_ID = "delete-account-email-hint";

/** Whether the typed email is the User's own, as the Worker compares it. */
const confirmsEmail = (typed: string, email: string) =>
  typed.trim().toLowerCase() === email;

/** The Venues the User owns. */
const owned = (venues: readonly Membership[]) =>
  venues.filter((membership) => membership.role.id === ownerRoleId);

const plural = (count: number, one: string, many: string) =>
  count === 1 ? `1 ${one}` : `${count} ${many}`;

/**
 * The signed-in User's account. Its danger zone deletes the account after
 * the User types their email. It lists the Venues they will leave. An Owner
 * reads that they hand over the Owner Role or delete the Venue first, with a
 * link to each.
 */
export const AccountPageNoDeps = Html.component({
  name: "AccountPage",
  props: Schema.Struct({ user: User }),
  model: Schema.Struct({
    typed: Schema.String,
    status: Status,
    /** The Venues still to leave, after a delete that didn't finish. */
    remaining: Schema.Number,
  }),
  message: AccountMessage,
  queries: { venues: { query: ListVenues, args: () => ({}) } },
}).make({
  init: () => ({ typed: "", status: "editing" as const, remaining: 0 }),
  update: {
    TypedEmail: ($, { value }) =>
      $.model.status === "deleting" || $.model.status === "deleted"
        ? $.model
        : $.evolve({ typed: value, status: "editing" }),
    PressedDelete: ($) =>
      $.model.status === "deleting" || $.model.status === "deleted"
        ? $.model
        : $.evolve({ status: "deleting" }).run(
            DeleteAccount.make({ payload: { email: $.model.typed } }).pipe(
              Command.match({
                onSuccess: () => Message.Deleted(),
                onFailure: (failure) =>
                  Match.value(failure).pipe(
                    Match.tagsExhaustive({
                      AccountEmailMismatch: () =>
                        Message.NotDeleted({
                          status: "wrong-email",
                          remaining: 0,
                        }),
                      NotAllowed: () =>
                        Message.NotDeleted({
                          status: "owns-a-venue",
                          remaining: 0,
                        }),
                      AccountNotDeleted: ({ remaining }) =>
                        Message.NotDeleted({
                          status: "not-finished",
                          remaining,
                        }),
                      // Signed out already, such as from another tab.
                      Unauthorized: () => Message.Deleted(),
                      HttpApiClientError: () =>
                        Message.NotDeleted({ status: "failed", remaining: 0 }),
                    })
                  ),
              })
            )
          ),
    // The sign-in page shows next, with a notice.
    Deleted: ($) =>
      $.evolve({ status: "deleted" }).run(
        AppNavigation.Home.replace({
          search: { notice: "account-deleted" },
        }).pipe(Command.map(() => Message.Navigated()))
      ),
    NotDeleted: ($, { status, remaining }) => $.evolve({ status, remaining }),
    Navigated: ($) => $.model,
  },
  view: (h, model) => {
    const { email } = h.props.user;

    /**
     * An Owner can't delete their account: every Venue keeps an Owner. An
     * account owns one Venue, but D1 may lag, so this lists each.
     */
    const ownerBlock = (venues: readonly Membership[]) =>
      h.div
        .class("card danger-zone stack")
        .children(
          h.h2.children("Delete your account"),
          venues.length === 0
            ? h.p.children(
                "You own a Venue, so you can’t delete your account yet. Every Venue needs an Owner. First hand over the Owner Role to another Member, or delete the Venue."
              )
            : null,
          ...venues.map((membership) =>
            h.div
              .class("stack")
              .children(
                h.p.children(
                  `You own ${membership.venue.name}, so you can’t delete your account yet. Every Venue needs an Owner. First hand over the Owner Role to another Member, or delete the Venue.`
                ),
                h.div
                  .class("venue-actions")
                  .children(
                    h.a
                      .class("button button-quiet")
                      .attr("href", `/venues/${membership.venue.id}/members`)
                      .children("Hand over the Owner Role"),
                    h.a
                      .class("button button-quiet")
                      .attr("href", `/venues/${membership.venue.id}/delete`)
                      .children("Delete the Venue")
                  )
              )
          )
        );

    const leaving = (venues: readonly Membership[]) =>
      venues.length === 0
        ? h.p.children("You aren’t a Member of any Venue.")
        : h.div
            .class("stack")
            .children(
              h.p.children(
                `You’ll leave ${plural(venues.length, "Venue", "Venues")} right away:`
              ),
              h.ul
                .class("account-venues")
                .children(
                  ...venues.map((membership) =>
                    h.li.children(
                      h.strong.children(membership.venue.name),
                      h.span
                        .class("muted")
                        .children(` · ${membership.role.name}`)
                    )
                  )
                )
            );

    const busy = model.status === "deleting" || model.status === "deleted";

    const problem = Match.value(model.status).pipe(
      Match.when("not-finished", () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            `We couldn’t leave every Venue, so your account isn’t deleted yet. You’re still a Member of ${plural(model.remaining, "Venue", "Venues")}. Try again.`
          )
      ),
      Match.when("failed", () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "We couldn’t delete your account. Check your internet connection and try again."
          )
      ),
      Match.orElse(() => null)
    );

    const deleteForm = (venues: readonly Membership[]) =>
      h.div.class("card danger-zone stack").children(
        h.h2.children("Delete your account"),
        leaving(venues),
        h.p.children(
          "Every browser you’re signed in on is signed out, and your email and name are erased. You can’t undo this. You can sign up again later with the same email, as a new account with no Venues."
        ),
        h.form
          .class("stack")
          .attr("novalidate", "")
          .on("submit", Message.PressedDelete(), { preventDefault: true })
          .children(
            h.div.class("field").children(
              h.label
                .class("field-label")
                .attr("for", "delete-account-email")
                .children(
                  "Type your email, ",
                  h.strong.children(email),
                  ", to confirm"
                ),
              h.input
                .class("input")
                .attrs({
                  id: "delete-account-email",
                  type: "email",
                  autocomplete: "off",
                  spellcheck: "false",
                  "aria-invalid":
                    model.status === "wrong-email" ? "true" : undefined,
                  "aria-describedby":
                    model.status === "wrong-email" ? EMAIL_HINT_ID : undefined,
                })
                .value(model.typed)
                .on("input", (input) =>
                  Message.TypedEmail({ value: input.value })
                ),
              model.status === "wrong-email"
                ? h.p
                    .class("field-error")
                    .attr("id", EMAIL_HINT_ID)
                    .children(`That isn’t your email. Type ${email}.`)
                : null
            ),
            problem,
            h.div.class("venue-actions").children(
              h.button
                .class("button button-danger")
                .attrs({
                  type: "submit",
                  disabled:
                    confirmsEmail(model.typed, email) && !busy ? undefined : "",
                })
                .children(busy ? "Deleting…" : "Delete my account"),
              h.a
                .class("button button-quiet")
                .attr("href", "/")
                .children("Keep it")
            )
          )
      );

    return h.section.class("stack").children(
      h.a.class("back-link").attr("href", "/").children("← Your Venues"),
      h.h1.children("Your account"),
      h.p.class("muted").children(`Signed in as ${email}`),
      AsyncResult.match(h.queries.venues, {
        onInitial: () => h.p.class("loading").children("Loading…"),
        onFailure: () =>
          h.p
            .class("alert")
            .attr("role", "alert")
            .children(
              "Qulo couldn’t load your Venues. Check your internet connection and reload the page."
            ),
        onSuccess: ({ value }) => {
          const ownedVenues = owned(value);

          return ownedVenues.length > 0 || model.status === "owns-a-venue"
            ? ownerBlock(ownedVenues)
            : deleteForm(value);
        },
      })
    );
  },
});

export const AccountPage = AccountPageNoDeps.pipe(
  Component.provide(ListVenues.layer),
  Component.provide(DeleteAccount.layer)
);
