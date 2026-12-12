import { Effect, Option, Queue, Schema, Stream } from "effect";
import { Mount } from "effect/ui";

/** The part of Cloudflare's Turnstile script that the widget uses. */
interface TurnstileScript {
  readonly render: (
    container: HTMLElement,
    options: {
      readonly sitekey: string;
      readonly appearance: "always" | "interaction-only";
      readonly callback: (token: string) => void;
      readonly "expired-callback": () => void;
      readonly "error-callback": () => void;
    }
  ) => string;
  readonly reset: (widgetId: string) => void;
  readonly remove: (widgetId: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileScript;
  }
}

const SCRIPT_URL =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** Adds Cloudflare's script once, and waits until it's ready. */
const loadScript = Effect.callback<TurnstileScript>((resume) => {
  const ready = () => {
    if (window.turnstile !== undefined) {
      resume(Effect.succeed(window.turnstile));
    }
  };

  if (window.turnstile !== undefined) {
    ready();

    return;
  }

  let script = document.querySelector<HTMLScriptElement>(
    `script[src="${SCRIPT_URL}"]`
  );

  if (script === null) {
    script = document.createElement("script");
    script.src = SCRIPT_URL;
    script.async = true;
    document.head.append(script);
  }

  script.addEventListener("load", ready, { once: true });
});

/**
 * Cloudflare's Turnstile widget. It reports a token once the check passes,
 * and none while there's no good token. Raise `resets` after a token is used:
 * each token works once. With `interaction-only`, the widget shows only when
 * the visitor has to do something.
 */
export const TurnstileWidget = Mount.makeStream(
  "TurnstileWidget",
  {
    args: {
      siteKey: Schema.String,
      resets: Schema.Number,
      appearance: Schema.Literals(["always", "interaction-only"]),
    },
  },
  (node: HTMLElement, { siteKey, appearance }, changes) =>
    Stream.callback<Option.Option<string>>((queue) =>
      Effect.gen(function* () {
        Queue.offerUnsafe(queue, Option.none());
        const turnstile = yield* loadScript;

        const widgetId = yield* Effect.acquireRelease(
          Effect.sync(() =>
            turnstile.render(node, {
              sitekey: siteKey,
              appearance,
              callback: (token) => {
                Queue.offerUnsafe(queue, Option.some(token));
              },
              "expired-callback": () => {
                Queue.offerUnsafe(queue, Option.none());
              },
              "error-callback": () => {
                Queue.offerUnsafe(queue, Option.none());
              },
            })
          ),
          (id) =>
            Effect.sync(() => {
              turnstile.remove(id);
            })
        );

        yield* Stream.runForEach(changes, () =>
          Effect.sync(() => {
            Queue.offerUnsafe(queue, Option.none());
            turnstile.reset(widgetId);
          })
        ).pipe(Effect.forkScoped);
      })
    )
);
