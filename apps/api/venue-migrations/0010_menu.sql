-- The Venue's Menu categories and Menu items (ADR 0002). Only the VenueObject
-- reads them, so D1 has no copy (ADR 0007). Removing one archives it: the row
-- stays, so past Orders still name their Menu items, and `archived_at` hides
-- it from the Menu and the pickers. An Order copies its Menu item's price when
-- it is added, so a new price never changes an Order. A Venue starts with
-- none. Append-only once merged.

CREATE TABLE menu_categories (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  -- The Menu's order, first to last, among the active Menu categories. An
  -- archived one keeps its last position, which nothing reads.
  position     INTEGER NOT NULL,
  created_at   TEXT NOT NULL,
  archived_at  TEXT
);
CREATE INDEX menu_categories_active ON menu_categories (position)
  WHERE archived_at IS NULL;

CREATE TABLE menu_items (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  menu_category_id  TEXT NOT NULL REFERENCES menu_categories (id),
  -- Whole rupiah.
  price             INTEGER NOT NULL,
  -- 1 when it can be ordered, 0 while it is sold out.
  available         INTEGER NOT NULL DEFAULT 1,
  -- The Menu's order, first to last, among the active Menu items. Each Menu
  -- category shows its items in this order. An archived one keeps its last
  -- position, which nothing reads.
  position          INTEGER NOT NULL,
  created_at        TEXT NOT NULL,
  archived_at       TEXT
);
CREATE INDEX menu_items_active ON menu_items (menu_category_id, position)
  WHERE archived_at IS NULL;
