import type { Table, TableType } from "@qulo/domain";
import {
  canManageRates,
  rateLimits,
  suggestedHourlyRate,
  TableId,
  TableNameInput,
  TableTypeId,
  TableTypeNameInput,
  VenueId,
} from "@qulo/domain";
import { Match, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  AddTable,
  AddTableType,
  ArchiveTable,
  ArchiveTableType,
  EditTable,
  ListTables,
  RenameTableType,
  ReorderTables,
} from "../api/tables.ts";
import { GetVenue } from "../api/venues.ts";
import { parseRate, rupiahText } from "../components/rate-windows.ts";

const decodeTypeName = Schema.decodeUnknownOption(TableTypeNameInput);
const decodeTableName = Schema.decodeUnknownOption(TableNameInput);

/**
 * What the person is editing: a new Table type with its hourly rate for the
 * whole week, a Table type's name, a new Table in a Table type, or a Table's
 * name and Table type. The rate is empty for a Member who can't set rates.
 */
const Draft = Schema.Union([
  Schema.TaggedStruct("NewTableType", {
    name: Schema.String,
    rate: Schema.NullOr(Schema.String),
  }),
  Schema.TaggedStruct("RenameTableType", {
    tableTypeId: Schema.String,
    name: Schema.String,
  }),
  Schema.TaggedStruct("NewTable", {
    tableTypeId: Schema.String,
    name: Schema.String,
  }),
  Schema.TaggedStruct("EditTable", {
    tableId: Schema.String,
    tableTypeId: Schema.String,
    name: Schema.String,
  }),
]);

type Draft = typeof Draft.Type;

/** What the person asked to archive, waiting for them to confirm. */
const Archiving = Schema.TaggedStruct("Archiving", {
  kind: Schema.Literals(["table-type", "table"]),
  id: Schema.String,
});

type Archiving = typeof Archiving.Type;

/** A refusal in plain words, next to what it is about. */
const Problem = Schema.Struct({ about: Schema.String, text: Schema.String });

type Problem = typeof Problem.Type;

const failedText =
  "That didn’t save. Check your internet connection and try again.";

const notAllowedText =
  "Your Role can’t change Tables anymore. Ask your Venue’s Owner.";

/** "Tables 1 and 2", "Tables 1, 2 and 3", or "Table 1". */
const namesText = (names: readonly string[]) => {
  const label = names.length === 1 ? "Table" : "Tables";
  const last = names.at(-1) ?? "";
  const rest = names.slice(0, -1);

  return rest.length === 0
    ? `${label} ${last}`
    : `${label} ${rest.join(", ")} and ${last}`;
};

/** The plain words for a failed save or archive, by the error's tag. */
const problemText = (failure: {
  readonly _tag: string;
  readonly tables?: readonly string[];
}) =>
  Match.value(failure._tag).pipe(
    Match.withReturnType<string>(),
    Match.when(
      "TableTypeNameTaken",
      () => "Another Table type already has this name. Pick another name."
    ),
    Match.when(
      "TableNameTaken",
      () => "Another Table already has this name. Pick another name."
    ),
    Match.when(
      "TableTypeNotFound",
      () => "This Table type was archived or no longer exists. Reload the page."
    ),
    Match.when(
      "TableNotFound",
      () => "This Table was archived or no longer exists. Reload the page."
    ),
    Match.when(
      "TableInPlay",
      () => "A Session is running on this Table. Stop it first, then try again."
    ),
    Match.when(
      "TableTypeInUse",
      () =>
        `${namesText(failure.tables ?? [])} still ${
          (failure.tables ?? []).length === 1 ? "uses" : "use"
        } this Table type. Move ${
          (failure.tables ?? []).length === 1 ? "it" : "them"
        } to another Table type or archive ${
          (failure.tables ?? []).length === 1 ? "it" : "them"
        } first.`
    ),
    Match.when(
      "TableOrderStale",
      () =>
        "Someone changed the Tables while you were here. We loaded them again, so try once more."
    ),
    Match.when("NotAllowed", () => notAllowedText),
    Match.when("InvalidRequest", () => "Check the name, then save again."),
    Match.orElse(() => failedText)
  );

