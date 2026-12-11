import { RequestIssue } from "@qulo/api";
import { ownerRoleId, VenueId, VenueSettings } from "@qulo/domain";
import { Match, Option, Result, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import {
  ChangeVenueSettings,
  GetVenue,
  GetVenueSettings,
} from "../api/venues.ts";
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
  withServerIssues,
} from "../components/venue-settings-form.ts";

export const VenueSettingsMessage = UiSchema.TaggedEnum({
  Loaded: { settings: VenueSettings },
  ChangedSetting: { field: DraftField, value: Schema.String },
  ToggledGroup: { group: SettingsGroup, open: Schema.Boolean },
  AddedPaymentMethod: {},
  RemovedPaymentMethod: { index: Schema.Number },
  PressedSave: {},
  Saved: { settings: VenueSettings },
  Refused: { issues: Schema.Array(RequestIssue) },
  NotAllowed: {},
  Failed: {},
});

const Message = VenueSettingsMessage;

const formMessages: SettingsFormMessages<typeof Message.Type> = {
  changed: (field, value) => Message.ChangedSetting({ field, value }),
  toggled: (group, open) => Message.ToggledGroup({ group, open }),
  addedPaymentMethod: () => Message.AddedPaymentMethod(),
  removedPaymentMethod: (index) => Message.RemovedPaymentMethod({ index }),
};

/** Every group open: on this page, a Member came to read and change answers. */
const everyGroup = SettingsGroup.literals;

const Status = Schema.Literals([
  "editing",
  "saving",
  "saved",
  "not-allowed",
  "failed",
]);

/**
 * A Venue's settings, grouped like docs/product.md, for a Member whose Role
 * can change them. Anyone else sees a plain message instead.
 */
