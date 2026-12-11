import type { TableSetup } from "@qulo/domain";
import {
  rateLimits,
  sameTableName,
  setupLimits,
  suggestedHourlyRate,
  suggestedTableSetup,
  TableSetup as TableSetupSchema,
  TableTypeNameInput,
} from "@qulo/domain";
import { Option, Result, Schema } from "effect";
import type { Html } from "effect/ui/html";

import { parseRate, rupiahText } from "./rate-windows.ts";

/** The most Tables setup adds, in all. */
const maxTables = setupLimits.tables;

/** The most Table types setup adds. */
const maxTableTypes = setupLimits.tableTypes;

/**
 * One Table type in setup, as typed: its name, how many Tables it has, and
 * its hourly rate for the whole week.
 */
const DraftTableType = Schema.Struct({
  name: Schema.String,
  count: Schema.String,
  rate: Schema.String,
});

/**
 * The Table types and Tables a new Venue starts with, as typed. `checked`
 * turns on the error under each field, after the first try to create.
 */
export const TableSetupDraft = Schema.Struct({
  tableTypes: Schema.Array(DraftTableType),
  checked: Schema.Boolean,
});

export type TableSetupDraft = typeof TableSetupDraft.Type;

/**
 * The suggested start, already selected: one Table type, Regular, with four
 * Tables at the suggested hourly rate.
 */
export const suggestedDraft: TableSetupDraft = {
  tableTypes: suggestedTableSetup.map((tableType) => ({
    name: tableType.name,
    count: String(tableType.tables.length),
    rate: String(tableType.hourlyRate),
  })),
  checked: false,
};

const decodeTypeName = Schema.decodeUnknownOption(TableTypeNameInput);
const decodeSetup = Schema.decodeUnknownOption(TableSetupSchema);

const countOf = (typed: string) => {
  const count = Number(typed.trim());

  return Number.isInteger(count) &&
    count >= 0 &&
    count <= maxTables &&
    typed.trim() !== ""
    ? Option.some(count)
    : Option.none();
};

const nameProblem = (name: string, repeated: boolean) => {
  if (Option.isNone(decodeTypeName(name))) {
    return "Give the Table type a name of up to 40 characters, like Regular.";
  }

  return repeated ? "Another Table type already has this name." : undefined;
};

/**
 * Why a Table type in setup can't be saved, in plain words, or none. A name
 * that an earlier Table type already has is refused.
 */
const problemsOf = (draft: TableSetupDraft, index: number) => {
  const tableType = draft.tableTypes[index];

  if (tableType === undefined) {
    return { name: undefined, count: undefined, rate: undefined };
  }

  const repeated = draft.tableTypes
    .slice(0, index)
    .some((earlier) => sameTableName(earlier.name, tableType.name));

  return {
    name: nameProblem(tableType.name, repeated),
    count: Option.isNone(countOf(tableType.count))
      ? `Enter a whole number from 0 to ${maxTables}.`
      : undefined,
    rate: Option.isNone(parseRate(tableType.rate))
      ? `Enter a rate in whole rupiah, up to ${rupiahText(rateLimits.hourlyRate)}.`
      : undefined,
  };
};

const hasProblems = (problems: ReturnType<typeof problemsOf>) =>
  problems.name !== undefined ||
  problems.count !== undefined ||
  problems.rate !== undefined;

/**
 * Numbers the Tables across the Table types in order: Regular with 4 Tables
 * and VIP with 2 make Tables 1 to 4 and 5 to 6.
 */
const numbered = (draft: TableSetupDraft) => {
  let next = 1;

  return draft.tableTypes.map((tableType) => {
    const count = Option.getOrElse(countOf(tableType.count), () => 0);
    const first = next;

    next += count;

    return { first, last: first + count - 1, count };
  });
};

/** "Tables 1 to 4", "Table 5" or "No Tables yet". */
const rangeText = ({
  first,
  last,
  count,
}: {
  readonly first: number;
  readonly last: number;
  readonly count: number;
}) => {
  if (count === 0) {
    return "No Tables yet.";
  }

  return count === 1 ? `Table ${first}.` : `Tables ${first} to ${last}.`;
};

