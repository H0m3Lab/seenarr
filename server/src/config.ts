import { isIP } from 'node:net';

// --- TRUST_PROXY: which reverse proxies may tell us the client's real IP ---
// The login rate limit keys on req.ip. If Fastify believes X-Forwarded-For from anyone, a client that reaches
// the app directly can send a new fake IP with every guess and never be limited. So only explicit proxy IPs or
// CIDRs are accepted (comma-separated); '' or 'false' = no proxy (header ignored). 'true', hop counts and named
// ranges ('loopback', 'uniquelocal', ...) are refused at startup, because each trusts hosts nobody listed.
// Proven: test/trustproxy.test.ts (direct client vs trusted proxy, refused values).
export function parseTrustProxy(raw: string): false | string[] {
  const v = raw.trim();
  if (v === '' || v.toLowerCase() === 'false') return false;
  const entries = v.split(',').map((e) => e.trim()).filter(Boolean);
  const bad = entries.filter((e) => !validIpOrCidr(e));
  if (!entries.length || bad.length)
    throw new Error(
      `TRUST_PROXY=${JSON.stringify(raw)} is not allowed (bad entry: ${bad.join(', ') || raw}). ` +
        'List the IP address (or CIDR) of your reverse proxy, comma-separated for several, e.g. TRUST_PROXY=192.0.2.10. ' +
        '"true" and hop counts are refused: they let any client fake its IP and get around the login limit. ' +
        'Leave TRUST_PROXY empty if there is no reverse proxy.',
    );
  return entries;
}

// An IPv4/IPv6 address, optionally with a /prefix that fits the address family.
function validIpOrCidr(e: string): boolean {
  const [ip, prefix, extra] = e.split('/');
  const family = isIP(ip);
  if (!family || extra !== undefined) return false;
  if (prefix === undefined) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128);
}

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== undefined ? v : fallback;
};

export const config = {
  dataDir: process.env.DATA_DIR ?? '/data',
  port: num('PORT', 3000),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  // Reverse proxies allowed to set X-Forwarded-For/-Proto (see parseTrustProxy above); false = none.
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY ?? ''),
  // Host names the page may be opened under besides IP addresses and localhost (DNS-rebinding guard), comma-separated.
  allowedHosts: (process.env.ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  username: (process.env.LOGIN_USERNAME ?? '').trim() || 'admin',
  passwordHash: process.env.PASSWORD_HASH_B64
    ? Buffer.from(process.env.PASSWORD_HASH_B64, 'base64').toString('utf8')
    : '',
  sonarrUrl: (process.env.SONARR_URL ?? '').replace(/\/$/, ''),
  sonarrKey: process.env.SONARR_API_KEY ?? '',
  plexUrl: (process.env.PLEX_URL ?? '').replace(/\/$/, ''),
  plexToken: process.env.PLEX_TOKEN ?? '',
  plexAccountId: num('PLEX_ACCOUNT_ID', 1), // the server owner's account on this Plex server
  plexWebhookSecret: process.env.PLEX_WEBHOOK_SECRET ?? '',
  tvmazeUrl: (process.env.TVMAZE_URL ?? 'https://api.tvmaze.com').replace(/\/$/, ''),
  tvmazeGapMs: num('TVMAZE_GAP_MS', 700), // ~1.4 req/s: well under their limit, gentle on the router
  httpRetries: num('HTTP_RETRIES', 3),
  httpBackoffMs: num('HTTP_BACKOFF_MS', 2000),
  disableScheduler: process.env.DISABLE_SCHEDULER === 'true',
};
