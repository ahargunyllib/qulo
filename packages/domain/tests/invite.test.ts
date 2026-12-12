import { Option, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { VenueEvent } from "../src/index.ts";

const envelope = {
  venueId: "venue-1",
  correlationId: "correlation-1",
  occurredAt: "2026-12-12T09:00:00.000Z",
};

const roundTrip = (written: typeof VenueEvent.Encoded) =>
  Schema.encodeSync(VenueEvent)(Schema.decodeSync(VenueEvent)(written));

describe("the Invite Events", () => {
  it.each([
    {
      type: "MemberInvited.v1",
      id: "01960000-0000-7000-8000-000000000010",
      actorId: "user-ana",
      ...envelope,
      payload: {
        inviteId: "invite-1",
        email: "budi@example.com",
        roleId: "role-cashier",
        tokenHash: "a".repeat(64),
        expiresAt: "2026-12-19T09:00:00.000Z",
      },
    },
    {
      type: "MemberInvited.v2",
      id: "01960000-0000-7000-8000-000000000013",
      actorId: "user-ana",
      ...envelope,
      payload: {
        inviteId: "invite-2",
        email: "cici@example.com",
        roleId: "role-cashier",
        tokenHash: "b".repeat(64),
        expiresAt: "2026-12-19T09:00:00.000Z",
        roleName: "Cashier",
        venueName: "Rack & Roll",
        sealedToken: "sealed-token-of-cici",
      },
    },
    {
      type: "MemberInvited.v2",
      id: "01960000-0000-7000-8000-000000000014",
      actorId: "user-ana",
      ...envelope,
      payload: {
        inviteId: "invite-3",
        email: "dodi@example.com",
        roleId: "role-cashier",
        tokenHash: "c".repeat(64),
        expiresAt: "2026-12-19T09:00:00.000Z",
        roleName: "Cashier",
        venueName: "Rack & Roll",
        sealedToken: null,
      },
    },
    {
      type: "InviteRevoked.v1",
      id: "01960000-0000-7000-8000-000000000011",
      actorId: "user-ana",
      ...envelope,
      payload: { inviteId: "invite-1" },
    },
    {
      type: "MemberJoined.v1",
      id: "01960000-0000-7000-8000-000000000012",
      actorId: "user-budi",
      ...envelope,
      payload: {
        inviteId: "invite-1",
        userId: "user-budi",
        roleId: "role-cashier",
      },
    },
  ] satisfies readonly (typeof VenueEvent.Encoded)[])(
    "$type ($id) decodes as it was written",
    (written) => {
      expect(roundTrip(written)).toStrictEqual(written);
    }
  );

  it("refuses a MemberInvited.v1 email that isn't lowercase and valid", () => {
    expect(
      Option.isNone(
        Schema.decodeUnknownOption(VenueEvent)({
          type: "MemberInvited.v1",
          id: "01960000-0000-7000-8000-000000000010",
          actorId: "user-ana",
          ...envelope,
          payload: {
            inviteId: "invite-1",
            email: "not an email",
            roleId: "role-cashier",
            tokenHash: "a".repeat(64),
            expiresAt: "2026-12-19T09:00:00.000Z",
          },
        })
      )
    ).toBeTruthy();
  });
});
