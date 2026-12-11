import { SetupAnswers } from "@qulo/api";
import {
  BusinessDayCutoff,
  suggestedVenueSettings,
  VenueNameInput,
  VenueSettings,
} from "@qulo/domain";
import { DateTime, Option, Schema } from "effect";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";

import { CreateVenue } from "../api/venues.ts";
import { AppRoute } from "../routes.ts";

const AppNavigation = Router.navigable(AppRoute);

const decodeAnswers = Schema.decodeUnknownOption(SetupAnswers);

const suggested = Schema.encodeSync(VenueSettings)(suggestedVenueSettings);

const pad = (value: number) => String(value).padStart(2, "0");

/** Minutes after midnight as `HH:MM`, the value of a time input. */
const timeOfDay = (minutes: number) =>
  `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

/** `HH:MM` as minutes after midnight, or NaN, which setup then refuses. */
const minutesOf = (time: string) => {
  const match = /^(?<hours>\d{2}):(?<minutes>\d{2})$/u.exec(time);

  return match?.groups
    ? Number(match.groups.hours) * 60 + Number(match.groups.minutes)
    : Number.NaN;
};

/** Every time zone the browser knows, with the suggested one sure to be there. */
const timeZones = () => {
  const known = Intl.supportedValuesOf("timeZone");

  return known.includes(suggested.timeZone)
    ? known
    : [suggested.timeZone, ...known];
};

const Field = Schema.Literals(["name", "timeZone", "cutoff"]);

type Field = typeof Field.Type;

interface Answers {
  readonly name: string;
  readonly timeZone: string;
  readonly cutoff: string;
}

const decodeName = Schema.decodeUnknownOption(VenueNameInput);
const decodeCutoff = Schema.decodeUnknownOption(BusinessDayCutoff);

const isValid: Record<Field, (answers: Answers) => boolean> = {
  name: (answers) => Option.isSome(decodeName(answers.name)),
  timeZone: (answers) =>
    Option.isSome(DateTime.zoneMakeNamed(answers.timeZone)),
  cutoff: (answers) => Option.isSome(decodeCutoff(minutesOf(answers.cutoff))),
};

/** The fields whose answers setup can't take, so the form can point at them. */
const invalidFields = (answers: Answers) =>
  Field.literals.filter((field) => !isValid[field](answers));

export const CreateVenueMessage = UiSchema.TaggedEnum({
  UpdatedName: { value: Schema.String },
  UpdatedTimeZone: { value: Schema.String },
  UpdatedCutoff: { value: Schema.String },
  PressedCreate: {},
  Created: { venueId: Schema.String },
  Failed: { alreadyOwnsAVenue: Schema.Boolean },
  Navigated: {},
});

const Message = CreateVenueMessage;

const NAME_ERROR_ID = "create-venue-name-error";

/**
 * Setup for a new Venue: its name and every Venue setting known so far, each
 * with the usual answer already filled in (ADR 0008). Every answer can change
 * later in settings.
 */
export const CreateVenuePageNoDeps = Html.component({
  name: "CreateVenuePage",
  model: Schema.Struct({
    name: Schema.String,
    timeZone: Schema.String,
    cutoff: Schema.String,
    status: Schema.Literals(["editing", "creating", "failed", "already-owns"]),
    invalid: Schema.Array(Field),
  }),
  message: CreateVenueMessage,
}).make({
  init: () => ({
    name: "",
    timeZone: suggested.timeZone,
    cutoff: timeOfDay(suggested.businessDayCutoff),
    status: "editing" as const,
    invalid: [],
  }),
  update: {
    UpdatedName: ($, { value }) => $.evolve({ name: value, invalid: [] }),
    UpdatedTimeZone: ($, { value }) =>
      $.evolve({ timeZone: value, invalid: [] }),
    UpdatedCutoff: ($, { value }) => $.evolve({ cutoff: value, invalid: [] }),
    PressedCreate: ($) => {
      if ($.model.status === "creating") {
        return $.model;
      }

      const answers = decodeAnswers({
        name: $.model.name,
        settings: {
          timeZone: $.model.timeZone,
          businessDayCutoff: minutesOf($.model.cutoff),
        },
      });

      return Option.match(answers, {
        onNone: () => $.evolve({ invalid: invalidFields($.model) }),
        onSome: (payload) =>
          $.evolve({ status: "creating", invalid: [] }).run(
            CreateVenue.make({ payload }).pipe(
              Command.match({
                onSuccess: (membership) =>
                  Message.Created({ venueId: membership.venue.id }),
                onFailure: (error) =>
                  Message.Failed({
                    alreadyOwnsAVenue: error._tag === "AlreadyOwnsAVenue",
                  }),
              })
            )
          ),
      });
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
  view: (h, model) => {
    const invalid = (field: Field) => model.invalid.includes(field);

    return h.section.class("card setup").children(
      h.div
        .class("stack-tight")
        .children(
          h.h1.children("Create your Venue"),
          h.p
            .class("muted")
            .children(
              "A Venue is your billiard hall in Qulo. We filled in the usual answers. You can change any of them later."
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
                "aria-invalid": invalid("name") ? "true" : undefined,
                "aria-describedby": invalid("name") ? NAME_ERROR_ID : undefined,
              })
              .value(model.name)
              .on("input", ({ value }) => Message.UpdatedName({ value })),
            invalid("name")
              ? h.p
                  .class("field-error")
                  .attrs({ id: NAME_ERROR_ID, role: "alert" })
                  .children("Enter your Venue’s name, up to 80 characters.")
              : null
          ),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", "venue-time-zone")
              .children("Time zone"),
            h.p
              .class("field-hint")
              .attr("id", "venue-time-zone-hint")
              .children(
                "Qulo shows every time in this zone, and uses it to tell day rates from night rates."
              ),
            h.select
              .class("input")
              .attrs({
                id: "venue-time-zone",
                "aria-describedby": "venue-time-zone-hint",
                "aria-invalid": invalid("timeZone") ? "true" : undefined,
              })
              .value(model.timeZone)
              .on("change", ({ value }) => Message.UpdatedTimeZone({ value }))
              .children(
                ...timeZones().map((zone) =>
                  h.option
                    .attr("value", zone)
                    .children(zone.replaceAll("_", " "))
                )
              )
          ),
          h.div.class("field").children(
            h.label
              .class("field-label")
              .attr("for", "venue-cutoff")
              .children("Business day starts at"),
            h.p
              .class("field-hint")
              .attr("id", "venue-cutoff-hint")
              .children(
                "Sales before this time count toward the day before. With 06:00, a Bill paid at 02:00 on Saturday counts toward Friday."
              ),
            h.input
              .class("input input-time")
              .attrs({
                id: "venue-cutoff",
                type: "time",
                step: "60",
                "aria-describedby": "venue-cutoff-hint",
                "aria-invalid": invalid("cutoff") ? "true" : undefined,
              })
              .value(model.cutoff)
              .on("input", ({ value }) => Message.UpdatedCutoff({ value })),
            invalid("cutoff")
              ? h.p
                  .class("field-error")
                  .attr("role", "alert")
                  .children("Enter a time, like 06:00.")
              : null
          ),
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
    );
  },
});

export const CreateVenuePage = CreateVenuePageNoDeps.pipe(
  Component.provide(CreateVenue.layer)
);
