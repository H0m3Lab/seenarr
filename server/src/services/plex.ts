// Plex: the regular sync of watch history, and the webhook that reports a play right away. Plex is only read, never changed.
// Flow for each play: find the show by outside IDs, find the episode, then record the watch. A play that can't be placed
// goes to unmatched_watches with the reason (bonus files and plays of deleted shows are left out). Called by jobs.ts and routes.ts.
// Untrusted: everything Plex sends, file names included, and the whole webhook body.
import { config } from '../config.js';
import { db, nowIso } from '../db.js';
import { fetchRetry, HttpError } from '../http.js';
import { addExternalWatch } from './events.js';
import { addShowIds, createShow, DELETED_REASON, findShowsByIds, isDeletedShow, openReview, type IdSet } from './identity.js';
import { daysApart, findByTitle, MAX_AIR_DATE_DRIFT_DAYS, sameTitle } from './link.js';
import { refreshShow } from './tvmaze.js';

// --- What Plex sends (only the fields used here) ---
interface PlexGuid { id: string }

export interface PlexEpisode {
  ratingKey: string;
  guid?: string;
  title?: string;
  parentIndex?: number;
  index?: number;
  grandparentRatingKey?: string;
  grandparentGuid?: string;
  grandparentTitle?: string;
  originallyAvailableAt?: string;
  viewCount?: number;
  lastViewedAt?: number;
  Guid?: PlexGuid[];
  Media?: { Part?: { file?: string }[] }[];
}

interface PlexShow {
  ratingKey: string;
  guid?: string;
  title?: string;
  Guid?: PlexGuid[];
}

// --- Calling Plex ---
async function get<T>(path: string): Promise<T> {
  if (!config.plexUrl || !config.plexToken) throw new Error('Plex is not configured');
  // The token travels in a header, so it can't end up in a logged URL or error message.
  const url = `${config.plexUrl}${path}`;
  const res = await fetchRetry(url, { headers: { 'X-Plex-Token': config.plexToken, Accept: 'application/json' } }, 120000);
  if (!res.ok) throw new HttpError(res.status, url.split('?')[0]);
  return (await res.json()) as T;
}

// Reads a long list 1000 items at a time until Plex has no more.
async function getAll<T>(path: string): Promise<T[]> {
  const out: T[] = [];
  const join = path.includes('?') ? '&' : '?';
  for (let start = 0; ; start += 1000) {
    const { MediaContainer: m } = await get<{ MediaContainer: { totalSize?: number; Metadata?: T[] } }>(`${path}${join}X-Plex-Container-Start=${start}&X-Plex-Container-Size=1000`);
    out.push(...(m.Metadata ?? []));
    if (!m.Metadata?.length || out.length >= (m.totalSize ?? 0)) return out;
  }
}

export async function testPlex(): Promise<string> {
  const { MediaContainer: m } = await get<{ MediaContainer: { version: string; myPlexSubscription?: boolean } }>('/');
  return `Connected, Plex ${m.version}, Plex Pass ${m.myPlexSubscription ? 'active' : 'not active'}`;
}

// --- Which show is it? ---
// Plex writes outside IDs as "tvdb://12345". This returns the part after the slashes for one provider.
const guidOf = (item: { Guid?: PlexGuid[] }, provider: string) =>
  item.Guid?.find((g) => g.id.startsWith(`${provider}://`))?.id.slice(provider.length + 3);

const showIdSet = (s: PlexShow): IdSet => ({ tvdb: guidOf(s, 'tvdb'), imdb: guidOf(s, 'imdb'), tmdb: guidOf(s, 'tmdb'), plex: s.guid });

type ShowLookup = { showId: number | null; reason: string };
const NOT_TRACKED = 'Show not in the tracker';

