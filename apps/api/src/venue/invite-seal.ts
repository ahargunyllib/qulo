import type { VenueId } from "@qulo/domain";
import { SealedInviteToken } from "@qulo/domain";
import {
  Config,
  Context,
  Effect,
  Layer,
  Option,
  Redacted,
  Result,
} from "effect";
import { Base64Url } from "effect/encoding";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** AES-GCM's nonce: 12 random bytes, new for every seal. */
const nonceBytes = 12;

/**
 * Seals an Invite link's token for `MemberInvited.v2`, so the `email`
 * Handler can rebuild the link while neither the Event log nor D1 holds the
 * token in plain text (#104). AES-GCM, with a key derived from the Worker's
 * `INVITE_TOKEN_KEY`. The Venue's id is bound as additional data, so a
 * sealed token opens only for its own Venue.
 */
export class InviteSeal extends Context.Service<
  InviteSeal,
  {
    /** Whether `INVITE_TOKEN_KEY` is set. Without it, nothing is sealed. */
    readonly configured: boolean;
    /** The sealed token, or none when no key is set up. */
    readonly seal: (
      token: Redacted.Redacted,
      venueId: VenueId
    ) => Effect.Effect<Option.Option<SealedInviteToken>>;
    /** The token, or none when it doesn't open with this key and Venue. */
    readonly open: (
      sealed: SealedInviteToken,
      venueId: VenueId
    ) => Effect.Effect<Option.Option<Redacted.Redacted>>;
  }
>()("api/venue/InviteSeal") {}

/**
 * The AES-GCM key from the secret, through HKDF, so any long random string
 * works as `INVITE_TOKEN_KEY`.
 */
const keyFrom = (secret: Redacted.Redacted) =>
  Effect.promise(async () => {
    const base = await crypto.subtle.importKey(
      "raw",
      encoder.encode(Redacted.value(secret)),
      "HKDF",
      false,
      ["deriveKey"]
    );

    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: encoder.encode("qulo invite token v1"),
      },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  });

const decodeSealed = (sealed: string) => {
  const bytes = Base64Url.decode(sealed);

  return Result.isSuccess(bytes) && bytes.success.length > nonceBytes
    ? Option.some(bytes.success)
    : Option.none();
};

/** Seals with `secret`, or seals nothing when it is none. */
export const layer = (secret: Option.Option<Redacted.Redacted>) =>
  Layer.effect(
    InviteSeal,
    Effect.gen(function* () {
      if (Option.isNone(secret)) {
        return InviteSeal.of({
          configured: false,
          seal: () => Effect.succeedNone,
          open: () => Effect.succeedNone,
        });
      }

      const key = yield* keyFrom(secret.value);

      return InviteSeal.of({
        configured: true,
        seal: (token, venueId) =>
          Effect.promise(async () => {
            const nonce = crypto.getRandomValues(new Uint8Array(nonceBytes));

            const sealed = await crypto.subtle.encrypt(
              {
                name: "AES-GCM",
                iv: nonce,
                additionalData: encoder.encode(venueId),
              },
              key,
              encoder.encode(Redacted.value(token))
            );

            const bytes = new Uint8Array(nonceBytes + sealed.byteLength);
            bytes.set(nonce);
            bytes.set(new Uint8Array(sealed), nonceBytes);

            return Option.some(SealedInviteToken.make(Base64Url.encode(bytes)));
          }),
        open: (sealed, venueId) =>
          Option.match(decodeSealed(sealed), {
            onNone: () => Effect.succeedNone,
            onSome: (bytes) =>
              Effect.tryPromise(
                async () =>
                  await crypto.subtle.decrypt(
                    {
                      name: "AES-GCM",
                      iv: bytes.slice(0, nonceBytes),
                      additionalData: encoder.encode(venueId),
                    },
                    key,
                    bytes.slice(nonceBytes)
                  )
              ).pipe(
                Effect.map((opened) =>
                  Option.some(Redacted.make(decoder.decode(opened)))
                ),
                // A wrong key, Venue or a changed byte fails the tag check.
                Effect.orElseSucceed(() => Option.none<Redacted.Redacted>())
              ),
          }),
      });
    })
  );

/** `INVITE_TOKEN_KEY`. An unset GitHub secret arrives as an empty string. */
export const config: Config.Config<Option.Option<Redacted.Redacted>> =
  Config.String("INVITE_TOKEN_KEY").pipe(
    Config.withDefault(""),
    Config.map((key) =>
      key === "" ? Option.none() : Option.some(Redacted.make(key))
    )
  );
