// Antigravity weekly audit (2026-12-09), each lead proven by a test that fails on 0.2.4:
// - the Plex webhook read its (up to 20 MB) body before checking the secret in the URL;
// - the log redaction matched the raw URL, so "/%61pi/v1/webhooks/plex/<secret>" was logged in full;
// - posters were fetched from any URL a TVmaze response named (redirects followed, no size cap).
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zztest-agy-'));
process.env.PLEX_WEBHOOK_SECRET = 'a-test-webhook-secret-of-enough-length'; // guard:allow gitleaks:allow (test value, not a secret)

let app: FastifyInstance;
let isWebhookUrl: (raw: string) => boolean;
let posterUrlOk: (url: string) => boolean;

before(async () => {
  const Fastify = (await import('fastify')).default;
  const cookie = (await import('@fastify/cookie')).default;
  const rateLimit = (await import('@fastify/rate-limit')).default;
  const routes = await import('../routes.js');
  isWebhookUrl = routes.isWebhookUrl;
  ({ posterUrlOk } = await import('../services/tvmaze.js'));
  app = Fastify();
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: 20 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  routes.registerRoutes(app);
  await app.ready();
});

test('a wrong webhook secret is refused before the body is read', async () => {
  // 25 MB is over the route's 20 MB limit: reading the body first answers 413, checking the secret first answers 404.
  const res = await app.inject({
    method: 'POST', url: '/api/v1/webhooks/plex/wrong-secret-wrong-secret-wrong-sec',
    headers: { 'content-type': 'multipart/form-data; boundary=x' }, payload: Buffer.alloc(25 * 1024 * 1024, 120),
  });
  assert.equal(res.statusCode, 404);
});

test('webhook URLs are hidden from the logs in every spelling', () => {
  for (const u of ['/api/v1/webhooks/plex/s', '/%61pi/v1/webhooks/plex/s', '/api/v1/%77ebhooks/plex/s', '/API/v1/WEBHOOKS/plex/s']) {
    assert.ok(isWebhookUrl(u), u);
  }
  assert.ok(!isWebhookUrl('/api/v1/shows'));
});

test('posters come only from TVmaze over https', () => {
  assert.ok(posterUrlOk('https://static.tvmaze.com/uploads/images/medium_portrait/1/1.jpg'));
  for (const u of ['http://static.tvmaze.com/a.jpg', 'https://192.0.2.10/a.jpg', 'https://tvmaze.com.evil.org/a.jpg',
    'https://eviltvmaze.com/a.jpg', 'file:///etc/passwd', 'https://user:pw@static.tvmaze.com/a.jpg', 'not a url']) {
    assert.ok(!posterUrlOk(u), u);
  }
});
