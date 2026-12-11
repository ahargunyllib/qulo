import { suggestedVenueSettings, VenueNameInput } from "@qulo/domain";
import { Option, Result, Schema } from "effect";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { CreateVenue } from "../api/venues.ts";
import type { TableSetupMessages } from "../components/table-setup-form.ts";
import {
  addTableType,
  changeTableCount,
  changeTableRate,
  changeTableTypeName,
  removeTableType,
  submitTableSetup,
  suggestedDraft,
  TableSetupDraft,
  tableSetupHasErrors,
  tableSetupView,
} from "../components/table-setup-form.ts";
import type { SettingsFormMessages } from "../components/venue-settings-form.ts";
import {
  addPaymentMethod,
  changeField,
  DraftField,
  formOf,
  hasErrors,
  removePaymentMethod,
  SettingsForm,
  SettingsGroup,
  settingsFormView,
  submitForm,
  toggleGroup,
} from "../components/venue-settings-form.ts";
import { AppRoute } from "../routes.ts";

const AppNavigation = Router.navigable(AppRoute);

const decodeName = Schema.decodeUnknownOption(VenueNameInput);

export const CreateVenueMessage = UiSchema.TaggedEnum({
  UpdatedName: { value: Schema.String },
  ChangedSetting: { field: DraftField, value: Schema.String },
  ToggledGroup: { group: SettingsGroup, open: Schema.Boolean },
  AddedPaymentMethod: {},
  RemovedPaymentMethod: { index: Schema.Number },
  ChangedTableTypeName: { index: Schema.Number, value: Schema.String },
  ChangedTableCount: { index: Schema.Number, value: Schema.String },
  ChangedTableRate: { index: Schema.Number, value: Schema.String },
  AddedTableType: {},
  RemovedTableType: { index: Schema.Number },
  PressedCreate: {},
  Created: { venueId: Schema.String },
  Failed: { alreadyOwnsAVenue: Schema.Boolean },
  Navigated: {},
});

const Message = CreateVenueMessage;

const formMessages: SettingsFormMessages<typeof Message.Type> = {
  changed: (field, value) => Message.ChangedSetting({ field, value }),
  toggled: (group, open) => Message.ToggledGroup({ group, open }),
  addedPaymentMethod: () => Message.AddedPaymentMethod(),
  removedPaymentMethod: (index) => Message.RemovedPaymentMethod({ index }),
};

const tableMessages: TableSetupMessages<typeof Message.Type> = {
  changedName: (index, value) => Message.ChangedTableTypeName({ index, value }),
  changedCount: (index, value) => Message.ChangedTableCount({ index, value }),
  changedRate: (index, value) => Message.ChangedTableRate({ index, value }),
  added: () => Message.AddedTableType(),
  removed: (index) => Message.RemovedTableType({ index }),
};

const NAME_ERROR_ID = "create-venue-name-error";

/**
 * Setup for a new Venue: its name, its Table types and Tables, and every
 * Venue setting, each with the usual answer already selected (ADR 0008). The
 * settings start closed, with their answers in one line each, so accepting
 * them all is one tap on Create Venue. Every answer can change later, on the
 * Tables page and in Venue settings.
 */
