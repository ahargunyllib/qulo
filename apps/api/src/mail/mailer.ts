import type { Email } from "@qulo/domain";
import {
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

/** One email to one person. */
export interface Message {
  readonly to: Email;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  /**
   * The same key sends the email once, however often it is asked: Resend
   * answers a repeat within 24 hours without sending again. A Handler that
   * may see an Event twice sets it from the Event's id.
   */
  readonly idempotencyKey?: string;
}

/** The email wasn't sent. `notConfigured` means no provider is set up. */
export class MailNotSent extends Schema.TaggedError<MailNotSent>()(
  "MailNotSent",
  { notConfigured: Schema.Boolean }
) {}

/** Sends email, so sign-in never depends on one provider (ADR 0004). */
export class Mailer extends Context.Service<
  Mailer,
  {
    /** Whether a provider is set up. Without one, every send fails as `notConfigured`. */
    readonly configured: boolean;
    readonly send: (message: Message) => Effect.Effect<void, MailNotSent>;
  }
>()("api/mail/Mailer") {}

export interface MailerOptions {
  /** Missing until the owner adds `RESEND_API_KEY`. Sending then fails clearly. */
  readonly resendApiKey: Option.Option<Redacted.Redacted>;
  readonly from: string;
}

const RESEND_ENDPOINT = "https://api.resend.com/emails";

/** Sends through Resend's HTTP API. */
export const resend = (options: MailerOptions) =>
  Layer.effect(
    Mailer,
    Effect.gen(function* () {
      const client = (yield* HttpClient.HttpClient).pipe(
        HttpClient.filterStatusOk
      );

      return Mailer.of({
        configured: Option.isSome(options.resendApiKey),
        send: Effect.fn("Mailer.send")(function* (message) {
          if (Option.isNone(options.resendApiKey)) {
            return yield* new MailNotSent({ notConfigured: true });
          }

          return yield* client
            .execute(
              HttpClientRequest.post(RESEND_ENDPOINT).pipe(
                HttpClientRequest.bearerToken(
                  Redacted.value(options.resendApiKey.value)
                ),
                // Resend keeps a key for 24 hours.
                HttpClientRequest.setHeaders(
                  message.idempotencyKey === undefined
                    ? {}
                    : { "Idempotency-Key": message.idempotencyKey }
                ),
                HttpClientRequest.bodyJsonUnsafe({
                  from: options.from,
                  to: [message.to],
                  subject: message.subject,
                  text: message.text,
                  html: message.html,
                })
              )
            )
            .pipe(
              Effect.tapError((error) =>
                Effect.logWarning("email not sent", error.message)
              ),
              Effect.mapError(() => new MailNotSent({ notConfigured: false })),
              Effect.asVoid
            );
        }),
      });
    })
  );

/** Keeps every message in memory, for tests. */
export const memory = () => {
  const sent: Message[] = [];

  const layer = Layer.succeed(
    Mailer,
    Mailer.of({
      configured: true,
      send: (message) => Effect.sync(() => sent.push(message)),
    })
  );

  return { sent, layer };
};

export const config: Config.Config<MailerOptions> = Config.all({
  // An unset GitHub secret arrives as an empty string, which means "not set up".
  resendApiKey: Config.String("RESEND_API_KEY").pipe(
    Config.withDefault(""),
    Config.map((key) =>
      key === "" ? Option.none() : Option.some(Redacted.make(key))
    )
  ),
  from: Config.String("MAIL_FROM").pipe(
    Config.withDefault("Qulo <sign-in@qulo.ahargunyllib.dev>")
  ),
});