// A hold (table plex_holds) marks a Plex show that Plex itself matched wrongly. Nothing from it is recorded automatically.
// Proven: test/phase2.test.ts "a held Plex show records nothing, even with valid episode IDs, until assigned in bulk".
const holdReason = (guid?: string) =>
  guid ? (db.prepare('SELECT reason FROM plex_holds WHERE plex_guid = ?').pluck().get(guid) as string | undefined) : undefined;

/** Which of our shows this Plex show is. External IDs only. Several matches go to review. */
function findShow(s: PlexShow): ShowLookup {
  const held = holdReason(s.guid);
  if (held) return { showId: null, reason: `On hold: ${held}` };
  const { plex: _plex, ...external } = showIdSet(s);
  const matches = findShowsByIds(external);
  if (matches.length > 1) {
    openReview(`plex_conflict:${s.ratingKey}`, 'show_id_conflict', matches[0], `Plex's "${s.title}" matches ${matches.length} different shows`, { matches, ids: external });
    return { showId: null, reason: 'Plex show matches more than one show here' };
  }
  if (matches.length === 1) {
    addShowIds(matches[0], showIdSet(s));
    return { showId: matches[0], reason: '' };
  }
  if (isDeletedShow(showIdSet(s))) return { showId: null, reason: DELETED_REASON };
  return { showId: null, reason: Object.values(external).some(Boolean) ? NOT_TRACKED : 'Plex has no external IDs for this show' };
}

// Proven: test/phase2.test.ts "a show the webhook adds while a sync is running is not added twice" and
// "a show deleted while a sync is running is not brought back".
/**
 * A show gone from Sonarr is still yours: add it by external ID, never by title. Returns whether it was added.
 * A sync and a webhook can both get here for one show, and you can delete one meanwhile, so whether it is really
 * missing is looked up again in the same transaction that adds it. Callers look the show up afresh afterwards.
 */
async function addMissingShow(s: PlexShow): Promise<boolean> {
  if (!guidOf(s, 'tvdb') && !guidOf(s, 'imdb')) return false;
  const { id, added } = db.transaction(() => {
    const look = findShow(s);
    if (look.reason !== NOT_TRACKED) return { id: look.showId, added: false };
    const created = createShow(s.title ?? 'Unknown', 'following');
    addShowIds(created, showIdSet(s));
    return { id: created, added: true };
  })();
  // Also when the other caller added it but hasn't got its episodes yet: this play needs them too.
  const pending = id !== null && db.prepare(`SELECT 1 FROM shows WHERE id = ? AND metadata_state = 'pending'`).get(id);
  if (pending) await refreshShow(id!).catch(() => undefined); // stays 'pending'; the next metadata pass retries
  return added;
}

// --- Clues from the file name ---
const fileOf = (item: PlexEpisode) => item.Media?.[0]?.Part?.[0]?.file ?? '';
const baseName = (file: string) => (file.split(/[\\/]/).pop() ?? '').replace(/\.[a-z0-9]{2,4}$/i, '');

export const EXTRA_REASON = 'Bonus material, not an episode';

/**
 * Panels, featurettes and other bonus files that Plex lists as episodes: an "S04E00" file, or
 * anything inside an Extras/Featurettes folder. Nothing to track, so they're set aside.
 */
export function isExtra(file: string): boolean {
  if (!file) return false;
  const parts = file.split(/[\\/]/);
  if (/(?:^|[ ._-])s\d{1,2}e00(?:[ ._-]|$)/i.test(baseName(file))) return true;
  return parts.slice(0, -1).some((p) => /(?:^|[ ._-])(?:extras|featurettes|bonus|behind[ ._-]the[ ._-]scenes)(?:[ ._-]|$)/i.test(p));
}

// Words that end the title part of a release name: quality, source, codec and similar.
const RELEASE_TAG = /^(?:\d{3,4}p|4k|uhd|hdr|web|webrip|web-dl|webdl|hdtv|bluray|blu-ray|remux|amzn|nf|dsnp|hulu|atvp|hmax|max|pcok|repack|proper|internal|x264|x265|h264|h265|hevc|avc|10bit|ddp?\d.*|dd\+?\d.*|aac.*|eac3.*)$/i;

