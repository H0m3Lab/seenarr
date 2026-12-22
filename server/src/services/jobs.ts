// Background syncs: when they run, one at a time, with a log row per run in sync_runs. index.ts starts the scheduler;
// routes.ts starts single runs (Sync now, or after a review answer). The syncs are in sonarr.ts, tvmaze.ts and plex.ts.
import type { FastifyBaseLogger } from 'fastify';
import { config } from '../config.js';
import { db, getSetting, nowIso } from '../db.js';
import { syncPlex } from './plex.js';
import { syncSonarr } from './sonarr.js';
import { syncMetadata } from './tvmaze.js';

export type Source = 'sonarr' | 'metadata' | 'plex';
const runners: Record<Source, () => Promise<unknown>> = { sonarr: syncSonarr, metadata: syncMetadata, plex: syncPlex };

// Jobs run one at a time, in order, so a Sonarr import and a metadata pass never interleave.
let chain: Promise<unknown> = Promise.resolve();
// Set by startScheduler() to the app's logger; silent in tests that only call runJob().
let log: Pick<FastifyBaseLogger, 'error'> = { error: () => {} };
// Syncs waiting or running. A second request for the same one is dropped.
const queued = new Set<Source>();
let stopping = false;

export function isBusy(source: Source) {
  return queued.has(source);
}

// --- Running one sync ---
// Never rejects: a failure is written to the run's log row, or to the app log if that row couldn't be made.
// Proven: test/jobs.test.ts "a run whose INSERT fails does not reject, frees its slot, and later runs still happen".
export function runJob(source: Source): Promise<void> {
  if (stopping || queued.has(source)) return Promise.resolve();
  queued.add(source);
  // Every step, the INSERT included, sits inside try/finally and the chain ends in .catch, so one failure
  // (a locked or full database) can never stop every later sync or surface as an unhandled rejection.
  const run = chain.then(async () => {
    let id: number | bigint | undefined;
    try {
      id = db.prepare(`INSERT INTO sync_runs (source, started_at, status) VALUES (?, ?, 'running')`).run(source, nowIso()).lastInsertRowid;
      const summary = await runners[source]();
      db.prepare(`UPDATE sync_runs SET status = 'ok', finished_at = ?, summary = ? WHERE id = ?`).run(nowIso(), JSON.stringify(summary), id);
      // New series shouldn't wait for the next metadata pass.
      if (source === 'sonarr' && (summary as { added?: number }).added) setTimeout(() => void runJob('metadata'), 0);
    } catch (err) {
      if (id !== undefined)
        db.prepare(`UPDATE sync_runs SET status = 'error', finished_at = ?, error = ? WHERE id = ?`).run(nowIso(), (err as Error).message, id);
      else log.error({ err }, `sync ${source} could not start`);
    } finally {
      queued.delete(source);
      try {
        db.prepare(`DELETE FROM sync_runs WHERE source = ? AND id NOT IN (SELECT id FROM sync_runs WHERE source = ? ORDER BY id DESC LIMIT 500)`).run(source, source);
      } catch { /* trimming old rows can wait for the next run */ }
    }
  }).catch((err) => log.error({ err }, `sync ${source} failed`));
  chain = run;
  return run;
}

// For a stop: no new runs from now on. Resolves when the runs already waiting or going are done.
// Proven: test/jobs.test.ts "after stopJobs no new run starts".
export function stopJobs(): Promise<unknown> {
  stopping = true;
  return chain;
}

// --- When syncs run ---
export const DEFAULT_MINUTES: Record<Source, number> = { sonarr: 60, metadata: 360, plex: 60 };
export const minutesFor = (s: Source) => Number(getSetting(`sync_minutes_${s}`, String(DEFAULT_MINUTES[s]))) || DEFAULT_MINUTES[s];

const RETRY_AFTER_ERROR_MINUTES = 15;

// The last run comes from the database, so a restart doesn't trigger every sync again.
const lastRun = (s: Source) =>
  db.prepare('SELECT started_at, status FROM sync_runs WHERE source = ? ORDER BY id DESC LIMIT 1').get(s) as { started_at: string; status: string } | undefined;

/** Checks once a minute rather than holding timers, so a changed frequency applies straight away. */
export function startScheduler(logger?: Pick<FastifyBaseLogger, 'error'>) {
  if (logger) log = logger;
  // A run cut off by a restart would otherwise look like it's still going.
  db.prepare(`UPDATE sync_runs SET status = 'error', finished_at = ?, error = 'Interrupted by restart' WHERE status = 'running'`).run(nowIso());
  if (config.disableScheduler) return;
  const tick = () => {
    for (const s of ['sonarr', 'metadata', 'plex'] as Source[]) {
      // A source that isn't set up is skipped instead of logging an error every time.
      if (s === 'sonarr' && (!config.sonarrUrl || !config.sonarrKey)) continue;
      if (s === 'plex' && (!config.plexUrl || !config.plexToken)) continue;
      const last = lastRun(s);
      // A failed run retries sooner than the normal interval, so an outage clears by itself.
      const wait = last?.status === 'error' ? Math.min(minutesFor(s), RETRY_AFTER_ERROR_MINUTES) : minutesFor(s);
      if (!last || Date.now() - Date.parse(last.started_at) >= wait * 60000) void runJob(s);
    }
  };
  setTimeout(tick, 5000);
  setInterval(tick, 60000);
}
