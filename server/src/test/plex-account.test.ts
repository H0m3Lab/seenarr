// PLEX_ACCOUNT_ID of somebody other than the server owner: the owner's own viewing (viewCount, lastViewedAt) must not be
// credited to them, and their plays must count although the owner never watched. Also: the holds of migration 006.
// Runs against a fake Plex and a throwaway database (ZZTEST data only).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

const T = 1_750_000_000;
const eps = [1, 2, 3].map((n) => ({
  ratingKey: `e${n}`, guid: `plex://episode/e${n}`, title: `ZZTEST ${n}`, parentIndex: 1, index: n, grandparentRatingKey: 's1', Guid: [],
  ...(n === 1 ? { viewCount: 1, lastViewedAt: T } : {}), // the owner watched episode 1
}));
const history = [{ ratingKey: 'e2', viewedAt: T + 100 }]; // account 7 watched episode 2

const server = createServer((req, res) => {
  const url = new URL(req.url!, 'http://x');
  const send = (MediaContainer: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ MediaContainer })); };
  const list = (all: unknown[]) => send({ totalSize: all.length, Metadata: all });
  if (url.pathname === '/library/sections') return send({ Directory: [{ key: '1', type: 'show' }] });
  if (url.pathname === '/library/sections/1/all') return list(url.searchParams.get('type') === '2' ? [{ ratingKey: 's1', guid: 'plex://show/s1', title: 'ZZTEST', Guid: [{ id: 'tvdb://5' }] }] : eps);
  if (url.pathname === '/status/sessions/history/all') {
    assert.equal(url.searchParams.get('accountID'), '7');
    return list(history); // as a Plex that ignores metadataItemID: the app has to check for itself
  }
  const key = url.pathname.split('/').pop();
  return list(key === 's1' ? [{ ratingKey: 's1', guid: 'plex://show/s1', title: 'ZZTEST', Guid: [{ id: 'tvdb://5' }] }] : eps.filter((e) => e.ratingKey === key));
});

let db: typeof import('../db.js').db;
let plex: typeof import('../services/plex.js');
const watched = () => db.prepare(`SELECT e.number FROM watch_events w JOIN episodes e ON e.id = w.episode_id WHERE w.kind = 'watched' ORDER BY 1`).pluck().all();

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  Object.assign(process.env, { DATA_DIR: mkdtempSync(path.join(tmpdir(), 'zztest-')), PLEX_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    PLEX_TOKEN: 't', PLEX_ACCOUNT_ID: '7', HTTP_RETRIES: '0' });
  plex = await import('../services/plex.js');
  db = (await import('../db.js')).db;
  db.exec(`INSERT INTO shows (id, title, sort_title, tracking_state, metadata_state, created_at, updated_at) VALUES (1, 'ZZTEST', 'zztest', 'following', 'ok', '2026', '2026');
    INSERT INTO show_ids (show_id, provider, external_id) VALUES (1, 'tvdb', '5');
    INSERT INTO episodes (show_id, season, number, kind, created_at, updated_at) VALUES (1,1,1,'regular','2026','2026'),(1,1,2,'regular','2026','2026'),(1,1,3,'regular','2026','2026');`);
});
after(() => { server.close(); db.close(); });

test('only the chosen account\'s plays count', async () => {
  await plex.syncPlex();
  assert.deepEqual(watched(), [2]);
  const hook = (ratingKey: string) => plex.handleWebhook({ event: 'media.scrobble', Account: { id: 7 }, Metadata: { type: 'episode', ratingKey } });
  assert.equal(await hook('e1'), 'not_watched', 'the owner watched it, account 7 did not');
  assert.equal(await hook('e2'), 'known');
  history.push({ ratingKey: 'e3', viewedAt: T + 200 });
  assert.equal(await hook('e3'), 'added');
  assert.deepEqual(watched(), [2, 3]);
});

test('a kept play keeps its first reason when Plex no longer has the item', async () => {
  db.prepare(`INSERT INTO unmatched_watches (source, source_key, reason, occurred_at_utc, payload, created_at, updated_at)
    VALUES ('plex', 'plex://episode/old:1', 'Plex has no external IDs for this show', '2026-01-01T00:00:00.000Z', ?, '2026', '2026')`).run(JSON.stringify({ item: { ratingKey: 'old', guid: 'plex://episode/old', parentIndex: 1, index: 1 } }));
  await plex.syncPlex();
  assert.equal(db.prepare(`SELECT reason FROM unmatched_watches WHERE source_key = 'plex://episode/old:1'`).pluck().get(), 'Plex has no external IDs for this show');
});

test('the two shipped holds go, unless plays wait under them or were placed by hand', () => {
  assert.equal(db.prepare('SELECT COUNT(*) FROM plex_holds').pluck().get(), 0, 'a new install has none');
  const add = db.prepare(`INSERT INTO plex_holds VALUES (?, 'ZZTEST', ?, '2026-11-02T00:00:00.000Z')`);
  add.run('plex://show/5d9c080c2192ba001f305de0', 'used');
  add.run('plex://show/5d9c084ce98e47001eb0c0b7', 'never used');
  add.run('plex://show/mine', 'my own');
  db.exec(`INSERT INTO unmatched_watches (source, source_key, reason, status, payload, created_at, updated_at) VALUES ('plex', 'k', 'On hold: used', 'open', '{}', '2026', '2026')`);
  db.exec(readFileSync(fileURLToPath(new URL('../../migrations/006_plex_holds_cleanup.sql', import.meta.url)), 'utf8'));
  assert.deepEqual(db.prepare('SELECT reason FROM plex_holds ORDER BY 1').pluck().all(), ['my own', 'used']);
});