/** The episode title in a release-style file name: "Show.S16E01.Mysteries.of.the.Pyramid.1080p..." */
export function fileTitle(file: string): string | null {
  const m = /s\d{1,3}e\d{1,3}(?:-?e\d{1,3})*[ ._-]+(.*)$/i.exec(baseName(file));
  if (!m) return null;
  const words: string[] = [];
  for (const w of m[1].split(/[ ._]+/)) {
    if (RELEASE_TAG.test(w.replace(/[()[\]{}]/g, ''))) break;
    words.push(w);
  }
  const t = words.join(' ').trim();
  return t || null;
}

/** Which of the show's episodes the file title, then Plex's own title, names. */
function byTitle(showId: number, item: PlexEpisode, slot?: { id: number; title: string | null }): number | null {
  const fromFile = fileTitle(fileOf(item));
  const eps = db.prepare('SELECT id, title FROM episodes WHERE show_id = ? AND orphaned = 0').all(showId) as { id: number; title: string | null }[];
  for (const t of [fromFile, item.title]) {
    if (!t) continue;
    if (slot && sameTitle(slot.title, t)) return slot.id;
    const hit = findByTitle(eps, t);
    if (hit) return hit.id;
  }
  return null;
}

// --- Which episode is it? ---
// Order: hold, bonus file, the episode's TVDB ID, then season and number (if the air dates disagree,
// the title decides), then title alone.
/** Place a Plex episode on one of ours, or explain why it can't be placed. */
function matchEpisode(item: PlexEpisode, showId: number | null): { episodeId: number | null; showId: number | null; reason: string } {
  // Checked first: a held show's episode IDs are exactly what can't be trusted.
  const held = holdReason(item.grandparentGuid);
  if (held) return { episodeId: null, showId: null, reason: `On hold: ${held}` };
  if (isExtra(fileOf(item))) return { episodeId: null, showId, reason: EXTRA_REASON };
  const tvdb = guidOf(item, 'tvdb');
  if (tvdb) {
    const hit = db.prepare(`SELECT e.id, e.show_id FROM episode_ids i JOIN episodes e ON e.id = i.episode_id WHERE i.provider = 'tvdb' AND i.external_id = ?`).get(tvdb) as { id: number; show_id: number } | undefined;
    if (hit) {
      if (showId !== null && hit.show_id !== showId) return { episodeId: null, showId, reason: 'Episode ID points at a different show' };
      return { episodeId: hit.id, showId: hit.show_id, reason: '' };
    }
  }
  if (showId === null) return { episodeId: null, showId: null, reason: NOT_TRACKED };

  const show = db.prepare('SELECT metadata_state, trust_numbering FROM shows WHERE id = ?').get(showId) as { metadata_state: string; trust_numbering: number };
  if (show.metadata_state !== 'ok' && show.metadata_state !== 'not_found') return { episodeId: null, showId, reason: 'Show needs review or has no episode list yet' };

  const season = item.parentIndex;
  const number = item.index;
  if (season === undefined || number === undefined) return { episodeId: null, showId, reason: 'Plex has no season or episode number' };

  const slot = db.prepare('SELECT id, title, air_date FROM episodes WHERE show_id = ? AND season = ? AND number = ? AND orphaned = 0').get(showId, season, number) as { id: number; title: string | null; air_date: string | null } | undefined;
  if (slot) {
    const aired = item.originallyAvailableAt;
    if (!show.trust_numbering && aired && slot.air_date && daysApart(aired, slot.air_date) > MAX_AIR_DATE_DRIFT_DAYS) {
      // Dates disagree (often streaming vs TV air dates): the file's or Plex's title decides.
      const named = byTitle(showId, item, slot);
      if (named !== null) return { episodeId: named, showId, reason: '' };
      return { episodeId: null, showId, reason: `Aired ${aired} in Plex, ${slot.air_date} in TVmaze` };
    }
    if (tvdb) db.prepare(`INSERT OR IGNORE INTO episode_ids (episode_id, provider, external_id) VALUES (?, 'tvdb', ?)`).run(slot.id, tvdb);
    return { episodeId: slot.id, showId, reason: '' };
  }
  if (season === 0 && item.originallyAvailableAt) {
    // TVmaze files specials inside regular seasons with no number; only a unique date links one.
    const candidates = db.prepare(`SELECT id FROM episodes WHERE show_id = ? AND kind = 'special' AND number IS NULL AND orphaned = 0 AND air_date = ?`).pluck().all(showId, item.originallyAvailableAt) as number[];
    if (candidates.length === 1) return { episodeId: candidates[0], showId, reason: '' };
  }
  const named = byTitle(showId, item);
  if (named !== null) return { episodeId: named, showId, reason: '' };
  return { episodeId: null, showId, reason: `No S${season}E${number} in this show's episode list` };
}

