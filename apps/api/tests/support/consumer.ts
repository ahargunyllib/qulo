import { D1Client } from "@effect/sql-d1";
import { Effect, Layer, ManagedRuntime } from "effect";
import { Digest } from "effect/crypto";
import { afterEach } from "vite-plus/test";

import type { QueueMessage } from "../../src/events/consumer.ts";
import { receive, receiveDead } from "../../src/events/consumer.ts";
import * as FailedMessages from "../../src/events/failed-messages.ts";
import type { Handler } from "../../src/events/handlers.ts";
import { Handlers } from "../../src/events/handlers.ts";
import type { MessageBody } from "../../src/events/message.ts";
import type { makeDatabase } from "./sqlite-d1.ts";

/** One delivery of a message, and what the consumer did with it. */
export interface Delivery extends QueueMessage {
  /** The delays the consumer asked for, one per `retry` call. */
  readonly retries: (number | undefined)[];
}

/** A delivery of `body`, as its `attempts`-th try. */
export const delivery = (body: MessageBody, attempts = 1): Delivery => {
  const retries: (number | undefined)[] = [];

  return {
    body,
    attempts,
    retries,
    retry: (options) => {
      retries.push(options?.delaySeconds);
    },
  };
};

const disposers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(
    disposers.splice(0).map(async (dispose) => {
      await dispose();
    })
  );
});

/**
 * The queue consumer over the given in-memory D1, with these Handlers in
 * place of the Worker's, made with the D1 client they write through.
 * `receive` and `receiveDead` take one delivery each, as Cloudflare hands
 * them from `qulo-events` and `qulo-events-dlq`. It is disposed after the
 * test.
 */
export const makeConsumer = (
  d1: ReturnType<typeof makeDatabase>,
  handlers: (client: D1Client.D1Client) => readonly Handler[]
) => {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.effect(Handlers, Effect.map(D1Client.D1Client, handlers)),
      FailedMessages.layer.pipe(Layer.provide(Digest.layerWebCrypto))
    ).pipe(Layer.provideMerge(d1.layer))
  );

  disposers.push(async () => {
    await runtime.dispose();
  });

  return {
    receive: async (message: Delivery) => {
      await runtime.runPromise(receive(message));

      return message;
    },
    receiveDead: async (message: Delivery) => {
      await runtime.runPromise(receiveDead(message));

      return message;
    },
  };
};
