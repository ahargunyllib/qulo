import type { SessionTimes } from "@qulo/api";
import {
  OverrideReasonInput,
  overrideReasonMaxLength,
  SegmentId,
  sessionTimesProblemText,
  SessionId,
  SessionTimesProblem,
  VenueId,
} from "@qulo/domain";
import type { TimeEdge } from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { GetSessionTimes, OverrideSessionTimes } from "../api/board.ts";
import { rupiahText } from "./rate-windows.ts";

const two = (value: number) => String(value).padStart(2, "0");

/**
 * An instant as a `datetime-local` input shows it, in the Venue's time
 * zone: `2026-12-11T17:30`. Pricing counts whole minutes (P1), so the
 * seconds are dropped.
 */
const localInput = (instant: DateTime.Utc, timeZone: string) => {
  const parts = DateTime.toParts(
    DateTime.makeZonedUnsafe(instant, { timeZone })
  );

  return `${parts.year}-${two(parts.month)}-${two(parts.day)}T${two(
    parts.hour
  )}:${two(parts.minute)}`;
};

/** A `datetime-local` value, read as the Venue's wall clock. */
const fromLocalInput = (value: string, timeZone: string) => {
  const found =
    /^(?<year>\d{4})-(?<month>\d{2})-(?<day>\d{2})T(?<hour>\d{2}):(?<minute>\d{2})/u.exec(
      value
    )?.groups;

  if (found === undefined) {
    return Option.none();
  }

  return Option.map(
    DateTime.makeZoned(
      {
        year: Number(found.year),
        month: Number(found.month),
        day: Number(found.day),
        hour: Number(found.hour),
        minute: Number(found.minute),
      },
      { timeZone, adjustForTimeZone: true }
    ),
    DateTime.toUtc
  );
};

/** A time in the Venue's time zone, such as `17:30`. */
const shownAt = (instant: DateTime.Utc, timeZone: string) =>
  localInput(instant, timeZone).slice(11);

/**
 * One time a Member can fix: a Session's start, a move, or its stop. A move
 * is the start of the Segment after it, and also ends the one before.
 */
interface TimePoint {
  readonly key: string;
  readonly segmentId: string;
  readonly edge: TimeEdge;
  readonly label: string;
  readonly recorded: DateTime.Utc;
  readonly effective: DateTime.Utc;
}

const keyOf = (segmentId: string, edge: TimeEdge) => `${segmentId}:${edge}`;

/** The times of a Session, in order: its start, each move, and its stop. */
const pointsOf = (times: SessionTimes): TimePoint[] => {
  const { segments } = times;
  const moved = segments.length > 1;
  const last = segments.at(-1);

  const startLabel = moved ? `Start, Table ${segments[0]?.tableName}` : "Start";

  const starts = segments.map((segment, index): TimePoint => {
    const before = segments[index - 1];

    return {
      key: keyOf(segment.segmentId, "start"),
      segmentId: segment.segmentId,
      edge: "start",
      label:
        before === undefined
          ? startLabel
          : `Moved from Table ${before.tableName} to ${segment.tableName}`,
      recorded: segment.recordedStartedAt,
      effective: segment.startedAt,
    };
  });

  const stop =
    last === undefined || times.running
      ? []
      : Option.match(Option.all([last.recordedEndedAt, last.endedAt]), {
          onNone: () => [],
          onSome: ([recorded, effective]): TimePoint[] => [
            {
              key: keyOf(last.segmentId, "end"),
              segmentId: last.segmentId,
              edge: "end",
              label: moved ? `Stop, Table ${last.tableName}` : "Stop",
              recorded,
              effective,
            },
          ],
        });

  return [...starts, ...stop];
};

/** What a changed time is called in the history. */
const changeLabel = (
  times: SessionTimes,
  segmentId: string,
  edge: TimeEdge
) => {
  if (edge === "end") {
    return "Stop";
  }

  const index = times.segments.findIndex(
    (segment) => segment.segmentId === segmentId
  );

  const segment = times.segments[index];

  return index <= 0 || segment === undefined
    ? "Start"
    : `Move to Table ${segment.tableName}`;
};

const decodeReason = Schema.decodeUnknownOption(OverrideReasonInput);

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal("SessionTimesRefused"),
    problem: SessionTimesProblem,
  })
);

