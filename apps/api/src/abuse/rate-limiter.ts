import { Context, Effect, Layer } from "effect";

/** Counts requests per key over a short window, such as a minute. */
export class RateLimiter extends Context.Service<
  RateLimiter,
  {
    /** Counts one request for `key` and says whether it is within the limit. */
    readonly allow: (key: string) => Effect.Effect<boolean>;
  }
>()("api/abuse/RateLimiter") {}

/** A limiter that never resets, for tests: `limit` requests per key, then no more. */
export const memory = (limit: number) => {
  const counts = new Map<string, number>();

  return Layer.succeed(RateLimiter)({
    allow: (key) =>
      Effect.sync(() => {
        const count = (counts.get(key) ?? 0) + 1;
        counts.set(key, count);

        return count <= limit;
      }),
  });
};
