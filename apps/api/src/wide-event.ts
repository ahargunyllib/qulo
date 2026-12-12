/**
 * One structured log line per unit of work: an HTTP request, a VenueObject
 * call, an alarm, a cron run or a queue message. The line is a "wide event":
 * code on the way adds fields to it, and it is written once, at the end,
 * with the duration and the outcome. See "Observability" in
 * docs/architecture.md.
 */
import { Api } from "@qulo/api";
import type { VenueEvent } from "@qulo/domain";
import {
  Cause,
  Clock,
  Context,
  Effect,
  Exit,
  Formatter,
  Logger,
  LogLevel,
  Option,
  References,
  Schema,
} from "effect";
import type { Scope } from "effect";
import * as Arr from "effect/Array";
import * as FindMyWay from "effect/http/FindMyWay";
import type * as HttpMethod from "effect/http/HttpMethod";
import * as HttpServerError from "effect/http/HttpServerError";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Records from "effect/Record";

/** What a field of a line can hold. */
const FieldValue = Schema.Union([
  Schema.String,
  Schema.Number,
  Schema.Boolean,
  Schema.Array(Schema.String),
]);

type FieldValue = typeof FieldValue.Type;

type Fields = Record<string, FieldValue | undefined>;

const decodeFieldValue = Schema.decodeUnknownOption(FieldValue);

const isTexts = Schema.is(Schema.Array(Schema.String));

const isPath = Schema.is(Schema.TemplateLiteral(["/", Schema.String]));

const decodeText = Schema.decodeUnknownOption(Schema.String);

const decodeTag = Schema.decodeUnknownOption(
  Schema.Struct({ _tag: Schema.String })
);

type Level = "info" | "warn" | "error";

/** The wide event of the work this fiber is doing. */
interface Event {
  readonly fields: Fields;
  level: Level;
}

const CurrentEvent = Context.Reference<Option.Option<Event>>(
  "api/WideEvent/CurrentEvent",
  { defaultValue: Option.none }
);

type Sink = (level: Level, line: Fields) => void;

/** A line as the sink gets it. */
export interface Line {
  readonly level: Level;
  readonly line: Fields;
}

const consoleSink: Sink = (level, line) => {
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.log(line);
  }
};

/** Where lines go: the console, which Workers Logs indexes field by field. */
export const CurrentSink = Context.Reference<Sink>("api/WideEvent/Sink", {
  defaultValue: () => consoleSink,
});

// No line may carry an email address. The code never logs one on purpose;
// this catches one inside an error message, such as a refused send.
const emailAddress =
  /[^\s"'(),:;<>@[\]]+@[^\s"'(),:;<>@[\]]+\.[^\s"'(),:;<>@[\]]+/gu;

const scrubText = (text: string) => text.replaceAll(emailAddress, "[email]");

const scrub = (value: FieldValue): FieldValue => {
  if (Array.isArray(value)) {
    return value.map(scrubText);
  }

  return Schema.is(Schema.String)(value) ? scrubText(value) : value;
};

const levelOf = (logLevel: LogLevel.LogLevel): Level => {
  if (LogLevel.isGreaterThanOrEqualTo(logLevel, "Error")) {
    return "error";
  }

  return logLevel === "Warn" ? "warn" : "info";
};

const higher = (a: Level, b: Level): Level => {
  if (a === "error" || b === "error") {
    return "error";
  }

  return a === "warn" || b === "warn" ? "warn" : "info";
};

/** Adds texts to a list field, such as the messages logged so far. */
const append = (fields: Fields, key: string, values: readonly string[]) => {
  const existing = fields[key];

  fields[key] = isTexts(existing) ? Arr.appendAll(existing, values) : values;
};

const write = (sink: Sink, event: Event) => {
  const line: Fields = {};

  for (const [key, value] of Object.entries(event.fields)) {
    if (value !== undefined) {
      line[key] = scrub(value);
    }
  }

  sink(event.level, line);
};

/**
 * The one logger. Inside a wide event, a log adds its annotations and its
 * message to the event's line instead of writing its own. Outside one, it
 * writes its own line.
 */
export const logger = Logger.make((options) => {
  const fields: Fields = {};

  for (const [key, value] of Object.entries(
    options.fiber.getRef(References.CurrentLogAnnotations)
  )) {
    fields[key] = Option.getOrElse(decodeFieldValue(value), () =>
      Formatter.format(value)
    );
  }

  const parts: string[] = [];

  for (const part of Array.isArray(options.message)
    ? options.message
    : [options.message]) {
    if (Cause.isCause(part)) {
      parts.push(Cause.pretty(part));
    } else {
      parts.push(
        Option.getOrElse(decodeText(part), () => Formatter.format(part))
      );
    }
  }

  const message = parts.join(" ");
  const level = levelOf(options.logLevel);

  const error =
    options.cause.reasons.length > 0 ? Cause.pretty(options.cause) : undefined;

  const current = options.fiber.getRef(CurrentEvent);

  if (Option.isNone(current)) {
    write(options.fiber.getRef(CurrentSink), {
      fields: { ...fields, message, error },
      level,
    });

    return;
  }

  const event = current.value;

  Object.assign(event.fields, fields);
  append(event.fields, "logs", [message]);

  if (error !== undefined) {
    append(event.fields, "errors", [error]);
  }

  event.level = higher(event.level, level);
});

const loggers = new Set([logger]);

/**
 * Adds fields to the wide event of the work in progress. Outside one, it
 * annotates the logs of the scope, as `Effect.annotateLogsScoped` does.
 * Never pass an email address, a token or a cookie.
 */
