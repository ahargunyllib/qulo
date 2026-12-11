import type {
  Package,
  PackageOvertime,
  TableType,
  PackageInput,
} from "@qulo/domain";
import {
  PackageId,
  packageLimits,
  PackageNameInput,
  pricePerHour,
  TableTypeId,
  VenueId,
} from "@qulo/domain";
import { Match, Option, Result, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  AddPackage,
  ArchivePackage,
  EditPackage,
  ListPackages,
} from "../api/packages.ts";

/** A Package as the person types it, each field as text. */
const Draft = Schema.Struct({
  /** Empty for a new Package. */
  packageId: Schema.String,
  tableTypeId: Schema.String,
  name: Schema.String,
  hours: Schema.String,
  minutes: Schema.String,
  price: Schema.String,
  hourlyRate: Schema.String,
});

type Draft = typeof Draft.Type;

type DraftField = Exclude<keyof Draft, "packageId" | "tableTypeId">;

/** The fields a check can find wrong. Hours and minutes are one play time. */
const ErrorField = Schema.Literals(["name", "time", "price", "hourlyRate"]);

type ErrorField = typeof ErrorField.Type;

/** A refusal in plain words, next to what it is about. */
const Problem = Schema.Struct({ about: Schema.String, text: Schema.String });

type Problem = typeof Problem.Type;

/** Whole rupiah as Rp50,000. */
const rupiahText = (amount: number) => `Rp${amount.toLocaleString("en-US")}`;

/** Minutes as "2 hours", "1 hour 30 minutes" or "45 minutes". */
const durationText = (total: number) => {
  const hours = Math.floor(total / 60);
  const minutes = total % 60;

  const parts = [
    hours === 0 ? "" : `${hours} ${hours === 1 ? "hour" : "hours"}`,
    minutes === 0 ? "" : `${minutes} ${minutes === 1 ? "minute" : "minutes"}`,
  ];

  return parts.filter((part) => part !== "").join(" ");
};

/** Whole rupiah as typed: digits, with dots or commas between thousands. */
const rupiahOf = (text: string) => {
  const trimmed = text.trim();

  return /^(?:\d{1,12}|\d{1,3}(?:[.,]\d{3}){1,3})$/u.test(trimmed)
    ? Option.some(Number(trimmed.replaceAll(/[.,]/gu, "")))
    : Option.none();
};

/** A whole number of hours or minutes as typed. Empty is 0. */
const countOf = (text: string) => {
  const trimmed = text.trim();

  if (trimmed === "") {
    return Option.some(0);
  }

  return /^\d{1,4}$/u.test(trimmed)
    ? Option.some(Number(trimmed))
    : Option.none();
};

/** The play time a draft says, in minutes, if it is a whole number. */
const minutesOf = (draft: Draft) =>
  Option.flatMap(countOf(draft.hours), (hours) =>
    Option.map(countOf(draft.minutes), (minutes) => hours * 60 + minutes)
  );

/**
 * The Package's price per hour, when the draft's play time and price are
 * valid: what a blank hourly rate becomes.
 */
const suggestedRate = (draft: Draft) =>
  Option.flatMap(minutesOf(draft), (minutes) =>
    minutes < 1 || minutes > packageLimits.minutes
      ? Option.none()
      : Option.map(rupiahOf(draft.price), (price) =>
          pricePerHour({ minutes, price })
        )
  );

const decodeName = Schema.decodeUnknownOption(PackageNameInput);

/** An amount a Package can cost: Rp0 to Rp100,000,000. */
const withinLimit = (amount: number) => amount <= packageLimits.rupiah;

/**
 * The draft as the API takes it, or the fields that are wrong. A blank
 * hourly rate is the Package's price per hour.
 */
