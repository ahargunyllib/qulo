import type { VenueSettings as Settings } from "@qulo/domain";
import {
  BusinessDayCutoff,
  maxPaymentMethods,
  PaymentMethodName,
  receiptLimits,
  VenueSettings,
} from "@qulo/domain";
import { Array as Arr, DateTime, Option, Result, Schema, Struct } from "effect";
import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";

/**
 * The Venue settings as a form: what each field holds as typed, the groups of
 * docs/product.md#venue-settings, and the checks that give each invalid value
 * a plain message next to its field. Setup and the settings page share it.
 */

/** The groups of settings, in the order docs/product.md lists them. */
export const SettingsGroup = Schema.Literals([
  "time",
  "billable-time",
  "minimum-charge",
  "packages",
  "service-charge",
  "tax",
  "total",
  "payments",
  "corrections",
  "receipt",
]);

export type SettingsGroup = typeof SettingsGroup.Type;

/** A field whose value is text as typed, or the value of the chosen option. */
export const DraftField = Schema.Literals([
  "timeZone",
  "businessDayCutoff",
  "roundingStep",
  "roundingDirection",
  "graceMinutes",
  "minimumCharge",
  "minimumChargeAppliesTo",
  "packageOvertime",
  "packageOnMove",
  "packageWarningMinutes",
  "serviceCharge",
  "serviceChargeAppliesTo",
  "tax",
  "pricesIncludeTax",
  "taxIncludesServiceCharge",
  "totalRounding",
  "correctionsCountToward",
  "receiptName",
  "receiptAddress",
  "receiptTaxId",
  "receiptFooter",
  "newPaymentMethod",
]);

export type DraftField = typeof DraftField.Type;

/** A field that can show an error: any draft field, or the list of Payment methods. */
type ErrorField = DraftField | "paymentMethods";

const ErrorField = Schema.Union([DraftField, Schema.Literal("paymentMethods")]);

/** Every setting as the form holds it. */
export const SettingsForm = Schema.Struct({
  draft: Schema.Struct({
    /** Each field as typed, or the value of its chosen option. */
    text: Schema.Record(DraftField, Schema.String),
    paymentMethods: Schema.Array(Schema.String),
  }),
  errors: Schema.Array(
    Schema.Struct({ field: ErrorField, message: Schema.String })
  ),
  openGroups: Schema.Array(SettingsGroup),
});

export type SettingsForm = typeof SettingsForm.Type;

type Draft = SettingsForm["draft"];

const groupOf: Readonly<Record<ErrorField, SettingsGroup>> = {
  timeZone: "time",
  businessDayCutoff: "time",
  roundingStep: "billable-time",
  roundingDirection: "billable-time",
  graceMinutes: "billable-time",
  minimumCharge: "minimum-charge",
  minimumChargeAppliesTo: "minimum-charge",
  packageOvertime: "packages",
  packageOnMove: "packages",
  packageWarningMinutes: "packages",
  serviceCharge: "service-charge",
  serviceChargeAppliesTo: "service-charge",
  tax: "tax",
  pricesIncludeTax: "tax",
  taxIncludesServiceCharge: "tax",
  totalRounding: "total",
  paymentMethods: "payments",
  newPaymentMethod: "payments",
  correctionsCountToward: "corrections",
  receiptName: "receipt",
  receiptAddress: "receipt",
  receiptTaxId: "receipt",
  receiptFooter: "receipt",
};

const pad = (value: number) => String(value).padStart(2, "0");

