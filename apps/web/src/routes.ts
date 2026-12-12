import { Option, Schema } from "effect";
import { Route } from "effect/ui";

// `/api/*` belongs to the Worker and never reaches the app.
export const AppRoute = Route.union({
  /**
   * The landing page when signed out, and the User's Venues when signed in.
   * `notice` says why a Venue page sent the User here, such as after they
   * left it. Signed out, a `signInError` or a `notice` shows the sign-in
   * page, as links from before `/sign-in` expect, and so does the notice
   * that the User just deleted their account.
   */
  Home: Route.make("/", {
    search: {
      signInError: Schema.optional(Schema.String),
      notice: Schema.optional(Schema.String),
    },
  }),
  /**
   * The sign-in page. `signInError` explains why a Google sign-in came back
   * here, and `returnTo` is the page to open after, such as an Invite. A
   * signed-in User goes on to `returnTo`, or home.
   */
  SignIn: Route.make("/sign-in", {
    search: {
      signInError: Schema.optional(Schema.String),
      notice: Schema.optional(Schema.String),
      returnTo: Schema.optional(Schema.String),
    },
  }),
  /**
   * Where a Magic link email points. The token is used only when the person
   * presses Continue. `returnTo` is the page to open after, such as an Invite.
   */
  MagicLink: Route.make("/sign-in/link", {
    search: {
      token: Schema.optional(Schema.String),
      returnTo: Schema.optional(Schema.String),
    },
  }),
  /**
   * A Receipt, for anyone with its link: no sign-in (ADR 0012). The QR
   * code on a paid Bill points here.
   */
  Receipt: Route.make("/receipts/:token", {
    params: { token: Schema.String },
  }),
  /** The Privacy Policy, for anyone, signed in or not. */
  Privacy: Route.make("/privacy"),
  /** The Terms, for anyone, signed in or not. */
  Terms: Route.make("/terms"),
  /** Where an Invite link points. The person joins only when they press Join. */
  Invite: Route.make("/invite", {
    search: { token: Schema.optional(Schema.String) },
  }),
  /** A Venue's settings, for a Member who can change them. */
  VenueSettings: Route.make("/venues/:venueId/settings", {
    params: { venueId: Schema.String },
  }),
  /** Where the Owner deletes a Venue, after typing its name. */
  VenueDelete: Route.make("/venues/:venueId/delete", {
    params: { venueId: Schema.String },
  }),
  /** The pending Invites of a Venue, for a Member who can invite. */
  VenueInvites: Route.make("/venues/:venueId/invites", {
    params: { venueId: Schema.String },
  }),
  /** The Roles of a Venue, for a Member who can make them. */
  VenueRoles: Route.make("/venues/:venueId/roles", {
    params: { venueId: Schema.String },
  }),
  /** The Table types and Tables of a Venue, for a Member who can manage them. */
  VenueTables: Route.make("/venues/:venueId/tables", {
    params: { venueId: Schema.String },
  }),
  /** The Packages of a Venue, for a Member who can manage rates. */
  VenuePackages: Route.make("/venues/:venueId/packages", {
    params: { venueId: Schema.String },
  }),
  /**
   * The Menu of a Venue, for a Member who can change it or mark Menu items
   * sold out.
   */
  VenueMenu: Route.make("/venues/:venueId/menu", {
    params: { venueId: Schema.String },
  }),
  /** The Rate rules and Special dates of a Venue, for a Member who can manage them. */
  VenueRates: Route.make("/venues/:venueId/rates", {
    params: { venueId: Schema.String },
  }),
  /**
   * The open Balances owed of a Venue, for any Member. A Member who can
   * collect them or write them off does it here.
   */
  VenueBalancesOwed: Route.make("/venues/:venueId/balances-owed", {
    params: { venueId: Schema.String },
  }),
  /**
   * The Bills paid on a Business day, for any Member. A Member who can
   * correct a paid Bill does it here.
   */
  VenuePaidBills: Route.make("/venues/:venueId/paid-bills", {
    params: { venueId: Schema.String },
  }),
  /**
   * The report of a Venue's Business days, for a Member who can see today's
   * or any range.
   */
  VenueReports: Route.make("/venues/:venueId/reports", {
    params: { venueId: Schema.String },
  }),
  /** The Members of a Venue, for a Member who can manage them. */
  VenueMembers: Route.make("/venues/:venueId/members", {
    params: { venueId: Schema.String },
  }),
  /**
   * The dead letters, for an Operator: queue messages that failed every
   * try, each with a Replay button. Anyone else sees the home page, as for
   * a path that doesn't exist (ADR 0011).
   */
  OperatorDeadLetters: Route.make("/operator/dead-letters"),
  /** The signed-in User's account, where they can delete it. */
  Account: Route.make("/account"),
  /** One Venue the signed-in User is a Member of. */
  Venue: Route.make("/venues/:venueId", {
    params: { venueId: Schema.String },
  }),
  NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;

/**
 * The page of the app at `path`, such as an Invite to open after sign-in.
 * Anything else, such as another site, `//host` or `/\host`, is none.
 */
export const appRouteAt = (path: string | undefined): Option.Option<AppRoute> =>
  path !== undefined &&
  path.startsWith("/") &&
  path.charAt(1) !== "/" &&
  path.charAt(1) !== "\\"
    ? AppRoute.parse(path)
    : Option.none();
