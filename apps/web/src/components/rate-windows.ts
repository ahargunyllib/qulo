import type {
  RateRuleProblem,
  SpecialDateWindow,
  TimeWindow,
  Weekday,
} from "@qulo/domain";
import {
  daysText,
  describeRateRuleProblems,
  formatMinuteOfDay,
  LocalDate,
  rateLimits,
  validateRateRules,
  Weekday as WeekdaySchema,
  weekdayName,
  weekdays,
} from "@qulo/domain";
import { Option, Schema } from "effect";
import type { Html } from "effect/ui/html";

/**
 * One Time window as typed: its days (empty on a Special date), its start
 * and end as `HH:MM`, and its hourly rate in rupiah.
 */
export const WindowDraft = Schema.Struct({
  days: Schema.Array(Schema.String),
  start: Schema.String,
  end: Schema.String,
  rate: Schema.String,
});

export type WindowDraft = typeof WindowDraft.Type;

const isWeekday = Schema.is(WeekdaySchema);
const decodeDate = Schema.decodeUnknownOption(LocalDate);

/** `HH:MM` as minutes after midnight, from 00:00 to 23:59. */
const parseTime = (text: string) => {
  const match = /^(?<hours>\d{1,2}):(?<minutes>\d{2})$/u.exec(text.trim());
  const hours = Number(match?.groups?.hours);
  const minutes = Number(match?.groups?.minutes);

  return match !== null && hours <= 23 && minutes <= 59
    ? Option.some(hours * 60 + minutes)
    : Option.none();
};

/**
 * An hourly rate as typed, such as `30000`, `30.000` or `30,000`, in whole
 * rupiah up to the limit.
 */
export const parseRate = (text: string) => {
  const digits = text.trim().replaceAll(/[.,\s]/gu, "");
  const amount = Number(digits);

  return /^\d+$/u.test(digits) &&
    Number.isSafeInteger(amount) &&
    amount <= rateLimits.hourlyRate
    ? Option.some(amount)
    : Option.none();
};

/** Rupiah for people: 30000 is "Rp30,000". */
export const rupiahText = (amount: number) =>
  `Rp${amount.toLocaleString("en-US")}`;