/** Minutes after midnight as `HH:MM`, the value of a time input. */
const timeOfDay = (minutes: number) =>
  `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

/**
 * Basis points as the percentage a person types: 1100 is "11", 1050 "10.5".
 * A rate has at most two decimal places, because it is stored in whole basis
 * points.
 */
const percentText = (rate: number) => {
  const fraction = pad(rate % 100).replace(/0+$/u, "");

  return fraction === ""
    ? String(Math.floor(rate / 100))
    : `${Math.floor(rate / 100)}.${fraction}`;
};

const encodeSettings = Schema.encodeSync(VenueSettings);

/** The form for these settings, with no errors and the given groups open. */
export const formOf = (
  settings: Settings,
  openGroups: readonly SettingsGroup[] = []
): SettingsForm => {
  const encoded = encodeSettings(settings);

  return {
    draft: {
      text: {
        timeZone: encoded.timeZone,
        businessDayCutoff: timeOfDay(encoded.businessDayCutoff),
        roundingStep: String(encoded.roundingStep),
        roundingDirection: encoded.roundingDirection,
        graceMinutes: String(encoded.graceMinutes),
        minimumCharge: String(encoded.minimumCharge),
        minimumChargeAppliesTo: encoded.minimumChargeAppliesTo,
        packageOvertime: encoded.packageOvertime,
        packageOnMove: encoded.packageOnMove,
        packageWarningMinutes: String(encoded.packageWarningMinutes),
        serviceCharge: percentText(encoded.serviceCharge),
        serviceChargeAppliesTo: encoded.serviceChargeAppliesTo,
        tax: percentText(encoded.tax),
        pricesIncludeTax: String(encoded.pricesIncludeTax),
        taxIncludesServiceCharge: String(encoded.taxIncludesServiceCharge),
        totalRounding: String(encoded.totalRounding),
        correctionsCountToward: encoded.correctionsCountToward,
        receiptName: encoded.receiptName ?? "",
        receiptAddress: encoded.receiptAddress ?? "",
        receiptTaxId: encoded.receiptTaxId ?? "",
        receiptFooter: encoded.receiptFooter ?? "",
        newPaymentMethod: "",
      },
      paymentMethods: encoded.paymentMethods,
    },
    errors: [],
    openGroups,
  };
};

const withoutErrorFor = (form: SettingsForm, field: ErrorField) =>
  form.errors.filter((error) => error.field !== field);

/** The form after a person changed one field. That field's error goes away. */
export const changeField = (
  form: SettingsForm,
  field: DraftField,
  value: string
): SettingsForm => ({
  ...form,
  draft: { ...form.draft, text: { ...form.draft.text, [field]: value } },
  errors: withoutErrorFor(form, field),
});

/** The form after a person opened or closed a group. */
export const toggleGroup = (
  form: SettingsForm,
  group: SettingsGroup,
  open: boolean
): SettingsForm => ({
  ...form,
  openGroups: open
    ? Arr.dedupe([...form.openGroups, group])
    : form.openGroups.filter((openGroup) => openGroup !== group),
});

const decodeMethodName = Schema.decodeUnknownOption(PaymentMethodName);

/** Why a new Payment method can't join the list, if it can't. */
const newMethodProblem = (draft: Draft, name: string) => {
  if (name === "") {
    return Option.some("Type the name of the Payment method first.");
  }

  if (Option.isNone(decodeMethodName(name))) {
    return Option.some("Use a name of up to 30 characters.");
  }

  if (
    draft.paymentMethods.some(
      (method) => method.toLowerCase() === name.toLowerCase()
    )
  ) {
    return Option.some(`${name} is already on the list.`);
  }

  if (draft.paymentMethods.length >= maxPaymentMethods) {
    return Option.some(
      `A Venue can have up to ${maxPaymentMethods} Payment methods. Remove one first.`
    );
  }

  return Option.none();
};

/** The form after a person added the Payment method they typed, if it can be added. */
export const addPaymentMethod = (form: SettingsForm): SettingsForm => {
  const name = form.draft.text.newPaymentMethod.trim();

  return Option.match(newMethodProblem(form.draft, name), {
    onSome: (message) => ({
      ...form,
      errors: [
        ...withoutErrorFor(form, "newPaymentMethod"),
        { field: "newPaymentMethod", message },
      ],
    }),
    onNone: () => ({
      ...form,
      draft: {
        ...form.draft,
        paymentMethods: [...form.draft.paymentMethods, name],
        text: { ...form.draft.text, newPaymentMethod: "" },
      },
      errors: withoutErrorFor(
        { ...form, errors: withoutErrorFor(form, "newPaymentMethod") },
        "paymentMethods"
      ),
    }),
  });
};

/** The form after a person removed one Payment method. */
export const removePaymentMethod = (
  form: SettingsForm,
  index: number
): SettingsForm => ({
  ...form,
  draft: {
    ...form.draft,
    paymentMethods: form.draft.paymentMethods.filter(
      (_, position) => position !== index
    ),
  },
});

/** A setting as JSON, as the API takes it. */
type Answer = string | number | boolean | null | readonly string[];

type Parsed<A extends Answer = Answer> = Result.Result<A, string>;

const wholeNumber = (text: string) =>
  /^\d{1,9}$/u.test(text.trim())
    ? Option.some(Number(text.trim()))
    : Option.none();

const minutesBetween =
  (minimum: number, maximum: number, message: string) =>
  (text: string): Parsed<number> =>
    Option.match(
      Option.filter(
        wholeNumber(text),
        (value) => value >= minimum && value <= maximum
      ),
      {
        onNone: () => Result.fail(message),
        onSome: (value) => Result.succeed(value),
      }
    );

/**
 * A percentage as typed, such as "11" or "10.5", in whole basis points. At
 * most two decimal places, from 0 to 100.
 */
const basisPoints = (text: string): Parsed => {
  const match = /^(?<whole>\d{1,3})(?:[.,](?<fraction>\d{1,2}))?$/u.exec(
    text.trim()
  );

  const rate = match?.groups
    ? Number(match.groups.whole) * 100 +
      Number((match.groups.fraction ?? "").padEnd(2, "0"))
    : Number.NaN;

  return rate >= 0 && rate <= 10_000
    ? Result.succeed(rate)
    : Result.fail(
        "Enter a percentage from 0 to 100, like 11 or 10.5, with at most two decimal places. Enter 0 for none."
      );
};

/** Whole rupiah as typed: digits, with dots or commas between thousands. */
const rupiah = (text: string): Parsed => {
  const trimmed = text.trim();

  return /^(?:\d{1,12}|\d{1,3}(?:[.,]\d{3}){1,3})$/u.test(trimmed)
    ? Result.succeed(Number(trimmed.replaceAll(/[.,]/gu, "")))
    : Result.fail(
        "Enter an amount in whole rupiah, like 25000 or 25.000. Enter 0 for none."
      );
};

const decodeCutoff = Schema.decodeUnknownOption(BusinessDayCutoff);

/** `HH:MM` as a Business day cutoff. */
const cutoff = (text: string): Parsed => {
  const match = /^(?<hours>\d{2}):(?<minutes>\d{2})$/u.exec(text);

  const minutes = match?.groups
    ? Number(match.groups.hours) * 60 + Number(match.groups.minutes)
    : Number.NaN;

  return Option.match(decodeCutoff(minutes), {
    onNone: () => Result.fail("Enter a time, like 06:00."),
    onSome: (value) => Result.succeed(value),
  });
};

/** Text a Receipt shows, or null when left empty. */
const receiptText =
  (maxLength: number) =>
  (text: string): Parsed => {
    const trimmed = text.trim();

    if (trimmed === "") {
      return Result.succeed(null);
    }

    return trimmed.length <= maxLength
      ? Result.succeed(trimmed)
      : Result.fail(
          `Use up to ${maxLength} characters. This has ${trimmed.length}.`
        );
  };

/** The chosen option as is. Options can't be invalid. */
const chosen = (text: string): Parsed => Result.succeed(text);

const yesNo = (text: string): Parsed => Result.succeed(text === "true");

/** Each setting from the form, as JSON, or a message to show next to its field. */
const parsers = {
  timeZone: (text) =>
    Option.isSome(DateTime.zoneMakeNamed(text))
      ? Result.succeed(text)
      : Result.fail("Choose a time zone from the list."),
  businessDayCutoff: cutoff,
  roundingStep: minutesBetween(
    1,
    60,
    "Enter a whole number of minutes from 1 to 60."
  ),
  roundingDirection: chosen,
  graceMinutes: minutesBetween(
    0,
    59,
    "Enter a whole number of minutes from 0 to 59. Enter 0 for none."
  ),
  minimumCharge: rupiah,
  minimumChargeAppliesTo: chosen,
  packageOvertime: chosen,
  packageOnMove: chosen,
  packageWarningMinutes: minutesBetween(
    0,
    60,
    "Enter a whole number of minutes from 0 to 60. Enter 0 for no warning."
  ),
  serviceCharge: basisPoints,
  serviceChargeAppliesTo: chosen,
  tax: basisPoints,
  pricesIncludeTax: yesNo,
  taxIncludesServiceCharge: yesNo,
  totalRounding: (text) =>
    Result.succeed(text === "none" ? "none" : Number(text)),
  correctionsCountToward: chosen,
  receiptName: receiptText(receiptLimits.receiptName),
  receiptAddress: receiptText(receiptLimits.receiptAddress),
  receiptTaxId: receiptText(receiptLimits.receiptTaxId),
  receiptFooter: receiptText(receiptLimits.receiptFooter),
} satisfies {
  readonly [Field in Exclude<DraftField, "newPaymentMethod">]: (
    text: string
  ) => Parsed;
};

const decodeSettings = Schema.decodeUnknownOption(VenueSettings);

/** Every invalid field with its message, or the settings. */
const check = (
  draft: Draft
): Result.Result<
  Settings,
  readonly { readonly field: ErrorField; readonly message: string }[]
> => {
  const encoded: Record<string, Answer> = {};
  const errors: { field: ErrorField; message: string }[] = [];

  for (const field of Struct.keys(parsers)) {
    Result.match(parsers[field](draft.text[field]), {
      onSuccess: (value) => {
        encoded[field] = value;
      },
      onFailure: (message) => {
        errors.push({ field, message });
      },
    });
  }

  if (draft.paymentMethods.length === 0) {
    errors.push({
      field: "paymentMethods",
      message:
        "Keep at least one Payment method, so checkout can take Payments.",
    });
  }

  encoded.paymentMethods = draft.paymentMethods;

  const step = parsers.roundingStep(draft.text.roundingStep);
  const grace = parsers.graceMinutes(draft.text.graceMinutes);

  if (
    Result.isSuccess(step) &&
    Result.isSuccess(grace) &&
    grace.success >= step.success
  ) {
    errors.push({
      field: "graceMinutes",
      message: `Grace minutes must be fewer than the Rounding step, ${step.success} minutes.`,
    });
  }

  if (errors.length > 0) {
    return Result.fail(errors);
  }

  return Option.match(decodeSettings(encoded), {
    onNone: () =>
      Result.fail([
        {
          field: "timeZone",
          message:
            "Something in these answers didn't check out. Reload the page and try again.",
        },
      ]),
    onSome: Result.succeed,
  });
};

/**
 * Checks every answer. Valid: the settings. Invalid: the form with a message
 * on each invalid field, and the groups that hold them open.
 */
export const submitForm = (
  form: SettingsForm
): Result.Result<Settings, SettingsForm> =>
  Result.mapError(check(form.draft), (errors) => ({
    ...form,
    errors,
    openGroups: Arr.dedupe([
      ...form.openGroups,
      ...errors.map((error) => groupOf[error.field]),
    ]),
  }));

/**
 * The form with the server's messages on the fields they name, and those
 * groups open. A message for a value the form doesn't show goes on the
 * time zone, the first field.
 */
export const withServerIssues = (
  form: SettingsForm,
  issues: readonly {
    readonly path: readonly string[];
    readonly message: string;
  }[]
): SettingsForm => {
  const isField = Schema.is(ErrorField);

  const errors = issues.map((issue) => {
    const named = issue.path.find(isField);

    const field: ErrorField = named ?? "timeZone";

    return { field, message: issue.message };
  });

  return {
    ...form,
    errors,
    openGroups: Arr.dedupe([
      ...form.openGroups,
      ...errors.map((error) => groupOf[error.field]),
    ]),
  };
};

/** Whether any answer in the form needs a fix. */
export const hasErrors = (form: SettingsForm) => form.errors.length > 0;

// The view

/** The messages the form sends. The page that holds the form defines them. */
export interface SettingsFormMessages<Msg> {
  readonly changed: (field: DraftField, value: string) => Msg;
  readonly toggled: (group: SettingsGroup, open: boolean) => Msg;
  readonly addedPaymentMethod: () => Msg;
  readonly removedPaymentMethod: (index: number) => Msg;
}

interface Choice {
  readonly value: string;
  readonly label: string;
}

const rupiahText = (text: string) =>
  Result.match(rupiah(text), {
    onFailure: () => `Rp${text}`,
    onSuccess: (value) => `Rp${Number(value).toLocaleString("en-US")}`,
  });

const labelOf = (choices: readonly Choice[], value: string) =>
  choices.find((choice) => choice.value === value)?.label ?? value;

const directions: readonly Choice[] = [
  { value: "up", label: "Up" },
  { value: "nearest", label: "To the nearest step" },
  { value: "down", label: "Down" },
];

const minimumChargeScopes: readonly Choice[] = [
  { value: "open-sessions", label: "Open sessions only" },
  { value: "all-sessions", label: "Every Session, Package sessions too" },
];

const overtimeChoices: readonly Choice[] = [
  { value: "rate-rules", label: "By the Rate rules" },
  { value: "package-rate", label: "At the Package’s own hourly rate" },
];

const onMoveChoices: readonly Choice[] = [
  { value: "keeps-counting", label: "The Package keeps counting" },
  { value: "same-type-only", label: "Allow moves to the same Table type only" },
  { value: "ends-at-move", label: "The Package ends at the move" },
];

const serviceScopes: readonly Choice[] = [
  { value: "table-and-orders", label: "Table time and food and drinks" },
  { value: "table", label: "Table time only" },
  { value: "orders", label: "Food and drinks only" },
];

const taxIncludedChoices: readonly Choice[] = [
  { value: "false", label: "Prices exclude tax: tax is added on top" },
  { value: "true", label: "Prices include tax: tax is already inside" },
];

const taxOnServiceChoices: readonly Choice[] = [
  { value: "true", label: "Yes, tax counts the service charge" },
  { value: "false", label: "No, tax leaves the service charge out" },
];

const totalChoices: readonly Choice[] = [
  { value: "none", label: "Not rounded" },
  { value: "100", label: "To the nearest Rp100" },
  { value: "500", label: "To the nearest Rp500" },
  { value: "1000", label: "To the nearest Rp1,000" },
];

const correctionChoices: readonly Choice[] = [
  { value: "correction-day", label: "The Business day of the Correction" },
  { value: "bill-day", label: "The Business day of the original Bill" },
];

const isZero = (text: string) => /^0+(?:[.,]0*)?$/u.test(text.trim());

/** One line under each group's title, so a closed group still shows its answers. */
const summaries: Readonly<Record<SettingsGroup, (draft: Draft) => string>> = {
  time: (draft) =>
    `${draft.text.timeZone.replaceAll("_", " ")}. Business day starts at ${draft.text.businessDayCutoff}.`,
  "billable-time": (draft) =>
    `Every ${draft.text.roundingStep} minutes, rounded ${labelOf(directions, draft.text.roundingDirection).toLowerCase()}. ${isZero(draft.text.graceMinutes) ? "No grace minutes." : `${draft.text.graceMinutes} grace minutes.`}`,
  "minimum-charge": (draft) =>
    isZero(draft.text.minimumCharge)
      ? "None."
      : `${rupiahText(draft.text.minimumCharge)}, for ${labelOf(minimumChargeScopes, draft.text.minimumChargeAppliesTo).toLowerCase()}.`,
  packages: (draft) =>
    `After it: ${labelOf(overtimeChoices, draft.text.packageOvertime).toLowerCase()}. ${isZero(draft.text.packageWarningMinutes) ? "No warning." : `Warns ${draft.text.packageWarningMinutes} minutes before time is up.`}`,
  "service-charge": (draft) =>
    isZero(draft.text.serviceCharge)
      ? "None."
      : `${draft.text.serviceCharge}% on ${labelOf(serviceScopes, draft.text.serviceChargeAppliesTo).toLowerCase()}.`,
  tax: (draft) =>
    isZero(draft.text.tax)
      ? "None."
      : `${draft.text.tax}%. ${draft.text.pricesIncludeTax === "true" ? "Prices include tax." : "Prices exclude tax."}`,
  total: (draft) => `${labelOf(totalChoices, draft.text.totalRounding)}.`,
  payments: (draft) =>
    draft.paymentMethods.length === 0
      ? "None yet."
      : `${draft.paymentMethods.join(", ")}.`,
  corrections: (draft) =>
    `Count toward ${labelOf(correctionChoices, draft.text.correctionsCountToward).toLowerCase()}.`,
  receipt: (draft) => {
    const shown = [
      draft.text.receiptName.trim() === "" ? "your Venue’s name" : "a name",
      draft.text.receiptAddress.trim() === "" ? undefined : "an address",
      draft.text.receiptTaxId.trim() === "" ? undefined : "a tax ID",
      draft.text.receiptFooter.trim() === "" ? undefined : "a footer note",
    ].filter((part) => part !== undefined);

    return `Shows ${shown.join(", ")}.`;
  },
};

const titles: Readonly<Record<SettingsGroup, string>> = {
  time: "Time",
  "billable-time": "Billable time",
  "minimum-charge": "Minimum charge",
  packages: "Packages",
  "service-charge": "Service charge",
  tax: "Tax",
  total: "Total",
  payments: "Payment methods",
  corrections: "Corrections",
  receipt: "Receipt",
};

/** Every time zone the browser knows, with the chosen one sure to be there. */
const timeZones = (chosenZone: string) => {
  const known = Intl.supportedValuesOf("timeZone");

  return known.includes(chosenZone) ? known : [chosenZone, ...known];
};

/**
 * The settings groups, each a `details` with its title and a summary of its
 * answers. `idPrefix` keeps field ids unique on the page.
 */
export const settingsFormView = <Msg>(
  h: Html.H<Msg>,
  form: SettingsForm,
  on: SettingsFormMessages<Msg>,
  idPrefix: string
) => {
  const { draft } = form;
  const idOf = (field: string) => `${idPrefix}-${field}`;

  const errorOf = (field: ErrorField) =>
    form.errors.find((error) => error.field === field)?.message;

  /** The hint and error ids that describe a field, for `aria-describedby`. */
  const describedBy = (field: ErrorField, hasHint: boolean) => {
    const ids = [
      hasHint ? `${idOf(field)}-hint` : undefined,
      errorOf(field) === undefined ? undefined : `${idOf(field)}-error`,
    ].filter((id) => id !== undefined);

    return ids.length === 0 ? undefined : ids.join(" ");
  };

  const hintFor = (field: ErrorField, hint: string | undefined) =>
    hint === undefined
      ? null
      : h.p
          .class("field-hint")
          .attr("id", `${idOf(field)}-hint`)
          .children(hint);

  const errorFor = (field: ErrorField) => {
    const message = errorOf(field);

    return message === undefined
      ? null
      : h.p
          .class("field-error")
          .attr("id", `${idOf(field)}-error`)
          .children(message);
  };

  /** A text field, with an optional unit before or after it, such as "Rp" or "%". */
  const textField = (
    field: DraftField,
    options: {
      readonly label: string;
      readonly hint?: string;
      readonly before?: string;
      readonly after?: string;
      readonly inputMode?: "numeric" | "decimal" | "text";
      readonly placeholder?: string;
      readonly multiline?: boolean;
      readonly wide?: boolean;
    }
  ) => {
    const attrs = {
      id: idOf(field),
      "aria-invalid": errorOf(field) === undefined ? undefined : "true",
      "aria-describedby": describedBy(field, options.hint !== undefined),
      placeholder: options.placeholder,
    } as const;

    const input =
      options.multiline === true
        ? h.textarea
            .class("input input-multiline")
            .attrs({ ...attrs, rows: "2" })
            .value(draft.text[field])
            .on("input", ({ value }) => on.changed(field, value))
        : h.input
            .class(options.wide === true ? "input" : "input input-short")
            .attrs({
              ...attrs,
              type: "text",
              inputmode: options.inputMode ?? "text",
              autocomplete: "off",
            })
            .value(draft.text[field])
            .on("input", ({ value }) => on.changed(field, value));

    return h.div
      .class("field")
      .children(
        h.label
          .class("field-label")
          .attr("for", idOf(field))
          .children(options.label),
        hintFor(field, options.hint),
        options.before === undefined && options.after === undefined
          ? input
          : h.div
              .class("input-with-unit")
              .children(
                options.before === undefined
                  ? null
                  : h.span
                      .class("unit")
                      .attr("aria-hidden", "true")
                      .children(options.before),
                input,
                options.after === undefined
                  ? null
                  : h.span
                      .class("unit")
                      .attr("aria-hidden", "true")
                      .children(options.after)
              ),
        errorFor(field)
      );
  };

  /** A question with one answer from a short list, as radio buttons. */
  const choiceField = (
    field: DraftField,
    options: {
      readonly label: string;
      readonly hint?: string;
      readonly choices: readonly Choice[];
    }
  ) =>
    h.fieldset
      .class("field choices")
      .attrs({
        "aria-describedby": describedBy(field, options.hint !== undefined),
      })
      .children(
        h.legend.class("field-label").children(options.label),
        hintFor(field, options.hint),
        h.div.class("choice-list").children(
          ...options.choices.map((choice) =>
            h.label.class("choice").children(
              h.input
                .attrs({
                  type: "radio",
                  name: idOf(field),
                  value: choice.value,
                })
                .checked(draft.text[field] === choice.value)
                .on("change", () => on.changed(field, choice.value)),
              h.span.children(choice.label)
            )
          )
        ),
        errorFor(field)
      );

  const group = (
    name: SettingsGroup,
    ...fields: readonly View.Content<Msg>[]
  ) => {
    const open = form.openGroups.includes(name);
    const invalid = form.errors.some((error) => groupOf[error.field] === name);

    return h.details
      .class(
        invalid ? "settings-group settings-group-invalid" : "settings-group"
      )
      .open(open)
      .on("toggle", ({ open: isOpen }) => on.toggled(name, isOpen))
      .children(
        h.summary
          .class("settings-group-summary")
          .children(
            h.span.class("settings-group-title").children(titles[name]),
            h.span
              .class("settings-group-answers")
              .children(
                invalid ? "Needs a fix. " : null,
                summaries[name](draft)
              )
          ),
        h.div.class("settings-group-body").children(...fields)
      );
  };

  const paymentMethods = h.fieldset
    .class("field choices")
    .attrs({ "aria-describedby": describedBy("paymentMethods", true) })
    .children(
      h.legend
        .class("field-label")
        .children("Payment methods your Venue accepts"),
      hintFor(
        "paymentMethods",
        "Checkout shows these, in this order. Qulo only records how a customer paid. It never moves money."
      ),
      h.ul.class("method-list").children(
        ...draft.paymentMethods.map((method, index) =>
          h.li.class("method").children(
            h.span.children(method),
            h.button
              .class("button button-quiet")
              .attrs({
                type: "button",
                "aria-label": `Remove ${method}`,
              })
              .on("click", on.removedPaymentMethod(index))
              .children("Remove")
          )
        )
      ),
      errorFor("paymentMethods"),
      h.div.class("field").children(
        h.label
          .class("field-label")
          .attr("for", idOf("newPaymentMethod"))
          .children("Add a Payment method"),
        h.div.class("input-with-button").children(
          h.input
            .class("input")
            .attrs({
              id: idOf("newPaymentMethod"),
              type: "text",
              autocomplete: "off",
              maxlength: "30",
              placeholder: "Debit card",
              "aria-invalid":
                errorOf("newPaymentMethod") === undefined ? undefined : "true",
              "aria-describedby": describedBy("newPaymentMethod", false),
            })
            .value(draft.text.newPaymentMethod)
            .on("input", ({ value }) => on.changed("newPaymentMethod", value))
            // Enter adds the method instead of submitting the whole form.
            .on(
              "keydown",
              ({ key }) =>
                key === "Enter" ? on.addedPaymentMethod() : undefined,
              { preventDefault: true }
            ),
          h.button
            .class("button button-quiet")
            .attr("type", "button")
            .on("click", on.addedPaymentMethod())
            .children("Add")
        ),
        errorFor("newPaymentMethod")
      )
    );

  return [
    group(
      "time",
      h.div.class("field").children(
        h.label
          .class("field-label")
          .attr("for", idOf("timeZone"))
          .children("Time zone"),
        hintFor(
          "timeZone",
          "Qulo shows every time in this zone, and uses it to tell day rates from night rates."
        ),
        h.select
          .class("input")
          .attrs({
            id: idOf("timeZone"),
            "aria-invalid":
              errorOf("timeZone") === undefined ? undefined : "true",
            "aria-describedby": describedBy("timeZone", true),
          })
          .value(draft.text.timeZone)
          .on("change", ({ value }) => on.changed("timeZone", value))
          .children(
            ...timeZones(draft.text.timeZone).map((zone) =>
              h.option.attr("value", zone).children(zone.replaceAll("_", " "))
            )
          ),
        errorFor("timeZone")
      ),
      h.div.class("field").children(
        h.label
          .class("field-label")
          .attr("for", idOf("businessDayCutoff"))
          .children("Business day starts at"),
        hintFor(
          "businessDayCutoff",
          "Sales before this time count toward the day before. With 06:00, a Bill paid at 02:00 on Saturday counts toward Friday."
        ),
        h.input
          .class("input input-time")
          .attrs({
            id: idOf("businessDayCutoff"),
            type: "time",
            step: "60",
            "aria-invalid":
              errorOf("businessDayCutoff") === undefined ? undefined : "true",
            "aria-describedby": describedBy("businessDayCutoff", true),
          })
          .value(draft.text.businessDayCutoff)
          .on("input", ({ value }) => on.changed("businessDayCutoff", value)),
        errorFor("businessDayCutoff")
      )
    ),
    group(
      "billable-time",
      textField("roundingStep", {
        label: "Rounding step",
        hint: "Billable time rounds to this many minutes, from 1 to 60. With 15, 77 minutes of play bill as 90.",
        after: "minutes",
        inputMode: "numeric",
      }),
      choiceField("roundingDirection", {
        label: "Round billable time",
        choices: directions,
      }),
      textField("graceMinutes", {
        label: "Grace minutes",
        hint: "Minutes past a whole step that aren’t billed. With a 15-minute step and 3 grace minutes, 47 minutes bill as 45. Fewer than the Rounding step.",
        after: "minutes",
        inputMode: "numeric",
      })
    ),
    group(
      "minimum-charge",
      textField("minimumCharge", {
        label: "Minimum charge",
        hint: "The least a Session’s table time can cost, in whole rupiah. Enter 0 for none.",
        before: "Rp",
        inputMode: "numeric",
      }),
      choiceField("minimumChargeAppliesTo", {
        label: "The Minimum charge applies to",
        choices: minimumChargeScopes,
      })
    ),
    group(
      "packages",
      choiceField("packageOvertime", {
        label: "Time played after a Package is priced",
        choices: overtimeChoices,
      }),
      choiceField("packageOnMove", {
        label: "When a Package session moves to a Table of another Table type",
        choices: onMoveChoices,
      }),
      textField("packageWarningMinutes", {
        label: "Warn before a Package’s time is up",
        hint: "The Board shows a warning this many minutes before. Enter 0 for no warning.",
        after: "minutes",
        inputMode: "numeric",
      })
    ),
    group(
      "service-charge",
      textField("serviceCharge", {
        label: "Service charge",
        hint: "A percentage, with up to two decimal places, like 5 or 7.5. Enter 0 for none.",
        after: "%",
        inputMode: "decimal",
      }),
      choiceField("serviceChargeAppliesTo", {
        label: "The service charge applies to",
        choices: serviceScopes,
      })
    ),
    group(
      "tax",
      textField("tax", {
        label: "Tax",
        hint: "A percentage, with up to two decimal places, like 11. Enter 0 for none.",
        after: "%",
        inputMode: "decimal",
      }),
      choiceField("pricesIncludeTax", {
        label: "Your prices",
        choices: taxIncludedChoices,
      }),
      choiceField("taxIncludesServiceCharge", {
        label: "Does tax count the service charge?",
        hint: "With yes, tax is worked out on the total after the service charge.",
        choices: taxOnServiceChoices,
      })
    ),
    group(
      "total",
      choiceField("totalRounding", {
        label: "Round the total of a Bill",
        hint: "The rounding shows as its own Line on the Bill.",
        choices: totalChoices,
      })
    ),
    group("payments", paymentMethods),
    group(
      "corrections",
      choiceField("correctionsCountToward", {
        label: "In reports, a Correction counts toward",
        hint: "A Correction changes a Bill that is already paid, such as a refund.",
        choices: correctionChoices,
      })
    ),
    group(
      "receipt",
      textField("receiptName", {
        label: "Name on the Receipt",
        hint: "Leave it empty to show your Venue’s name.",
        wide: true,
      }),
      textField("receiptAddress", {
        label: "Address",
        hint: "Optional.",
        multiline: true,
      }),
      textField("receiptTaxId", {
        label: "Tax ID",
        hint: "Optional, such as your NPWP.",
        wide: true,
      }),
      textField("receiptFooter", {
        label: "Footer note",
        hint: "Optional, such as “Thank you, see you again!”",
        multiline: true,
      })
    ),
  ];
};