export const CreateVenuePageNoDeps = Html.component({
  name: "CreateVenuePage",
  model: Schema.Struct({
    name: Schema.String,
    nameInvalid: Schema.Boolean,
    form: SettingsForm,
    tables: TableSetupDraft,
    status: Schema.Literals(["editing", "creating", "failed", "already-owns"]),
  }),
  message: CreateVenueMessage,
}).make({
  init: () => ({
    name: "",
    nameInvalid: false,
    form: formOf(suggestedVenueSettings),
    tables: suggestedDraft,
    status: "editing" as const,
  }),
  update: {
    UpdatedName: ($, { value }) =>
      $.evolve({ name: value, nameInvalid: false }),
    ChangedSetting: ($, { field, value }) =>
      $.evolve({ form: changeField($.model.form, field, value) }),
    ToggledGroup: ($, { group, open }) =>
      $.evolve({ form: toggleGroup($.model.form, group, open) }),
    AddedPaymentMethod: ($) =>
      $.evolve({ form: addPaymentMethod($.model.form) }),
    RemovedPaymentMethod: ($, { index }) =>
      $.evolve({ form: removePaymentMethod($.model.form, index) }),
    ChangedTableTypeName: ($, { index, value }) =>
      $.evolve({ tables: changeTableTypeName($.model.tables, index, value) }),
    ChangedTableCount: ($, { index, value }) =>
      $.evolve({ tables: changeTableCount($.model.tables, index, value) }),
    ChangedTableRate: ($, { index, value }) =>
      $.evolve({ tables: changeTableRate($.model.tables, index, value) }),
    AddedTableType: ($) => $.evolve({ tables: addTableType($.model.tables) }),
    RemovedTableType: ($, { index }) =>
      $.evolve({ tables: removeTableType($.model.tables, index) }),
    PressedCreate: ($) => {
      if ($.model.status === "creating") {
        return $.model;
      }

      const name = decodeName($.model.name);
      const settings = submitForm($.model.form);
      const tables = submitTableSetup($.model.tables);

      if (
        Option.isNone(name) ||
        Result.isFailure(settings) ||
        Result.isFailure(tables)
      ) {
        return $.evolve({
          nameInvalid: Option.isNone(name),
          form: Result.match(settings, {
            onFailure: (form) => form,
            onSuccess: () => $.model.form,
          }),
          tables: Result.match(tables, {
            onFailure: (draft) => draft,
            onSuccess: () => $.model.tables,
          }),
        });
      }

      return $.evolve({ status: "creating" }).run(
        CreateVenue.make({
          payload: {
            name: name.value,
            settings: settings.success,
            tableTypes: tables.success,
          },
        }).pipe(
          Command.match({
            onSuccess: (membership) =>
              Message.Created({ venueId: membership.venue.id }),
            onFailure: (error) =>
              Message.Failed({
                alreadyOwnsAVenue: error._tag === "AlreadyOwnsAVenue",
              }),
          })
        )
      );
    },
    Created: ($, { venueId }) =>
      $.run(
        AppNavigation.Venue.replace({ params: { venueId } }).pipe(
          Command.map(() => Message.Navigated())
        )
      ),
    Failed: ($, { alreadyOwnsAVenue }) =>
      $.evolve({ status: alreadyOwnsAVenue ? "already-owns" : "failed" }),
    Navigated: ($) => $.model,
  },
  view: (h, model) =>
    h.section.class("card setup").children(
      h.div
        .class("stack-tight")
        .children(
          h.h1.children("Create your Venue"),
          h.p
            .class("muted")
            .children(
              "A Venue is your billiard hall in Qulo. Give it a name, and you’re ready."
            )
        ),
      h.form
        .class("stack")
        .attr("novalidate", "")
        .on("submit", Message.PressedCreate(), { preventDefault: true })
        .children(
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", "venue-name")
              .children("Venue name"),
            h.input
              .class("input")
              .attrs({
                id: "venue-name",
                type: "text",
                autocomplete: "organization",
                maxlength: "80",
                placeholder: "Rack & Roll Billiards",
                "aria-invalid": model.nameInvalid ? "true" : undefined,
                "aria-describedby": model.nameInvalid
                  ? NAME_ERROR_ID
                  : undefined,
              })
              .value(model.name)
              .on("input", ({ value }) => Message.UpdatedName({ value })),
            model.nameInvalid
              ? h.p
                  .class("field-error")
                  .attr("id", NAME_ERROR_ID)
                  .children("Enter your Venue’s name, up to 80 characters.")
              : null
          ),
          h.div
            .class("stack-tight")
            .children(
              h.h2.children("Your Tables and rates"),
              h.p
                .class("muted")
                .children(
                  "We suggest one Table type with four Tables at Rp30,000 an hour. Change it to match your hall, or keep it and fix it later."
                )
            ),
          tableSetupView(h, model.tables, tableMessages),
          h.div
            .class("stack-tight")
            .children(
              h.h2.children("Your rules"),
              h.p
                .class("muted")
                .children(
                  "We picked the usual answer for every rule. Open a group to check or change it, or keep them all. You can change any answer later in Venue settings."
                )
            ),
          h.div
            .class("settings-groups")
            .children(
              ...settingsFormView(h, model.form, formMessages, "setup")
            ),
          model.nameInvalid ||
            hasErrors(model.form) ||
            tableSetupHasErrors(model.tables)
            ? h.p
                .class("alert")
                .attr("role", "alert")
                .children("Some answers need a fix. Each one is marked above.")
            : null,
          model.status === "failed"
            ? h.p
                .class("alert")
                .attr("role", "alert")
                .children(
                  "We couldn’t create your Venue. Check your internet connection and try again."
                )
            : null,
          model.status === "already-owns"
            ? h.p
                .class("alert")
                .attr("role", "alert")
                .children(
                  "You already have a Venue, and an account has one. ",
                  // A full load, so the app reads your Venues again.
                  h.a
                    .attrs({ href: "/", rel: "external" })
                    .children("Open your Venue")
                )
            : null,
          h.button
            .class("button button-primary button-large")
            .attr("type", "submit")
            .children(
              model.status === "creating" ? "Creating…" : "Create Venue"
            )
        )
    ),
});

export const CreateVenuePage = CreateVenuePageNoDeps.pipe(
  Component.provide(CreateVenue.layer)
);
