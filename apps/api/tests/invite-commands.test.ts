import type { DatabaseSync } from "node:sqlite";

import {
  CorrelationId,
  Email,
  InviteId,
  RoleId,
  suggestedVenueSettings,
  UserId,
  VenueId,
  VenueName,
} from "@qulo/domain";
import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { CreateVenue } from "../src/venue/commands.ts";
import {
  AcceptInvite,
  InviteMember,
  ListInvites,
  RevokeInvite,
} from "../src/venue/invite-commands.ts";
import { seedMember } from "./support/members.ts";
import { makeDatabase } from "./support/sqlite-d1.ts";
import { makeVenueObject } from "./support/venue-object.ts";

const ana = UserId.make("user-ana");
const budi = UserId.make("user-budi");
const venueId = VenueId.make("venue-1");
const budiEmail = Email.make("budi@example.com");
const tokenHash = "a".repeat(64);

/** Rows as plain objects: node:sqlite gives objects with no prototype. */
const rows = (db: DatabaseSync, sql: string) =>
  db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));

/** Ana's Venue in its VenueObject, with Ana and Budi as Users in D1. */
const setUp = async () => {
  const d1 = makeDatabase();

  const insertUser = d1.sqlite.prepare(
    "INSERT INTO users (id, email, created_at) VALUES (?, ?, '2026-12-11T00:00:00Z')"
  );

  insertUser.run(ana, "ana@example.com");
  insertUser.run(budi, budiEmail);

  const venue = makeVenueObject(d1);
  await venue.createVenue(
    new CreateVenue({
      venueId,
      actorId: ana,
      correlationId: CorrelationId.make("correlation-1"),
      ownsAVenue: false,
      name: VenueName.make("Rack & Roll"),
      settings: suggestedVenueSettings,
      tableTypes: [],
    })
  );

  const roleId = (name: string) =>
    RoleId.make(
      String(
        venue.sqlite.prepare("SELECT id FROM roles WHERE name = ?").get(name)
          ?.id
      )
    );

  return { d1, venue, roleId };
};

const invite = (
  roleId: RoleId,
  options: {
    readonly actorId?: UserId;
    readonly email?: Email;
    readonly tokenHash?: string;
    readonly invitedUserId?: UserId;
  } = {}
) =>
  new InviteMember({
    venueId,
    actorId: options.actorId ?? ana,
    correlationId: CorrelationId.make("correlation-2"),
    email: options.email ?? budiEmail,
    roleId,
    tokenHash: options.tokenHash ?? tokenHash,
    sealedToken: Option.none(),
    invitedUserId: Option.fromNullishOr(options.invitedUserId),
  });

const accept = (email: Email = budiEmail) =>
  new AcceptInvite({
    venueId,
    actorId: budi,
    correlationId: CorrelationId.make("correlation-3"),
    email,
    tokenHash,
  });

const d1Rows = (d1: ReturnType<typeof makeDatabase>) => ({
  invites: rows(
    d1.sqlite,
    "SELECT venue_id, email, token_hash, revoked_at IS NOT NULL AS revoked, accepted_at IS NOT NULL AS accepted FROM invites"
  ),
  memberships: rows(
    d1.sqlite,
    "SELECT user_id, role_id FROM memberships ORDER BY user_id"
  ),
});