export const VenueSettingsPageNoDeps = Html.component({
  name: "VenueSettingsPage",
  props: Schema.Struct({ venueId: Schema.String }),
  model: Schema.Struct({
    form: Schema.OptionFromNullOr(SettingsForm),
    status: Status,
  }),
  message: VenueSettingsMessage,
  queries: {
    settings: {
      query: GetVenueSettings,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
      onChange: (result) =>
        Option.getOrUndefined(
          Option.map(AsyncResult.value(result), (settings) =>
            Message.Loaded({ settings })
          )
        ),
    },
    // Only to know whether to show the Owner the way to delete the Venue.
    venue: {
      query: GetVenue,
      args: ($) => ({ params: { venueId: VenueId.make($.props.venueId) } }),
    },
  },
}).make({
  init: () => ({ form: Option.none(), status: "editing" as const }),
  update: {
    // The first answer fills the form. A later one never overwrites edits.
    Loaded: ($, { settings }) =>
      Option.isSome($.model.form)
        ? $.model
        : $.evolve({ form: Option.some(formOf(settings, everyGroup)) }),
    ChangedSetting: ($, { field, value }) =>
      $.evolve({
        form: Option.map($.model.form, (form) =>
          changeField(form, field, value)
        ),
        status: "editing",
      }),
    ToggledGroup: ($, { group, open }) =>
      $.evolve({
        form: Option.map($.model.form, (form) =>
          toggleGroup(form, group, open)
        ),
      }),
    AddedPaymentMethod: ($) =>
      $.evolve({
        form: Option.map($.model.form, addPaymentMethod),
        status: "editing",
      }),
    RemovedPaymentMethod: ($, { index }) =>
      $.evolve({
        form: Option.map($.model.form, (form) =>
          removePaymentMethod(form, index)
        ),
        status: "editing",
      }),
    PressedSave: ($) => {
      if ($.model.status === "saving" || Option.isNone($.model.form)) {
        return $.model;
      }

      return Result.match(submitForm($.model.form.value), {
        onFailure: (form) => $.evolve({ form: Option.some(form) }),
        onSuccess: (settings) =>
          $.evolve({ status: "saving" }).run(
            ChangeVenueSettings.make({
              params: { venueId: VenueId.make($.props.venueId) },
              payload: settings,
            }).pipe(
              Command.match({
                onSuccess: (saved) => Message.Saved({ settings: saved }),
                onFailure: (failure) =>
                  Match.value(failure).pipe(
                    Match.tagsExhaustive({
                      InvalidRequest: ({ issues }) =>
                        Message.Refused({ issues }),
                      NotAllowed: () => Message.NotAllowed(),
                      HttpApiClientError: () => Message.Failed(),
                      Unauthorized: () => Message.Failed(),
                      VenueNotFound: () => Message.Failed(),
                    })
                  ),
              })
            )
          ),
      });
    },
    Saved: ($, { settings }) =>
      $.evolve({
        form: Option.some(
          formOf(
            settings,
            Option.match($.model.form, {
              onNone: () => everyGroup,
              onSome: (form) => form.openGroups,
            })
          )
        ),
        status: "saved",
      }),
    Refused: ($, { issues }) =>
      $.evolve({
        form: Option.map($.model.form, (form) =>
          withServerIssues(form, issues)
        ),
        status: "editing",
      }),
    NotAllowed: ($) => $.evolve({ status: "not-allowed" }),
    Failed: ($) => $.evolve({ status: "failed" }),
  },
  view: (h, model) => {
    const venueHref = `/venues/${h.props.venueId}`;

    const back = h.a
      .class("button button-quiet")
      .attr("href", venueHref)
      .children("Back to your Venue");

    const cantChange = h.section
      .class("card stack")
      .children(
        h.h1.children("You can’t change settings"),
        h.p
          .class("muted")
          .children(
            "Your Role doesn’t include changing Venue settings, such as rounding and tax. If something needs to change, ask your Venue’s Owner."
          ),
        back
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
        "Qulo couldn’t load the settings. Check your internet connection and reload the page."
      );

    const isOwner = Option.exists(
      AsyncResult.value(h.queries.venue),
      (membership) => membership.role.id === ownerRoleId
    );

    const dangerZone = h.section
      .class("card danger-zone stack-tight")
      .children(
        h.h2.children("Delete this Venue"),
        h.p
          .class("muted")
          .children(
            "Erases everything in this Venue for good, for every Member. You can’t undo it. Only you, the Owner, can do this."
          ),
        h.div.children(
          h.a
            .class("button button-danger")
            .attr("href", `${venueHref}/delete`)
            .children("Delete this Venue…")
        )
      );

    return AsyncResult.match(h.queries.settings, {
      onInitial: () => h.p.class("loading").children("Loading…"),
      onFailure: (failure) =>
        Option.match(AsyncResult.error(failure), {
          onSome: (problem) =>
            Match.value(problem).pipe(
              Match.tagsExhaustive({
                NotAllowed: () => cantChange,
                VenueNotFound: () => notFound,
                HttpApiClientError: () => cantLoad,
                InvalidRequest: () => cantLoad,
                Unauthorized: () => cantLoad,
              })
            ),
          onNone: () => cantLoad,
        }),
      onSuccess: () =>
        Option.match(model.form, {
          onNone: () => h.p.class("loading").children("Loading…"),
          onSome: (form) =>
            model.status === "not-allowed"
              ? cantChange
              : h.section.class("stack").children(
                  h.div
                    .class("stack-tight")
                    .children(
                      h.a
                        .class("back-link")
                        .attr("href", venueHref)
                        .children("← Your Venue"),
                      h.h1.children("Venue settings"),
                      h.p
                        .class("muted")
                        .children(
                          "These rules price every Bill. A change prices Bills from then on. Paid Bills never change."
                        )
                    ),
                  h.form
                    .class("stack")
                    .attr("novalidate", "")
                    .on("submit", Message.PressedSave(), {
                      preventDefault: true,
                    })
                    .children(
                      ...settingsFormView(h, form, formMessages, "settings"),
                      hasErrors(form)
                        ? h.p
                            .class("alert")
                            .attr("role", "alert")
                            .children(
                              "Some answers need a fix. Each one is marked above."
                            )
                        : null,
                      model.status === "failed"
                        ? h.p
                            .class("alert")
                            .attr("role", "alert")
                            .children(
                              "We couldn’t save your settings. Check your internet connection and try again."
                            )
                        : null,
                      model.status === "saved"
                        ? h.p
                            .class("notice")
                            .attr("role", "status")
                            .children(
                              "Saved. New Bills use these settings from now on."
                            )
                        : null,
                      h.button
                        .class("button button-primary button-large")
                        .attr("type", "submit")
                        .children(
                          model.status === "saving"
                            ? "Saving…"
                            : "Save settings"
                        )
                    ),
                  isOwner ? dangerZone : null
                ),
        }),
    });
  },
});

export const VenueSettingsPage = VenueSettingsPageNoDeps.pipe(
  Component.provide(GetVenue.layer),
  Component.provide(GetVenueSettings.layer),
  Component.provide(ChangeVenueSettings.layer)
);