export const annotate = (
  fields: Readonly<Record<string, FieldValue>>
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.withFiber((fiber) => {
    const event = fiber.getRef(CurrentEvent);

    if (Option.isNone(event)) {
      return Effect.annotateLogsScoped(fields);
    }

    Object.assign(event.value.fields, fields);

    return Effect.void;
  });

/** Records the Events a Command wrote, by id and type. */
export const noteEvents = (events: readonly VenueEvent[]) =>
  Effect.withFiber((fiber) => {
    const event = fiber.getRef(CurrentEvent);

    if (Option.isSome(event) && events.length > 0) {
      append(
        event.value.fields,
        "event_ids",
        events.map((venueEvent) => venueEvent.id)
      );
      append(
        event.value.fields,
        "event_types",
        events.map((venueEvent) => venueEvent.type)
      );
    }

    return Effect.void;
  });

/**
 * Runs `effect` as one unit of work that writes one line when it ends, with
 * `fields`, what the work added, the duration and the outcome. `finish`
 * turns the exit into the outcome's fields.
 */
const run = <A, E, R>(
  fields: Fields,
  effect: Effect.Effect<A, E, R>,
  finish: (exit: Exit.Exit<A, E>, fields: Fields) => Fields
): Effect.Effect<A, E, R> =>
  Effect.withFiber((fiber) => {
    const clock = fiber.getRef(Clock.Clock);
    const started = clock.currentTimeMillisUnsafe();
    const event: Event = { fields: { ...fields }, level: "info" };

    return effect.pipe(
      Effect.onExit((exit) =>
        Effect.sync(() => {
          Object.assign(event.fields, finish(exit, event.fields), {
            duration_ms: clock.currentTimeMillisUnsafe() - started,
          });

          if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)) {
            event.level = "error";
            append(event.fields, "errors", [Cause.pretty(exit.cause)]);
          }

          write(fiber.getRef(CurrentSink), event);
        })
      ),
      Effect.provideService(CurrentEvent, Option.some(event)),
      Effect.provideService(Logger.CurrentLoggers, loggers)
    );
  });

/** The live Board's WebSocket route, which sits beside the HttpApi. */
export const boardLiveRoute = "/api/venues/:venueId/board/live";

/**
 * The API's routes as templates, such as `/api/venues/:venueId/board`. A
 * line names the template, never the path, so no path parameter (a Receipt
 * token) reaches the logs. Built on the first request.
 */
const routes = { table: Option.none<FindMyWay.Router<string>>() };

/** What the route table reads from each group of the API. */
interface RouteGroup {
  readonly endpoints: Readonly<
    Record<
      string,
      { readonly method: HttpMethod.HttpMethod; readonly path: string }
    >
  >;
}

const routeTable = () => {
  if (Option.isSome(routes.table)) {
    return routes.table.value;
  }

  const table = FindMyWay.make<string>();

  // Each endpoint's path already has its group's prefix. `HttpApi.reflect`
  // would also walk every schema, which a new isolate pays for (#75).
  const groups: readonly RouteGroup[] = Records.values(Api.groups);

  for (const group of groups) {
    for (const endpoint of Records.values(group.endpoints)) {
      if (isPath(endpoint.path)) {
        table.on(endpoint.method, endpoint.path, endpoint.path);
      }
    }
  }

  table.on("GET", boardLiveRoute, boardLiveRoute);
  routes.table = Option.some(table);

  return table;
};

const outcomeOfStatus = (status: number) => {
  if (status < 400) {
    return "ok";
  }

  return status < 500 ? "refused" : "error";
};

/**
 * One line per HTTP request: the method, the route, the status, the User
 * when signed in, the Venue when the route names one, and what the
 * handlers added, such as the correlation ID.
 */
export const http = <E, R>(
  httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  E,
  R | HttpServerRequest.HttpServerRequest
> =>
  Effect.withFiber((fiber) => {
    const request = Context.getUnsafe(
      fiber.context,
      HttpServerRequest.HttpServerRequest
    );

    const match = routeTable().find(request.method, request.url);

    return run(
      {
        kind: "http",
        method: request.method,
        route: match?.handler ?? "unknown",
        venue_id: match?.params.venueId,
      },
      httpEffect,
      (exit) => {
        const status = Exit.isSuccess(exit)
          ? exit.value.status
          : HttpServerError.causeResponseStripped(exit.cause)[0].status;

        return { status, outcome: outcomeOfStatus(status) };
      }
    );
  });

/** The ids a VenueObject call's input may carry. Only these are logged. */
export interface CommandIds {
  readonly venueId?: string;
  readonly actorId?: string;
  readonly correlationId?: string;
}

/**
 * One line per VenueObject call: the Command (or read), the Venue, the
 * actor, the correlation ID, the outcome, and on success the Events it
 * wrote.
 */
export const command = <A, E, R>(
  name: string,
  input: CommandIds | undefined,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  run(
    {
      kind: "command",
      command: name,
      venue_id: input?.venueId,
      actor_id: input?.actorId,
      correlation_id: input?.correlationId,
    },
    effect,
    (exit) => {
      // A refused or failed call rolled back: the Events it noted were
      // never written.
      const unwritten = { event_ids: undefined, event_types: undefined };

      if (Exit.isFailure(exit)) {
        return { outcome: "error", ...unwritten };
      }

      return Option.match(decodeTag(exit.value), {
        onNone: () => ({ outcome: "ok" }),
        onSome: ({ _tag }) =>
          _tag === "Done"
            ? { outcome: "ok" }
            : { outcome: "refused", refusal: _tag, ...unwritten },
      });
    }
  );

/** One line for a unit of work other than a request or a Command. */
export const job = <A, E, R>(
  kind: string,
  fields: Fields,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  run({ kind, ...fields }, effect, (exit, added) => ({
    // The work may have named its own outcome, such as a retry.
    outcome: Exit.isSuccess(exit) ? (added.outcome ?? "ok") : "error",
  }));
