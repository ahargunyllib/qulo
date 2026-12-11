import type {
  RateRuleProblem,
  SavedSpecialDate,
  TableType,
  TableTypeRates,
} from "@qulo/domain";
import {
  formatLocalDate,
  rateLimits,
  SpecialDateId,
  SpecialDateNameInput,
  suggestedHourlyRate,
  TableTypeId,
  VenueId,
} from "@qulo/domain";
import { Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  AddSpecialDate,
  EditSpecialDate,
  ListRates,
  RemoveSpecialDate,
  SaveRateRules,
} from "../api/rates.ts";
import type { WindowRowsMessages } from "../components/rate-windows.ts";
import {
  addRow,
  changeRow,
  checkDate,
  checkWeekly,
  coverageText,
  capitalized,
  daysLabel,
  draftOfDateWindows,
  draftOfWeekly,
  removeRow,
  rupiahText,
  sortedWeekly,
  spanText,
  toggleDay,
  wholeDraft,
  WindowDraft,
  WindowField,
  windowRowsView,
} from "../components/rate-windows.ts";

const decodeName = Schema.decodeUnknownOption(SpecialDateNameInput);

/**
 * What the person is editing: a Table type's week, or one of its Special
 * dates, new when `specialDateId` is empty. `checked` turns on the errors
 * after the first try to save.
 */
const Editor = Schema.Union([
  Schema.TaggedStruct("Week", {
    tableTypeId: Schema.String,
    rows: Schema.Array(WindowDraft),
    checked: Schema.Boolean,
  }),
  Schema.TaggedStruct("SpecialDate", {
    tableTypeId: Schema.String,
    specialDateId: Schema.NullOr(Schema.String),
    date: Schema.String,
    name: Schema.String,
    rows: Schema.Array(WindowDraft),
    checked: Schema.Boolean,
  }),
]);

type Editor = typeof Editor.Type;

/** The Special date waiting for the person to confirm its removal. */
const Removing = Schema.Struct({
  tableTypeId: Schema.String,
  specialDateId: Schema.String,
});

type Removing = typeof Removing.Type;

/** A refusal in plain words, next to what it is about. */
const Problem = Schema.Struct({
  about: Schema.String,
  lines: Schema.Array(Schema.String),
});

type Problem = typeof Problem.Type;

const failedText =
  "That didn’t save. Check your internet connection and try again.";

/** The plain words for a failed save or removal, by the error's tag. */
const problemLines = (failure: {
  readonly _tag: string;
  readonly problems?: readonly RateRuleProblem[];
}): readonly string[] =>
  Match.value(failure._tag).pipe(
    Match.withReturnType<readonly string[]>(),
    Match.when("RateRulesNotCovered", () => [
      "Every minute needs exactly one rate. Fix these, then save again:",
      ...coverageText(failure.problems ?? []),
    ]),
    Match.when("TableTypeNotFound", () => [
      "This Table type was archived or no longer exists. Reload the page.",
    ]),
    Match.when("RateRulesMissing", () => [
      "Set this Table type’s weekly rates first, then add Special dates.",
    ]),
    Match.when("SpecialDateTaken", () => [
      "This Table type already has a Special date on that date. Edit that one instead.",
    ]),
    Match.when("TooManySpecialDates", () => [
      `A Table type keeps up to ${rateLimits.specialDates} Special dates. Remove a past one first.`,
    ]),
    Match.when("SpecialDateNotFound", () => [
      "This Special date was removed. Reload the page.",
    ]),
    Match.when("NotAllowed", () => [
      "Your Role can’t change rates anymore. Ask your Venue’s Owner.",
    ]),
    Match.when("InvalidRequest", () => [
      "Check the marked fields, then save again.",
    ]),
    Match.orElse(() => [failedText])
  );

export const VenueRatesMessage = UiSchema.TaggedEnum({
  PressedEditWeek: {
    tableTypeId: Schema.String,
    rows: Schema.Array(WindowDraft),
  },
  PressedAddDate: { tableTypeId: Schema.String, rate: Schema.Number },
  PressedEditDate: {
    tableTypeId: Schema.String,
    specialDateId: Schema.String,
    date: Schema.String,
    name: Schema.String,
    rows: Schema.Array(WindowDraft),
  },
  PressedCancel: {},
  ToggledDay: { index: Schema.Number, day: Schema.String, on: Schema.Boolean },
  ChangedWindow: {
    index: Schema.Number,
    field: WindowField,
    value: Schema.String,
  },
  AddedWindow: {},
  RemovedWindow: { index: Schema.Number },
  ChangedDate: { value: Schema.String },
  ChangedName: { value: Schema.String },
  PressedSave: {},
  Saved: { text: Schema.String },
  NotSaved: { lines: Schema.Array(Schema.String) },
  PressedRemove: { removing: Removing },
  PressedKeep: {},
  ConfirmedRemove: { removing: Removing, label: Schema.String },
  Removed: { text: Schema.String },
  NotRemoved: { problem: Problem },
});

