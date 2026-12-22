// First set-up (0.3.0): the first visitor creates the login, exactly once; plus the settings rules of the same release.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;
let db: typeof import('../db.js')['db'];
let login: typeof import('../login.js');
let config: typeof import('../config.js');
const PW = 'correct horse battery';
const H = { 'x-tv-tracker': '1' };
const setup = (payload: object, headers: Record<string, string> = H) => app.inject({ method: 'POST', url: '/api/v1/setup', headers, payload });
const signIn = (username: string, password: string) => app.inject({ method: 'POST', url: '/api/v1/login', headers: H, payload: { username, password } });

before(async () => {
  process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'zztest-setup-'));
  delete process.env.PASSWORD_HASH_B64;
  const Fastify = (await import('fastify')).default;
  const cookie = (await import('@fastify/cookie')).default;
  config = await import('../config.js');
  login = await import('../login.js');
  ({ db } = await import('../db.js'));
  const { registerRoutes } = await import('../routes.js');
  app = Fastify();
  await app.register(cookie);
  registerRoutes(app);   // no rate limit plugin: this file makes more than 10 attempts
  await app.ready();
});

after(async () => {
  await app.close();
  db.close();
});

test('a new install says set-up is needed and shows nothing else', async () => {
  assert.equal((await app.inject({ url: '/api/v1/setup' })).json().needed, true);
  assert.equal((await app.inject({ url: '/api/v1/shows' })).statusCode, 401);
  assert.equal((await signIn('admin', PW)).statusCode, 409);
  assert.equal((await app.inject({ url: '/health' })).statusCode, 200);
});

test('bad set-ups are refused and create nothing', async () => {
  assert.equal((await setup({ username: 'me', password: PW, password2: PW }, {})).statusCode, 403, 'without the header');
  assert.equal((await setup({ username: 'me', password: 'short', password2: 'short' })).statusCode, 400);
  assert.equal((await setup({ username: 'me', password: PW, password2: PW + 'x' })).statusCode, 400);
  assert.equal((await setup({ username: 'a b', password: PW, password2: PW })).statusCode, 400);
  assert.equal(login.currentLogin(), null);
});

test('two visitors at once: only the first one wins', async () => {
  const [a, b] = await Promise.all([setup({ username: 'first', password: PW, password2: PW }), setup({ username: 'second', password: PW, password2: PW })]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409]);
  const winner = a.statusCode === 200 ? a : b;
  const token = winner.cookies.find((x) => x.name === 'tv_session')!.value;   // guard:allow (reads a cookie, holds no value)
  assert.equal((await app.inject({ url: '/api/v1/me', cookies: { tv_session: token } })).statusCode, 200, 'signed in right away');
});

test('after set-up: closed for good, the login works, a wrong password does not', async () => {
  const name = login.currentLogin()!.username;
  assert.equal((await setup({ username: 'intruder', password: PW, password2: PW })).statusCode, 409);
  assert.equal((await app.inject({ url: '/api/v1/setup' })).json().needed, false);
  assert.equal((await signIn(name, PW)).statusCode, 200);
  assert.equal((await signIn(name, PW + 'x')).statusCode, 401);
  assert.ok(!db.prepare("SELECT value FROM settings WHERE key = 'login'").pluck().get()!.toString().includes(PW), 'only a hash is stored');
});

test('reset-login signs everyone out and opens set-up again', async () => {
  const token = (await signIn(login.currentLogin()!.username, PW)).cookies.find((x) => x.name === 'tv_session')!.value;
  assert.equal(login.resetLogin(), true);
  assert.equal((await app.inject({ url: '/api/v1/me', cookies: { tv_session: token } })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/v1/setup' })).json().needed, true);
});

test('a login from the environment wins over the saved one', async () => {
  const { hash } = await import('@node-rs/argon2');
  assert.equal((await setup({ username: 'saved', password: PW, password2: PW })).statusCode, 200);
  config.config.passwordHash = await hash('another good password');
  assert.equal((await signIn('saved', PW)).statusCode, 401);
  assert.equal((await signIn('admin', 'another good password')).statusCode, 200);
  config.config.passwordHash = '';
  login.resetLogin();
});

test('a login from the environment keeps working and closes set-up', async () => {
  const { hash } = await import('@node-rs/argon2');
  config.config.passwordHash = await hash(PW);
  assert.equal((await setup({ username: 'intruder', password: PW, password2: PW })).statusCode, 409);
  assert.equal((await signIn('admin', PW)).statusCode, 200);
  config.config.passwordHash = '';
});

test('an empty number setting means the default', () => {
  process.env.ZZTEST_NUM = '';
  assert.equal(config.num('ZZTEST_NUM', 7), 7);
  process.env.ZZTEST_NUM = '3';
  assert.equal(config.num('ZZTEST_NUM', 7), 3);
  process.env.ZZTEST_NUM = 'abc';
  assert.equal(config.num('ZZTEST_NUM', 7), 7);
});

test('a short webhook secret is not used', () => {
  assert.equal(config.webhookSecret('short'), '');
  assert.equal(config.webhookSecret('0123456789abcdef'), '0123456789abcdef');
});