/**
 * The setup answer, or the draft with its errors turned on. Tables are named
 * by number, across the Table types in order.
 */
export const submitTableSetup = (
  draft: TableSetupDraft
): Result.Result<TableSetup, TableSetupDraft> => {
  const ranges = numbered(draft);

  const setup = decodeSetup(
    draft.tableTypes.map((tableType, index) => {
      const range = ranges[index] ?? { first: 1, count: 0 };

      return {
        name: tableType.name,
        tables: Array.from({ length: range.count }, (_, offset) =>
          String(range.first + offset)
        ),
        hourlyRate: Option.getOrElse(parseRate(tableType.rate), () => -1),
      };
    })
  );

  const valid = draft.tableTypes.every(
    (_, index) => !hasProblems(problemsOf(draft, index))
  );

  return valid && totalProblem(draft) === undefined && Option.isSome(setup)
    ? Result.succeed(setup.value)
    : Result.fail({ ...draft, checked: true });
};

/** Why the Tables in all can't be saved: too many for setup, or none. */
const totalProblem = (draft: TableSetupDraft) => {
  const total = numbered(draft).reduce((sum, range) => sum + range.count, 0);

  return total > maxTables
    ? `Setup adds up to ${maxTables} Tables. Add more later on the Tables page.`
    : undefined;
};

/** Whether the draft shows errors. */
export const tableSetupHasErrors = (draft: TableSetupDraft) =>
  draft.checked &&
  (totalProblem(draft) !== undefined ||
    draft.tableTypes.some((_, index) => hasProblems(problemsOf(draft, index))));

export const changeTableTypeName = (
  draft: TableSetupDraft,
  index: number,
  name: string
): TableSetupDraft => ({
  ...draft,
  tableTypes: draft.tableTypes.map((tableType, at) =>
    at === index ? { ...tableType, name } : tableType
  ),
});

export const changeTableRate = (
  draft: TableSetupDraft,
  index: number,
  rate: string
): TableSetupDraft => ({
  ...draft,
  tableTypes: draft.tableTypes.map((tableType, at) =>
    at === index ? { ...tableType, rate } : tableType
  ),
});

export const changeTableCount = (
  draft: TableSetupDraft,
  index: number,
  count: string
): TableSetupDraft => ({
  ...draft,
  tableTypes: draft.tableTypes.map((tableType, at) =>
    at === index ? { ...tableType, count } : tableType
  ),
});

export const addTableType = (draft: TableSetupDraft): TableSetupDraft =>
  draft.tableTypes.length >= maxTableTypes
    ? draft
    : {
        ...draft,
        tableTypes: [
          ...draft.tableTypes,
          { name: "", count: "1", rate: String(suggestedHourlyRate) },
        ],
      };

export const removeTableType = (
  draft: TableSetupDraft,
  index: number
): TableSetupDraft => ({
  ...draft,
  tableTypes: draft.tableTypes.filter((_, at) => at !== index),
});

/** The messages the Table setup sends, made by the page that holds it. */
export interface TableSetupMessages<Msg> {
  readonly changedName: (index: number, value: string) => Msg;
  readonly changedCount: (index: number, value: string) => Msg;
  readonly changedRate: (index: number, value: string) => Msg;
  readonly added: () => Msg;
  readonly removed: (index: number) => Msg;
}

/**
 * The setup step for Table types and Tables: one row per Table type with its
 * name and how many Tables it has, and the Table numbers each gets.
 */
