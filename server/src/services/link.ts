// Matches Sonarr's episodes to ours (which follow TVmaze's numbering) so the app knows which ones are downloaded.
// Also holds the title comparison that plex.ts uses. Database only. Called after every Sonarr import, metadata refresh and
// review answer. Titles and dates come from outside sources and often disagree, so an unclear match is never forced.
// Proven: test/phase1.test.ts "unclear matches go to review rather than being assigned".
import { db, nowIso } from '../db.js';
import { closeReview, openReview } from './identity.js';
import { isAired } from './progress.js';

interface SonarrEp {
  sonarr_id: number;
  season: number;
  number: number;
  tvdb_id: string | null;
  has_file: number;
  monitored: number;
  title: string | null;
  overview: string | null;
  air_at_utc: string | null;
  air_date: string | null;
}

interface Ep {
  id: number;
  season: number;
  number: number | null;
  kind: string;
  title: string | null;
  air_date: string | null;
  orphaned: number;
}

// --- Comparing dates and titles ---
// Same number but aired more than a week apart: probably two different episodes, so something else must confirm it.
export const MAX_AIR_DATE_DRIFT_DAYS = 7;

export const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;

/** Episode title reduced for comparison: case, accents, punctuation and "&" don't matter. */
export const titleKey = (t?: string | null) =>
  (t ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/['’`]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

// Placeholder titles say nothing about which episode it is.
const GENERIC = /^(?:episode|chapter|part|ep)\s*\d+$|^(?:tba|tbd|untitled)$/;

/** The title without a trailing part marker, for two-parters one source lists as a single episode. */
const baseKey = (t?: string | null) =>
  titleKey((t ?? '').replace(/\s*(?:\((?:part\s+)?(?:\d+|one|two|three|i{1,3})\)|[-:,]?\s*\bpart\s+(?:\d+|one|two|three|i{1,3})|\bpt\.?\s*\d+)\s*$/i, ''));

/**
 * The one episode with this title, or nothing. An exact title wins; otherwise "Name (2)" or
 * "Name Part 2" matches a single "Name". Two or more candidates is never a match.
 */
export function findByTitle<T extends { title: string | null }>(eps: T[], title?: string | null): T | undefined {
  const key = titleKey(title);
  if (!key || GENERIC.test(key)) return undefined;
  const exact = eps.filter((e) => titleKey(e.title) === key);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const base = baseKey(title);
  if (!base || GENERIC.test(base)) return undefined;
  const loose = eps.filter((e) => baseKey(e.title) === base);
  return loose.length === 1 ? loose[0] : undefined;
}

// True only for a real, matching title. Two placeholders ("Episode 5", "TBA") are not a match.
export const sameTitle = (a?: string | null, b?: string | null) => {
  const k = titleKey(a);
  return !!k && !GENERIC.test(k) && k === titleKey(b);
};

// --- Linking one show ---
/**
 * Copies Sonarr's availability onto our episodes for one show. Touches availability only,
 * never watch history. Sonarr episodes that can't be matched confidently go to review
 * rather than being assigned.
 */
export function linkSonarr(showId: number) {
  db.transaction(() => {
    const show = db.prepare('SELECT metadata_state, trust_numbering FROM shows WHERE id = ?').get(showId) as { metadata_state: string; trust_numbering: number };
    const sonarr = db.prepare('SELECT * FROM sonarr_episodes WHERE show_id = ?').all(showId) as SonarrEp[];
    const at = nowIso();
    // Start from "nothing downloaded" and set it again below, so a file deleted in Sonarr stops showing here.
    db.prepare('UPDATE episodes SET has_file = 0, sonarr_monitored = 0 WHERE show_id = ? AND (has_file = 1 OR sonarr_monitored = 1)').run(showId);

    const insert = db.prepare(`INSERT INTO episodes (show_id, season, number, kind, title, overview, air_at_utc, air_date, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    // MAX: two Sonarr episodes can share one of ours (a two-parter listed once), and either file counts.
    const apply = db.prepare('UPDATE episodes SET has_file = MAX(has_file, ?), sonarr_monitored = MAX(sonarr_monitored, ?), updated_at = ? WHERE id = ?');
    const addTvdb = db.prepare(`INSERT OR IGNORE INTO episode_ids (episode_id, provider, external_id) VALUES (?, 'tvdb', ?)`);
    const link = (epId: number, s: SonarrEp) => {
      apply.run(s.has_file, s.monitored, at, epId);
      if (s.tvdb_id) addTvdb.run(epId, s.tvdb_id);
    };

    const eps = () => db.prepare('SELECT id, season, number, kind, title, air_date, orphaned FROM episodes WHERE show_id = ?').all(showId) as Ep[];
    // Withdrawn (orphaned) episodes are left out of all matching.
    const current = eps();
    const live = current.filter((e) => !e.orphaned);
    const bySlot = new Map(current.filter((e) => !e.orphaned && e.number !== null).map((e) => [`${e.season}:${e.number}`, e]));
    const makeRow = (s: SonarrEp) =>
      Number(insert.run(showId, s.season, s.number, s.season === 0 ? 'special' : 'regular', s.title, s.overview, s.air_at_utc, s.air_date, at, at).lastInsertRowid);

    // No metadata source for this show: Sonarr's list is the best we have.
    // Its titles and dates are kept up to date too ("TBA" until shortly before airing), except on rows that came from TVmaze.
    // Proven: test/phase1.test.ts "a show without metadata follows Sonarr's titles and dates".
    if (show.metadata_state === 'not_found') {
      // A placeholder never replaces a real title, and the two dates change together.
      const fresh = db.prepare(`UPDATE episodes SET title = COALESCE(@title, title), overview = COALESCE(@overview, overview),
        air_at_utc = CASE WHEN @date IS NULL THEN air_at_utc ELSE @at END, air_date = COALESCE(@date, air_date), updated_at = @now
        WHERE id = @id AND (title IS NOT COALESCE(@title, title) OR overview IS NOT COALESCE(@overview, overview)
          OR (@date IS NOT NULL AND (air_date IS NOT @date OR air_at_utc IS NOT @at)))
        AND NOT EXISTS (SELECT 1 FROM episode_ids i WHERE i.episode_id = episodes.id AND i.provider = 'tvmaze')`);
      for (const s of sonarr) {
        const e = bySlot.get(`${s.season}:${s.number}`);
        const real = !!s.title && !GENERIC.test(titleKey(s.title));
        if (e) fresh.run({ title: real || !e.title ? s.title : null, overview: s.overview, at: s.air_at_utc, date: s.air_date, now: at, id: e.id });
        link(e ? e.id : makeRow(s), s);
      }
      return;
    }
    if (show.metadata_state !== 'ok') return; // wait for metadata before assigning anything

    const mismatches: { sonarr: string; reason: string }[] = [];
    const now = new Date();
    for (const s of sonarr) {
      const label = `S${s.season}E${s.number}`;
      if (s.season === 0) {
        // TVmaze files specials inside regular seasons with no number, so only an
        // unambiguous air-date match links them. Otherwise keep Sonarr's own special row.
        const slot = bySlot.get(`0:${s.number}`);
        const candidates = current.filter((e) => e.kind === 'special' && e.number === null && !e.orphaned && e.air_date && e.air_date === s.air_date);
        if (slot) link(slot.id, s);
        else if (candidates.length === 1) link(candidates[0].id, s);
        else link(makeRow(s), s);
        continue;
      }
      const e = bySlot.get(`${s.season}:${s.number}`);
      const drift = !!e && !show.trust_numbering && !!e.air_date && !!s.air_date && daysApart(e.air_date, s.air_date) > MAX_AIR_DATE_DRIFT_DAYS;
      // Same slot and either the dates agree or the titles do (streaming vs TV air dates).
      if (e && (!drift || sameTitle(e.title, s.title))) {
        link(e.id, s);
        continue;
      }
      // Numbered differently, or a two-parter listed once: the one episode with that title.
      const byTitle = findByTitle(live, s.title);
      if (byTitle) {
        link(byTitle.id, s);
        continue;
      }
      if (!e) {
        // An upcoming episode Sonarr lists first isn't a numbering problem; it'll show up.
        if (s.has_file || isAired(s, now)) mismatches.push({ sonarr: label, reason: 'not in TVmaze numbering' });
        continue;
      }
      mismatches.push({ sonarr: label, reason: `aired ${s.air_date} in Sonarr, ${e.air_date} in TVmaze` });
    }

    const key = `episode_mismatch:${showId}`;
    if (mismatches.length) {
      openReview(key, 'episode_mismatch', showId, `${mismatches.length} Sonarr episode(s) don't line up with TVmaze`, { mismatches });
    } else {
      closeReview(key);
    }
  })();
}
