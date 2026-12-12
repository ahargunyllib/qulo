import { SealedInviteToken, VenueId } from "@qulo/domain";
import { Effect, Option, Redacted } from "effect";
import { describe, expect, it } from "vite-plus/test";

import * as InviteSeal from "../src/venue/invite-seal.ts";
import { testInviteTokenKey } from "./support/app.ts";

const rackAndRoll = VenueId.make("venue-rack-and-roll");
const cueClub = VenueId.make("venue-cue-club");
const token = Redacted.make("the-token-of-an-invite-link");

/** Runs `use` with an InviteSeal over `key`. */
const withSeal = async <A>(
  key: Option.Option<Redacted.Redacted>,
  use: (seal: InviteSeal.InviteSeal["Service"]) => Effect.Effect<A>
) =>
  await Effect.runPromise(
    Effect.flatMap(
      Effect.gen(function* () {
        return yield* InviteSeal.InviteSeal;
      }),
      use
    ).pipe(Effect.provide(InviteSeal.layer(key)))
  );

const opened = (value: Option.Option<Redacted.Redacted>) =>
  Option.map(value, Redacted.value);

describe("Sealing an Invite link's token", () => {
  it("opens what it sealed, for the same Venue only", async () => {
    const result = await withSeal(Option.some(testInviteTokenKey), (seal) =>
      Effect.gen(function* () {
        const sealed = Option.getOrThrow(yield* seal.seal(token, rackAndRoll));

        return {
          sealed,
          same: opened(yield* seal.open(sealed, rackAndRoll)),
          other: opened(yield* seal.open(sealed, cueClub)),
        };
      })
    );

    expect(result.sealed).not.toContain(Redacted.value(token));
    expect({ same: result.same, other: result.other }).toStrictEqual({
      same: Option.some(Redacted.value(token)),
      other: Option.none(),
    });
  });

  it("seals the same token differently each time", async () => {
    const [first, second] = await withSeal(
      Option.some(testInviteTokenKey),
      (seal) =>
        Effect.all([
          seal.seal(token, rackAndRoll),
          seal.seal(token, rackAndRoll),
        ])
    );

    expect(first).not.toStrictEqual(second);
  });

  it("opens nothing under another key, or after a changed byte", async () => {
    const sealed = await withSeal(Option.some(testInviteTokenKey), (seal) =>
      Effect.map(seal.seal(token, rackAndRoll), Option.getOrThrow)
    );

    const changed = SealedInviteToken.make(
      `${sealed.slice(0, -2)}${sealed.endsWith("AA") ? "BB" : "AA"}`
    );

    const [otherKey, tampered, garbage] = await Promise.all([
      withSeal(Option.some(Redacted.make("another key")), (seal) =>
        seal.open(sealed, rackAndRoll)
      ),
      withSeal(Option.some(testInviteTokenKey), (seal) =>
        seal.open(changed, rackAndRoll)
      ),
      withSeal(Option.some(testInviteTokenKey), (seal) =>
        seal.open(SealedInviteToken.make("short"), rackAndRoll)
      ),
    ]);

    expect([otherKey, tampered, garbage]).toStrictEqual([
      Option.none(),
      Option.none(),
      Option.none(),
    ]);
  });

  it("seals nothing without INVITE_TOKEN_KEY", async () => {
    const result = await withSeal(Option.none(), (seal) =>
      Effect.map(seal.seal(token, rackAndRoll), (sealed) => ({
        configured: seal.configured,
        sealed,
      }))
    );

    expect(result).toStrictEqual({ configured: false, sealed: Option.none() });
  });
});
