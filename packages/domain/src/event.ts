import { Schema } from "effect";

import { BusinessDayCutoff } from "./business-day.ts";
import { Timestamp, UserId } from "./user.ts";
import { SomeVenueSettings, VenueSettings } from "./venue-settings.ts";
import { Role, VenueId, VenueName } from "./venue.ts";

/** A UUIDv7, so Events sort by the time they were written. */
export const EventId = Schema.String.check(Schema.isUUID(7)).pipe(
  Schema.brand("EventId")
);

export type EventId = typeof EventId.Type;

/** Follows one Command from the request to its Events and every Handler that ran. */
export const CorrelationId = Schema.String.pipe(Schema.brand("CorrelationId"));

export type CorrelationId = typeof CorrelationId.Type;

/** The fields every Event carries besides its type and payload. */
export const eventEnvelope = {
  id: EventId,
  venueId: VenueId,
  /** The User whose Command wrote the Event. */
  actorId: UserId,
  correlationId: CorrelationId,
  /** From the server clock, in UTC. */
  occurredAt: Timestamp,
};

/**
 * An Event's schema: the envelope, a versioned `type` such as
 * `VenueCreated.v1`, and the payload. A merged version never changes, so a
 * breaking change adds the next version (ADR 0003).
 */
export const makeEvent = <
  const Type extends `${string}.v${number}`,
  const Payload extends Schema.Struct.Fields,
>(
  type: Type,
  payload: Payload
) =>
  Schema.Struct({
    type: Schema.tag(type),
    ...eventEnvelope,
    payload: Schema.Struct(payload),
  });

/**
 * A User created a Venue and became its Owner, with the setup answers of the
 * time. Written until Create Venue asked every Venue setting. Its settings
 * are frozen here, so later settings never change this version.
 */
export const VenueCreatedV1 = makeEvent("VenueCreated.v1", {
  name: VenueName,
  ownerId: UserId,
  settings: Schema.Struct({
    timeZone: Schema.TimeZoneNamedFromString,
    businessDayCutoff: BusinessDayCutoff,
  }),
  roles: Schema.Array(Role),
});

export type VenueCreatedV1 = typeof VenueCreatedV1.Type;

/**
 * A User created a Venue and became its Owner. The Venue starts with the
 * starter Roles and the answer to every Venue setting from setup.
 */
export const VenueCreated = makeEvent("VenueCreated.v2", {
  name: VenueName,
  ownerId: UserId,
  settings: VenueSettings,
  roles: Schema.Array(Role),
});

export type VenueCreated = typeof VenueCreated.Type;

/**
 * A Member changed Venue settings. `changed` holds the new value of each
 * setting that changed, and `previous` its value before. Settings that didn't
 * change are in neither. It prices Bills from then on and never reprices a
 * paid Bill (ADR 0008).
 */
export const VenueSettingsChanged = makeEvent("VenueSettingsChanged.v1", {
  changed: SomeVenueSettings,
  previous: SomeVenueSettings,
});

export type VenueSettingsChanged = typeof VenueSettingsChanged.Type;

/** Every Event a Venue writes. */
export const VenueEvent = Schema.Union([
  VenueCreatedV1,
  VenueCreated,
  VenueSettingsChanged,
]);

export type VenueEvent = typeof VenueEvent.Type;
