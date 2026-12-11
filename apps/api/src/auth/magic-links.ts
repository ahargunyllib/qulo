import type { MagicLinkProblem } from "@qulo/api";
import type { Email, User } from "@qulo/domain";
import { UserId } from "@qulo/domain";
import {
  Config,
  Context,
  DateTime,
  Duration,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import type { Digest, SecureRandom } from "effect/crypto";

import type { MailNotSent } from "../mail/mailer.ts";
import { Mailer } from "../mail/mailer.ts";
import * as Store from "./store.ts";
import { hashToken, randomId, randomToken } from "./tokens.ts";

/** A Magic link works once, for 15 minutes (ADR 0004). */
const lifetime = Duration.minutes(15);

export class MagicLinkRejected extends Schema.TaggedError<MagicLinkRejected>()(
  "MagicLinkRejected",
  { problem: Schema.Literals(["expired", "used", "unknown"]) }
) {}

export class MagicLinks extends Context.Service<
  MagicLinks,
  {
    /** Emails a new Magic link to `email`. */
    readonly send: (email: Email) => Effect.Effect<void, MailNotSent>;
    /** Uses up a Magic link and returns its User, created if new. */
    readonly redeem: (
      token: Redacted.Redacted
    ) => Effect.Effect<User, MagicLinkRejected>;
  }
>()("api/auth/MagicLinks") {}

export interface MagicLinksOptions {
  /** The web app's origin, which the link points to. Never taken from a request. */
  readonly appUrl: URL;
}

const message = (link: string) => ({
  subject: "Sign in to Qulo",
  text: [
    "Open this link to sign in to Qulo:",
    "",
    link,
    "",
    "The link works once and expires in 15 minutes.",
    "If you didn't ask to sign in, you can ignore this email.",
  ].join("\n"),
  html: [
    "<p>Open this link to sign in to Qulo:</p>",
    `<p><a href="${link}">Sign in to Qulo</a></p>`,
    "<p>The link works once and expires in 15 minutes.</p>",
    "<p>If you didn't ask to sign in, you can ignore this email.</p>",
  ].join("\n"),
});

export const make = (options: MagicLinksOptions) =>
  Effect.gen(function* () {
    const store = yield* Store.Store;
    const mailer = yield* Mailer;

    const services = yield* Effect.context<
      SecureRandom.SecureRandom | Digest.Digest
    >();

    return MagicLinks.of({
      send: Effect.fn("MagicLinks.send")(function* (email) {
        const now = yield* DateTime.now;
        const token = yield* randomToken;
        yield* store.insertMagicLink({
          tokenHash: yield* hashToken(token),
          email,
          now,
          expiresAt: DateTime.addDuration(now, lifetime),
        });

        const link = new URL("/sign-in/link", options.appUrl);
        link.searchParams.set("token", Redacted.value(token));
        yield* mailer.send({ to: email, ...message(link.toString()) });
      }, Effect.provideContext(services)),

      redeem: Effect.fn("MagicLinks.redeem")(function* (token) {
        const now = yield* DateTime.now;
        const tokenHash = yield* hashToken(token);
        const email = yield* store.useMagicLink({ tokenHash, now });

        if (Option.isNone(email)) {
          const problem: MagicLinkProblem = yield* store.magicLinkState({
            tokenHash,
            now,
          });

          return yield* new MagicLinkRejected({ problem });
        }

        return yield* store.userForEmail({
          id: UserId.make(yield* randomId),
          email: email.value,
          now,
        });
      }, Effect.provideContext(services)),
    });
  });

export const layer = (options: MagicLinksOptions) =>
  Layer.effect(MagicLinks, make(options));

export const config: Config.Config<MagicLinksOptions> = Config.all({
  appUrl: Config.URL("APP_URL").pipe(
    Config.withDefault(new URL("https://qulo.ahargunyllib.dev"))
  ),
});
