import { Effect, Schema } from "effect";
import { Command } from "effect/ui";

/** Puts text on the clipboard. Answers whether the browser allowed it. */
export class CopyText extends Command.Service<CopyText>()("web/CopyText", {
  args: { text: Schema.String },
  success: Schema.Boolean,
}) {
  static readonly layer = this.toLayer(({ text }) =>
    Effect.tryPromise(async () => {
      await globalThis.navigator.clipboard.writeText(text);
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )
  );
}
