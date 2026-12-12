import type { InviteEmail } from "@qulo/api";
import { Context, DateTime, Effect, Layer, Redacted } from "effect";

import { Mailer } from "../mail/mailer.ts";
import { InviteDirectory } from "./invite-directory.ts";
import { InviteSeal } from "./invite-seal.ts";

/**
 * Invite emails a UTC day, for every Venue together. Resend Free sends 100 a
 * day, and sign-in keeps 80 of them for Magic links. Past the limit, the
 * Invite still works through its copied link.
 */
export const invitesPerDay = 20;

/** The link that opens an Invite: the only place its token appears. */
export const inviteLink = (appUrl: URL, token: Redacted.Redacted) => {
  const link = new URL("/invite", appUrl);
  link.searchParams.set("token", Redacted.value(token));

  return link.toString();
};

/** Text a person typed, such as a Venue name, made safe inside HTML. */
const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** The invite email, as text and HTML. */
export const inviteMessage = (input: {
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

/**
 * Builds Invite links, and tells the inviter what will happen to the email.
 * The `email` Handler sends it from `MemberInvited.v2` (#104).
 */
export class InviteMail extends Context.Service<
  InviteMail,
  {
    readonly linkFor: (token: Redacted.Redacted) => string;
    /**
     * What will happen to the email of an Invite saved now: `not-set-up`
     * without an email provider or `INVITE_TOKEN_KEY`, `limited` once
     * today's invite emails ran out, else `sending`. The Handler decides
     * again when it sends.
     */
    readonly outlook: Effect.Effect<InviteEmail>;
  }
>()("api/venue/InviteMail") {}

export interface InviteMailOptions {
  /** The web app's origin, which the link points to. Never taken from a request. */
  readonly appUrl: URL;
}

export const layer = (options: InviteMailOptions) =>
  Layer.effect(
    InviteMail,
    Effect.gen(function* () {
      const mailer = yield* Mailer;
      const seal = yield* InviteSeal;
      const directory = yield* InviteDirectory;

      return InviteMail.of({
        linkFor: (token) => inviteLink(options.appUrl, token),
        outlook: Effect.gen(function* () {
          if (!(mailer.configured && seal.configured)) {
            return "not-set-up" as const;
          }

          const emailedToday = yield* directory.countEmailedSince(
            DateTime.startOf(yield* DateTime.now, "day")
          );

          return emailedToday >= invitesPerDay
            ? ("limited" as const)
            : ("sending" as const);
        }),
      });
    })
  );
