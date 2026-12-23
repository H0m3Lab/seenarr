// The HTTP API, all under /api/v1. index.ts registers it; the web app (web/src) and the Plex webhook call it.
// It checks who is asking and that the input is valid, then hands over to services/. All request data is untrusted.
//
// Who may call what (decided in one hook; the webhook checks its own secret):
//   /health, /api/v1/health  anyone
//   /login, /setup           anyone; rate limited; set-up works only while there is no login
//   /webhooks/plex/:secret   anyone who knows the secret in the URL
//   everything else          a signed-in session, plus the X-TV-Tracker header for anything but GET
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import { verify } from '@node-rs/argon2';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from './config.js';
import { db, getSetting, nowIso, setSetting } from './db.js';
import { createLogin, currentLogin, MIN_PASSWORD } from './login.js';
import { deleteShow } from './services/delete.js';
import { applyPrime, linkPrimeShow, listImportFiles, previewPrime } from './services/prime.js';
import { applyTrakt, listTraktExports, previewTrakt } from './services/trakt.js';
import { correctWatchDate, setWatched, type WatchDate } from './services/events.js';
import { addShowIds, closeReview, getShowIds } from './services/identity.js';
import { isBusy, minutesFor, runJob } from './services/jobs.js';
import { linkSonarr } from './services/link.js';
import { assignUnmatched, bulkAssign, handleWebhook, parseWebhook, testPlex } from './services/plex.js';
import { allSummaries, dashboard, episodesForShow, isAired, markShowsWatched, summarise, type ShowRow } from './services/progress.js';
import { testSonarr } from './services/sonarr.js';
import { addShow, refreshShow, searchShows, testTvmaze } from './services/tvmaze.js';

// --- Constants and small helpers ---
export const WEBHOOK_PREFIX = '/api/v1/webhooks/';
const SOURCES = ['sonarr', 'metadata', 'plex'] as const;
const COOKIE = 'tv_session';
const SESSION_DAYS = 30;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// --- Sessions ---
// The cookie holds a random token; the database holds only its hash, so a leaked database copy can't be used to sign in.
// Unknown or expired tokens give false.
function validSession(req: FastifyRequest): boolean {
  const token = req.cookies[COOKIE];
  if (!token) return false;
  const expires = db.prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').pluck().get(sha(token)) as string | undefined;
  return !!expires && expires > nowIso();
}

// An error that index.ts turns into this status and message. The visitor sees the message, so keep secrets out of it.
const fail = (status: number, message: string) => Object.assign(new Error(message), { statusCode: status });

// --- Shared input rules ---
// A watch date may be up to a day ahead, because "today" in the visitor's time zone can already be tomorrow in UTC.
// A date far in the future would outrank every real watch in lists sorted by date. (untested)
const pastDate = z.string().datetime().refine((v) => Date.parse(v) <= Date.now() + 86400000, 'Date is in the future');
const dateInput = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('now') }),
  z.object({ mode: z.literal('unknown') }),
  z.object({ mode: z.literal('date'), at: pastDate }),
]);

/** True for any URL that reaches a webhook route (decoded, any case): its path holds the secret. */
export function isWebhookUrl(raw: string): boolean {
  let p = raw;
  try { p = decodeURIComponent(raw); } catch { /* malformed escapes: check the raw text */ }
  return p.toLowerCase().includes('/webhooks/');
}

// Signs everyone out when the password changed: compares a fingerprint of the current hash with the stored one, and
// returns true when it cleared the sessions. Runs at start (the environment may hold a new password) and after set-up.
// Proven: test/audit-claude.test.ts "a password change signs everyone out".
// Before 0.2.6 a stolen cookie kept working for up to 30 days after a password change (Claude audit 2026-12-09).
export function endSessionsIfPasswordChanged(passwordHash: string = currentLogin()?.passwordHash ?? '') {
  const mark = sha('seenarr-password:' + passwordHash);
  if (getSetting('session_password_mark', '') === mark) return false;
  db.prepare('DELETE FROM sessions').run();
  setSetting('session_password_mark', mark);
  return true;
}

