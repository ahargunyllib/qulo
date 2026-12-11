import { Schema } from "effect";

import { Timestamp, UserId } from "./user.ts";
import { Role, VenueId, VenueName, VenueSettings } from "./venue.ts";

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
 * A User created a Venue and became its Owner. The Venue starts with the
 * starter Roles and the answers from setup.
 */
export const VenueCreated = makeEvent("VenueCreated.v1", {
  name: VenueName,
  ownerId: UserId,
  settings: VenueSettings,
  roles: Schema.Array(Role),
});

export type VenueCreated = typeof VenueCreated.Type;

/** Every Event a Venue writes. */
export const VenueEvent = Schema.Union([VenueCreated]);

export type VenueEvent = typeof VenueEvent.Type;
