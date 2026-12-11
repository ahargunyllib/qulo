import "./styles.css";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";

import { App } from "./app.ts";
import { AppRoute } from "./routes.ts";

const Main = Layer.suspend(() =>
  BrowserHost.mount(
    App,
    Router.props(AppRoute),
    globalThis.document.querySelector("#app") ?? globalThis.document.body
  )
).pipe(
  Layer.provide([
    BrowserRouter.layer({ routes: AppRoute }),
    FetchHttpClient.layer,
  ])
);

Layer.launch(Main).pipe(Effect.runFork);