/** The plain words for a refused Override, by the error. */
const overrideProblem = (failure: { readonly _tag: string }) => {
  const refused = decodeRefusal(failure);

  if (Option.isSome(refused)) {
    return sessionTimesProblemText(refused.value.problem);
  }

  switch (failure._tag) {
    case "NotAllowed": {
      return "Your Role can’t fix Session times. Ask your Venue’s Owner.";
    }

    case "SessionNotFound": {
      return "This Session is gone. Reload the Board.";
    }

    case "InvalidRequest": {
      return `Write why, in up to ${overrideReasonMaxLength} characters.`;
    }

    default: {
      return "That didn’t go through. Check your internet connection and try again.";
    }
  }
};

export const SessionTimesMessage = UiSchema.TaggedEnum({
  ChangedTime: { key: Schema.String, value: Schema.String },
  ChangedReason: { value: Schema.String },
  PressedSave: {},
  Saved: {},
  NotSaved: { text: Schema.String },
});

const Message = SessionTimesMessage;

/**
 * A Session's times and their history, opened from a Playing Table's card
 * or a Session awaiting payment. Every Member who may see the Board sees
 * each time as Qulo recorded it, the time in force, and who fixed it, when
 * and why (Proposed). A Member who may fixes the start, a move or the stop,
 * with a reason. Qulo keeps the recorded times.
 */
