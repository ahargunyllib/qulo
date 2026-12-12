import type { DeadLetter } from "@qulo/api";
import { DateTime, Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { ListDeadLetters, ReplayDeadLetter } from "../api/operator.ts";
import { HomePage } from "./home.ts";

const Problem = Schema.Literals(["replayed", "gone", "queue", "failed"]);

export const OperatorDeadLettersMessage = UiSchema.TaggedEnum({
  PressedReplay: { id: Schema.String },
  Replayed: {},
  NotReplayed: { id: Schema.String, problem: Problem },
});

const Message = OperatorDeadLettersMessage;

/** An instant in UTC, to the minute, such as `2026-12-12 09:00 UTC`. */
const utc = (at: DateTime.Utc) =>
  `${DateTime.formatIso(at).slice(0, 16).replace("T", " ")} UTC`;

const problemText: Record<typeof Problem.Type, string> = {
  replayed: "It was replayed already. Reload to see it.",
  gone: "It isn’t in the list anymore. Reload the page.",
  queue: "The queue didn’t take the message. Nothing changed: try again.",
  failed:
    "Qulo couldn’t replay it. Check your internet connection and try again.",
};

const tries = (letter: DeadLetter) =>
  Option.match(letter.attempts, {
    onNone: () => "No failed try was recorded",
    onSome: (attempts) => (attempts === 1 ? "1 try" : `${attempts} tries`),
  });

/**
 * The dead letters, for an Operator (ADR 0011): queue messages that failed
 * every try, newest first, each with the Venue and Events it carries, its
 * tries, when it failed and the last error. Replay sends one to
 * `qulo-events` again; Handlers skip what they handled already. Anyone else
 * gets the home page, as for a path that doesn't exist.
 */
export const OperatorDeadLettersPageNoDeps = Html.component({
  name: "OperatorDeadLettersPage",
  model: Schema.Struct({
    /** The dead letter being replayed. */
    replaying: Schema.NullOr(Schema.String),
    problem: Schema.NullOr(
      Schema.Struct({ id: Schema.String, problem: Problem })
    ),
  }),
  message: OperatorDeadLettersMessage,
  queries: { letters: { query: ListDeadLetters, args: () => ({}) } },
}).make({
  init: () => ({ replaying: null, problem: null }),
  update: {
    PressedReplay: ($, { id }) =>
      $.model.replaying === null
        ? $.evolve({ replaying: id, problem: null }).run(
            ReplayDeadLetter.make({ params: { id } }).pipe(
              Command.match({
                onSuccess: () => Message.Replayed(),
                onFailure: (failure) =>
                  Message.NotReplayed({
                    id,
                    problem: Match.value(failure).pipe(
                      Match.tagsExhaustive({
                        DeadLetterReplayed: () => "replayed" as const,
                        DeadLetterNotFound: () => "gone" as const,
                        OperatorNotFound: () => "gone" as const,
                        ReplayFailed: () => "queue" as const,
                        HttpApiClientError: () => "failed" as const,
                      })
                    ),
                  }),
              })
            )
          )
        : $.model,
    Replayed: ($) => $.evolve({ replaying: null }),
    NotReplayed: ($, { id, problem }) =>
      $.evolve({ replaying: null, problem: { id, problem } }),
  },
  view: (h, model) => {
    const letterRow = (letter: DeadLetter) => {
      const replayed = Option.isSome(letter.replayedAt);
      const busy = model.replaying === letter.id;

      const problem =
        model.problem?.id === letter.id ? model.problem.problem : null;

      return h.li
        .class("card stack-tight dead-letter")
        .attr("aria-label", `Dead letter ${letter.id.slice(0, 12)}`)
        .children(
          h.div.class("balance-owed-head").children(
            h.div.class("stack-tight balance-owed-who").children(
              h.span.class("table-name").children(
                Option.match(letter.venueId, {
                  onNone: () => "A message that doesn’t decode",
                  onSome: (venueId) =>
                    `Venue ${venueId}, ${
                      letter.events === 1
                        ? "1 Event"
                        : `${letter.events} Events`
                    }`,
                })
              ),
              h.span
                .class("muted")
                .children(
                  `${tries(letter)}. First failed ${utc(letter.firstFailedAt)}, last ${utc(letter.lastFailedAt)}. Dead since ${utc(letter.deadAt)}.`
                )
            ),
            h.span
              .class("dead-letter-badge")
              .attr("data-replayed", replayed ? "true" : "false")
              .children(replayed ? "Replayed" : "Not replayed")
          ),
          letter.eventTypes.length > 0
            ? h.p.class("muted").children(letter.eventTypes.join(", "))
            : null,
          Option.match(Option.all([letter.firstEventId, letter.lastEventId]), {
            onNone: () => null,
            onSome: ([first, last]) =>
              h.p
                .class("muted dead-letter-ids")
                .children(
                  first === last
                    ? `Event ${first}`
                    : `Events ${first} to ${last}`
                ),
          }),
          h.pre
            .class("dead-letter-error")
            .children(
              Option.getOrElse(letter.error, () => "No error was recorded.")
            ),
          Option.match(Option.all([letter.replayedAt, letter.replayedBy]), {
            onNone: () => null,
            onSome: ([at, by]) =>
              h.p.class("muted").children(`Replayed ${utc(at)} by User ${by}.`),
          }),
          problem === null
            ? null
            : h.p
                .class("alert")
                .attr("role", "alert")
                .children(problemText[problem]),
          replayed
            ? null
            : h.div.class("venue-actions").children(
                h.button
                  .class("button button-primary")
                  .attrs({
                    type: "button",
                    disabled: model.replaying === null ? undefined : "",
                  })
                  .on("click", Message.PressedReplay({ id: letter.id }))
                  .children(busy ? "Replaying…" : "Replay")
              )
        );
    };

    const intro = h.div
      .class("stack-tight")
      .children(
        h.h1.children("Dead letters"),
        h.p
          .class("muted")
          .children(
            "Queue messages that failed every try. Fix the cause first, then replay: each Handler skips the Events it handled already."
          )
      );

    return AsyncResult.match(h.queries.letters, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        Option.exists(
          AsyncResult.error(failure),
          (found) => found._tag === "OperatorNotFound"
        )
          ? HomePage(h, {})
          : h.section
              .class("stack")
              .children(
                intro,
                h.p
                  .class("alert")
                  .attr("role", "alert")
                  .children(
                    "Qulo couldn’t load the dead letters. Check your internet connection and reload the page."
                  )
              ),
      onSuccess: ({ value }) =>
        h.section
          .class("stack")
          .children(
            intro,
            value.letters.length === 0
              ? h.div
                  .class("card empty-state")
                  .children(
                    h.h2.children("No dead letters"),
                    h.p
                      .class("muted")
                      .children("Every queue message was handled.")
                  )
              : h.ul
                  .class("table-list")
                  .children(...value.letters.map(letterRow)),
            value.more
              ? h.p
                  .class("muted")
                  .children(
                    `Showing the ${value.letters.length} newest dead letters.`
                  )
              : null
          ),
    });
  },
});

export const OperatorDeadLettersPage = OperatorDeadLettersPageNoDeps.pipe(
  Component.provide(ListDeadLetters.layer),
  Component.provide(ReplayDeadLetter.layer)
);