// --- Recording plays ---
// What Plex said about the play, stored with the watch so a wrong match can be traced later.
const rawRef = (item: PlexEpisode, showTitle?: string) => ({
  ratingKey: item.ratingKey,
  guid: item.guid,
  show: showTitle ?? item.grandparentTitle,
  season: item.parentIndex,
  number: item.index,
  title: item.title,
  aired: item.originallyAvailableAt,
  guids: item.Guid?.map((g) => g.id),
  showRatingKey: item.grandparentRatingKey,
});

// viewCount and lastViewedAt on an episode belong to the account behind the token: the server owner, account 1. For any other
// account only the play history says who watched. It cannot tell that someone marked an episode unwatched later.
// Proven: test/plex-account.test.ts
const ownerAccount = config.plexAccountId === 1;

const toIso = (unixSeconds: number) => new Date(unixSeconds * 1000).toISOString();
// Same account, episode and time give the same key, so reading a play twice adds one watch.
const watchKey = (episodeId: number, viewedAt: number) => `${config.plexAccountId}:${episodeId}:${viewedAt}`;

/** Record one play: as a watch if it can be placed, otherwise kept in the unmatched list. */
function recordPlay(item: PlexEpisode, viewedAt: number, showId: number | null, reasonIfNoShow: string): 'added' | 'known' | 'unmatched' {
  // Plays of a show you deleted are left alone, not queued for review.
  if (showId === null && reasonIfNoShow === DELETED_REASON) return 'known';
  const match = matchEpisode(item, showId);
  const sourceKey = `${item.guid ?? item.ratingKey}:${viewedAt}`;
  const prior = db.prepare(`SELECT status, episode_id FROM unmatched_watches WHERE source = 'plex' AND source_key = ?`).get(sourceKey) as { status: string; episode_id: number | null } | undefined;
  if (prior?.status === 'dismissed') return 'known';
  // Bonus files are never queued; one queued before this rule existed is set aside.
  if (match.reason === EXTRA_REASON && !prior?.episode_id) {
    if (prior) db.prepare(`UPDATE unmatched_watches SET status = 'dismissed', reason = ?, updated_at = ? WHERE source = 'plex' AND source_key = ?`).run(EXTRA_REASON, nowIso(), sourceKey);
    return 'known';
  }
  // Your own assignment beats automatic matching.
  const episodeId = prior?.episode_id ?? match.episodeId;
  if (episodeId !== null) {
    const added = addExternalWatch({ episodeId, source: 'plex', key: watchKey(episodeId, viewedAt), occurredAt: toIso(viewedAt), raw: rawRef(item) });
    if (prior) db.prepare(`UPDATE unmatched_watches SET status = 'matched', episode_id = ?, updated_at = ? WHERE source = 'plex' AND source_key = ?`).run(episodeId, nowIso(), sourceKey);
    return added ? 'added' : 'known';
  }
  const reason = match.showId === null && reasonIfNoShow && !match.reason.startsWith('On hold') ? reasonIfNoShow : match.reason;
  db.prepare(`INSERT INTO unmatched_watches (source, source_key, show_id, reason, occurred_at_utc, payload, created_at, updated_at)
      VALUES ('plex', ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, source_key) DO UPDATE SET show_id = excluded.show_id, reason = excluded.reason, payload = excluded.payload, updated_at = excluded.updated_at`)
    .run(sourceKey, match.showId, reason, toIso(viewedAt), JSON.stringify({ item }), nowIso(), nowIso());
  return 'unmatched';
}

