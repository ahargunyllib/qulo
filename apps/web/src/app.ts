import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Router, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";

import { ApiClient } from "./api/api-client.ts";
import { GetMe } from "./api/auth.ts";
import { Shell } from "./components/shell.ts";
import { LandingPage } from "./pages/landing.ts";
import { LegalPage } from "./pages/legal.ts";
import { MagicLinkPage } from "./pages/magic-link.ts";
import { ReceiptPage } from "./pages/receipt.ts";
import { SignInPage } from "./pages/sign-in.ts";
import { AppRoute } from "./routes.ts";

type MeResult = AsyncResult.AsyncResult<unknown, { readonly _tag: string }>;

const isSignedOut = (me: MeResult) =>
  Option.exists(
    AsyncResult.error(me),
    (failure) => failure._tag === "Unauthorized"
  );

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
});

/**
 * What a signed-out visitor sees. `/` is the landing page, unless it
 * carries a `signInError` or a `notice`, as links from before `/sign-in`
 * and the account-deleted notice do: those show the sign-in page. Every
 * other page asks them to sign in, and an Invite opens again after.
 */
const signedOutPage = (h: Html.H<typeof AppMessage.Type>, route: AppRoute) => {
  if (route._tag === "Home") {
    const { signInError, notice } = route.search;

    return signInError === undefined && notice === undefined
      ? LandingPage(h, {})
      : SignInPage(h, { props: { signInError, notice } });
  }

  if (route._tag === "SignIn") {
    return SignInPage(h, { props: route.search });
  }

  return SignInPage(h, {
    props: {
      returnTo: route._tag === "Invite" ? AppRoute.print(route) : undefined,
    },
  });
};

/**
 * The root: it holds the route and chooses the signed-out page or the
 * signed-in Shell from the `GetMe` query. A Magic link page, a Receipt, the
 * Privacy Policy and the Terms show either way.
 */
export const AppNoDeps = Html.component({
  name: "App",
  props: Schema.Struct({ route: AppRoute }),
  model: Schema.Struct({ route: AppRoute }),
  message: AppMessage,
  queries: { me: { query: GetMe, args: () => ({}) } },
}).make({
  init: ($) => ({ route: $.props.route }),
  update: {
    ChangedRoute: (_, { route }) => ({ route }),
  },
  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) =>
      AppMessage.ChangedRoute({ route })
    ),
  ],
  head: ($) => [
    Head.title(isSignedOut($.queries.me) ? "Sign in · Qulo" : "Qulo"),
    HtmlHead.lang("en"),
  ],
  view: (h, { route }) => {
    // These show whether or not anyone is signed in.
    if (route._tag === "MagicLink") {
      return MagicLinkPage(h, {
        props: { token: route.search.token, returnTo: route.search.returnTo },
      });
    }

    if (route._tag === "Receipt") {
      return ReceiptPage(h, { props: { token: route.params.token } });
    }

    if (route._tag === "Privacy" || route._tag === "Terms") {
      return LegalPage(h, {
        key: route._tag,
        props: { document: route._tag === "Privacy" ? "privacy" : "terms" },
      });
    }

    return AsyncResult.match(h.queries.me, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) => {
        // Signed out, but checking again, as right after "Try the demo"
        // signs the visitor in: wait, rather than flash the sign-in page.
        if (
          isSignedOut(failure) &&
          AsyncResult.isWaiting(h.queries.me) &&
          route._tag !== "Home"
        ) {
          return h.p.class("loading").children("Loading…");
        }

        return isSignedOut(failure)
          ? signedOutPage(h, route)
          : h.main
              .class("sign-in")
              .children(
                h.div
                  .class("card sign-in-card")
                  .children(
                    h.p
                      .class("alert")
                      .attr("role", "alert")
                      .children(
                        "Qulo couldn’t reach its server. Check your internet connection and reload the page."
                      )
                  )
              );
      },
      onSuccess: ({ value }) =>
        Shell(h, {
          props: { user: value.user, demoEndsAt: value.demoEndsAt, route },
        }),
    });
  },
});

export const App = AppNoDeps.pipe(
  Component.provide(GetMe.layer),
  Component.provide(ApiClient.layer)
);
