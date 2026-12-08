// The login check must hold for every spelling of a URL the router accepts (2026-12-08: "/%61pi/..." bypassed it).
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;

before(async () => {
  process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zztest-auth-'));
  const Fastify = (await import('fastify')).default;
  const cookie = (await import('@fastify/cookie')).default;
  const rateLimit = (await import('@fastify/rate-limit')).default;
  const { registerRoutes } = await import('../routes.js');
  app = Fastify();
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  registerRoutes(app);
  await app.ready();
});

after(async () => {
  await app.close();
});

test('every spelling of an /api/ route needs a login', async () => {
  const reads = ['/api/v1/me', '/%61pi/v1/me', '/%61%70%69/v1/shows', '/api/v1/%73hows', '/a%70i/v1/dashboard', '/api/v1/me?x=1'];
  for (const url of reads) {
    const r = await app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 401, `GET ${url} -> ${r.statusCode} ${r.body.slice(0, 60)}`);
  }
  for (const url of ['/api/v1/shows/1', '/%61pi/v1/shows/1']) {
    const r = await app.inject({ method: 'DELETE', url, headers: { 'x-tv-tracker': '1' } });
    assert.equal(r.statusCode, 401, `DELETE ${url} -> ${r.statusCode}`);
  }
});

test('public routes stay public, unknown paths are not API answers', async () => {
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/health' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/%61pi/v1/health' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/nope' })).statusCode, 404);
});
