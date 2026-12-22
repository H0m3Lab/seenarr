// Starts the server: builds the Fastify app, adds the checks that apply to every request, serves the API (routes.ts) and
// the built web app (web/dist), then starts the background syncs (services/jobs.ts).
// All requests are untrusted. The login check itself lives in routes.ts.
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import { config } from './config.js';
import { registerRoutes, WEBHOOK_PREFIX, isWebhookUrl } from './routes.js';
import { registerHostGuard } from './hostguard.js';
import { db } from './db.js';
import { startScheduler, stopJobs } from './services/jobs.js';

// --- App and logging ---
const app = Fastify({
  logger: {
    level: process.env.LOG_LEVEL ?? 'info',
    // The webhook URL contains its secret, so it must never reach the logs.
    serializers: {
      // Match on the decoded, lower-cased path: "/%61pi/v1/webhooks/..." reaches the same route.
      req: (r) => ({ method: r.method, url: isWebhookUrl(r.url) ? `${WEBHOOK_PREFIX}[hidden]` : r.url }),
    },
  },
  // false or the listed proxy IPs/CIDRs only; config.ts refuses 'true' and hop counts at startup.
  trustProxy: config.trustProxy,
  // 1 MB per request. Only the Plex webhook route allows more, because Plex attaches a thumbnail.
  bodyLimit: 1024 * 1024,
  // A request that takes longer than this to arrive is dropped, so slow senders can't hold connections open.
  requestTimeout: 60_000,
});

registerHostGuard(app, config.allowedHosts);   // first hook: before login checks and every route
await app.register(cookie);
// Off by default; the login and webhook routes each set their own limit.
await app.register(rateLimit, { global: false });

// Only Plex's webhook sends multipart; its route parses the raw body itself.
app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

// --- Security headers on every answer ---
// The browser may only run scripts from this app, load pictures from here and TVmaze, and never show it in a frame.
// This limits what injected text could do and stops click tricks from other sites. (untested)
app.addHook('onSend', async (req, reply, payload) => {
  // Answers with your data are never kept by the browser or a proxy. Pictures set their own rule.
  if (req.routeOptions.url?.startsWith('/api/') && !reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'same-origin');
  reply.header(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: https://static.tvmaze.com; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  return payload;
});

// --- Errors ---
// One JSON shape for all errors. Bad input lists what was wrong. An error with a status code was raised on purpose (or
// by Fastify), so its message is shown. Anything unexpected is logged and the visitor sees only a general message.
app.setErrorHandler((err, req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: 'Invalid input', issues: err.issues });
  const { statusCode, message } = err as { statusCode?: number; message?: string };
  if (statusCode) return reply.code(statusCode).send({ error: message ?? 'Request failed' });
  req.log.error({ err }, 'request failed');
  return reply.code(500).send({ error: 'Something went wrong' });
});

registerRoutes(app);

// --- Web app ---
// These files need no login: they hold no data, and the sign-in page is one of them.
await app.register(fastifyStatic, { root: fileURLToPath(new URL('../../web/dist', import.meta.url)), wildcard: false });

// The web app has its own page addresses (/shows/12), so an unknown GET gets index.html. Unknown /api/ paths stay 404.
app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api/') || req.method !== 'GET') return reply.code(404).send({ error: 'Not found' });
  return reply.sendFile('index.html');
});

// --- Start ---
// All interfaces, because Docker publishes the port. The scheduler starts only once the server is up.
await app.listen({ host: '0.0.0.0', port: config.port });
startScheduler(app.log);

// `docker stop`: let running requests and syncs finish, close the database, then leave; after 8 seconds leave anyway
// (Docker kills at 10). A sync cut off then is marked as interrupted at the next start and runs again; every write is a
// transaction, so the database stays whole either way.
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    setTimeout(() => process.exit(0), 8000).unref();
    void app.close().then(stopJobs).then(() => { db.close(); process.exit(0); });
  });
}
