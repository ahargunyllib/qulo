import { Effect, Option, Redacted, Result } from "effect";
import { Base64Url } from "effect/encoding";

const encoder = new TextEncoder();

export interface Signer {
  /** `value` followed by `.` and its HMAC-SHA256, base64url. */
  readonly sign: (value: string) => Effect.Effect<string>;
  /** The value, if `signed` carries a valid signature for it. */
  readonly unsign: (signed: string) => Effect.Effect<Option.Option<string>>;
}

/** Signs values with HMAC-SHA256 under `secret`, through Web Crypto. */
export const makeSigner = (secret: Redacted.Redacted) =>
  Effect.gen(function* () {
    const key = yield* Effect.promise(
      async () =>
        await crypto.subtle.importKey(
          "raw",
          encoder.encode(Redacted.value(secret)),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign", "verify"]
        )
    );

    const signer: Signer = {
      sign: (value) =>
        Effect.promise(
          async () =>
            await crypto.subtle.sign("HMAC", key, encoder.encode(value))
        ).pipe(
          Effect.map(
            (signature) =>
              `${value}.${Base64Url.encode(new Uint8Array(signature))}`
          )
        ),
      unsign: (signed) => {
        const dot = signed.lastIndexOf(".");
        const signature = Base64Url.decode(signed.slice(dot + 1));

        if (dot <= 0 || Result.isFailure(signature)) {
          return Effect.succeedNone;
        }

        const value = signed.slice(0, dot);

        return Effect.promise(
          async () =>
            await crypto.subtle.verify(
              "HMAC",
              key,
              new Uint8Array(signature.success),
              encoder.encode(value)
            )
        ).pipe(
          Effect.map((valid) => (valid ? Option.some(value) : Option.none()))
        );
      },
    };

    return signer;
  });