// --- Placing by hand (Review page) ---
/** Assign an unmatched watch by hand. The watch is recorded under its original date. */
export function assignUnmatched(id: number, episodeId: number): boolean {
  return db.transaction(() => {
    const row = db.prepare(`SELECT source, source_key, occurred_at_utc, payload FROM unmatched_watches WHERE id = ?`).get(id) as { source: 'plex' | 'trakt'; source_key: string; occurred_at_utc: string | null; payload: string } | undefined;
    if (!row || !db.prepare('SELECT 1 FROM episodes WHERE id = ?').get(episodeId)) return false;
    const viewedAt = row.occurred_at_utc ? Date.parse(row.occurred_at_utc) / 1000 : 0;
    const { item } = JSON.parse(row.payload) as { item: PlexEpisode };
    addExternalWatch({ episodeId, source: row.source, key: `${config.plexAccountId}:${episodeId}:${viewedAt}`, occurredAt: row.occurred_at_utc, raw: { ...rawRef(item), assignedByHand: true } });
    db.prepare(`UPDATE unmatched_watches SET status = 'matched', episode_id = ?, updated_at = ? WHERE id = ?`).run(episodeId, nowIso(), id);
    return true;
  })();
}

/**
 * Send a group of unplaced watches to another show, by the same season and episode number.
 * Rows with no such episode there stay open, so nothing is forced.
 */
export function bulkAssign(ids: number[], showId: number): { assigned: number; skipped: number } {
  return db.transaction(() => {
    const row = db.prepare(`SELECT payload FROM unmatched_watches WHERE id = ? AND status = 'open'`).pluck();
    const slot = db.prepare('SELECT id FROM episodes WHERE show_id = ? AND season = ? AND number = ? AND orphaned = 0').pluck();
    let assigned = 0;
    let skipped = 0;
    for (const id of ids) {
      const payload = row.get(id) as string | undefined;
      if (!payload) {
        skipped++;
        continue;
      }
      const { item } = JSON.parse(payload) as { item: PlexEpisode };
      const episodeId = slot.get(showId, item.parentIndex, item.index) as number | undefined;
      if (episodeId !== undefined && assignUnmatched(id, episodeId)) assigned++;
      else skipped++;
    }
    return { assigned, skipped };
  })();
}

// --- The regular sync ---
/**
 * Full reconciliation. Merges only: Plex losing a file, or showing an episode as unwatched,
 * never changes history. For the server owner "watched" means viewCount > 0, because Plex keeps lastViewedAt on
 * episodes that have since been marked unwatched there; for any other account it means a play in the history.
 */
