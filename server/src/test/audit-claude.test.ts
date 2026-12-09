// Claude weekly audit (2026-12-09), LOWs in security checks, each proven by a test that fails on 0.2.5:
// - sessions outlived a password change (a stolen cookie kept working for up to 30 days);
// - nothing tested the CSRF header check (removing it left every test green).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zztest-claude-'));

let app: FastifyInstance;
let db: typeof import('../db.js')['db'];
let endSessionsIfPasswordChanged: (hash?: string) => boolean;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const session = (token: string) => db.prepare('INSERT INTO sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)')
  .run(sha(token), new Date().toISOString(), new Date(Date.now() + 86400000).toISOString());

before(async () => {
  const Fastify = (await import('fastify')).default;
  const cookie = (await import('@fastify/cookie')).default;
  const rateLimit = (await import('@fastify/rate-limit')).default;
  const routes = await import('../routes.js');
  ({ db } = await import('../db.js'));
  endSessionsIfPasswordChanged = routes.endSessionsIfPasswordChanged;
  app = Fastify();
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  routes.registerRoutes(app);
  await app.ready();
});

test('a password change signs everyone out', () => {
  endSessionsIfPasswordChanged('hash-one');
  session('tok-before');
  assert.equal(endSessionsIfPasswordChanged('hash-one'), false, 'same password: sessions kept');
  assert.equal(db.prepare('SELECT COUNT(*) FROM sessions').pluck().get(), 1);
  assert.equal(endSessionsIfPasswordChanged('hash-two'), true);
  assert.equal(db.prepare('SELECT COUNT(*) FROM sessions').pluck().get(), 0);
});

test('a signed-in POST without the x-tv-tracker header is refused', async () => {
  session('tok-csrf');
  const url = '/api/v1/imports/prime/preview';
  const without = await app.inject({ method: 'POST', url, cookies: { tv_session: 'tok-csrf' }, payload: {} });
  assert.equal(without.statusCode, 403);
  const withHeader = await app.inject({ method: 'POST', url, cookies: { tv_session: 'tok-csrf' }, headers: { 'x-tv-tracker': '1' }, payload: {} });
  assert.notEqual(withHeader.statusCode, 403);
  assert.notEqual(withHeader.statusCode, 401);
});
