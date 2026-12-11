-- Which Event last saved each Role's row, so a repeated or late write of an
-- older RoleSaved.v1 never undoes a newer one (ADR 0007). Event ids are
-- UUIDv7, so they sort by time. A Role from VenueCreated has ''.

ALTER TABLE roles ADD COLUMN saved_by TEXT NOT NULL DEFAULT '';