export async function syncPlex() {
  const { MediaContainer: lib } = await get<{ MediaContainer: { Directory?: { key: string; type: string }[] } }>('/library/sections');
  const sections = (lib.Directory ?? []).filter((d) => d.type === 'show');
  const shows: PlexShow[] = [];
  const episodes: PlexEpisode[] = [];
  const plays = new Map<string, Set<number>>();
  // Everything is read before anything is written, so a failure part-way changes nothing.
  for (const s of sections) {
    shows.push(...(await getAll<PlexShow>(`/library/sections/${s.key}/all?type=2&includeGuids=1`)));
    episodes.push(...(await getAll<PlexEpisode>(`/library/sections/${s.key}/all?type=4&includeGuids=1`)));
    const history = await getAll<{ ratingKey?: string; viewedAt?: number }>(`/status/sessions/history/all?accountID=${config.plexAccountId}&librarySectionID=${s.key}`);
    for (const h of history) {
      if (!h.ratingKey || !h.viewedAt) continue;
      const set = plays.get(h.ratingKey);
      if (set) set.add(h.viewedAt);
      else plays.set(h.ratingKey, new Set([h.viewedAt]));
    }
  }
  // An empty answer is far more likely a Plex fault than a real wipe.
  // Proven: test/phase2.test.ts "an empty Plex library changes nothing, and Plex being down fails cleanly".
  const known = db.prepare('SELECT COUNT(*) FROM episodes WHERE in_plex = 1').pluck().get() as number;
  if (episodes.length === 0 && known > 0) throw new Error(`Plex returned no episodes but ${known} were known; changing nothing`);

  const watched = ownerAccount ? episodes.filter((e) => (e.viewCount ?? 0) > 0 && e.lastViewedAt) : episodes.filter((e) => plays.has(e.ratingKey));
  const showByKey = new Map(shows.map((s) => [s.ratingKey, s]));
  const lookups = new Map<string, ShowLookup>();
  const lookUpShows = db.transaction(() => {
    for (const s of shows) lookups.set(s.ratingKey, findShow(s));
  });
  lookUpShows();

  // Add shows you watched that aren't here yet. This waits on TVmaze, so it happens outside the big transaction below.
  let showsAdded = 0;
  for (const key of new Set(watched.map((e) => e.grandparentRatingKey ?? ''))) {
    const s = showByKey.get(key);
    if (!s || lookups.get(key)?.reason !== NOT_TRACKED) continue;
    if (await addMissingShow(s)) showsAdded++;
  }

  const counts = { sections: sections.length, episodes: episodes.length, watched: watched.length, showsAdded, added: 0, known: 0, unmatched: 0, inPlex: 0, retried: 0 };
  db.transaction(() => {
    lookUpShows(); // again: shows were added above, and a webhook or you may have changed some during the waiting
    db.prepare('UPDATE episodes SET in_plex = 0 WHERE in_plex = 1').run();
    const setInPlex = db.prepare('UPDATE episodes SET in_plex = 1 WHERE id = ?');
    const assignedEpisode = db.prepare(`SELECT episode_id FROM unmatched_watches WHERE source = 'plex' AND status = 'matched' AND source_key LIKE ? ESCAPE '\\' LIMIT 1`).pluck();
    for (const e of episodes) {
      const look = lookups.get(e.grandparentRatingKey ?? '');
      const m = matchEpisode(e, look?.showId ?? null);
      // An episode you assigned by hand is available through that same Plex item.
      const assigned = m.episodeId ?? (assignedEpisode.get(`${String(e.guid ?? e.ratingKey).replace(/[\\%_]/g, '\\$&')}:%`) as number | undefined) ?? null;
      if (assigned !== null) {
        setInPlex.run(assigned);
        counts.inPlex++;
      }
    }
    // Each episode can have several plays. For the owner, Plex's "last viewed" is added in case the play history lacks it.
    for (const e of watched) {
      const look = lookups.get(e.grandparentRatingKey ?? '');
      const times = new Set(plays.get(e.ratingKey) ?? []);
      if (ownerAccount) times.add(e.lastViewedAt!);
      for (const t of times) counts[recordPlay(e, t, look?.showId ?? null, look?.reason ?? NOT_TRACKED)]++;
    }
    // Watches kept from earlier runs, including items Plex no longer has.
    const open = db.prepare(`SELECT source_key, occurred_at_utc, payload, show_id, reason FROM unmatched_watches WHERE source = 'plex' AND status = 'open'`).all() as { source_key: string; occurred_at_utc: string; payload: string; show_id: number | null; reason: string }[];
    for (const row of open) {
      const { item } = JSON.parse(row.payload) as { item: PlexEpisode };
      if (recordPlay(item, Date.parse(row.occurred_at_utc) / 1000, row.show_id, row.reason.startsWith('On hold') ? '' : row.reason) !== 'unmatched') counts.retried++;
    }
  })();
  counts.unmatched = db.prepare(`SELECT COUNT(*) FROM unmatched_watches WHERE source = 'plex' AND status = 'open'`).pluck().get() as number;
  return counts;
}