// --- All routes ---
export function registerRoutes(app: FastifyInstance) {
  const PUBLIC = new Set(['/api/v1/health', '/api/v1/login', '/api/v1/setup']);
  endSessionsIfPasswordChanged();

  // --- Login and cross-site check, before every handler ---
  // Proven: test/auth.test.ts "every spelling of an /api/ route needs a login" and
  // test/audit-claude.test.ts "a signed-in POST without the x-tv-tracker header is refused".
  app.addHook('onRequest', async (req) => {
    // Decide on the route the router matched, never on the raw URL: the router decodes the path, so
    // "/%61pi/v1/shows" reaches /api/v1/shows while its raw text does not start with "/api/" (login bypass).
    // Requests that match no route get the 404 / web app fallback and never reach an API handler.
    const route = req.routeOptions.url;
    if (route === undefined) return;
    if (!route.startsWith('/api/') || PUBLIC.has(route) || route.startsWith(WEBHOOK_PREFIX)) return;
    if (!validSession(req)) throw fail(401, 'Not signed in');
    // A custom header can't be sent cross-site without CORS, which we don't enable.
    if (req.method !== 'GET' && req.headers['x-tv-tracker'] !== '1') throw fail(403, 'Missing request header');
  });

  // --- Plex webhook ---
  // Proven: test/audit-agy.test.ts "a wrong webhook secret is refused before the body is read".
  // Plex can't sign in, so the unguessable URL is the credential. It is kept out of the logs.
  // The secret is checked in onRequest, before the (up to 20 MB) body is read: a wrong URL costs nothing.
  const webhookSecretOk = async (req: FastifyRequest) => {
    const given = Buffer.from((req.params as { secret: string }).secret);
    const expected = Buffer.from(config.plexWebhookSecret);
    if (!expected.length || given.length !== expected.length || !timingSafeEqual(given, expected)) throw fail(404, 'Not found');
  };
  app.post('/api/v1/webhooks/plex/:secret', { bodyLimit: 20 * 1024 * 1024, onRequest: webhookSecretOk, config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    const hook = parseWebhook(req.body as Buffer, String(req.headers['content-type'] ?? ''));
    if (!hook) throw fail(400, 'Unreadable payload');
    setSetting('plex_webhook_last_seen', nowIso());
    // Answer straight away; a failure here is caught by the next reconciliation.
    void handleWebhook(hook)
      .then((result) => {
        if (result === 'ignored') return;
        db.prepare(`INSERT INTO sync_runs (source, started_at, finished_at, status, summary) VALUES ('plex-webhook', ?, ?, 'ok', ?)`).run(nowIso(), nowIso(), JSON.stringify({ result }));
      })
      .catch((err: Error) => {
        // this handler must never throw itself (a busy database here was an unhandled rejection = the process exits)
        try {
          db.prepare(`INSERT INTO sync_runs (source, started_at, finished_at, status, error) VALUES ('plex-webhook', ?, ?, 'error', ?)`).run(nowIso(), nowIso(), err.message);
        } catch (e) { app.log.error({ err: e }, 'could not record a failed Plex webhook'); }
      });
    return reply.code(200).send({ ok: true });
  });

  // --- Health and login ---
  // Health is used by the Docker health check. It reads the database, so it fails when the database can't be read.
  const health = async () => {
    db.prepare('SELECT 1').get();
    return { ok: true };
  };
  app.get('/health', health);          // the address all our apps share
  app.get('/api/v1/health', health);   // the older one, kept for monitors that use it

  // Signed in: store a new session (clearing out old ones) and hand the token over in a cookie page scripts can't read.
  const startSession = (req: FastifyRequest, reply: FastifyReply) => {
    const token = randomBytes(32).toString('base64url');
    const expires = new Date(Date.now() + SESSION_DAYS * 86400000);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(nowIso());
    db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)').run(sha(token), nowIso(), expires.toISOString());
    reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.cookieSecure || req.protocol === 'https', expires });
  };
  const attempts = { config: { rateLimit: { max: 10, timeWindow: '15 minutes' } } };

  // --- First set-up: the first visitor creates the login ---
  // By design anyone who can reach a new install can claim it, so the README says to do it right away. A web page from
  // elsewhere can't: it can't send the x-tv-tracker header, and hostguard.ts stops made-up host names.
  // Proven: test/setup.test.ts.
  app.get('/api/v1/setup', async () => ({ needed: currentLogin() === null, minLength: MIN_PASSWORD }));
  app.post('/api/v1/setup', attempts, async (req, reply) => {
    if (req.headers['x-tv-tracker'] !== '1') throw fail(403, 'Missing request header');
    if (currentLogin()) throw fail(409, 'A login already exists. Sign in instead.');
    const b = z.object({ username: z.string().max(200), password: z.string().max(1000), password2: z.string().max(1000) }).parse(req.body);
    const username = b.username.trim();
    if (!/^[\w.@-]{1,64}$/.test(username)) throw fail(400, 'Username: 1 to 64 letters, digits, dot, dash, underscore or @');
    if (b.password.length < MIN_PASSWORD) throw fail(400, `The password needs at least ${MIN_PASSWORD} characters`);
    if (b.password !== b.password2) throw fail(400, 'The two passwords are different');
    if (!(await createLogin(username, b.password))) throw fail(409, 'A login already exists. Sign in instead.');
    endSessionsIfPasswordChanged();
    startSession(req, reply);
    return { ok: true };
  });

  // The limit keys on req.ip: correct only because X-Forwarded-For is believed solely from the proxy IPs/CIDRs
  // listed in TRUST_PROXY (config.ts refuses 'true' and hop counts). Proven: test/trustproxy.test.ts
  app.post('/api/v1/login', attempts, async (req, reply) => {
    // The length caps keep someone from making the slow hash work on huge input.
    const { username, password } = z
      .object({ username: z.string().min(1).max(200), password: z.string().min(1).max(1000) })
      .parse(req.body);
    const login = currentLogin();
    if (!login) throw fail(409, 'There is no login yet. Reload the page to create it.');
    // Always run the hash check so a wrong username takes as long as a wrong password.
    const given = sha(username.trim().toLowerCase());
    const userOk = timingSafeEqual(Buffer.from(given), Buffer.from(sha(login.username.toLowerCase())));
    const passOk = await verify(login.passwordHash, password);
    if (!userOk || !passOk) throw fail(401, 'Wrong username or password');
    startSession(req, reply);
    return { ok: true };
  });

  // Ends this session on the server too, so a copied cookie stops working.
  app.post('/api/v1/logout', async (req, reply) => {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(req.cookies[COOKIE] ?? ''));
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  // --- Reading shows ---
  // /me does nothing itself. The web app calls it to find out whether it is signed in (401 from the hook if not).
  app.get('/api/v1/me', async () => ({ ok: true }));
  app.get('/api/v1/dashboard', async () => dashboard());
  app.get('/api/v1/shows', async () => allSummaries());

  // One show with its progress, outside IDs and every episode, withdrawn (orphaned) ones included.
  app.get('/api/v1/shows/:id', async (req) => {
    const id = z.coerce.number().int().parse((req.params as { id: string }).id);
    const show = db.prepare('SELECT * FROM shows WHERE id = ?').get(id) as ShowRow | undefined;
    if (!show) throw fail(404, 'No such show');
    const eps = episodesForShow(id);
    const now = new Date();
    return {
      ...summarise(show, eps, now),
      externalIds: getShowIds(id),
      // every event counts, unwatched ones too: this is what a delete would remove
      historyEvents: db.prepare('SELECT COUNT(*) FROM watch_events WHERE episode_id IN (SELECT id FROM episodes WHERE show_id = ?)').pluck().get(id) as number,
      episodes: eps.map((e) => ({ ...e, aired: isAired(e, now) })),
    };
  });

  // --- Imports ---
  // The file and folder patterns allow no slashes, so a name can't point outside the imports folder. (untested)
  // Preview only reads; apply saves a database copy first and then adds watches (services/prime.ts, services/trakt.ts).
  // Imports from history files saved in DATA_DIR/imports. Run only from the Import page.
  const importFile = z.object({ file: z.string().regex(/^[\w.-]+\.json$/) });
  app.get('/api/v1/imports', async () => listImportFiles());
  app.post('/api/v1/imports/prime/preview', async (req) => {
    const { file } = importFile.parse(req.body);
    try {
      return await previewPrime(file);
    } catch (err) {
      throw fail(400, (err as Error).message);
    }
  });
  app.post('/api/v1/imports/prime/apply', async (req) => {
    const { file } = importFile.parse(req.body);
    try {
      return await applyPrime(file);
    } catch (err) {
      throw fail(400, (err as Error).message);
    }
  });
  const traktFolder = z.object({ folder: z.string().regex(/^trakt[\w.-]*$/) });
  app.get('/api/v1/imports/trakt', async () => listTraktExports());
  app.post('/api/v1/imports/trakt/preview', async (req) => {
    const { folder } = traktFolder.parse(req.body);
    try {
      return previewTrakt(folder);
    } catch (err) {
      throw fail(400, (err as Error).message);
    }
  });
  app.post('/api/v1/imports/trakt/apply', async (req) => {
    const { folder } = traktFolder.parse(req.body);
    try {
      return await applyTrakt(folder);
    } catch (err) {
      throw fail(400, (err as Error).message);
    }
  });

  // Point an Amazon show name at a show here: an existing one, or one added from TVmaze now.
  app.post('/api/v1/imports/prime/link', async (req) => {
    const b = z.object({ primeShow: z.string().min(1).max(300), showId: z.number().int().positive().optional(), tvmazeId: z.number().int().positive().optional() })
      .refine((v) => !!v.showId !== !!v.tvmazeId, 'Give a show or a TVmaze ID').parse(req.body);
    let showId = b.showId;
    if (b.tvmazeId) {
      try {
        showId = (await addShow(b.tvmazeId)).showId;
      } catch (err) {
        throw fail(502, (err as Error).message);
      }
    }
    try {
      linkPrimeShow(b.primeShow, showId!);
    } catch (err) {
      throw fail(404, (err as Error).message);
    }
    return { showId };
  });

  // --- Changing shows ---
  // The only way a show is ever deleted: your click in the web app, confirmed. No sync or job calls this.
  app.delete('/api/v1/shows/:id', async (req) => {
    const id = z.coerce.number().int().parse((req.params as { id: string }).id);
    z.object({ confirm: z.literal(true) }).parse(req.body);
    const result = deleteShow(id);
    if (!result) throw fail(404, 'No such show');
    return result;
  });

  // Follow, archive or un-follow many shows at once. All of them change, or none do.
  app.post('/api/v1/shows/tracking', async (req) => {
    const b = z.object({ ids: z.array(z.number().int()).min(1).max(5000), state: z.enum(['discovered', 'following', 'archived']) }).parse(req.body);
    const update = db.prepare('UPDATE shows SET tracking_state = ?, updated_at = ? WHERE id = ?');
    db.transaction(() => {
      for (const id of b.ids) update.run(b.state, nowIso(), id);
    })();
    return { ok: true };
  });

  // Search TVmaze and add from it. 502 means TVmaze failed, not Seenarr.
  app.get('/api/v1/search', async (req) => {
    const { q } = z.object({ q: z.string().trim().min(1).max(200) }).parse(req.query);
    try {
      return await searchShows(q);
    } catch {
      throw fail(502, "Can't reach TVmaze right now");
    }
  });

  app.post('/api/v1/shows', async (req) => {
    const { tvmazeId } = z.object({ tvmazeId: z.number().int().positive() }).parse(req.body);
    try {
      return await addShow(tvmazeId);
    } catch (err) {
      throw fail(502, (err as Error).message);
    }
  });

  // Fetch one show from TVmaze now instead of waiting for the next metadata pass.
  app.post('/api/v1/shows/:id/refresh', async (req) => {
    const id = z.coerce.number().int().parse((req.params as { id: string }).id);
    try {
      return { result: await refreshShow(id) };
    } catch (err) {
      throw fail(502, (err as Error).message);
    }
  });

  // --- Marking watched ---
  // These add events to the history and never erase any (services/events.ts). One episode defaults to "now";
  // seasons and whole shows default to "date unknown", since a bulk click rarely says when you watched.
  app.post('/api/v1/episodes/:id/watched', async (req) => {
    const id = z.coerce.number().int().parse((req.params as { id: string }).id);
    const b = z.object({ watched: z.boolean(), date: dateInput.optional() }).parse(req.body);
    return { changed: setWatched([id], b.watched, (b.date ?? { mode: 'now' }) as WatchDate) };
  });

  // Correct when a watched episode was seen. null means "I don't know when".
  app.post('/api/v1/episodes/:id/watch-date', async (req) => {
    const id = z.coerce.number().int().parse((req.params as { id: string }).id);
    const { at } = z.object({ at: pastDate.nullable() }).parse(req.body);
    if (!correctWatchDate(id, at)) throw fail(409, "That episode isn't marked watched");
    return { ok: true };
  });

  // Whole season: aired regular episodes only, so nothing unaired gets marked by accident.
  app.post('/api/v1/shows/:id/seasons/:season/watched', async (req) => {
    const p = req.params as { id: string; season: string };
    const id = z.coerce.number().int().parse(p.id);
    const season = z.coerce.number().int().parse(p.season);
    const b = z.object({ watched: z.boolean(), date: dateInput.optional() }).parse(req.body);
    const now = new Date();
    const ids = episodesForShow(id)
      .filter((e) => e.season === season && e.kind === 'regular' && !e.orphaned && (!b.watched || isAired(e, now)))
      .map((e) => e.id);
    return { changed: setWatched(ids, b.watched, (b.date ?? { mode: 'unknown' }) as WatchDate) };
  });

  // Whole shows (one or many): every aired regular episode, never specials or unaired ones.
  // Already-watched episodes are skipped, so their real dates stay as they are.
  app.post('/api/v1/shows/watched', async (req) => {
    const b = z.object({ ids: z.array(z.number().int()).min(1).max(5000), date: dateInput.optional() }).parse(req.body);
    return { changed: markShowsWatched(b.ids, (b.date ?? { mode: 'unknown' }) as WatchDate) };
  });

  // Poster pictures saved by services/tvmaze.ts. Digits plus .jpg only, so no other file can be asked for. (untested)
  app.get('/api/v1/posters/:file', async (req, reply) => {
    const { file } = z.object({ file: z.string().regex(/^\d+\.jpg$/) }).parse(req.params);
    const p = path.join(config.dataDir, 'posters', file);
    if (!existsSync(p)) throw fail(404, 'No poster');
    reply.header('Cache-Control', 'private, max-age=86400').type('image/jpeg');
    return reply.send(createReadStream(p));
  });

  // --- Settings, syncs and log ---
  app.get('/api/v1/settings/status', async () => {
    const last = (source: string) =>
      db.prepare('SELECT status, started_at, finished_at, summary, error FROM sync_runs WHERE source = ? ORDER BY id DESC LIMIT 1').get(source) ?? null;
    const counts = db.prepare(`SELECT
      (SELECT COUNT(*) FROM shows) AS shows,
      (SELECT COUNT(*) FROM shows WHERE tracking_state = 'following') AS following,
      (SELECT COUNT(*) FROM shows WHERE tracking_state = 'discovered') AS discovered,
      (SELECT COUNT(*) FROM shows WHERE tracking_state = 'archived') AS archived,
      (SELECT COUNT(*) FROM shows WHERE metadata_state = 'pending') AS metadataPending,
      (SELECT COUNT(*) FROM episodes) AS episodes,
      (SELECT COUNT(*) FROM watch_events WHERE kind = 'watched' AND duplicate_of IS NULL) AS watchEvents,
      (SELECT COUNT(*) FROM review_queue WHERE status = 'open') AS reviewOpen,
      (SELECT COUNT(*) FROM unmatched_watches WHERE status = 'open') AS unmatchedOpen`).get();
    return {
      // Only whether keys exist, never the keys.
      sonarr: { configured: !!(config.sonarrUrl && config.sonarrKey), url: config.sonarrUrl, busy: isBusy('sonarr'), minutes: minutesFor('sonarr'), last: last('sonarr') },
      metadata: { provider: 'TVmaze', busy: isBusy('metadata'), minutes: minutesFor('metadata'), last: last('metadata') },
      plex: {
        configured: !!(config.plexUrl && config.plexToken),
        url: config.plexUrl,
        busy: isBusy('plex'),
        minutes: minutesFor('plex'),
        last: last('plex'),
        webhookConfigured: !!config.plexWebhookSecret,
        webhookLastSeen: getSetting('plex_webhook_last_seen', '') || null,
      },
      counts,
    };
  });

  // Minutes between syncs, 5 to 7 days. The scheduler reads it every minute, so it applies without a restart.
  app.put('/api/v1/settings/frequency', async (req) => {
    const b = z.object({ source: z.enum(SOURCES), minutes: z.number().int().min(5).max(10080) }).parse(req.body);
    setSetting(`sync_minutes_${b.source}`, String(b.minutes));
    return { ok: true };
  });

  // Starts a sync and answers at once. The page follows progress through /settings/status.
  app.post('/api/v1/sync/:source', async (req) => {
    const { source } = z.object({ source: z.enum(SOURCES) }).parse(req.params);
    void runJob(source);
    return { started: true };
  });

  // Always answers 200: a failed test is a normal result, with the reason in `message`.
  app.post('/api/v1/test/:source', async (req) => {
    const { source } = z.object({ source: z.enum(SOURCES) }).parse(req.params);
    try {
      return { ok: true, message: await (source === 'sonarr' ? testSonarr() : source === 'plex' ? testPlex() : testTvmaze()) };
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
  });

  app.get('/api/v1/sync-log', async () =>
    db.prepare('SELECT id, source, started_at, finished_at, status, summary, error FROM sync_runs ORDER BY id DESC LIMIT 100').all());

  // --- Review queue: shows whose IDs or episode numbers disagree between sources ---
  app.get('/api/v1/review', async () =>
    db.prepare(`SELECT r.id, r.type, r.show_id, r.summary, r.payload, r.created_at, r.updated_at, s.title AS show_title
      FROM review_queue r LEFT JOIN shows s ON s.id = r.show_id WHERE r.status = 'open' ORDER BY s.sort_title, r.id LIMIT 500`).all());

  // Your answer to a review item is stored on the show, so later syncs follow it.
  // trust_numbering: ignore air-date differences. same_show: ignore ID differences. link_tvmaze: use this TVmaze show.
  // not_this_show and keep_sonarr: stop using TVmaze and take Sonarr's episode list.
  app.post('/api/v1/review/:id/resolve', async (req) => {
    const id = z.coerce.number().int().parse((req.params as { id: string }).id);
    const b = z.object({
      action: z.enum(['trust_numbering', 'same_show', 'not_this_show', 'keep_sonarr', 'link_tvmaze']),
      tvmazeId: z.number().int().positive().optional(),
    }).parse(req.body);
    const item = db.prepare('SELECT id, dedupe_key, type, show_id FROM review_queue WHERE id = ?').get(id) as { id: number; dedupe_key: string; type: string; show_id: number | null } | undefined;
    if (!item || item.show_id === null) throw fail(404, 'No such review item');
    const showId = item.show_id;
    const setPolicy = (policy: string) => db.prepare('UPDATE shows SET metadata_policy = ?, updated_at = ? WHERE id = ?').run(policy, nowIso(), showId);
    const markResolved = () => db.prepare(`UPDATE review_queue SET status = 'resolved', updated_at = ? WHERE id = ?`).run(nowIso(), id);

    if (b.action === 'trust_numbering') {
      db.prepare('UPDATE shows SET trust_numbering = 1, updated_at = ? WHERE id = ?').run(nowIso(), showId);
      linkSonarr(showId); // closes the item by itself if every episode now lines up
      void runJob('plex'); // pick up any watches this unblocks
      return { ok: true };
    }
    if (b.action === 'same_show') setPolicy('ignore_id_conflicts');
    if (b.action === 'not_this_show' || b.action === 'keep_sonarr') setPolicy('sonarr_only');
    if (b.action === 'link_tvmaze') {
      if (!b.tvmazeId) throw fail(400, 'Choose a TVmaze show');
      // Together or not at all: a refused link must not leave the show with a changed rule and no message about it.
      db.transaction(() => {
        setPolicy('ignore_id_conflicts');
        const problems = addShowIds(showId, { tvmaze: b.tvmazeId! }, true);
        if (problems.length) throw fail(409, problems[0]);
      })();
    }
    markResolved();
    closeReview(item.dedupe_key);
    await refreshShow(showId).catch(() => undefined); // retried by the next metadata pass
    void runJob('plex');
    return { ok: true };
  });

  // --- Unplaced watches: plays that fit no known episode ---
  // Kept until you assign or dismiss them; a dismissed one stays dismissed on later syncs.
  app.get('/api/v1/unmatched', async () =>
    db.prepare(`SELECT u.id, u.source, u.show_id, u.reason, u.occurred_at_utc, u.payload, s.title AS show_title
      FROM unmatched_watches u LEFT JOIN shows s ON s.id = u.show_id WHERE u.status = 'open'
      ORDER BY s.sort_title, u.occurred_at_utc LIMIT 1000`).all());

  // Send many plays to one show by the same season and episode number. Those without a matching episode stay open.
  app.post('/api/v1/unmatched/bulk-assign', async (req) => {
    const b = z.object({ ids: z.array(z.number().int()).min(1).max(1000), showId: z.number().int() }).parse(req.body);
    return bulkAssign(b.ids, b.showId);
  });

  app.post('/api/v1/unmatched/:id', async (req) => {
    const id = z.coerce.number().int().parse((req.params as { id: string }).id);
    const b = z.union([z.object({ episodeId: z.number().int() }), z.object({ dismiss: z.literal(true) })]).parse(req.body);
    if ('dismiss' in b) {
      db.prepare(`UPDATE unmatched_watches SET status = 'dismissed', updated_at = ? WHERE id = ?`).run(nowIso(), id);
      return { ok: true };
    }
    if (!assignUnmatched(id, b.episodeId)) throw fail(404, 'No such watch or episode');
    return { ok: true };
  });
}