describe("Invite Member in the VenueObject", () => {
  it("writes the Invite and MemberInvited.v2 together, then the D1 row", async () => {
    const { d1, venue, roleId } = await setUp();

    const outcome = await venue.inviteMember(invite(roleId("Cashier")));

    expect(outcome).toMatchObject({
      _tag: "Done",
      value: { email: "budi@example.com", role: { name: "Cashier" } },
    });
    expect(
      rows(venue.sqlite, "SELECT email, token_hash, invited_by FROM invites")
    ).toStrictEqual([
      { email: "budi@example.com", token_hash: tokenHash, invited_by: ana },
    ]);

    const [event] = rows(
      venue.sqlite,
      "SELECT * FROM events WHERE type = 'MemberInvited.v2'"
    );

    expect(event).toMatchObject({
      actor_id: ana,
      correlation_id: "correlation-2",
      sent_at: null,
    });
    expect(JSON.parse(String(event?.payload))).toMatchObject({
      email: "budi@example.com",
      roleId: roleId("Cashier"),
      roleName: "Cashier",
      venueName: "Rack & Roll",
      tokenHash,
      sealedToken: null,
    });
    expect({
      d1: d1Rows(d1).invites,
      behind: rows(venue.sqlite, "SELECT * FROM d1_behind"),
    }).toStrictEqual({
      d1: [
        {
          venue_id: venueId,
          email: "budi@example.com",
          token_hash: tokenHash,
          revoked: 0,
          accepted: 0,
        },
      ],
      behind: [],
    });
  });

  it("writes nothing when any part of the transaction fails", async () => {
    const { venue, roleId } = await setUp();
    venue.sqlite.exec(`
      CREATE TRIGGER refuse_events BEFORE INSERT ON events
      BEGIN SELECT RAISE(ABORT, 'refused'); END`);

    await expect(venue.inviteMember(invite(roleId("Cashier")))).rejects.toThrow(
      "Failed to execute statement"
    );

    expect(rows(venue.sqlite, "SELECT * FROM invites")).toStrictEqual([]);
    expect(rows(venue.sqlite, "SELECT * FROM d1_behind")).toStrictEqual([]);
  });

  it("refuses a Demo venue through can()", async () => {
    const { venue, roleId } = await setUp();
    venue.sqlite.exec("UPDATE venue SET demo = 1");

    const outcome = await venue.inviteMember(invite(roleId("Cashier")));

    expect(outcome).toStrictEqual({
      _tag: "CommandRefused",
      reason: "demo-venue",
      permission: null,
    });
    expect(rows(venue.sqlite, "SELECT * FROM invites")).toStrictEqual([]);
  });

  it("refuses a User who isn't a Member, before it looks at the Role", async () => {
    const { venue } = await setUp();

    const outcome = await venue.inviteMember(
      invite(RoleId.make("no-such-role"), { actorId: budi })
    );

    expect(outcome).toMatchObject({
      _tag: "CommandRefused",
      reason: "missing-permission",
    });
  });

  it("refuses the email of a Member, from its own members table", async () => {
    const { d1, venue, roleId } = await setUp();
    seedMember({
      venueObject: venue.sqlite,
      d1: d1.sqlite,
      venueId,
      userId: budi,
      roleName: "Cashier",
    });

    const outcome = await venue.inviteMember(
      invite(roleId("Admin"), { invitedUserId: budi })
    );

    expect(outcome).toStrictEqual({
      _tag: "InviteRejected",
      problem: "already-a-member",
    });
  });

  it("reads the inviter's Permissions from its own Roles, not from D1", async () => {
    const { d1, venue, roleId } = await setUp();
    seedMember({
      venueObject: venue.sqlite,
      d1: d1.sqlite,
      venueId,
      userId: budi,
      roleName: "Cashier",
    });
    // The Venue lets its Cashiers invite. D1 still has the old copy.
    venue.sqlite.exec(`
      UPDATE roles SET permissions = json_insert(permissions, '$[#]', 'invite-members')
      WHERE name = 'Cashier'`);

    const outcome = await venue.inviteMember(
      invite(roleId("Cashier"), {
        actorId: budi,
        email: Email.make("citra@example.com"),
      })
    );

    expect(outcome).toMatchObject({ _tag: "Done" });
  });
});