export const VenueTablesMessage = UiSchema.TaggedEnum({
  PressedAddTableType: { setsRate: Schema.Boolean },
  PressedRenameTableType: { tableTypeId: Schema.String, name: Schema.String },
  PressedAddTable: { tableTypeId: Schema.String },
  PressedEditTable: {
    tableId: Schema.String,
    tableTypeId: Schema.String,
    name: Schema.String,
  },
  PressedCancel: {},
  ChangedName: { value: Schema.String },
  ChangedRate: { value: Schema.String },
  ChangedTableType: { value: Schema.String },
  PressedSave: {},
  Saved: { text: Schema.String },
  NotSaved: { text: Schema.String },
  PressedArchive: { archiving: Archiving },
  PressedKeep: {},
  ConfirmedArchive: { archiving: Archiving, name: Schema.String },
  Archived: { text: Schema.String },
  NotArchived: { problem: Problem },
  PressedMove: { order: Schema.Array(Schema.String), tableId: Schema.String },
  Moved: {},
  NotMoved: { problem: Problem },
});

const Message = VenueTablesMessage;

/** The answer to a save: a notice with the saved name, or the refusal in plain words. */
const saved = (text: (name: string) => string) =>
  Command.match({
    onSuccess: (done: { readonly name: string }) =>
      Message.Saved({ text: text(done.name) }),
    onFailure: (failure: { readonly _tag: string }) =>
      Message.NotSaved({ text: problemText(failure) }),
  });

const NAME_ID = "table-draft-name";
const NAME_ERROR_ID = "table-draft-name-error";
const RATE_ID = "table-draft-rate";

/** What a Draft is about, to place its problem next to it. */
const aboutOf = (draft: Draft) =>
  Match.value(draft).pipe(
    Match.tagsExhaustive({
      NewTableType: () => "new-table-type",
      RenameTableType: ({ tableTypeId }) => tableTypeId,
      NewTable: ({ tableTypeId }) => `new-table-${tableTypeId}`,
      EditTable: ({ tableId }) => tableId,
    })
  );

/**
 * The order with one Table moved one place up or down among the Tables of
 * its Table type. Tables of other types keep their places.
 */
const moved = (
  tables: readonly Table[],
  table: Table,
  direction: "up" | "down"
) => {
  const ofType = tables.filter(
    (candidate) => candidate.tableTypeId === table.tableTypeId
  );

  const at = ofType.findIndex((candidate) => candidate.id === table.id);
  const other = ofType[direction === "up" ? at - 1 : at + 1];

  if (other === undefined) {
    return Option.none();
  }

  return Option.some(
    tables.map((candidate) => {
      if (candidate.id === table.id) {
        return other.id;
      }

      return candidate.id === other.id ? table.id : candidate.id;
    })
  );
};

/**
 * The Venue's Table types and Tables, for a Member whose Role holds
 * `manage-tables`. Tables are grouped by Table type, in the order the Board
 * shows them. Add, rename, reorder, change type and archive. Archived ones
 * are hidden, and past Sessions keep naming them.
 */
