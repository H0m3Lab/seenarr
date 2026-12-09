// TRUST_PROXY and the login rate limit (audit 2026-12-09): the limit keys on req.ip, so X-Forwarded-For may only
// be believed from proxies the user listed. Before 0.2.4, TRUST_PROXY=true let a client that reached the app
// directly send a new fake IP with every guess and never be limited.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zztest-proxy-'));
delete process.env.TRUST_PROXY;

let parseTrustProxy: (raw: string) => false | string[];
let makeApp: (trustProxy: false | string[]) => Promise<FastifyInstance>;

before(async () => {
  const Fastify = (await import('fastify')).default;
  const cookie = (await import('@fastify/cookie')).default;
  const rateLimit = (await import('@fastify/rate-limit')).default;
  const { registerRoutes } = await import('../routes.js');
  ({ parseTrustProxy } = await import('../config.js'));
  // Same login setup as index.ts, with the given trustProxy.
  makeApp = async (trustProxy) => {
    const app = Fastify({ trustProxy });
    await app.register(cookie);
    await app.register(rateLimit, { global: false });
    registerRoutes(app);
    await app.ready();
    return app;
  };
});

// One wrong login; returns the status (503 = no password set, 429 = rate limited).
const guess = (app: FastifyInstance, remoteAddress: string, xff?: string) =>
  app
    .inject({ method: 'POST', url: '/api/v1/login', remoteAddress, headers: xff ? { 'x-forwarded-for': xff } : {}, payload: { username: 'admin', password: 'guess' } })
    .then((r) => r.statusCode);

test('"true", hop counts and named ranges are refused with a message that says what to set', () => {
  for (const v of ['true', 'TRUE', '1', '2', '0', 'loopback', 'uniquelocal', '*', 'proxy.example.com', '192.0.2.0/33', '192.0.2.10,true', '2001:db8::/129', ','])
    assert.throws(() => parseTrustProxy(v), /TRUST_PROXY.*List the IP address/s, v);
});

test('empty/false means no proxy; IPs and CIDRs are accepted', () => {
  assert.equal(parseTrustProxy(''), false);
  assert.equal(parseTrustProxy('  '), false);
  assert.equal(parseTrustProxy('false'), false);
  assert.deepEqual(parseTrustProxy('192.0.2.10'), ['192.0.2.10']);
  assert.deepEqual(parseTrustProxy(' 192.0.2.10 , 198.51.100.0/24,2001:db8::/32 '), ['192.0.2.10', '198.51.100.0/24', '2001:db8::/32']);
});

test('startup refuses TRUST_PROXY=true (config.ts throws on load)', async () => {
  process.env.TRUST_PROXY = 'true';
  try {
    await assert.rejects(import(new URL('../config.js?startup-true', import.meta.url).href), /List the IP address/);
  } finally {
    delete process.env.TRUST_PROXY;
  }
});

test('no proxy set: a direct client rotating X-Forwarded-For is still limited after 10 tries', async () => {
  const app = await makeApp(parseTrustProxy(''));
  const codes = [];
  for (let i = 1; i <= 12; i++) codes.push(await guess(app, '203.0.113.5', `198.51.100.${i}`));
  await app.close();
  assert.deepEqual(codes.slice(10), [429, 429], codes.join(','));
  assert.ok(!codes.slice(0, 10).includes(429), codes.join(','));
});

test('proxy listed: a direct client (not the proxy) rotating X-Forwarded-For is still limited', async () => {
  const app = await makeApp(parseTrustProxy('192.0.2.10'));
  const codes = [];
  for (let i = 1; i <= 12; i++) codes.push(await guess(app, '203.0.113.5', `198.51.100.${i}`));
  await app.close();
  assert.deepEqual(codes.slice(10), [429, 429], codes.join(','));
});

test('proxy listed: requests through it are limited per real client, not all as one', async () => {
  const app = await makeApp(parseTrustProxy('192.0.2.10'));
  const a = [];
  for (let i = 1; i <= 11; i++) a.push(await guess(app, '192.0.2.10', '198.51.100.7'));
  const b = await guess(app, '192.0.2.10', '198.51.100.8');
  await app.close();
  assert.equal(a[10], 429, `client A: ${a.join(',')}`);
  assert.notEqual(b, 429, 'client B has its own limit');
});
