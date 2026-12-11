import "./styles.css";
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";

import { App } from "./app.ts";

const Main = Layer.suspend(() =>
  BrowserHost.mount(
    App,
    {},
    globalThis.document.querySelector("#app") ?? globalThis.document.body
  )
);

Layer.launch(Main).pipe(Effect.runFork);
