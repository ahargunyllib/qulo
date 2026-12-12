import { Timestamp, User } from "@qulo/domain";
import { DateTime, Match, Option, Schema } from "effect";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { SignOut } from "../api/auth.ts";
import { AccountPage } from "../pages/account.ts";
import { HomePage } from "../pages/home.ts";
import { InvitePage } from "../pages/invite.ts";
import { OperatorDeadLettersPage } from "../pages/operator-dead-letters.ts";
import { VenueBalancesOwedPage } from "../pages/venue-balances-owed.ts";
import { VenueDeletePage } from "../pages/venue-delete.ts";
import { VenueInvitesPage } from "../pages/venue-invites.ts";
import { VenueMembersPage } from "../pages/venue-members.ts";
import { VenueMenuPage } from "../pages/venue-menu.ts";
import { VenuePackagesPage } from "../pages/venue-packages.ts";
import { VenuePaidBillsPage } from "../pages/venue-paid-bills.ts";
import { VenueRatesPage } from "../pages/venue-rates.ts";
import { VenueReportsPage } from "../pages/venue-reports.ts";
import { VenueRolesPage } from "../pages/venue-roles.ts";
import { VenueSettingsPage } from "../pages/venue-settings.ts";
import { VenueTablesPage } from "../pages/venue-tables.ts";
import { VenuePage } from "../pages/venue.ts";
import { AppRoute, appRouteAt } from "../routes.ts";

const AppNavigation = Router.navigable(AppRoute);

export const SignedInMessage = UiSchema.TaggedEnum({ Navigated: {} });

/**
 * The sign-in page, opened by a User who is signed in already: it goes on
 * to `returnTo`, such as an Invite, or else home.
 */
const SignedIn = Html.component({
  name: "SignedIn",
  props: Schema.Struct({ returnTo: Schema.optional(Schema.String) }),
  model: Schema.Struct({}),
  message: SignedInMessage,
}).make({
  init: ($) =>
    $.set({}).run(
      Option.match(appRouteAt($.props.returnTo), {
        onNone: () => AppNavigation.Home.replace({}),
        onSome: (route) => Router.replace(AppRoute, route),
      }).pipe(Command.map(() => SignedInMessage.Navigated()))
    ),
  update: { Navigated: ($) => $.model },
  view: (h) => h.p.class("loading").children("Opening Qulo…"),
});

export const ShellMessage = UiSchema.TaggedEnum({
  PressedSignOut: {},
  SignedOut: {},
  FailedSignOut: {},
});

const Message = ShellMessage;

/** The page for a signed-in route. */
const pageFor = (
  h: Html.H<typeof ShellMessage.Type>,
  route: AppRoute,
  user: User
) =>
  Match.value(route).pipe(
    Match.tagsExhaustive({
      Venue: ({ params }) =>
        VenuePage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueSettings: ({ params }) =>
        VenueSettingsPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueDelete: ({ params }) =>
        VenueDeletePage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueInvites: ({ params }) =>
        VenueInvitesPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueMembers: ({ params }) =>
        VenueMembersPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId, userId: user.id },
        }),
      VenueRoles: ({ params }) =>
        VenueRolesPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueTables: ({ params }) =>
        VenueTablesPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenuePackages: ({ params }) =>
        VenuePackagesPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueMenu: ({ params }) =>
        VenueMenuPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenuePaidBills: ({ params }) =>
        VenuePaidBillsPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueReports: ({ params }) =>
        VenueReportsPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueBalancesOwed: ({ params }) =>
        VenueBalancesOwedPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      VenueRates: ({ params }) =>
        VenueRatesPage(h, {
          key: params.venueId,
          props: { venueId: params.venueId },
        }),
      Invite: ({ search }) =>
        search.token === undefined
          ? HomePage(h, {})
          : InvitePage(h, {
              key: search.token,
              props: { token: search.token, user },
            }),
      Account: () => AccountPage(h, { props: { user } }),
      OperatorDeadLetters: () => OperatorDeadLettersPage(h, {}),
      Home: ({ search }) =>
        HomePage(h, {
          key: search.notice ?? "",
          props: { notice: search.notice },
        }),
      SignIn: ({ search }) =>
        SignedIn(h, { props: { returnTo: search.returnTo } }),
      // The App shows these without the Shell.
      MagicLink: () => HomePage(h, {}),
      Receipt: () => HomePage(h, {}),
      Privacy: () => HomePage(h, {}),
      Terms: () => HomePage(h, {}),
      NotFound: () => HomePage(h, {}),
    })
  );

/** When the demo ends, in the browser's own time zone: "Sun 13 Dec, 15:02". */
const demoEndText = (endsAt: DateTime.Utc) =>
  DateTime.formatIntl(
    endsAt,
    new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    })
  );

/**
 * The signed-in frame: who is signed in, the way out, and the page for the
 * route. A Demo venue's visitor sees a banner instead of an email: it says
 * when the demo is deleted, and signing out leads to signing up.
 */
export const ShellNoDeps = Html.component({
  name: "Shell",
  props: Schema.Struct({
    user: User,
    /** When the visitor's Demo venue is deleted. None for everyone else. */
    demoEndsAt: Schema.Option(Timestamp),
    route: AppRoute,
  }),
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
          Option.isSome(h.props.demoEndsAt)
            ? h.span.class("shell-email").children("Demo visitor")
            : h.a
                .class("shell-email")
                .attrs({ href: "/account", title: "Your account" })
                .children(h.props.user.email),
          h.button
            .class("button button-quiet")
            .attr("type", "button")
            .on("click", Message.PressedSignOut())
            .children(model.signingOut ? "Signing out…" : "Sign out")
        )
      ),
      Option.match(h.props.demoEndsAt, {
        onNone: () => null,
        onSome: (endsAt) =>
          h.p
            .class("demo-banner")
            .children(
              h.strong.children("This is a demo. "),
              `It and everything in it is deleted on ${demoEndText(endsAt)}. To run your own hall, sign out and sign in with your email or Google. It’s free.`
            ),
      }),
      model.failed
        ? h.p
            .class("alert")
            .attr("role", "alert")
            .children(
              "We couldn’t sign you out. Check your internet connection and try again."
            )
        : null,
      h.main
        .class("shell-main")
        .children(pageFor(h, h.props.route, h.props.user))
    ),
});

export const Shell = ShellNoDeps.pipe(Component.provide(SignOut.layer));