const Message = VenueRatesMessage;

const windowMessages: WindowRowsMessages<typeof Message.Type> = {
  toggledDay: (index, day, on) => Message.ToggledDay({ index, day, on }),
  changed: (index, field, value) =>
    Message.ChangedWindow({ index, field, value }),
  added: () => Message.AddedWindow(),
  removed: (index) => Message.RemovedWindow({ index }),
};

/** What an Editor is about, to place its problem next to it. */
const aboutOf = (editor: Editor) =>
  editor._tag === "Week"
    ? `week-${editor.tableTypeId}`
    : `date-${editor.specialDateId ?? `new-${editor.tableTypeId}`}`;

/** A Special date for people: "25 December 2026, Christmas". */
const dateLabel = (special: SavedSpecialDate) =>
  Option.match(special.name, {
    onNone: () => formatLocalDate(special.date),
    onSome: (name) => `${formatLocalDate(special.date)}, ${name}`,
  });

/** The answer to a save: a notice, or the refusal in plain words. */
const saved = (text: string) =>
  Command.match({
    onSuccess: () => Message.Saved({ text }),
    onFailure: (failure: {
      readonly _tag: string;
      readonly problems?: readonly RateRuleProblem[];
    }) => Message.NotSaved({ lines: problemLines(failure) }),
  });

const DATE_ID = "special-date-date";
const DATE_NAME_ID = "special-date-name";

/**
 * Each Table type's Rate rules, for a Member whose Role holds `manage-rates`:
 * the week as a list of Time windows, and Special dates by date. Saving is
 * refused while any minute has no rate or more than one, and the gaps and
 * overlaps are named. A change never reprices a stopped Session.
 */
