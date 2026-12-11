import { Effect, Redacted } from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Base64Url, Hex } from "effect/encoding";

/** A random secret for a cookie or a link: 32 bytes, base64url. */
export const randomToken = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;

  return Redacted.make(Base64Url.encode(yield* random.randomBytes(32)));
});

/** The SHA-256 of a token, as hex. Only this is stored. */
export const hashToken = Effect.fnUntraced(function* (
  token: Redacted.Redacted
) {
  const digest = yield* Digest.Digest;

  const bytes = yield* digest.digest(
    Digest.sha256,
    new TextEncoder().encode(Redacted.value(token))
  );

  return Hex.encode(bytes);
});

/** A random UUIDv4 for a row id. */
export const randomId = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;

  return yield* random.uuidV4();
});
