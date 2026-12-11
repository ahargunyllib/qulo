---
"api": minor
---

Invite a Member and accept the Invite. A Member with the `invite-members` Permission invites an email with any Role of the Venue except Owner at `/venues/:venueId/invites`, sees the pending Invites and revokes them. Qulo emails the link when email is set up, and the inviter can always copy it. The token is stored only as a hash and expires after 7 days. The invitee signs in with the invited email, through a magic link or Google that returns to the Invite, and joins. Wrong email, expired, revoked and used Invites each get a clear message. The VenueObject records `MemberInvited.v1`, `InviteRevoked.v1` and `MemberJoined.v1` and copies Invites and Memberships to D1. A User who is a Member of several Venues picks one on the home page.
