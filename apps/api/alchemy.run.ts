import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

import { Database } from "./src/database.ts";
import { DeadEvents, Events } from "./src/events/queues.ts";
import Worker from "./src/worker.ts";

class Qulo extends Alchemy.Stack<
  Qulo,
  {
    url: string;
  }
>()("Qulo") {}

export default Qulo.make(
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* effect() {
    const worker = yield* Worker;
    const database = yield* Database;
    const events = yield* Events;
    const deadEvents = yield* DeadEvents;

    return {
      url: worker.url.as<string>(),
      database: database.databaseName,
      events: events.queueName,
      deadEvents: deadEvents.queueName,
    };
  })
);
