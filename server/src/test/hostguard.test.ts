// DNS rebinding: only IP addresses, localhost and ALLOWED_HOSTS names may reach the app (audit 2026-12-08).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { hostAllowed, registerHostGuard } from '../hostguard.js';

test('host names', () => {
  const allowed = ['seenarr.example.com'];
  for (const h of ['192.0.2.10:8210', '192.0.2.10', '[::1]:3000', '[::1]', '::1', 'localhost:3000', 'localhost:', 'SEENARR.example.com', 'seenarr.example.com.'])
    assert.ok(hostAllowed(h, allowed), h);
  for (const h of ['evil.example.net', 'evil.example.net:8210', 'seenarr.example.com.evil.net', '', undefined, '192.0.2.10.nip.io',
    // malformed brackets or ports (audit 2026-12-09): '[localhostx' was read as 'localhost'
    '[localhostx', '[seenarr.example.comx', '[::1', '[::1]evil', '[::1].evil.net', '[::1]:80x', '[]', '[', '[localhost]', '[192.0.2.10]',
    'localhost:80x', 'localhost:evil.net', ':3000'])
    assert.ok(!hostAllowed(h, allowed), String(h));
});

test('a rebinding name gets 421 on every route, an allowed one passes', async () => {
  const app = Fastify();
  registerHostGuard(app, ['seenarr.example.com']);
  app.get('/api/v1/health', async () => ({ ok: true }));
  await app.ready();
  assert.equal((await app.inject({ url: '/api/v1/health', headers: { host: 'evil.example.net' } })).statusCode, 421);
  assert.equal((await app.inject({ url: '/api/v1/health', headers: { host: 'seenarr.example.com' } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/v1/health', headers: { host: '192.0.2.10:8210' } })).statusCode, 200);
  await app.close();
});