export const VenueRatesPageNoDeps = Html.component({
  name: "VenueRatesPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    editor: Schema.NullOr(Editor),
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    confirming: Schema.NullOr(Removing),
    removing: Schema.Boolean,
    notice: Schema.NullOr(Schema.String),
  }),
  message: VenueRatesMessage,
  queries: {
    rates: {
      query: ListRates,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    editor: null,
    saving: false,
    problem: null,
    confirming: null,
    removing: false,
    notice: null,
  }),
  update: {
    PressedEditWeek: ($, { tableTypeId, rows }) =>
      $.evolve({
        editor: { _tag: "Week", tableTypeId, rows, checked: false },
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedAddDate: ($, { tableTypeId, rate }) =>
      $.evolve({
        editor: {
          _tag: "SpecialDate",
          tableTypeId,
          specialDateId: null,
          date: "",
          name: "",
          rows: [wholeDraft(rate, false)],
          checked: false,
        },
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedEditDate: ($, { tableTypeId, specialDateId, date, name, rows }) =>
      $.evolve({
        editor: {
          _tag: "SpecialDate",
          tableTypeId,
          specialDateId,
          date,
          name,
          rows,
          checked: false,
        },
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedCancel: ($) => $.evolve({ editor: null, problem: null }),
    ToggledDay: ($, { index, day, on }) =>
      $.model.editor === null
        ? $.model
        : $.evolve({
            editor: {
              ...$.model.editor,
              rows: toggleDay($.model.editor.rows, index, day, on),
            },
            problem: null,
          }),
    ChangedWindow: ($, { index, field, value }) =>
      $.model.editor === null
        ? $.model
        : $.evolve({
            editor: {
              ...$.model.editor,
              rows: changeRow($.model.editor.rows, index, field, value),
            },
            problem: null,
          }),
    AddedWindow: ($) =>
      $.model.editor === null
        ? $.model
        : $.evolve({
            editor: {
              ...$.model.editor,
              rows: addRow($.model.editor.rows, $.model.editor._tag === "Week"),
            },
            problem: null,
          }),
    RemovedWindow: ($, { index }) =>
      $.model.editor === null
        ? $.model
        : $.evolve({
            editor: {
              ...$.model.editor,
              rows: removeRow($.model.editor.rows, index),
            },
            problem: null,
          }),
    ChangedDate: ($, { value }) =>
      $.model.editor?._tag === "SpecialDate"
        ? $.evolve({
            editor: { ...$.model.editor, date: value },
            problem: null,
          })
        : $.model,
    ChangedName: ($, { value }) =>
      $.model.editor?._tag === "SpecialDate"
        ? $.evolve({
            editor: { ...$.model.editor, name: value },
            problem: null,
          })
        : $.model,
    PressedSave: ($) => {
      const { editor } = $.model;

      if (editor === null || $.model.saving) {
        return $.model;
      }

      const venueId = VenueId.make($.props.venueId);
      const tableTypeId = TableTypeId.make(editor.tableTypeId);
      const about = aboutOf(editor);

      if (editor._tag === "Week") {
        const { windows, coverage } = checkWeekly(editor.rows);

        if (Option.isNone(windows)) {
          return $.evolve({
            editor: { ...editor, checked: true },
            problem:
              coverage.length === 0
                ? null
                : {
                    about,
                    lines: [
                      "Every minute of the week needs exactly one rate. Fix these, then save again:",
                      ...coverage,
                    ],
                  },
          });
        }

        return $.evolve({ saving: true, problem: null }).run(
          SaveRateRules.make({
            params: { venueId, tableTypeId },
            payload: { weekly: windows.value },
          }).pipe(saved("Saved the week’s rates."))
        );
      }

      const { value, coverage, dateProblem } = checkDate(
        editor.date,
        editor.rows
      );

      const trimmed = editor.name.trim();

      const name =
        trimmed === ""
          ? Option.some(Option.none())
          : Option.map(decodeName(trimmed), Option.some);

      if (Option.isNone(value) || Option.isNone(name)) {
        return $.evolve({
          editor: { ...editor, checked: true },
          problem:
            coverage.length === 0 || dateProblem !== undefined
              ? null
              : {
                  about,
                  lines: [
                    "Every minute of the date needs exactly one rate. Fix these, then save again:",
                    ...coverage,
                  ],
                },
        });
      }

      const payload = {
        date: value.value.date,
        name: name.value,
        windows: value.value.windows,
      };

      const text = `Saved the Special date ${formatLocalDate(payload.date)}.`;

      return $.evolve({ saving: true, problem: null }).run(
        editor.specialDateId === null
          ? AddSpecialDate.make({
              params: { venueId, tableTypeId },
              payload,
            }).pipe(saved(text))
          : EditSpecialDate.make({
              params: {
                venueId,
                tableTypeId,
                specialDateId: SpecialDateId.make(editor.specialDateId),
              },
              payload,
            }).pipe(saved(text))
      );
    },
    Saved: ($, { text }) =>
      $.evolve({ saving: false, editor: null, notice: text }),
    NotSaved: ($, { lines }) =>
      $.evolve({
        saving: false,
        problem:
          $.model.editor === null
            ? null
            : { about: aboutOf($.model.editor), lines },
      }),
    PressedRemove: ($, { removing }) =>
      $.evolve({
        confirming: removing,
        editor: null,
        problem: null,
        notice: null,
      }),
    PressedKeep: ($) => $.evolve({ confirming: null }),
    ConfirmedRemove: ($, { removing, label }) =>
      $.model.removing
        ? $.model
        : $.evolve({ removing: true, problem: null }).run(
            RemoveSpecialDate.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                tableTypeId: TableTypeId.make(removing.tableTypeId),
                specialDateId: SpecialDateId.make(removing.specialDateId),
              },
            }).pipe(
              Command.match({
                onSuccess: () =>
                  Message.Removed({
                    text: `Removed the Special date ${label}. The week’s rates price it again.`,
                  }),
                onFailure: (failure) =>
                  Message.NotRemoved({
                    problem: {
                      about: `date-${removing.specialDateId}`,
                      lines: problemLines(failure),
                    },
                  }),
              })
            )
          ),
    Removed: ($, { text }) =>
      $.evolve({ removing: false, confirming: null, notice: text }),
    NotRemoved: ($, { problem }) =>
      $.evolve({ removing: false, confirming: null, problem }),
  },
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;

    const back = h.a
      .class("back-link")
      .attr("href", venueHref)
      .children("← Your Venue");

    const cantManage = h.section
      .class("card stack")
      .children(
        h.h1.children("You can’t change rates"),
        h.p
          .class("muted")
          .children(
            "Your Role doesn’t include changing Rate rules. If a rate needs to change, ask your Venue’s Owner."
          ),
        h.a
          .class("button button-quiet")
          .attr("href", venueHref)
          .children("Back to your Venue")
      );

    const notFound = h.section
      .class("stack")
      .children(
        h.p
          .class("alert")
          .attr("role", "alert")
          .children(
            "We couldn’t find this Venue. It may not exist, or you may not be one of its Members."
          ),
        h.a
          .class("button button-quiet")
          .attr("href", "/")
          .children("Go to your Venues")
      );

    const cantLoad = h.p
      .class("alert")
      .attr("role", "alert")
      .children(
        "Qulo couldn’t load your rates. Check your internet connection and reload the page."
      );

    const problemFor = (about: string) => {
      const { problem } = model;

      if (problem === null || problem.about !== about) {
        return null;
      }

      const [first = "", ...rest] = problem.lines;

      return h.div
        .class("alert stack-tight")
        .attr("role", "alert")
        .children(
          h.p.children(first),
          rest.length === 0
            ? null
            : h.ul
                .class("problem-list")
                .children(...rest.map((line) => h.li.children(line)))
        );
    };

    const buttons = (saveText: string) =>
      h.div.class("venue-actions").children(
        h.button
          .class("button button-primary")
          .attr("type", "submit")
          .children(model.saving ? "Saving…" : saveText),
        h.button
          .class("button button-quiet")
          .attr("type", "button")
          .on("click", Message.PressedCancel())
          .children("Cancel")
      );

    const weekEditor = (
      editor: Editor & { readonly _tag: "Week" },
      name: string
    ) =>
      h.form
        .class("stack rate-editor")
        .attrs({ novalidate: "", "aria-label": `The week’s rates for ${name}` })
        .on("submit", Message.PressedSave(), { preventDefault: true })
        .children(
          h.h3.children("The week’s rates"),
          windowRowsView(h, {
            rows: editor.rows,
            withDays: true,
            checked: editor.checked,
            idPrefix: `week-${editor.tableTypeId}`,
            on: windowMessages,
          }),
          problemFor(aboutOf(editor)),
          buttons("Save the week")
        );

    const dateEditor = (editor: Editor & { readonly _tag: "SpecialDate" }) => {
      const { dateProblem } = editor.checked
        ? checkDate(editor.date, editor.rows)
        : { dateProblem: undefined };

      const nameProblem =
        editor.checked &&
        editor.name.trim() !== "" &&
        Option.isNone(decodeName(editor.name))
          ? "Keep the name to 40 characters or fewer."
          : undefined;

      return h.form
        .class("stack rate-editor")
        .attrs({
          novalidate: "",
          "aria-label":
            editor.specialDateId === null
              ? "New Special date"
              : "Edit Special date",
        })
        .on("submit", Message.PressedSave(), { preventDefault: true })
        .children(
          h.h3.children(
            editor.specialDateId === null
              ? "New Special date"
              : "Edit Special date"
          ),
          h.div.class("special-date-fields").children(
            h.div.class("field").children(
              h.label
                .class("field-label")
                .attr("for", DATE_ID)
                .children("Date"),
              h.input
                .class("input")
                .attrs({
                  id: DATE_ID,
                  type: "date",
                  "aria-invalid":
                    dateProblem === undefined ? undefined : "true",
                  "aria-describedby":
                    dateProblem === undefined ? undefined : `${DATE_ID}-error`,
                })
                .value(editor.date)
                .on("input", ({ value }) => Message.ChangedDate({ value })),
              dateProblem === undefined
                ? null
                : h.p
                    .class("field-error")
                    .attr("id", `${DATE_ID}-error`)
                    .children(dateProblem)
            ),
            h.div.class("field").children(
              h.label
                .class("field-label")
                .attr("for", DATE_NAME_ID)
                .children("Name (optional)"),
              h.input
                .class("input")
                .attrs({
                  id: DATE_NAME_ID,
                  type: "text",
                  autocomplete: "off",
                  maxlength: "40",
                  placeholder: "Christmas",
                  "aria-invalid":
                    nameProblem === undefined ? undefined : "true",
                  "aria-describedby":
                    nameProblem === undefined
                      ? undefined
                      : `${DATE_NAME_ID}-error`,
                })
                .value(editor.name)
                .on("input", ({ value }) => Message.ChangedName({ value })),
              nameProblem === undefined
                ? null
                : h.p
                    .class("field-error")
                    .attr("id", `${DATE_NAME_ID}-error`)
                    .children(nameProblem)
            )
          ),
          windowRowsView(h, {
            rows: editor.rows,
            withDays: false,
            checked: editor.checked,
            idPrefix: `date-${editor.specialDateId ?? "new"}`,
            on: windowMessages,
          }),
          problemFor(aboutOf(editor)),
          buttons("Save the Special date")
        );
    };

    /** Each window as one line: when, and the rate. */
    const windowList = (
      lines: readonly { readonly when: string; readonly rate: number }[]
    ) =>
      h.ul
        .class("rate-list")
        .children(
          ...lines.map((line) =>
            h.li
              .class("rate-row")
              .children(
                h.span.children(line.when),
                h.span
                  .class("rate-amount")
                  .children(`${rupiahText(line.rate)} an hour`)
              )
          )
        );

    const isConfirming = (tableTypeId: string, specialDateId: string) =>
      model.confirming !== null &&
      model.confirming.tableTypeId === tableTypeId &&
      model.confirming.specialDateId === specialDateId;

    const specialDateRow = (tableTypeId: string, special: SavedSpecialDate) => {
      const { editor } = model;
      const label = dateLabel(special);

      if (
        editor?._tag === "SpecialDate" &&
        editor.specialDateId === special.id
      ) {
        return h.li.children(dateEditor(editor));
      }

      return h.li.class("special-date stack-tight").children(
        h.div.class("table-row").children(
          h.span.class("table-name").children(label),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-quiet")
              .attrs({ type: "button", "aria-label": `Edit ${label}` })
              .on(
                "click",
                Message.PressedEditDate({
                  tableTypeId,
                  specialDateId: special.id,
                  date: special.date,
                  name: Option.getOrElse(special.name, () => ""),
                  rows: draftOfDateWindows(special.windows),
                })
              )
              .children("Edit"),
            isConfirming(tableTypeId, special.id)
              ? null
              : h.button
                  .class("button button-quiet")
                  .attrs({ type: "button", "aria-label": `Remove ${label}` })
                  .on(
                    "click",
                    Message.PressedRemove({
                      removing: { tableTypeId, specialDateId: special.id },
                    })
                  )
                  .children("Remove")
          )
        ),
        windowList(
          special.windows
            .toSorted((a, b) => a.start - b.start)
            .map((window) => ({
              when: capitalized(spanText(window.start, window.end)),
              rate: window.hourlyRate,
            }))
        ),
        isConfirming(tableTypeId, special.id) && model.confirming !== null
          ? h.div
              .class("stack-tight")
              .attr("role", "alert")
              .children(
                h.p.children(
                  `Remove the Special date ${label}? The week’s rates price it again. Sessions already played keep their price.`
                ),
                h.div.class("venue-actions").children(
                  h.button
                    .class("button button-danger")
                    .attr("type", "button")
                    .on(
                      "click",
                      Message.ConfirmedRemove({
                        removing: model.confirming,
                        label,
                      })
                    )
                    .children(model.removing ? "Removing…" : "Remove"),
                  h.button
                    .class("button button-quiet")
                    .attr("type", "button")
                    .on("click", Message.PressedKeep())
                    .children("Keep it")
                )
              )
          : null,
        problemFor(`date-${special.id}`)
      );
    };

    const tableTypeCard = (
      tableType: TableType,
      rates: Option.Option<TableTypeRates>
    ) => {
      const { editor } = model;

      const editingWeek =
        editor?._tag === "Week" && editor.tableTypeId === tableType.id
          ? editor
          : undefined;

      const addingDate =
        editor?._tag === "SpecialDate" &&
        editor.tableTypeId === tableType.id &&
        editor.specialDateId === null
          ? editor
          : undefined;

      const weekRows = Option.match(rates, {
        onNone: () => [wholeDraft(suggestedHourlyRate, true)],
        onSome: (current) => draftOfWeekly(current.weekly),
      });

      const week = Option.match(rates, {
        onNone: () =>
          h.div
            .class("stack-tight")
            .children(
              h.p.children("No rates yet."),
              h.p
                .class("muted")
                .children(
                  "Sessions can’t start on these Tables until the Table type has rates. We suggest one rate for the whole week, and you can change it."
                )
            ),
        onSome: (current) =>
          windowList(
            sortedWeekly(current.weekly).map((window) => ({
              when: `${daysLabel(window.days)}, ${spanText(window.start, window.end)}`,
              rate: window.hourlyRate,
            }))
          ),
      });

      const specialDates = Option.match(rates, {
        onNone: () => [],
        onSome: (current) => current.specialDates,
      });

      const firstRate = Option.match(rates, {
        onNone: () => suggestedHourlyRate,
        onSome: (current) =>
          current.weekly[0]?.hourlyRate ?? suggestedHourlyRate,
      });

      return h.section
        .class("card stack")
        .attr("aria-label", tableType.name)
        .children(
          h.h2.children(tableType.name),
          editingWeek === undefined
            ? h.div.class("stack").children(
                h.div.class("table-type-heading").children(
                  h.h3.children("The week"),
                  h.button
                    .class(
                      Option.isNone(rates)
                        ? "button button-primary"
                        : "button button-quiet"
                    )
                    .attrs({
                      type: "button",
                      "aria-label": Option.isNone(rates)
                        ? `Set rates for ${tableType.name}`
                        : `Edit the week’s rates for ${tableType.name}`,
                    })
                    .on(
                      "click",
                      Message.PressedEditWeek({
                        tableTypeId: tableType.id,
                        rows: weekRows,
                      })
                    )
                    .children(
                      Option.isNone(rates) ? "Set rates" : "Edit the week"
                    )
                ),
                week,
                problemFor(`week-${tableType.id}`)
              )
            : weekEditor(editingWeek, tableType.name),
          Option.isNone(rates)
            ? null
            : h.div.class("stack").children(
                h.div
                  .class("stack-tight")
                  .children(
                    h.h3.children("Special dates"),
                    h.p
                      .class("muted")
                      .children(
                        "On a Special date, such as a public holiday, its Time windows replace the week’s for that Business day, from your cutoff time to the next."
                      )
                  ),
                specialDates.length === 0 && addingDate === undefined
                  ? h.p.class("muted").children("No Special dates yet.")
                  : h.ul
                      .class("table-list")
                      .children(
                        ...specialDates.map((special) =>
                          specialDateRow(tableType.id, special)
                        )
                      ),
                addingDate === undefined
                  ? h.div.children(
                      h.button
                        .class("button button-quiet")
                        .attr("type", "button")
                        .on(
                          "click",
                          Message.PressedAddDate({
                            tableTypeId: tableType.id,
                            rate: firstRate,
                          })
                        )
                        .children(`Add a Special date to ${tableType.name}`)
                    )
                  : dateEditor(addingDate),
                problemFor(`date-new-${tableType.id}`)
              )
        );
    };

    return AsyncResult.match(h.queries.rates, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        Option.match(AsyncResult.error(failure), {
          onSome: (problem) =>
            Match.value(problem).pipe(
              Match.tagsExhaustive({
                NotAllowed: () => cantManage,
                VenueNotFound: () => notFound,
                HttpApiClientError: () => cantLoad,
                InvalidRequest: () => cantLoad,
                Unauthorized: () => cantLoad,
              })
            ),
          onNone: () => cantLoad,
        }),
      onSuccess: ({ value: { tableTypes, rates } }) =>
        h.section
          .class("stack")
          .children(
            h.div
              .class("stack-tight")
              .children(
                back,
                h.h1.children("Rates"),
                h.p
                  .class("muted")
                  .children(
                    "Each Table type has an hourly rate for every minute of the week. Split a day into Time windows for day and night rates. A change prices Sessions from then on, and never a stopped Session."
                  )
              ),
            model.notice === null
              ? null
              : h.p
                  .class("notice")
                  .attr("role", "status")
                  .children(model.notice),
            tableTypes.length === 0
              ? h.div
                  .class("card empty-state")
                  .children(
                    h.h2.children("No Table types yet"),
                    h.p
                      .class("muted")
                      .children(
                        "Add a Table type, such as Regular, on the Tables page. Then set its rates here."
                      ),
                    h.a
                      .class("button button-quiet")
                      .attr("href", `${venueHref}/tables`)
                      .children("Go to Tables")
                  )
              : null,
            ...tableTypes.map((tableType) =>
              tableTypeCard(
                tableType,
                Option.fromNullishOr(
                  rates.find((one) => one.tableTypeId === tableType.id)
                )
              )
            )
          ),
    });
  },
});

export const VenueRatesPage = VenueRatesPageNoDeps.pipe(
  Component.provide(ListRates.layer),
  Component.provide(SaveRateRules.layer),
  Component.provide(AddSpecialDate.layer),
  Component.provide(EditSpecialDate.layer),
  Component.provide(RemoveSpecialDate.layer)
);
