import type { InviteEmail } from "@qulo/api";
import type { Email, RoleName, User, VenueName } from "@qulo/domain";
import { Context, DateTime, Effect, Layer, Option, Redacted } from "effect";

import { Mailer } from "../mail/mailer.ts";
import { InviteDirectory } from "./invite-directory.ts";

/**
 * Invite emails a UTC day, for every Venue together. Resend Free sends 100 a
 * day, and sign-in keeps 80 of them for Magic links. Past the limit, the
 * Invite still works through its copied link.
 */
const perDay = 20;

/** Builds Invite links and emails them, until M4 moves sending into a Handler. */
export class InviteMail extends Context.Service<
  InviteMail,
  {
    /** The link that opens an Invite: the only place its token appears. */
    readonly linkFor: (token: Redacted.Redacted) => string;
    /** Emails the link. Never fails: it says what happened instead. */
    readonly send: (input: {
      readonly to: Email;
      readonly link: string;
      readonly venueName: VenueName;
      readonly roleName: RoleName;
      readonly invitedBy: User;
    }) => Effect.Effect<InviteEmail>;
  }
>()("api/venue/InviteMail") {}

export interface InviteMailOptions {
  /** The web app's origin, which the link points to. Never taken from a request. */
  readonly appUrl: URL;
}

/** Text a person typed, such as a Venue name, made safe inside HTML. */
const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const message = (input: {
  readonly link: string;
  readonly venueName: string;
  readonly roleName: string;
  readonly inviter: string;
}) => {
  const html = {
    link: escapeHtml(input.link),
    venueName: escapeHtml(input.venueName),
    roleName: escapeHtml(input.roleName),
    inviter: escapeHtml(input.inviter),
  };

  return {
    subject: `Join ${input.venueName} on Qulo`,
    text: [
      `${input.inviter} invited you to join ${input.venueName} on Qulo as ${input.roleName}.`,
      "",
      "Open this link and sign in with this email address to join:",
      "",
      input.link,
      "",
      "The invite expires in 7 days.",
      "If you didn't expect this invite, you can ignore this email.",
    ].join("\n"),
    html: [
      `<p>${html.inviter} invited you to join <strong>${html.venueName}</strong> on Qulo as ${html.roleName}.</p>`,
      "<p>Open this link and sign in with this email address to join:</p>",
      `<p><a href="${html.link}">Join ${html.venueName}</a></p>`,
      "<p>The invite expires in 7 days.</p>",
      "<p>If you didn’t expect this invite, you can ignore this email.</p>",
    ].join("\n"),
  };
};

export const layer = (options: InviteMailOptions) =>
  Layer.effect(
    InviteMail,
    Effect.gen(function* () {
      const mailer = yield* Mailer;
      const directory = yield* InviteDirectory;

      return InviteMail.of({
        linkFor: (token) => {
          const link = new URL("/invite", options.appUrl);
          link.searchParams.set("token", Redacted.value(token));

          return link.toString();
        },
        send: Effect.fn("InviteMail.send")(function* (input) {
          const now = yield* DateTime.now;

          const sentToday = yield* directory.countSentSince(
            DateTime.startOf(now, "day")
          );

          // The count includes this Invite once its D1 row is written.
          if (sentToday > perDay) {
            yield* Effect.logWarning("Invite emails hit the daily limit");

            return "limited" as const;
          }

          return yield* mailer
            .send({
              to: input.to,
              ...message({
                link: input.link,
                venueName: input.venueName,
                roleName: input.roleName,
                inviter: Option.getOrElse(
                  input.invitedBy.name,
                  () => input.invitedBy.email
                ),
              }),
            })
            .pipe(
              Effect.as("sent" as const),
              Effect.catchTag("MailNotSent", (failure) =>
                Effect.succeed(
                  failure.notConfigured
                    ? ("not-set-up" as const)
                    : ("failed" as const)
                )
              )
            );
        }),
      });
    })
  );