export const VenueTablesPageNoDeps = Html.component({
  name: "VenueTablesPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    draft: Schema.NullOr(Draft),
    nameInvalid: Schema.Boolean,
    rateInvalid: Schema.Boolean,
    saving: Schema.Boolean,
    problem: Schema.NullOr(Problem),
    confirming: Schema.NullOr(Archiving),
    archiving: Schema.Boolean,
    moving: Schema.Boolean,
    notice: Schema.NullOr(Schema.String),
  }),
  message: VenueTablesMessage,
  queries: {
    tables: {
      query: ListTables,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
    // Whether the Member can set a new Table type's rate.
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({
    draft: null,
    nameInvalid: false,
    rateInvalid: false,
    saving: false,
    problem: null,
    confirming: null,
    archiving: false,
    moving: false,
    notice: null,
  }),
  update: {
    PressedAddTableType: ($, { setsRate }) =>
      $.evolve({
        draft: {
          _tag: "NewTableType",
          name: "",
          rate: setsRate ? String(suggestedHourlyRate) : null,
        },
        nameInvalid: false,
        rateInvalid: false,
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedRenameTableType: ($, { tableTypeId, name }) =>
      $.evolve({
        draft: { _tag: "RenameTableType", tableTypeId, name },
        nameInvalid: false,
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedAddTable: ($, { tableTypeId }) =>
      $.evolve({
        draft: { _tag: "NewTable", tableTypeId, name: "" },
        nameInvalid: false,
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedEditTable: ($, { tableId, tableTypeId, name }) =>
      $.evolve({
        draft: { _tag: "EditTable", tableId, tableTypeId, name },
        nameInvalid: false,
        problem: null,
        confirming: null,
        notice: null,
      }),
    PressedCancel: ($) => $.evolve({ draft: null, problem: null }),
    ChangedName: ($, { value }) =>
      $.model.draft === null
        ? $.model
        : $.evolve({
            draft: { ...$.model.draft, name: value },
            nameInvalid: false,
            problem: null,
          }),
    ChangedRate: ($, { value }) =>
      $.model.draft?._tag === "NewTableType"
        ? $.evolve({
            draft: { ...$.model.draft, rate: value },
            rateInvalid: false,
            problem: null,
          })
        : $.model,
    ChangedTableType: ($, { value }) =>
      $.model.draft?._tag === "EditTable"
        ? $.evolve({
            draft: { ...$.model.draft, tableTypeId: value },
            problem: null,
          })
        : $.model,
    PressedSave: ($) => {
      const { draft } = $.model;

      if (draft === null || $.model.saving) {
        return $.model;
      }

      const venueId = VenueId.make($.props.venueId);

      const invalid = () => $.evolve({ nameInvalid: true });

      const start = $.evolve({ saving: true, problem: null });

      return Match.value(draft).pipe(
        Match.tagsExhaustive({
          NewTableType: ({ name, rate }) => {
            const typed = decodeTypeName(name);

            const hourlyRate =
              rate === null
                ? Option.some(Option.none<number>())
                : Option.map(parseRate(rate), Option.some);

            if (Option.isNone(typed) || Option.isNone(hourlyRate)) {
              return $.evolve({
                nameInvalid: Option.isNone(typed),
                rateInvalid: Option.isNone(hourlyRate),
              });
            }

            return start.run(
              AddTableType.make({
                params: { venueId },
                payload: { name: typed.value, hourlyRate: hourlyRate.value },
              }).pipe(
                saved((done) =>
                  Option.match(hourlyRate.value, {
                    onNone: () =>
                      `Added the Table type ${done}. Set its rates on the Rates page before Sessions start on it.`,
                    onSome: (amount) =>
                      `Added the Table type ${done} at ${rupiahText(amount)} an hour all week.`,
                  })
                )
              )
            );
          },
          RenameTableType: ({ tableTypeId, name }) =>
            Option.match(decodeTypeName(name), {
              onNone: invalid,
              onSome: (typed) =>
                start.run(
                  RenameTableType.make({
                    params: {
                      venueId,
                      tableTypeId: TableTypeId.make(tableTypeId),
                    },
                    payload: { name: typed },
                  }).pipe(saved((done) => `Saved the Table type ${done}.`))
                ),
            }),
          NewTable: ({ tableTypeId, name }) =>
            Option.match(decodeTableName(name), {
              onNone: invalid,
              onSome: (typed) =>
                start.run(
                  AddTable.make({
                    params: { venueId },
                    payload: {
                      name: typed,
                      tableTypeId: TableTypeId.make(tableTypeId),
                    },
                  }).pipe(saved((done) => `Added Table ${done}.`))
                ),
            }),
          EditTable: ({ tableId, tableTypeId, name }) =>
            Option.match(decodeTableName(name), {
              onNone: invalid,
              onSome: (typed) =>
                start.run(
                  EditTable.make({
                    params: { venueId, tableId: TableId.make(tableId) },
                    payload: {
                      name: typed,
                      tableTypeId: TableTypeId.make(tableTypeId),
                    },
                  }).pipe(saved((done) => `Saved Table ${done}.`))
                ),
            }),
        })
      );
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
    PressedArchive: ($, { archiving }) =>
      $.evolve({
        confirming: archiving,
        draft: null,
        problem: null,
        notice: null,
      }),
    PressedKeep: ($) => $.evolve({ confirming: null }),
    ConfirmedArchive: ($, { archiving, name }) => {
      if ($.model.archiving) {
        return $.model;
      }

      const venueId = VenueId.make($.props.venueId);

      const archived = Command.match({
        onSuccess: () =>
          Message.Archived({
            text:
              archiving.kind === "table"
                ? `Archived Table ${name}. Past Sessions still show it.`
                : `Archived the Table type ${name}.`,
          }),
        onFailure: (failure: {
          readonly _tag: string;
          readonly tables?: readonly string[];
        }) =>
          Message.NotArchived({
            problem: { about: archiving.id, text: problemText(failure) },
          }),
      });

      return $.evolve({ archiving: true, problem: null }).run(
        archiving.kind === "table"
          ? ArchiveTable.make({
              params: { venueId, tableId: TableId.make(archiving.id) },
            }).pipe(archived)
          : ArchiveTableType.make({
              params: { venueId, tableTypeId: TableTypeId.make(archiving.id) },
            }).pipe(archived)
      );
    },
    Archived: ($, { text }) =>
      $.evolve({ archiving: false, confirming: null, notice: text }),
    NotArchived: ($, { problem }) =>
      $.evolve({ archiving: false, confirming: null, problem }),
    PressedMove: ($, { order, tableId }) =>
      $.model.moving
        ? $.model
        : $.evolve({ moving: true, problem: null, notice: null }).run(
            ReorderTables.make({
              params: { venueId: VenueId.make($.props.venueId) },
              payload: { tableIds: order.map((id) => TableId.make(id)) },
            }).pipe(
              Command.match({
                onSuccess: () => Message.Moved(),
                onFailure: (failure) =>
                  Message.NotMoved({
                    problem: { about: tableId, text: problemText(failure) },
                  }),
              })
            )
          ),
    Moved: ($) => $.evolve({ moving: false }),
    NotMoved: ($, { problem }) => $.evolve({ moving: false, problem }),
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
        h.h1.children("You can’t manage Tables"),
        h.p
          .class("muted")
          .children(
            "Your Role doesn’t include adding or changing Tables. If a Table needs to change, ask your Venue’s Owner."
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
        "Qulo couldn’t load your Tables. Check your internet connection and reload the page."
      );

    const problemFor = (about: string) =>
      model.problem !== null && model.problem.about === about
        ? h.p.class("alert").attr("role", "alert").children(model.problem.text)
        : null;

    const editor = (draft: Draft, tableTypes: readonly TableType[]) => {
      const isType =
        draft._tag === "NewTableType" || draft._tag === "RenameTableType";

      const title = Match.value(draft._tag).pipe(
        Match.withReturnType<string>(),
        Match.when("NewTableType", () => "New Table type"),
        Match.when("RenameTableType", () => "Rename Table type"),
        Match.when("NewTable", () => "New Table"),
        Match.orElse(() => "Edit Table")
      );

      return h.form
        .class("card stack")
        .attrs({ novalidate: "", "aria-label": title })
        .on("submit", Message.PressedSave(), { preventDefault: true })
        .children(
          h.h3.children(title),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", NAME_ID)
              .children(isType ? "Name" : "Number or name"),
            h.input
              .class("input")
              .attrs({
                id: NAME_ID,
                type: "text",
                autocomplete: "off",
                maxlength: isType ? "40" : "20",
                placeholder: isType ? "VIP" : "7",
                "aria-invalid": model.nameInvalid ? "true" : undefined,
                "aria-describedby": model.nameInvalid
                  ? NAME_ERROR_ID
                  : undefined,
              })
              .value(draft.name)
              .on("input", ({ value }) => Message.ChangedName({ value })),
            model.nameInvalid
              ? h.p
                  .class("field-error")
                  .attrs({ id: NAME_ERROR_ID, role: "alert" })
                  .children(
                    isType
                      ? "Give the Table type a name of up to 40 characters, like VIP."
                      : "Give the Table a number or a name of up to 20 characters, like 7."
                  )
              : null
          ),
          draft._tag === "EditTable"
            ? h.div.class("field").children(
                h.label
                  .class("field-label")
                  .attr("for", "table-draft-type")
                  .children("Table type"),
                h.select
                  .class("input")
                  .attr("id", "table-draft-type")
                  .value(draft.tableTypeId)
                  .on("change", ({ value }) =>
                    Message.ChangedTableType({ value })
                  )
                  .children(
                    ...tableTypes.map((type) =>
                      h.option.attr("value", type.id).children(type.name)
                    )
                  )
              )
            : null,
          draft._tag === "NewTableType" && draft.rate !== null
            ? h.div.class("field").children(
                h.label
                  .class("field-label")
                  .attr("for", RATE_ID)
                  .children("Rate per hour, all week"),
                h.p
                  .class("field-hint")
                  .attr("id", `${RATE_ID}-hint`)
                  .children(
                    "Sessions on its Tables are priced at this rate. You can set day and night rates and Special dates on the Rates page."
                  ),
                h.div.class("input-with-unit").children(
                  h.span.class("unit").children("Rp"),
                  h.input
                    .class("input input-rate")
                    .attrs({
                      id: RATE_ID,
                      type: "text",
                      inputmode: "numeric",
                      autocomplete: "off",
                      "aria-invalid": model.rateInvalid ? "true" : undefined,
                      "aria-describedby": model.rateInvalid
                        ? `${RATE_ID}-hint ${RATE_ID}-error`
                        : `${RATE_ID}-hint`,
                    })
                    .value(draft.rate)
                    .on("input", ({ value }) => Message.ChangedRate({ value }))
                ),
                model.rateInvalid
                  ? h.p
                      .class("field-error")
                      .attrs({ id: `${RATE_ID}-error`, role: "alert" })
                      .children(
                        `Enter a rate in whole rupiah, up to ${rupiahText(rateLimits.hourlyRate)}.`
                      )
                  : null
              )
            : null,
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

    const confirmArchive = (archiving: Archiving, name: string) =>
      h.div
        .class("stack-tight")
        .attr("role", "alert")
        .children(
          h.p.children(
            archiving.kind === "table"
              ? `Archive Table ${name}? It leaves the Board, and past Sessions still show it.`
              : `Archive the Table type ${name}? It leaves the pickers, and past Sessions still show it.`
          ),
          h.div.class("venue-actions").children(
            h.button
              .class("button button-danger")
              .attr("type", "button")
              .on("click", Message.ConfirmedArchive({ archiving, name }))
              .children(model.archiving ? "Archiving…" : "Archive"),
            h.button
              .class("button button-quiet")
              .attr("type", "button")
              .on("click", Message.PressedKeep())
              .children("Keep it")
          )
        );

    const isConfirming = (kind: Archiving["kind"], id: string) =>
      model.confirming !== null &&
      model.confirming.kind === kind &&
      model.confirming.id === id;

    const tableRow = (
      table: Table,
      tables: readonly Table[],
      tableTypes: readonly TableType[]
    ) => {
      const { draft } = model;

      if (draft?._tag === "EditTable" && draft.tableId === table.id) {
        return h.li.children(editor(draft, tableTypes));
      }

      const up = moved(tables, table, "up");
      const down = moved(tables, table, "down");

      const moveButton = (
        order: Option.Option<readonly string[]>,
        label: string,
        arrow: string
      ) =>
        h.button
          .class("button button-quiet")
          .attrs({
            type: "button",
            "aria-label": `${label} Table ${table.name}`,
            disabled: Option.isNone(order) || model.moving ? "" : undefined,
          })
          .on(
            "click",
            Message.PressedMove({
              order: Option.getOrElse(order, () => []),
              tableId: table.id,
            })
          )
          .children(arrow);

      return h.li.class("stack-tight").children(
        h.div.class("table-row").children(
          h.span.class("table-name").children(table.name),
          h.div.class("venue-actions").children(
            moveButton(up, "Move up", "↑"),
            moveButton(down, "Move down", "↓"),
            h.button
              .class("button button-quiet")
              .attrs({
                type: "button",
                "aria-label": `Edit Table ${table.name}`,
              })
              .on(
                "click",
                Message.PressedEditTable({
                  tableId: table.id,
                  tableTypeId: table.tableTypeId,
                  name: table.name,
                })
              )
              .children("Edit"),
            isConfirming("table", table.id)
              ? null
              : h.button
                  .class("button button-quiet")
                  .attrs({
                    type: "button",
                    "aria-label": `Archive Table ${table.name}`,
                  })
                  .on(
                    "click",
                    Message.PressedArchive({
                      archiving: {
                        _tag: "Archiving",
                        kind: "table",
                        id: table.id,
                      },
                    })
                  )
                  .children("Archive")
          )
        ),
        isConfirming("table", table.id) && model.confirming !== null
          ? confirmArchive(model.confirming, table.name)
          : null,
        problemFor(table.id)
      );
    };

    /** Confirms archiving a Table type, or says which Tables still use it. */
    const typeArchiveArea = (
      tableType: TableType,
      ofType: readonly Table[]
    ) => {
      if (
        model.confirming === null ||
        !isConfirming("table-type", tableType.id)
      ) {
        return null;
      }

      // The list may be a minute old, so the VenueObject checks again.
      if (ofType.length === 0) {
        return confirmArchive(model.confirming, tableType.name);
      }

      return h.div
        .class("stack-tight")
        .attr("role", "alert")
        .children(
          h.p.class("alert").children(
            problemText({
              _tag: "TableTypeInUse",
              tables: ofType.map((table) => table.name),
            })
          ),
          h.div
            .class("venue-actions")
            .children(
              h.button
                .class("button button-quiet")
                .attr("type", "button")
                .on("click", Message.PressedKeep())
                .children("OK")
            )
        );
    };

    const tableTypeCard = (
      tableType: TableType,
      tables: readonly Table[],
      tableTypes: readonly TableType[]
    ) => {
      const { draft } = model;

      const ofType = tables.filter(
        (table) => table.tableTypeId === tableType.id
      );

      const renaming =
        draft?._tag === "RenameTableType" && draft.tableTypeId === tableType.id;

      const adding =
        draft?._tag === "NewTable" && draft.tableTypeId === tableType.id;

      return h.section
        .class("card stack")
        .attr("aria-label", tableType.name)
        .children(
          renaming && draft !== null
            ? editor(draft, tableTypes)
            : h.div.class("table-type-heading").children(
                h.div
                  .class("stack-tight")
                  .children(
                    h.h2.children(tableType.name),
                    h.span
                      .class("muted")
                      .children(
                        ofType.length === 1
                          ? "1 Table"
                          : `${ofType.length} Tables`
                      )
                  ),
                h.div.class("venue-actions").children(
                  h.button
                    .class("button button-quiet")
                    .attrs({
                      type: "button",
                      "aria-label": `Rename ${tableType.name}`,
                    })
                    .on(
                      "click",
                      Message.PressedRenameTableType({
                        tableTypeId: tableType.id,
                        name: tableType.name,
                      })
                    )
                    .children("Rename"),
                  isConfirming("table-type", tableType.id)
                    ? null
                    : h.button
                        .class("button button-quiet")
                        .attrs({
                          type: "button",
                          "aria-label": `Archive ${tableType.name}`,
                        })
                        .on(
                          "click",
                          Message.PressedArchive({
                            archiving: {
                              _tag: "Archiving",
                              kind: "table-type",
                              id: tableType.id,
                            },
                          })
                        )
                        .children("Archive")
                )
              ),
          typeArchiveArea(tableType, ofType),
          problemFor(tableType.id),
          ofType.length === 0
            ? h.p.class("muted").children("No Tables of this type yet.")
            : h.ul
                .class("table-list")
                .children(
                  ...ofType.map((table) => tableRow(table, tables, tableTypes))
                ),
          adding && draft !== null
            ? editor(draft, tableTypes)
            : h.div.children(
                h.button
                  .class("button button-quiet")
                  .attr("type", "button")
                  .on(
                    "click",
                    Message.PressedAddTable({ tableTypeId: tableType.id })
                  )
                  .children(`Add a Table to ${tableType.name}`)
              )
        );
    };

    return AsyncResult.match(h.queries.tables, {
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
      onSuccess: ({ value: { tableTypes, tables } }) => {
        const { draft } = model;

        return h.section.class("stack").children(
          h.div
            .class("stack-tight")
            .children(
              back,
              h.h1.children("Tables"),
              h.p
                .class("muted")
                .children(
                  "Each Table has a number or name and one Table type. The Board shows your Tables in this order. Archiving hides a Table or Table type, and past Sessions still show it."
                )
            ),
          model.notice === null
            ? null
            : h.p.class("notice").attr("role", "status").children(model.notice),
          problemFor("new-table-type"),
          tableTypes.length === 0 && draft?._tag !== "NewTableType"
            ? h.div
                .class("card empty-state")
                .children(
                  h.h2.children("No Tables yet"),
                  h.p
                    .class("muted")
                    .children(
                      "Start with a Table type, such as Regular, then add its Tables."
                    )
                )
            : null,
          ...tableTypes.map((tableType) =>
            tableTypeCard(tableType, tables, tableTypes)
          ),
          draft?._tag === "NewTableType"
            ? editor(draft, tableTypes)
            : h.div.children(
                h.button
                  .class("button button-primary")
                  .attr("type", "button")
                  .on(
                    "click",
                    Message.PressedAddTableType({
                      setsRate: Option.exists(
                        AsyncResult.value(h.queries.venue),
                        canManageRates
                      ),
                    })
                  )
                  .children("Add a Table type")
              )
        );
      },
    });
  },
});

export const VenueTablesPage = VenueTablesPageNoDeps.pipe(
  Component.provide(ListTables.layer),
  Component.provide(GetVenue.layer),
  Component.provide(AddTableType.layer),
  Component.provide(RenameTableType.layer),
  Component.provide(ArchiveTableType.layer),
  Component.provide(AddTable.layer),
  Component.provide(EditTable.layer),
  Component.provide(ArchiveTable.layer),
  Component.provide(ReorderTables.layer)
);
