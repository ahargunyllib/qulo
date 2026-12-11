import { Context, Effect, Layer, Option, Schema } from "effect";

import { RateLimiter } from "./rate-limiter.ts";
import type { HumanCheckRejected } from "./turnstile.ts";
import { Turnstile } from "./turnstile.ts";

/** This address sent too many requests for the action in the last minute. */
export class RequestLimited extends Schema.TaggedError<RequestLimited>()(
  "RequestLimited",
  {}
) {}

/** The public actions that cost us something, such as an email. Each has its own limit. */
export type GuardedAction = "send-magic-link" | "create-demo-venue";

export class Guard extends Context.Service<
  Guard,
  {
    /** First the per-address rate limit, then Turnstile. */
    readonly check: (input: {
      readonly action: GuardedAction;
      readonly turnstileToken: string | undefined;
      /** The request's headers. Cloudflare puts the address in `cf-connecting-ip`. */
      readonly headers: Readonly<Record<string, string | undefined>>;
    }) => Effect.Effect<void, RequestLimited | HumanCheckRejected>;
  }
>()("api/abuse/Guard") {}

export const layer = Layer.effect(
  Guard,
  Effect.gen(function* () {
    const limiter = yield* RateLimiter;
    const turnstile = yield* Turnstile;

    return Guard.of({
      check: Effect.fn("Guard.check")(function* (input) {
        const ip = Option.fromNullishOr(input.headers["cf-connecting-ip"]);

        const allowed = yield* limiter.allow(
          `${input.action}:${Option.getOrElse(ip, () => "unknown")}`
        );

        if (!allowed) {
          return yield* new RequestLimited();
        }

        return yield* turnstile.verify({ token: input.turnstileToken, ip });
      }),
    });
  })
);