export const SessionTimesPanelNoDeps = Html.component({
  name: "SessionTimesPanel",
  props: Schema.Struct({
    venueId: Schema.String,
    sessionId: Schema.String,
    /** The Venue's time zone, such as `Asia/Jakarta`. */
    timeZone: Schema.String,
    canOverride: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** Each time as typed, by `keyOf`. A time not typed shows the one in force. */
    drafts: Schema.Record(Schema.String, Schema.String),
    reason: Schema.String,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Schema.String),
    notice: Schema.NullOr(Schema.String),
  }),
  message: SessionTimesMessage,
  queries: {
    times: {
      query: GetSessionTimes,
      args: ($) => ({
        params: {
          venueId: VenueId.make($.props.venueId),
          sessionId: SessionId.make($.props.sessionId),
        },
      }),
    },
  },
}).make({
  init: () => ({
    drafts: {},
    reason: "",
    saving: false,
    problem: null,
    notice: null,
  }),
  update: {
    ChangedTime: ($, { key, value }) =>
      $.evolve({
        drafts: { ...$.model.drafts, [key]: value },
        problem: null,
        notice: null,
      }),
    ChangedReason: ($, { value }) =>
      $.evolve({ reason: value, problem: null, notice: null }),
    PressedSave: ($) => {
      const times = Option.getOrUndefined(AsyncResult.value($.queries.times));

      if ($.model.saving || times === undefined) {
        return $.model;
      }

      const { timeZone } = $.props;
      const changes = [];

      for (const point of pointsOf(times)) {
        const typed = $.model.drafts[point.key];

        if (
          typed === undefined ||
          typed === localInput(point.effective, timeZone)
        ) {
          continue;
        }

        const at = fromLocalInput(typed, timeZone);

        if (Option.isNone(at)) {
          return $.evolve({
            problem: `Enter the full date and time for “${point.label}”.`,
          });
        }

        changes.push({
          segmentId: SegmentId.make(point.segmentId),
          edge: point.edge,
          at: at.value,
        });
      }

      const [first, ...rest] = changes;

      if (first === undefined) {
        return $.evolve({ problem: "Change a time first." });
      }

      const reason = decodeReason($.model.reason);

      if (Option.isNone(reason)) {
        return $.evolve({
          problem: "Write why these times are wrong. Qulo keeps the reason.",
        });
      }

      return $.evolve({ saving: true, problem: null, notice: null }).run(
        OverrideSessionTimes.make({
          params: {
            venueId: VenueId.make($.props.venueId),
            sessionId: SessionId.make($.props.sessionId),
          },
          payload: { changes: [first, ...rest], reason: reason.value },
        }).pipe(
          Command.match({
            onSuccess: () => Message.Saved(),
            onFailure: (failure) =>
              Message.NotSaved({ text: overrideProblem(failure) }),
          })
        )
      );
    },
    Saved: ($) =>
      $.evolve({
        saving: false,
        drafts: {},
        reason: "",
        notice: "Times fixed. The recorded times are kept below.",
      }),
    NotSaved: ($, { text }) => $.evolve({ saving: false, problem: text }),
  },
  view: (h, model) => {
    const { timeZone } = h.props;
    const at = (instant: DateTime.Utc) => shownAt(instant, timeZone);
    const inputId = (key: string) => `times-${h.props.sessionId}-${key}`;
    const reasonId = `times-${h.props.sessionId}-reason`;

    const pointView = (point: TimePoint) => {
      const fixed = !DateTime.Equivalence(point.recorded, point.effective);

      const recordedText = fixed
        ? `Recorded ${at(point.recorded)}, fixed to ${at(point.effective)}`
        : `Recorded ${at(point.recorded)}`;

      if (!h.props.canOverride) {
        return h.li
          .class("board-times-point")
          .children(
            h.span.class("board-times-label").children(point.label),
            h.span.class("muted").children(recordedText)
          );
      }

      return h.li.class("board-times-point").children(
        h.label
          .class("board-times-label")
          .attr("for", inputId(point.key))
          .children(point.label),
        h.input
          .class("input board-times-input")
          .attrs({
            id: inputId(point.key),
            type: "datetime-local",
            step: "60",
            disabled: model.saving ? "" : undefined,
          })
          .value(
            model.drafts[point.key] ?? localInput(point.effective, timeZone)
          )
          .on("input", ({ value }) =>
            Message.ChangedTime({ key: point.key, value })
          ),
        h.span.class("muted board-times-recorded").children(recordedText)
      );
    };

    const historyView = (times: SessionTimes) =>
      times.overrides.length === 0
        ? h.p.class("muted").children("No times fixed yet.")
        : h.ol
            .class("board-times-history")
            .children(
              ...times.overrides
                .toReversed()
                .map((override) =>
                  h.li
                    .class("stack-tight")
                    .children(
                      h.p.children(
                        h.span
                          .class("board-times-who")
                          .children(
                            Option.getOrElse(
                              override.actorName,
                              () => "A former Member"
                            )
                          ),
                        ` at ${at(override.overriddenAt)}: “${override.reason}”`
                      ),
                      ...override.changes.map((change) =>
                        h.p
                          .class("muted")
                          .children(
                            `${changeLabel(times, change.segmentId, change.edge)}: ${at(
                              change.previous
                            )} → ${at(change.at)}`
                          )
                      )
                    )
                )
            );

    const formView = (times: SessionTimes) =>
      h.form
        .class("stack-tight board-times-form")
        .attrs({ novalidate: "", "aria-label": "Fix times" })
        .on("submit", Message.PressedSave(), { preventDefault: true })
        .children(
          h.ul
            .class("board-times-points")
            .children(...pointsOf(times).map(pointView)),
          h.label
            .class("field-label")
            .attr("for", reasonId)
            .children("Why are these times wrong?"),
          h.p
            .class("muted board-times-hint")
            .attr("id", `${reasonId}-hint`)
            .children(
              "Required. Qulo keeps the recorded times and shows who changed them, when and why."
            ),
          h.textarea
            .class("input board-times-reason")
            .attrs({
              id: reasonId,
              rows: "2",
              maxlength: String(overrideReasonMaxLength),
              placeholder: "Forgot to press Start",
              "aria-describedby": `${reasonId}-hint`,
              disabled: model.saving ? "" : undefined,
            })
            .value(model.reason)
            .on("input", ({ value }) => Message.ChangedReason({ value })),
          model.problem === null
            ? null
            : h.p
                .class("alert board-problem")
                .attr("role", "alert")
                .children(model.problem),
          h.button
            .class("button button-primary board-action")
            .attrs({ type: "submit", disabled: model.saving ? "" : undefined })
            .children(model.saving ? "Saving…" : "Save times")
        );

    return AsyncResult.match(h.queries.times, {
      onInitial: () => h.p.class("loading").children("Loading the times…"),
      onFailure: () =>
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "Qulo couldn’t load this Session’s times. Check your internet connection and try again."
          ),
      onSuccess: ({ value: times }) =>
        h.div.class("stack board-times").children(
          model.notice === null
            ? null
            : h.p.class("notice").attr("role", "status").children(model.notice),
          h.props.canOverride
            ? formView(times)
            : h.ul
                .class("board-times-points")
                .children(...pointsOf(times).map(pointView)),
          Option.match(times.tableTime, {
            onNone: () => null,
            onSome: (price) =>
              h.p
                .class("board-line-head board-total")
                .children(
                  h.span.children("Table time with these times"),
                  h.span.class("money").children(rupiahText(price.tableTime))
                ),
          }),
          h.div
            .class("stack-tight")
            .children(
              h.h3.class("board-times-title").children("History"),
              historyView(times)
            )
        ),
    });
  },
});

export const SessionTimesPanel = SessionTimesPanelNoDeps.pipe(
  Component.provide(GetSessionTimes.layer),
  Component.provide(OverrideSessionTimes.layer)
);
