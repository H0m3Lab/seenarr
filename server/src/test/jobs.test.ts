// Job queue: one failing run must never stop the runs after it (audit finding, 0.2.0).
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';

let db: typeof import('../db.js').db;
let runJob: typeof import('../services/jobs.js').runJob;
let isBusy: typeof import('../services/jobs.js').isBusy;
let stopJobs: typeof import('../services/jobs.js').stopJobs;

before(async () => {
  process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zztest-jobs-'));
  process.env.DISABLE_SCHEDULER = 'true';
  process.env.HTTP_RETRIES = '0';
  process.env.TVMAZE_URL = 'http://127.0.0.1:9'; // nothing listens: the metadata pass fails fast or has nothing to do
  db = (await import('../db.js')).db;
  ({ runJob, isBusy, stopJobs } = await import('../services/jobs.js'));
});

test('a run whose INSERT fails does not reject, frees its slot, and later runs still happen', async () => {
  db.exec(`CREATE TRIGGER zztest_block BEFORE INSERT ON sync_runs BEGIN SELECT RAISE(ABORT, 'zztest disk full'); END`);
  await assert.doesNotReject(runJob('metadata'));
  assert.equal(isBusy('metadata'), false, 'the failed run left the queue');
  db.exec('DROP TRIGGER zztest_block');
  await runJob('metadata');
  const rows = db.prepare(`SELECT status FROM sync_runs WHERE source = 'metadata'`).all() as { status: string }[];
  assert.equal(rows.length, 1, 'the next run started and was recorded');
  assert.notEqual(rows[0].status, 'running', 'and it finished');
});

test('after stopJobs no new run starts, and it waits for the one that is going', async () => {
  const count = () => db.prepare('SELECT COUNT(*) FROM sync_runs').pluck().get() as number;
  void runJob('metadata');
  await stopJobs();
  assert.equal(isBusy('metadata'), false, 'the running one was finished');
  const before = count();
  await runJob('metadata');
  assert.equal(count(), before);
});
