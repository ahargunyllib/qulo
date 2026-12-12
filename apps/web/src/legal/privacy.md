# Privacy Policy

Last updated: 12 December 2026

Qulo is a free point of sale and table manager for billiard halls, at qulo.ahargunyllib.dev. It is a personal portfolio project, built and run by [ahargunyllib](https://ahargunyllib.dev). In this policy, “we” means the person who runs Qulo.

This page says what Qulo keeps about you, why, who else handles it, and how to delete it.

## What Qulo keeps

**When you sign in with Google.** Qulo asks Google only for the basic sign-in scopes: `openid`, `email` and `profile`. It keeps your email address, your name and your Google account ID. It uses them to sign you in, and to show the other Members of your Venue who you are.

**When you sign in with an email link.** Qulo keeps your email address, and a record of each link it sent: when it was sent, when it expires and whether it was used. It stores a scrambled copy (a hash) of the link, never the link itself.

**Cookies.** A cookie named `qulo_auth` keeps you signed in on that browser. It holds a random token, and Qulo stores only a hash of it. It lasts 30 days and renews while you use Qulo. Signing out ends it. While you sign in with Google, a second cookie, `qulo_oauth_state`, lasts up to 10 minutes. Qulo sets no other cookies: none for analytics, ads or tracking.

**What Members enter in a Venue.** This is the Venue’s name and settings, its Tables, rates, Packages and Menu, and its Sessions, Orders, Bills and Payments. It also covers Discounts, Overrides and Corrections with their reasons, and its Roles, Members and Invites. Qulo records who made each change and when, so the Venue can check its history. An Invite keeps the email address it was sent to. Some of this can name people who don’t use Qulo, such as a customer’s name on a Balance owed or in a note on a reserved Table.

**Receipts.** Each paid Bill gets a Receipt at a link that is hard to guess. Anyone with the link can open it without signing in, and it doesn’t expire. It shows the Venue’s receipt details, what was paid and how, and any change made later. It names no Member, and it leaves out the customer’s name and the reasons for changes.

**When you try the demo.** Qulo makes a temporary account for you, with no email address or name of yours, and a Demo venue with you as its Owner. A cookie keeps you signed in to it. The account, the Venue and everything you enter in it are deleted after 24 hours.

**Your IP address.** When you ask for a sign-in link or start the demo, Qulo uses your IP address to limit how many requests one address can make in a minute. It also sends your IP address to Cloudflare Turnstile, which checks that you are a person. Qulo doesn’t store your IP address.

**Logs.** Each request writes a line to Cloudflare’s Workers Logs: what was asked, the IDs of the User and the Venue, how long it took and whether it worked. We read the logs only to find and fix problems. Cloudflare can add technical details about the request, such as your IP address, and keeps the logs for a short time.

## What we don’t do

- We don’t show ads, run analytics or track you.
- We don’t sell your data. We share it only with the services below, which Qulo needs to run.
- Qulo never moves money. A Payment in Qulo is a record that a Member types in.

## Who else handles your data

- **Cloudflare** hosts Qulo and stores its data in Workers, Durable Objects, D1 and Queues. It also runs Turnstile and keeps the logs. See [Cloudflare’s privacy policy](https://www.cloudflare.com/privacypolicy/).
- **Google** signs you in, if you choose Google. See [Google’s privacy policy](https://policies.google.com/privacy).
- **Resend** sends the sign-in links and the Invite emails. See [Resend’s privacy policy](https://resend.com/legal/privacy-policy).

These services can process data in other countries than yours.

## Google user data

Qulo uses the data it gets from Google (your email address, your name and your Google account ID) only to sign you in and to show your Venue’s Members who you are. We don’t use it for ads, we don’t sell it, and we don’t use it to train AI models. We don’t pass it to anyone else, except to the services above to run Qulo, or when the law requires it.

Qulo’s use and transfer of information received from Google APIs adheres to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements.

## How long Qulo keeps it, and how to delete it

- **Your account.** You can delete your account on the Account page. Qulo erases your email address, your name and your Google account ID, takes your email off every sign-in link it sent you, ends your auth sessions and takes you out of every Venue. If you own a Venue, first hand the Owner Role to another Member or delete the Venue. Afterwards, a Venue’s records keep an ID that no longer leads to you, and an Invite sent to your email keeps that email until its Venue is deleted.
- **A Venue.** The Owner can delete a Venue. It disappears at once, and all of its data, its Receipts and reports included, is erased soon after.
- **A Demo venue.** A Demo venue and the temporary account made for it are deleted after 24 hours.
- **Everything else** stays while your account or your Venue exists. Cloudflare keeps short-term recovery copies of the database, so erased data can stay in them for a few more days.

## Your choices

You can see and change most of your data in Qulo itself. To ask what Qulo keeps about you, for a copy, or for a deletion this page doesn’t cover, [open an issue on GitHub](https://github.com/ahargunyllib/qulo/issues). Issues are public, so don’t put personal details in one. Say what you need, and we’ll find a private way to talk.

If a Venue recorded your name as its customer, ask that Venue. It decides what it records.

## Changes

If this policy changes, we update this page and the date at the top.