/** Text with its first letter in upper case, to start a line. */
export const capitalized = (text: string) =>
  `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

/** "10:00 to 18:00", "22:00 to 02:00 the next day", or "all day". */
export const spanText = (start: number, end: number) => {
  if (start === end) {
    return start === 0
      ? "all day"
      : `${formatMinuteOfDay(start)} to the same time the next day`;
  }

  const next = end < start ? " the next day" : "";

  return `${formatMinuteOfDay(start)} to ${formatMinuteOfDay(end)}${next}`;
};

/** Days for a heading: "Every day", "Monday to Friday". */
export const daysLabel = (days: readonly Weekday[]) =>
  capitalized(daysText(days).replace(/^on /u, ""));

/** The weekly windows in the order people read them: by first day, then start. */
export const sortedWeekly = (weekly: readonly TimeWindow[]) =>
  weekly.toSorted(
    (a, b) =>
      Math.min(...a.days.map((day) => weekdays.indexOf(day))) -
        Math.min(...b.days.map((day) => weekdays.indexOf(day))) ||
      a.start - b.start
  );

/** The weekly windows as typed, in the order people read them. */
export const draftOfWeekly = (
  weekly: readonly TimeWindow[]
): readonly WindowDraft[] =>
  sortedWeekly(weekly).map((window) => ({
    days: window.days,
    start: formatMinuteOfDay(window.start),
    end: formatMinuteOfDay(window.end),
    rate: String(window.hourlyRate),
  }));

/** A Special date's windows as typed, by start. */
export const draftOfDateWindows = (
  windows: readonly SpecialDateWindow[]
): readonly WindowDraft[] =>
  windows
    .toSorted((a, b) => a.start - b.start)
    .map((window) => ({
      days: [],
      start: formatMinuteOfDay(window.start),
      end: formatMinuteOfDay(window.end),
      rate: String(window.hourlyRate),
    }));

/** One window for the whole week, or the whole date, at a rate. */
export const wholeDraft = (rate: number, withDays: boolean): WindowDraft => ({
  days: withDays ? weekdays : [],
  start: "00:00",
  end: "00:00",
  rate: String(rate),
});

/** Why a typed window can't be saved, by field, in plain words. */
interface RowProblems {
  readonly days: string | undefined;
  readonly start: string | undefined;
  readonly end: string | undefined;
  readonly rate: string | undefined;
}

const rowProblems = (row: WindowDraft, withDays: boolean): RowProblems => ({
  days:
    withDays && row.days.filter(isWeekday).length === 0
      ? "Pick at least one day."
      : undefined,
  start: Option.isNone(parseTime(row.start))
    ? "Enter a start time, like 10:00."
    : undefined,
  end: Option.isNone(parseTime(row.end))
    ? "Enter an end time, like 18:00."
    : undefined,
  rate: Option.isNone(parseRate(row.rate))
    ? `Enter a rate in whole rupiah, up to ${rupiahText(rateLimits.hourlyRate)}.`
    : undefined,
});

const hasProblem = (problems: RowProblems) =>
  Object.values(problems).some((text) => text !== undefined);

/** The typed windows as values, if every field reads. */
const windowsOf = (rows: readonly WindowDraft[]) =>
  Option.all(
    rows.map((row) =>
      Option.all({
        start: parseTime(row.start),
        end: parseTime(row.end),
        hourlyRate: parseRate(row.rate),
      }).pipe(
        Option.map((window) => ({
          ...window,
          days: row.days.filter(isWeekday),
        }))
      )
    )
  );

/** The windows to send, if the typed week can be saved, and its gaps and overlaps. */
interface WeekCheck {
  readonly windows: Option.Option<readonly TimeWindow[]>;
  readonly coverage: readonly string[];
}

/**
 * What saving the typed week would do: the windows to send, or why not. A
 * field that doesn't read is marked on its row. Windows that leave a gap or
 * overlap are named in `coverage`, the same way the VenueObject names them.
 */
export const checkWeekly = (rows: readonly WindowDraft[]): WeekCheck => {
  if (rows.length === 0) {
    return {
      windows: Option.none(),
      coverage: ["Add at least one Time window."],
    };
  }

  const windows = rows.some((row) => hasProblem(rowProblems(row, true)))
    ? Option.none()
    : windowsOf(rows);

  if (Option.isNone(windows)) {
    return { windows, coverage: [] };
  }

  const coverage = describeRateRuleProblems(
    validateRateRules({ weekly: windows.value, specialDates: [] })
  );

  return {
    windows: coverage.length === 0 ? windows : Option.none(),
    coverage,
  };
};

/**
 * The date and windows to send, if the typed Special date can be saved, why
 * its date doesn't read, and its gaps and overlaps.
 */
interface DateCheck {
  readonly dateProblem: string | undefined;
  readonly value: Option.Option<{
    readonly date: LocalDate;
    readonly windows: readonly SpecialDateWindow[];
  }>;
  readonly coverage: readonly string[];
}

/**
 * What saving a typed Special date would do: its date and windows, or why
 * not. The date must be real, and the windows must cover it once.
 */
export const checkDate = (
  date: string,
  rows: readonly WindowDraft[]
): DateCheck => {
  const day = decodeDate(date);

  const dateProblem = Option.isNone(day)
    ? "Pick the date, like 25 December 2026."
    : undefined;

  if (rows.length === 0) {
    return {
      dateProblem,
      value: Option.none(),
      coverage: ["Add at least one Time window."],
    };
  }

  const windows = rows.some((row) => hasProblem(rowProblems(row, false)))
    ? Option.none()
    : windowsOf(rows);

  if (Option.isNone(day) || Option.isNone(windows)) {
    return { dateProblem, value: Option.none(), coverage: [] };
  }

  const dateWindows = windows.value.map(({ start, end, hourlyRate }) => ({
    start,
    end,
    hourlyRate,
  }));

  // The week is checked on its own page, so only the date's problems count.
  const coverage = describeRateRuleProblems(
    validateRateRules({
      weekly: [],
      specialDates: [{ date: day.value, windows: dateWindows }],
    }).filter((problem) => problem.scope === "special-date")
  );

  return {
    dateProblem,
    value:
      coverage.length === 0
        ? Option.some({ date: day.value, windows: dateWindows })
        : Option.none(),
    coverage,
  };
};

/** The VenueObject's refusal, as sentences for people. */
export const coverageText = (problems: readonly RateRuleProblem[]) =>
  describeRateRuleProblems(problems);

export const toggleDay = (
  rows: readonly WindowDraft[],
  index: number,
  day: string,
  on: boolean
): readonly WindowDraft[] =>
  rows.map((row, at) =>
    at === index
      ? {
          ...row,
          days: weekdays.filter((candidate) =>
            candidate === day ? on : row.days.includes(candidate)
          ),
        }
      : row
  );

export const WindowField = Schema.Literals(["start", "end", "rate"]);

export type WindowField = typeof WindowField.Type;

export const changeRow = (
  rows: readonly WindowDraft[],
  index: number,
  field: WindowField,
  value: string
): readonly WindowDraft[] =>
  rows.map((row, at) => (at === index ? { ...row, [field]: value } : row));

/**
 * A new row after the others. In the week, it starts where the last one
 * ends, on the same days, so splitting a day into two rates is quick.
 */
export const addRow = (
  rows: readonly WindowDraft[],
  withDays: boolean
): readonly WindowDraft[] => {
  const last = rows.at(-1);

  return [
    ...rows,
    {
      days: withDays ? (last?.days ?? weekdays) : [],
      start: last?.end ?? "00:00",
      end: last?.end ?? "00:00",
      rate: last?.rate ?? "",
    },
  ];
};

export const removeRow = (
  rows: readonly WindowDraft[],
  index: number
): readonly WindowDraft[] => rows.filter((_, at) => at !== index);

/** The messages the window rows send, made by the page that holds them. */
export interface WindowRowsMessages<Msg> {
  readonly toggledDay: (index: number, day: string, on: boolean) => Msg;
  readonly changed: (index: number, field: WindowField, value: string) => Msg;
  readonly added: () => Msg;
  readonly removed: (index: number) => Msg;
}

const shortDay = (day: Weekday) => weekdayName(day).slice(0, 3);

/**
 * The Time windows as rows of fields: the days (in the week only), the
 * start, the end and the hourly rate. `checked` turns on the error under
 * each field, after the first try to save.
 */
export const windowRowsView = <Msg>(
  h: Html.H<Msg>,
  options: {
    readonly rows: readonly WindowDraft[];
    readonly withDays: boolean;
    readonly checked: boolean;
    readonly idPrefix: string;
    readonly on: WindowRowsMessages<Msg>;
  }
) => {
  const { rows, withDays, checked, idPrefix, on } = options;

  const fieldError = (id: string, text: string | undefined) =>
    text === undefined
      ? null
      : h.p.class("field-error").attr("id", `${id}-error`).children(text);

  const row = (draft: WindowDraft, index: number) => {
    const problems = checked
      ? rowProblems(draft, withDays)
      : { days: undefined, start: undefined, end: undefined, rate: undefined };

    const id = `${idPrefix}-${index}`;
    const label = `Time window ${index + 1}`;

    const timeField = (field: "start" | "end", text: string) =>
      h.div.class("field").children(
        h.label
          .class("field-label")
          .attr("for", `${id}-${field}`)
          .children(text),
        h.input
          .class("input input-time")
          .attrs({
            id: `${id}-${field}`,
            type: "time",
            step: "60",
            "aria-invalid": problems[field] === undefined ? undefined : "true",
            "aria-describedby":
              problems[field] === undefined
                ? undefined
                : `${id}-${field}-error`,
          })
          .value(draft[field])
          .on("input", ({ value }) => on.changed(index, field, value)),
        fieldError(`${id}-${field}`, problems[field])
      );

    return h.li.children(
      h.fieldset.class("choices window-row").children(
        h.legend.class("field-label").children(label),
        withDays
          ? h.div.class("stack-tight").children(
              h.div
                .class("day-chips")
                .attrs({
                  role: "group",
                  "aria-label": `Days of ${label}`,
                  "aria-describedby":
                    problems.days === undefined
                      ? undefined
                      : `${id}-days-error`,
                })
                .children(
                  ...weekdays.map((day) =>
                    h.label
                      .class("day-chip")
                      .attr("for", `${id}-${day}`)
                      .children(
                        h.input
                          .attrs({
                            id: `${id}-${day}`,
                            type: "checkbox",
                            "aria-label": weekdayName(day),
                          })
                          .checked(draft.days.includes(day))
                          .on("change", ({ checked: isOn }) =>
                            on.toggledDay(index, day, isOn)
                          ),
                        h.span
                          .attr("aria-hidden", "true")
                          .children(shortDay(day))
                      )
                  )
                ),
              fieldError(`${id}-days`, problems.days)
            )
          : null,
        h.div.class("window-fields").children(
          timeField("start", "From"),
          timeField("end", "To"),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", `${id}-rate`)
              .children("Rate per hour"),
            h.div.class("input-with-unit").children(
              h.span.class("unit").children("Rp"),
              h.input
                .class("input input-rate")
                .attrs({
                  id: `${id}-rate`,
                  type: "text",
                  inputmode: "numeric",
                  autocomplete: "off",
                  placeholder: "30000",
                  "aria-invalid":
                    problems.rate === undefined ? undefined : "true",
                  "aria-describedby":
                    problems.rate === undefined
                      ? undefined
                      : `${id}-rate-error`,
                })
                .value(draft.rate)
                .on("input", ({ value }) => on.changed(index, "rate", value))
            ),
            fieldError(`${id}-rate`, problems.rate)
          )
        ),
        rows.length > 1
          ? h.div.children(
              h.button
                .class("button button-quiet")
                .attrs({ type: "button", "aria-label": `Remove ${label}` })
                .on("click", on.removed(index))
                .children("Remove")
            )
          : null
      )
    );
  };

  return h.div
    .class("stack")
    .children(
      h.p
        .class("field-hint")
        .children(
          "An end at or before the start runs past midnight, so 18:00 to 06:00 is the night. 00:00 to 00:00 is the whole day."
        ),
      h.ul.class("window-list").children(...rows.map(row)),
      rows.length <
        (withDays ? rateLimits.weeklyWindows : rateLimits.dateWindows)
        ? h.div.children(
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", on.added())
              .children("Add a Time window")
          )
        : null
    );
};
