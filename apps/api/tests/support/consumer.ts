import { D1Client } from "@effect/sql-d1";
import { Effect, Layer, ManagedRuntime, Schema } from "effect";
import { Digest } from "effect/crypto";
import { afterEach } from "vite-plus/test";

import type { QueueMessage } from "../../src/events/consumer.ts";
import { receive, receiveDead } from "../../src/events/consumer.ts";
import * as FailedMessages from "../../src/events/failed-messages.ts";
import type { Handler } from "../../src/events/handler.ts";
import * as WorkerHandlers from "../../src/events/handlers.ts";
import { Handlers } from "../../src/events/handlers.ts";
import type { MessageBody } from "../../src/events/message.ts";
import type * as Mailer from "../../src/mail/mailer.ts";
import type * as InviteSeal from "../../src/venue/invite-seal.ts";
import { appUrl, testInviteSeal } from "./app.ts";
import type { makeDatabase } from "./sqlite-d1.ts";
import type { VenueObjectStandIn } from "./venue-object.ts";

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json));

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
) =>
  consumerOver(
    d1,
    Layer.effect(Handlers, Effect.map(D1Client.D1Client, handlers))
  );

/**
 * The queue consumer with the Worker's own Handlers, `Handlers.layer`, over
 * the given in-memory D1, sending email through `mailer` and opening Invite
 * links with `inviteSeal`, the test key by default.
 */
export const makeWorkerConsumer = (
  d1: ReturnType<typeof makeDatabase>,
  options: {
    readonly mailer: Layer.Layer<Mailer.Mailer>;
    readonly inviteSeal?: Layer.Layer<InviteSeal.InviteSeal> | undefined;
  }
) =>
  consumerOver(
    d1,
    WorkerHandlers.layer({ appUrl }).pipe(
      Layer.provide([options.mailer, options.inviteSeal ?? testInviteSeal])
    )
  );

const consumerOver = (
  d1: ReturnType<typeof makeDatabase>,
  handlers: Layer.Layer<Handlers, never, D1Client.D1Client>
) => {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      handlers,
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

/** How many of each object's messages `deliverOutbox` delivered so far. */
const delivered = new WeakMap<VenueObjectStandIn, number>();

/**
 * Runs `venueObject`'s alarm until its outbox is empty, as its alarms
 * would, then hands each message it sent that no earlier call delivered to
 * `consumer`, once and in order. Answers the deliveries, so a test can
 * check their retries.
 */
export const deliverOutbox = async (
  venueObject: VenueObjectStandIn,
  consumer: { readonly receive: (message: Delivery) => Promise<Delivery> }
) => {
  const before = delivered.get(venueObject) ?? 0;

  const unsent = () =>
    Number(
      venueObject.sqlite
        .prepare("SELECT COUNT(*) AS unsent FROM events WHERE sent_at IS NULL")
        .get()?.unsent
    );

  // An erased object has no events table left to read. A queue that
  // refuses every send would never empty it, so stop after 50 alarms.
  for (let alarms = 0; alarms < 50; alarms += 1) {
    if (venueObject.erased() || unsent() === 0) {
      break;
    }

    // oxlint-disable-next-line no-await-in-loop -- one alarm after another
    await venueObject.alarm();
  }

  const deliveries: Delivery[] = [];
  const sent = venueObject.queue.sends.flat();

  delivered.set(venueObject, sent.length);

  for (const json of sent.slice(before)) {
    const body = decodeBody(json);

    // oxlint-disable-next-line no-await-in-loop -- one message at a time
    deliveries.push(await consumer.receive(delivery(body)));
  }

  return deliveries;
};
