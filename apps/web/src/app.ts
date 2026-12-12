import { Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Component, Head, Router, UiSchema } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";

import { ApiClient } from "./api/api-client.ts";
import { GetMe } from "./api/auth.ts";
import { Shell } from "./components/shell.ts";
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
 * The root: it holds the route and chooses the sign-in page or the signed-in
 * Shell from the `GetMe` query. A Magic link page and a Receipt show either
 * way.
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
    // A Magic link and a Receipt show whether or not anyone is signed in.
    if (route._tag === "MagicLink") {
      return MagicLinkPage(h, {
        props: { token: route.search.token, returnTo: route.search.returnTo },
      });
    }

    if (route._tag === "Receipt") {
      return ReceiptPage(h, { props: { token: route.params.token } });
    }

    return AsyncResult.match(h.queries.me, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        isSignedOut(failure)
          ? SignInPage(h, {
              props: {
                signInError:
                  route._tag === "Home" ? route.search.signInError : undefined,
                notice: route._tag === "Home" ? route.search.notice : undefined,
                // An Invite link opens again after sign-in.
                returnTo:
                  route._tag === "Invite" ? AppRoute.print(route) : undefined,
              },
            })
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
              ),
      onSuccess: ({ value }) =>
        Shell(h, { props: { user: value.user, route } }),
    });
  },
});

export const App = AppNoDeps.pipe(
  Component.provide(GetMe.layer),
  Component.provide(ApiClient.layer)
);
