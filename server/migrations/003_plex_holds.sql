-- Plex shows matched to the wrong show in Plex itself. Their episode IDs can't be trusted,
-- so nothing from them is recorded automatically; plays wait for assignment by hand.
CREATE TABLE plex_holds (
  plex_guid TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
-- (Two rows of one private library used to be added here; see 006.)