describe("Revoke and accept in the VenueObject", () => {
  it("writes InviteRevoked.v1 and marks the D1 row revoked", async () => {
    const { d1, venue, roleId } = await setUp();
    const invited = await venue.inviteMember(invite(roleId("Cashier")));

    const inviteId = InviteId.make(
      invited._tag === "Done" ? invited.value.id : ""
    );

    const outcome = await venue.revokeInvite(
      new RevokeInvite({
        venueId,
        actorId: ana,
        correlationId: CorrelationId.make("correlation-4"),
        inviteId,
      })
    );

    expect(outcome).toStrictEqual({ _tag: "Done", value: inviteId });
    expect(rows(venue.sqlite, "SELECT revoked_by FROM invites")).toStrictEqual([
      { revoked_by: ana },
    ]);
    expect(d1Rows(d1).invites).toMatchObject([{ revoked: 1, accepted: 0 }]);
  });

  it("writes the Member, the accepted Invite and MemberJoined.v1, then D1", async () => {
    const { d1, venue, roleId } = await setUp();
    await venue.inviteMember(invite(roleId("Cashier")));

    const outcome = await venue.acceptInvite(accept());

    expect(outcome).toMatchObject({
      _tag: "Done",
      value: { venue: { id: venueId }, role: { name: "Cashier" } },
    });
    expect(
      rows(
        venue.sqlite,
        "SELECT user_id, role_id FROM members ORDER BY user_id"
      )
    ).toStrictEqual([
      { user_id: ana, role_id: "owner" },
      { user_id: budi, role_id: roleId("Cashier") },
    ]);
    expect(
      rows(
        venue.sqlite,
        "SELECT actor_id FROM events WHERE type = 'MemberJoined.v1'"
      )
    ).toStrictEqual([{ actor_id: budi }]);
    expect(d1Rows(d1)).toStrictEqual({
      invites: [expect.objectContaining({ accepted: 1 })],
      memberships: [
        { user_id: ana, role_id: "owner" },
        { user_id: budi, role_id: roleId("Cashier") },
      ],
    });
  });

  it("refuses another email through can(), and writes nothing", async () => {
    const { venue, roleId } = await setUp();
    await venue.inviteMember(invite(roleId("Cashier")));

    const outcome = await venue.acceptInvite(
      accept(Email.make("citra@example.com"))
    );

    expect(outcome).toStrictEqual({
      _tag: "CommandRefused",
      reason: "wrong-email",
      permission: null,
    });
    expect(rows(venue.sqlite, "SELECT user_id FROM members")).toHaveLength(1);
    expect(rows(venue.sqlite, "SELECT accepted_at FROM invites")).toStrictEqual(
      [{ accepted_at: null }]
    );
  });

  it("gives the same D1 rows when the alarm writes every Event again", async () => {
    const { d1, venue, roleId } = await setUp();
    const invited = await venue.inviteMember(invite(roleId("Cashier")));
    await venue.acceptInvite(accept());
    await venue.inviteMember(
      invite(roleId("Admin"), {
        email: Email.make("citra@example.com"),
        tokenHash: "b".repeat(64),
      })
    );

    const citraInvite = rows(
      venue.sqlite,
      "SELECT id FROM invites WHERE email = 'citra@example.com'"
    )[0]?.id;

    await venue.revokeInvite(
      new RevokeInvite({
        venueId,
        actorId: ana,
        correlationId: CorrelationId.make("correlation-5"),
        inviteId: InviteId.make(String(citraInvite)),
      })
    );
    const once = d1Rows(d1);

    // As if every delete after a D1 write was lost.
    venue.sqlite.exec(
      "INSERT OR IGNORE INTO d1_behind (event_id) SELECT id FROM events"
    );
    await venue.alarm();
    await venue.alarm();

    expect(invited._tag).toBe("Done");
    expect(d1Rows(d1)).toStrictEqual(once);
  });

  it("lists nothing for a Cashier, who can't invite", async () => {
    const { d1, venue } = await setUp();
    seedMember({
      venueObject: venue.sqlite,
      d1: d1.sqlite,
      venueId,
      userId: budi,
      roleName: "Cashier",
    });

    const outcome = await venue.listInvites(
      new ListInvites({ venueId, actorId: budi })
    );

    expect(outcome).toStrictEqual({
      _tag: "CommandRefused",
      reason: "missing-permission",
      permission: "invite-members",
    });
  });
});