const inputOf = (draft: Draft) => {
  const fields = {
    name: decodeName(draft.name),
    minutes: Option.filter(
      minutesOf(draft),
      (minutes) => minutes >= 1 && minutes <= packageLimits.minutes
    ),
    price: Option.filter(rupiahOf(draft.price), withinLimit),
    hourlyRate: Option.filter(
      draft.hourlyRate.trim() === ""
        ? suggestedRate(draft)
        : rupiahOf(draft.hourlyRate),
      withinLimit
    ),
  };

  const invalid = [
    Option.isNone(fields.name) ? "name" : null,
    Option.isNone(fields.minutes) ? "time" : null,
    Option.isNone(fields.price) ? "price" : null,
    // A blank rate follows the play time and price, which say what's wrong.
    Option.isNone(fields.hourlyRate) && draft.hourlyRate.trim() !== ""
      ? "hourlyRate"
      : null,
  ].filter((field): field is ErrorField => field !== null);

  return Option.match(Option.all(fields), {
    onNone: () => Result.fail(invalid),
    onSome: (valid): Result.Result<PackageInput, readonly ErrorField[]> =>
      Result.succeed({
        ...valid,
        tableTypeId: TableTypeId.make(draft.tableTypeId),
      }),
  });
};

const errorText: Readonly<Record<ErrorField, string>> = {
  name: "Give the Package a name of up to 40 characters, like 2 hours.",
  time: "Enter a play time from 1 minute to 24 hours, like 2 hours and 0 minutes.",
  price:
    "Enter a price in whole rupiah, like 50000 or 50.000, up to Rp100,000,000. Enter 0 for free.",
  hourlyRate:
    "Enter an hourly rate in whole rupiah, like 25000, up to Rp100,000,000, or leave it blank.",
};

const failedText =
  "That didn’t save. Check your internet connection and try again.";

const notAllowedText =
  "Your Role can’t change Packages anymore. Ask your Venue’s Owner.";

/** The plain words for a failed save or archive, by the error's tag. */
const problemText = (failure: { readonly _tag: string }) =>
  Match.value(failure._tag).pipe(
    Match.withReturnType<string>(),
    Match.when(
      "PackageNameTaken",
      () =>
        "Another Package of this Table type already has this name. Pick another name."
    ),
    Match.when(
      "PackageNotFound",
      () => "This Package was archived or no longer exists. Reload the page."
    ),
    Match.when(
      "TableTypeNotFound",
      () => "This Table type was archived or no longer exists. Reload the page."
    ),
    Match.when("NotAllowed", () => notAllowedText),
    Match.when(
      "InvalidRequest",
      () => "Check the name, play time and prices, then save again."
    ),
    Match.orElse(() => failedText)
  );

export const VenuePackagesMessage = UiSchema.TaggedEnum({
  PressedAdd: { tableTypeId: Schema.String },
  PressedEdit: { draft: Draft },
  PressedCancel: {},
  Changed: {
    field: Schema.Literals(["name", "hours", "minutes", "price", "hourlyRate"]),
    value: Schema.String,
  },
  ChangedTableType: { value: Schema.String },
  PressedSave: {},
  Saved: { text: Schema.String },
  NotSaved: { text: Schema.String },
  PressedArchive: { packageId: Schema.String },
  PressedKeep: {},
  ConfirmedArchive: { packageId: Schema.String, name: Schema.String },
  Archived: { text: Schema.String },
  NotArchived: { problem: Problem },
});

const Message = VenuePackagesMessage;

/** What a draft is about, to place its problem next to it. */
const aboutOf = (draft: Draft) =>
  draft.packageId === "" ? `new-package-${draft.tableTypeId}` : draft.packageId;

const emptyDraft = (tableTypeId: string): Draft => ({
  packageId: "",
  tableTypeId,
  name: "",
  hours: "",
  minutes: "",
  price: "",
  hourlyRate: "",
});

const draftOf = (found: Package): Draft => ({
  packageId: found.id,
  tableTypeId: found.terms.tableTypeId,
  name: found.name,
  hours: String(Math.floor(found.terms.minutes / 60)),
  minutes: String(found.terms.minutes % 60),
  price: String(found.terms.price),
  hourlyRate: String(found.terms.hourlyRate),
});