export const tableSetupView = <Msg>(
  h: Html.H<Msg>,
  draft: TableSetupDraft,
  on: TableSetupMessages<Msg>
) => {
  const ranges = numbered(draft);

  const row = (tableType: typeof DraftTableType.Type, index: number) => {
    const problems = draft.checked
      ? problemsOf(draft, index)
      : { name: undefined, count: undefined, rate: undefined };

    const nameId = `setup-table-type-${index}-name`;
    const countId = `setup-table-type-${index}-count`;
    const rateId = `setup-table-type-${index}-rate`;

    const label =
      tableType.name.trim() === "" ? "this Table type" : tableType.name;

    return h.li.class("table-setup-row").children(
      h.div.class("table-setup-fields").children(
        h.div.class("field").children(
          h.label
            .class("field-label")
            .attr("for", nameId)
            .children("Table type"),
          h.input
            .class("input")
            .attrs({
              id: nameId,
              type: "text",
              autocomplete: "off",
              maxlength: "40",
              placeholder: "VIP",
              "aria-invalid": problems.name === undefined ? undefined : "true",
              "aria-describedby":
                problems.name === undefined ? undefined : `${nameId}-error`,
            })
            .value(tableType.name)
            .on("input", ({ value }) => on.changedName(index, value)),
          problems.name === undefined
            ? null
            : h.p
                .class("field-error")
                .attr("id", `${nameId}-error`)
                .children(problems.name)
        ),
        h.div.class("field").children(
          h.label.class("field-label").attr("for", countId).children("Tables"),
          h.input
            .class("input input-short")
            .attrs({
              id: countId,
              type: "number",
              inputmode: "numeric",
              min: "0",
              max: String(maxTables),
              step: "1",
              "aria-invalid": problems.count === undefined ? undefined : "true",
              "aria-describedby": [
                `${countId}-range`,
                problems.count === undefined ? undefined : `${countId}-error`,
              ]
                .filter((id) => id !== undefined)
                .join(" "),
            })
            .value(tableType.count)
            .on("input", ({ value }) => on.changedCount(index, value)),
          problems.count === undefined
            ? null
            : h.p
                .class("field-error")
                .attr("id", `${countId}-error`)
                .children(problems.count)
        )
      ),
      h.div.class("field").children(
        h.label
          .class("field-label")
          .attr("for", rateId)
          .children("Rate per hour, all week"),
        h.div.class("input-with-unit").children(
          h.span.class("unit").children("Rp"),
          h.input
            .class("input input-rate")
            .attrs({
              id: rateId,
              type: "text",
              inputmode: "numeric",
              autocomplete: "off",
              "aria-invalid": problems.rate === undefined ? undefined : "true",
              "aria-describedby":
                problems.rate === undefined ? undefined : `${rateId}-error`,
            })
            .value(tableType.rate)
            .on("input", ({ value }) => on.changedRate(index, value))
        ),
        problems.rate === undefined
          ? null
          : h.p
              .class("field-error")
              .attr("id", `${rateId}-error`)
              .children(problems.rate)
      ),
      h.div.class("table-setup-footer").children(
        h.span
          .class("muted")
          .attr("id", `${countId}-range`)
          .children(
            rangeText(ranges[index] ?? { first: 1, last: 0, count: 0 })
          ),
        h.button
          .class("button button-quiet")
          .attrs({ type: "button", "aria-label": `Remove ${label}` })
          .on("click", on.removed(index))
          .children("Remove")
      )
    );
  };

  return h.fieldset
    .class("field choices")
    .attr("aria-describedby", "setup-tables-hint")
    .children(
      h.legend.class("field-label").children("Table types and Tables"),
      h.p
        .class("field-hint")
        .attr("id", "setup-tables-hint")
        .children(
          "A Table type is a group of Tables priced the same way, such as Regular or VIP. We number your Tables in this order, and suggest one rate for the whole week. You can add Tables later on the Tables page, and set day and night rates and Special dates on the Rates page."
        ),
      h.ul.class("table-setup-list").children(...draft.tableTypes.map(row)),
      draft.checked && totalProblem(draft) !== undefined
        ? h.p.class("field-error").children(totalProblem(draft) ?? "")
        : null,
      draft.tableTypes.length === 0
        ? h.p
            .class("muted")
            .children(
              "No Tables yet. You can add them later on the Tables page."
            )
        : null,
      draft.tableTypes.length < maxTableTypes
        ? h.div.children(
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", on.added())
              .children("Add a Table type")
          )
        : null
    );
};
