-- Migration 003 used to put two Plex shows on hold for everyone; they were only wrong in one Plex library. New installs no
-- longer get them (003 was edited for that, the one exception to "never edit an applied migration"; the runner goes by name, so
-- nothing runs twice). Here they go, except where plays from that show wait under the hold or were placed by hand.
DELETE FROM plex_holds
WHERE plex_guid IN ('plex://show/5d9c080c2192ba001f305de0', 'plex://show/5d9c084ce98e47001eb0c0b7')
  AND created_at = '2026-11-02T00:00:00.000Z'
  AND NOT EXISTS (SELECT 1 FROM unmatched_watches u WHERE u.source = 'plex' AND u.reason = 'On hold: ' || plex_holds.reason);