const FIELD_ID = "package-draft";

const idOf = (field: DraftField | "table-type") => `${FIELD_ID}-${field}`;

/**
 * The Venue's Packages, for a Member whose Role holds `manage-rates`,
 * grouped by Table type. Add, edit and archive. A Package session copies its
 * Package when it starts, so a change here never reaches a Session that
 * already started.
 */
export const VenuePackagesPageNoDeps = Html.component({
  name: "VenuePackagesPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    draft: Schema.NullOr(Draft),
    invalid: Schema.Array(ErrorField),
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    confirming: Schema.NullOr(Schema.String),
    archiving: Schema.Boolean,
    notice: Schema.NullOr(Schema.String),
  }),
  message: VenuePackagesMessage,
  queries: {
    packages: {
      query: ListPackages,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    draft: null,
    invalid: [],
    saving: false,
    problem: null,
    confirming: null,
    archiving: false,
    notice: null,
  }),
  update: {
    PressedAdd: ($, { tableTypeId }) =>
      $.evolve({
        draft: emptyDraft(tableTypeId),
        invalid: [],
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedEdit: ($, { draft }) =>
      $.evolve({
        draft,
        invalid: [],
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedCancel: ($) => $.evolve({ draft: null, invalid: [], problem: null }),
    Changed: ($, { field, value }) =>
      $.model.draft === null
        ? $.model
        : $.evolve({
            draft: { ...$.model.draft, [field]: value },
            invalid: $.model.invalid.filter(
              (wrong) =>
                wrong !==
                (field === "hours" || field === "minutes" ? "time" : field)
            ),
            problem: null,
          }),
    ChangedTableType: ($, { value }) =>
      $.model.draft === null
        ? $.model
        : $.evolve({
            draft: { ...$.model.draft, tableTypeId: value },
            problem: null,
          }),
    PressedSave: ($) => {
      const { draft } = $.model;

      if (draft === null || $.model.saving) {
        return $.model;
      }

      const venueId = VenueId.make($.props.venueId);

      const saved = Command.match({
        onSuccess: (done: Package) =>
          Message.Saved({
            text:
              draft.packageId === ""
                ? `Added the Package ${done.name}.`
                : `Saved the Package ${done.name}. Sessions that already started keep the old terms.`,
          }),
        onFailure: (failure: { readonly _tag: string }) =>
          Message.NotSaved({ text: problemText(failure) }),
      });

      return Result.match(inputOf(draft), {
        onFailure: (invalid) => $.evolve({ invalid }),
        onSuccess: (payload) =>
          $.evolve({ saving: true, invalid: [], problem: null }).run(
            draft.packageId === ""
              ? AddPackage.make({ params: { venueId }, payload }).pipe(saved)
              : EditPackage.make({
                  params: {
                    venueId,
                    packageId: PackageId.make(draft.packageId),
                  },
                  payload,
                }).pipe(saved)
          ),
      });
    },
    Saved: ($, { text }) =>
      $.evolve({ saving: false, draft: null, notice: text }),
    NotSaved: ($, { text }) =>
      $.evolve({
        saving: false,
        problem:
          $.model.draft === null
            ? null
            : { about: aboutOf($.model.draft), text },
      }),
    PressedArchive: ($, { packageId }) =>
      $.evolve({
        confirming: packageId,
        draft: null,
        problem: null,
        notice: null,
      }),
    PressedKeep: ($) => $.evolve({ confirming: null }),
    ConfirmedArchive: ($, { packageId, name }) =>
      $.model.archiving
        ? $.model
        : $.evolve({ archiving: true, problem: null }).run(
            ArchivePackage.make({
              params: {
                venueId: VenueId.make($.props.venueId),
                packageId: PackageId.make(packageId),
              },
            }).pipe(
              Command.match({
                onSuccess: () =>
                  Message.Archived({
                    text: `Archived the Package ${name}. New Sessions can’t use it, and Sessions that already started keep it.`,
                  }),
                onFailure: (failure) =>
                  Message.NotArchived({
                    problem: { about: packageId, text: problemText(failure) },
                  }),
              })
            )
          ),
    Archived: ($, { text }) =>
      $.evolve({ archiving: false, confirming: null, notice: text }),
    NotArchived: ($, { problem }) =>
      $.evolve({ archiving: false, confirming: null, problem }),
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
        h.h1.children("You can’t manage Packages"),
        h.p
          .class("muted")
          .children(
            "Your Role doesn’t include changing Rate rules, Special dates and Packages. If a Package needs to change, ask your Venue’s Owner."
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
        "Qulo couldn’t load your Packages. Check your internet connection and reload the page."
      );

    const problemFor = (about: string) =>
      model.problem !== null && model.problem.about === about
        ? h.p.class("alert").attr("role", "alert").children(model.problem.text)
        : null;

    const isInvalid = (field: ErrorField) => model.invalid.includes(field);

    const errorFor = (field: ErrorField) =>
      isInvalid(field)
        ? h.p
            .class("field-error")
            .attrs({ id: `${FIELD_ID}-${field}-error`, role: "alert" })
            .children(errorText[field])
        : null;

    /** The `aria-describedby` of a field: its hint, then its error. */
    const describedBy = (field: ErrorField, hint: boolean) => {
      const ids = [
        hint ? `${FIELD_ID}-${field}-hint` : "",
        isInvalid(field) ? `${FIELD_ID}-${field}-error` : "",
      ].filter((id) => id !== "");

      return ids.length === 0 ? undefined : ids.join(" ");
    };

    const input = (
      field: DraftField,
      error: ErrorField,
      draft: Draft,
      options: {
        readonly inputMode: "numeric" | "text";
        readonly placeholder: string;
        readonly short: boolean;
        readonly hint: boolean;
        readonly label?: string;
      }
    ) =>
      h.input
        .class(options.short ? "input input-short" : "input")
        .attrs({
          id: idOf(field),
          type: "text",
          inputmode: options.inputMode,
          autocomplete: "off",
          placeholder: options.placeholder,
          maxlength: field === "name" ? "40" : undefined,
          "aria-label": options.label,
          "aria-invalid": isInvalid(error) ? "true" : undefined,
          "aria-describedby": describedBy(error, options.hint),
        })
        .value(draft[field])
        .on("input", ({ value }) => Message.Changed({ field, value }));

    const unit = (text: string) =>
      h.span.class("unit").attr("aria-hidden", "true").children(text);

    const editor = (
      draft: Draft,
      tableTypes: readonly TableType[],
      overtime: PackageOvertime
    ) => {
      const isNew = draft.packageId === "";
      const title = isNew ? "New Package" : "Edit Package";

      const suggested = Option.match(suggestedRate(draft), {
        onNone: () => "the Package’s price per hour",
        onSome: (rate) => `the Package’s price per hour, ${rupiahText(rate)}`,
      });

      return h.form
        .class("card stack")
        .attrs({ novalidate: "", "aria-label": title })
        .on("submit", Message.PressedSave(), { preventDefault: true })
        .children(
          h.h3.children(title),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", idOf("name"))
              .children("Name"),
            input("name", "name", draft, {
              inputMode: "text",
              placeholder: "2 hours",
              short: false,
              hint: false,
            }),
            errorFor("name")
          ),
          isNew
            ? null
            : h.div.class("field").children(
                h.label
                  .class("field-label")
                  .attr("for", idOf("table-type"))
                  .children("Table type"),
                h.select
                  .class("input")
                  .attr("id", idOf("table-type"))
                  .value(draft.tableTypeId)
                  .on("change", ({ value }) =>
                    Message.ChangedTableType({ value })
                  )
                  .children(
                    ...tableTypes.map((type) =>
                      h.option.attr("value", type.id).children(type.name)
                    )
                  )
              ),
          h.fieldset
            .class("field package-time")
            .attrs({
              "aria-describedby": describedBy("time", true),
            })
            .children(
              h.legend.class("field-label").children("Play time"),
              h.p
                .class("field-hint")
                .attr("id", `${FIELD_ID}-time-hint`)
                .children("From 1 minute to 24 hours."),
              h.div.class("package-time-fields").children(
                h.div.class("input-with-unit").children(
                  input("hours", "time", draft, {
                    inputMode: "numeric",
                    placeholder: "2",
                    short: true,
                    hint: true,
                    label: "Hours",
                  }),
                  unit("hours")
                ),
                h.div.class("input-with-unit").children(
                  input("minutes", "time", draft, {
                    inputMode: "numeric",
                    placeholder: "0",
                    short: true,
                    hint: true,
                    label: "Minutes",
                  }),
                  unit("minutes")
                )
              ),
              errorFor("time")
            ),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", idOf("price"))
              .children("Price"),
            h.p
              .class("field-hint")
              .attr("id", `${FIELD_ID}-price-hint`)
              .children(
                "In whole rupiah. The customer pays it for the play time, used or not."
              ),
            h.div.class("input-with-unit").children(
              unit("Rp"),
              input("price", "price", draft, {
                inputMode: "numeric",
                placeholder: "50000",
                short: true,
                hint: true,
              })
            ),
            errorFor("price")
          ),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", idOf("hourlyRate"))
              .children("Hourly rate after the Package"),
            h.p
              .class("field-hint")
              .attr("id", `${FIELD_ID}-hourlyRate-hint`)
              .children(
                overtime === "package-rate"
                  ? `Your Venue settings price time played past the Package at this rate. Leave it blank to use ${suggested}.`
                  : `Your Venue settings price time played past a Package by the Rate rules, so this rate is used only if that setting changes. Leave it blank to use ${suggested}.`
              ),
            h.div.class("input-with-unit").children(
              unit("Rp"),
              input("hourlyRate", "hourlyRate", draft, {
                inputMode: "numeric",
                placeholder: Option.match(suggestedRate(draft), {
                  onNone: () => "25000",
                  onSome: String,
                }),
                short: true,
                hint: true,
              }),
              unit("an hour")
            ),
            errorFor("hourlyRate")
          ),
          isNew
            ? null
            : h.p
                .class("muted")
                .children(
                  "Sessions that already started keep the terms they started with. Changes apply to new Sessions."
                ),
          problemFor(aboutOf(draft)),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-primary")
              .attr("type", "submit")
              .children(model.saving ? "Saving…" : "Save"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedCancel())
              .children("Cancel")
          )
        );
    };

    const confirmArchive = (found: Package) =>
      h.div
        .class("stack-tight")
        .attr("role", "alert")
        .children(
          h.p.children(
            `Archive the Package ${found.name}? New Sessions can’t use it. Sessions that already started keep it, and past Bills still show it.`
          ),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-danger")
              .attr("type", "button")
              .on(
                "click",
                Message.ConfirmedArchive({
                  packageId: found.id,
                  name: found.name,
                })
              )
              .children(model.archiving ? "Archiving…" : "Archive"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedKeep())
              .children("Keep it")
          )
        );

    const packageRow = (
      found: Package,
      tableTypes: readonly TableType[],
      overtime: PackageOvertime
    ) => {
      const { draft } = model;

      if (draft !== null && draft.packageId === found.id) {
        return h.li.children(editor(draft, tableTypes, overtime));
      }

      const confirming = model.confirming === found.id;

      return h.li.class("stack-tight").children(
        h.div.class("table-row").children(
          h.div
            .class("stack-tight")
            .children(
              h.span.class("table-name").children(found.name),
              h.span
                .class("package-terms")
                .children(
                  `${durationText(found.terms.minutes)} for ${rupiahText(found.terms.price)}`
                ),
              h.span
                .class("muted package-terms")
                .children(
                  overtime === "package-rate"
                    ? `After that: ${rupiahText(found.terms.hourlyRate)} an hour`
                    : "After that: by the Rate rules"
                )
            ),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-quiet")
              .attrs({
                type: "button",
                "aria-label": `Edit the Package ${found.name}`,
              })
              .on("click", Message.PressedEdit({ draft: draftOf(found) }))
              .children("Edit"),
            confirming
              ? null
              : h.button
                  .class("button button-quiet")
                  .attrs({
                    type: "button",
                    "aria-label": `Archive the Package ${found.name}`,
                  })
                  .on("click", Message.PressedArchive({ packageId: found.id }))
                  .children("Archive")
          )
        ),
        confirming ? confirmArchive(found) : null,
        problemFor(found.id)
      );
    };

    const tableTypeCard = (
      tableType: TableType,
      packages: readonly Package[],
      tableTypes: readonly TableType[],
      overtime: PackageOvertime
    ) => {
      const { draft } = model;

      const ofType = packages.filter(
        (found) => found.terms.tableTypeId === tableType.id
      );

      const adding =
        draft !== null &&
        draft.packageId === "" &&
        draft.tableTypeId === tableType.id;

      return h.section
        .class("card stack")
        .attr("aria-label", tableType.name)
        .children(
          h.div
            .class("stack-tight")
            .children(
              h.h2.children(tableType.name),
              h.span
                .class("muted")
                .children(
                  ofType.length === 1
                    ? "1 Package"
                    : `${ofType.length} Packages`
                )
            ),
          ofType.length === 0
            ? h.p.class("muted").children("No Packages for this Table type.")
            : h.ul
                .class("table-list")
                .children(
                  ...ofType.map((found) =>
                    packageRow(found, tableTypes, overtime)
                  )
                ),
          problemFor(`new-package-${tableType.id}`),
          adding
            ? editor(draft, tableTypes, overtime)
            : h.div.children(
                h.button
                  .class("button button-quiet")
                  .attr("type", "button")
                  .on(
                    "click",
                    Message.PressedAdd({ tableTypeId: tableType.id })
                  )
                  .children(`Add a Package for ${tableType.name}`)
              )
        );
    };

    return AsyncResult.match(h.queries.packages, {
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
      onSuccess: ({ value: { tableTypes, packages, packageOvertime } }) =>
        h.section
          .class("stack")
          .children(
            h.div
              .class("stack-tight")
              .children(
                back,
                h.h1.children("Packages"),
                h.p
                  .class("muted")
                  .children(
                    "A Package is prepaid play time for a Table type at a fixed price, such as 2 hours for Rp50,000. A Package session copies its Package when it starts, so editing or archiving a Package never changes a Session that already started."
                  ),
                h.p
                  .class("muted")
                  .children(
                    packageOvertime === "package-rate"
                      ? "Time played past a Package costs the Package’s own hourly rate. You can change this in Venue settings."
                      : "Time played past a Package is priced by the Rate rules. You can change this in Venue settings."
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
                        "A Package belongs to a Table type. Add one on the Tables page first."
                      ),
                    h.div.children(
                      h.a
                        .class("button button-quiet")
                        .attr("href", `${venueHref}/tables`)
                        .children("Go to Tables")
                    )
                  )
              : null,
            ...tableTypes.map((tableType) =>
              tableTypeCard(tableType, packages, tableTypes, packageOvertime)
            )
          ),
    });
  },
});

export const VenuePackagesPage = VenuePackagesPageNoDeps.pipe(
  Component.provide(ListPackages.layer),
  Component.provide(AddPackage.layer),
  Component.provide(EditPackage.layer),
  Component.provide(ArchivePackage.layer)
);