// --- The webhook ---
export interface PlexWebhook {
  event?: string;
  Account?: { id?: number };
  Metadata?: { type?: string; ratingKey?: string };
}

/** Plex posts multipart/form-data, with JSON in a "payload" part and sometimes a thumbnail. */
export function parseWebhook(body: Buffer, contentType: string): PlexWebhook | null {
  const boundary = /boundary="?([^";]+)"?/.exec(contentType)?.[1];
  if (!boundary) return null;
  const nameAt = body.indexOf('name="payload"');
  if (nameAt < 0) return null;
  const start = body.indexOf('\r\n\r\n', nameAt);
  if (start < 0) return null;
  const end = body.indexOf(`\r\n--${boundary}`, start);
  try {
    return JSON.parse(body.subarray(start + 4, end < 0 ? undefined : end).toString('utf8')) as PlexWebhook;
  } catch {
    return null;
  }
}

// Proven for other accounts, other events and repeats: test/phase2.test.ts "webhook: only your scrobbles count, it records
// the same key as reconciliation, archived stays".
/**
 * The webhook is only a prompt: the watch details are re-read from Plex, so it records the
 * same key reconciliation would and a spoofed or repeated call can't invent a date.
 */
export async function handleWebhook(hook: PlexWebhook): Promise<'ignored' | 'added' | 'known' | 'unmatched' | 'not_watched'> {
  if (hook.event !== 'media.scrobble' || hook.Metadata?.type !== 'episode' || !hook.Metadata.ratingKey) return 'ignored';
  if (hook.Account?.id !== config.plexAccountId) return 'ignored';
  // The key comes from the request: encoded, so it can't point at another Plex address. (untested)
  const key = encodeURIComponent(hook.Metadata.ratingKey);
  const { MediaContainer: m } = await get<{ MediaContainer: { Metadata?: PlexEpisode[] } }>(`/library/metadata/${key}?includeGuids=1`);
  const item = m.Metadata?.[0];
  let viewedAt = ownerAccount && item?.viewCount ? item.lastViewedAt : undefined;
  if (item && !ownerAccount) {
    const { MediaContainer: h } = await get<{ MediaContainer: { Metadata?: { ratingKey?: string; viewedAt?: number }[] } }>(`/status/sessions/history/all?accountID=${config.plexAccountId}&metadataItemID=${key}`);
    // checked here too: a Plex that ignores the filter would hand us the last play of some other episode
    viewedAt = Math.max(0, ...(h.Metadata ?? []).filter((x) => String(x.ratingKey) === String(item.ratingKey)).map((x) => x.viewedAt ?? 0)) || undefined;
  }
  if (!item || !viewedAt) return 'not_watched'; // reconciliation picks it up
  const { MediaContainer: g } = await get<{ MediaContainer: { Metadata?: PlexShow[] } }>(`/library/metadata/${encodeURIComponent(item.grandparentRatingKey ?? '')}?includeGuids=1`);
  const show = g.Metadata?.[0];
  if (show && db.transaction(() => findShow(show))().reason === NOT_TRACKED) await addMissingShow(show);
  return db.transaction(() => {
    const look: ShowLookup = show ? findShow(show) : { showId: null, reason: NOT_TRACKED };
    const result = recordPlay(item, viewedAt, look.showId, look.reason);
    const m2 = matchEpisode(item, look.showId);
    if (m2.episodeId !== null) db.prepare('UPDATE episodes SET in_plex = 1 WHERE id = ?').run(m2.episodeId);
    return result;
  })();
}
