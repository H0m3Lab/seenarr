import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import { config } from './config.js';
import { registerRoutes, WEBHOOK_PREFIX, isWebhookUrl } from './routes.js';
import { registerHostGuard } from './hostguard.js';
import { startScheduler } from './services/jobs.js';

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
  bodyLimit: 1024 * 1024,
});

registerHostGuard(app, config.allowedHosts);   // first hook: before login checks and every route
await app.register(cookie);
await app.register(rateLimit, { global: false });

// Only Plex's webhook sends multipart; its route parses the raw body itself.
app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

app.addHook('onSend', async (_req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('Referrer-Policy', 'same-origin');
  reply.header(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: https://static.tvmaze.com; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  );
  return payload;
});

app.setErrorHandler((err, req, reply) => {
  if (err instanceof ZodError) return reply.code(400).send({ error: 'Invalid input', issues: err.issues });
  const { statusCode, message } = err as { statusCode?: number; message?: string };
  if (statusCode) return reply.code(statusCode).send({ error: message ?? 'Request failed' });
  req.log.error({ err }, 'request failed');
  return reply.code(500).send({ error: 'Something went wrong' });
});

registerRoutes(app);

await app.register(fastifyStatic, { root: fileURLToPath(new URL('../../web/dist', import.meta.url)), wildcard: false });

app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/api/') || req.method !== 'GET') return reply.code(404).send({ error: 'Not found' });
  return reply.sendFile('index.html');
});

await app.listen({ host: '0.0.0.0', port: config.port });
startScheduler(app.log);
