import {
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const Siteverify = Schema.Struct({ success: Schema.Boolean });

/** The Turnstile token was missing, or Cloudflare didn't accept it. */
export class HumanCheckRejected extends Schema.TaggedError<HumanCheckRejected>()(
  "HumanCheckRejected",
  {}
) {}

export class Turnstile extends Context.Service<
  Turnstile,
  {
    /** The public key the web app renders the widget with. None when Turnstile is off. */
    readonly siteKey: Option.Option<string>;
    /** Asks Cloudflare whether the token is good. Passes everything when Turnstile is off. */
    readonly verify: (input: {
      readonly token: string | undefined;
      readonly ip: Option.Option<string>;
    }) => Effect.Effect<void, HumanCheckRejected>;
  }
>()("api/abuse/Turnstile") {}

export interface TurnstileKeys {
  readonly siteKey: string;
  readonly secretKey: Redacted.Redacted;
}

const off = Turnstile.of({
  siteKey: Option.none(),
  verify: () => Effect.void,
});

const make = (keys: TurnstileKeys) =>
  Effect.gen(function* () {
    const http = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

    return Turnstile.of({
      siteKey: Option.some(keys.siteKey),
      verify: Effect.fn("Turnstile.verify")(function* ({ token, ip }) {
        if (token === undefined || token === "") {
          return yield* new HumanCheckRejected();
        }

        const answer = yield* http
          .execute(
            HttpClientRequest.post(SITEVERIFY).pipe(
              HttpClientRequest.acceptJson,
              HttpClientRequest.bodyUrlParams({
                secret: Redacted.value(keys.secretKey),
                response: token,
                ...Option.match(ip, {
                  onNone: () => ({}),
                  onSome: (remoteip) => ({ remoteip }),
                }),
              })
            )
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Siteverify)),
            Effect.tapCause((cause) =>
              Effect.logWarning("Turnstile siteverify failed", cause)
            ),
            Effect.mapError(() => new HumanCheckRejected())
          );

        return yield* answer.success
          ? Effect.void
          : Effect.fail(new HumanCheckRejected());
      }),
    });
  });

/** Turnstile with these keys, or off when there are none. */
export const layer = (keys: Option.Option<TurnstileKeys>) =>
  Option.match(keys, {
    onNone: () => Layer.succeed(Turnstile)(off),
    onSome: (some) => Layer.effect(Turnstile, make(some)),
  });

/** Both keys come from one Turnstile widget. Empty means off. */
export const config: Config.Config<Option.Option<TurnstileKeys>> = Config.all({
  siteKey: Config.String("TURNSTILE_SITE_KEY").pipe(Config.withDefault("")),
  secretKey: Config.String("TURNSTILE_SECRET_KEY").pipe(Config.withDefault("")),
}).pipe(
  Config.map(({ siteKey, secretKey }) =>
    siteKey === "" || secretKey === ""
      ? Option.none()
      : Option.some({ siteKey, secretKey: Redacted.make(secretKey) })
  )
);
