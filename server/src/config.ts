// Every environment variable the server reads, with its default. Loaded once at startup by nearly every module.
// A bad TRUST_PROXY throws here, so the server refuses to start rather than run with a weak login limit.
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

// Reads a number setting. Not set, empty (`PORT=`) or not a number gives the fallback.
// Proven: test/setup.test.ts "an empty number setting means the default".
export const num = (name: string, fallback: number) => {
  const raw = (process.env[name] ?? '').trim();
  const v = Number(raw);
  return raw !== '' && Number.isFinite(v) ? v : fallback;
};

// The webhook secret is the only lock on that URL, so a short one switches the webhook off instead of being used.
// Proven: test/setup.test.ts "a short webhook secret is not used".
export function webhookSecret(raw: string | undefined): string {
  const v = (raw ?? '').trim();
  if (v && v.length < 16) {
    console.warn('PLEX_WEBHOOK_SECRET is shorter than 16 characters, so the Plex webhook is OFF. Make one with: openssl rand -hex 24');
    return '';
  }
  return v;
}

// --- The settings ---
// Secrets (Sonarr key, Plex token, webhook secret, an optional password hash) come from the environment. Never log this
// object. A login made on the set-up page is in the database instead (login.ts).
export const config = {
  dataDir: process.env.DATA_DIR ?? '/data',
  port: num('PORT', 3000),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  // Reverse proxies allowed to set X-Forwarded-For/-Proto (see parseTrustProxy above); false = none.
  trustProxy: parseTrustProxy(process.env.TRUST_PROXY ?? ''),
  // Host names the page may be opened under besides IP addresses and localhost (DNS-rebinding guard), comma-separated.
  allowedHosts: (process.env.ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
  username: (process.env.LOGIN_USERNAME ?? '').trim() || 'admin',
  // An argon2 hash, base64-encoded so Compose can't mangle its `$` signs. Empty = the login made on the set-up page (login.ts).
  passwordHash: process.env.PASSWORD_HASH_B64
    ? Buffer.from(process.env.PASSWORD_HASH_B64, 'base64').toString('utf8')
    : '',
  sonarrUrl: (process.env.SONARR_URL ?? '').replace(/\/$/, ''),
  sonarrKey: process.env.SONARR_API_KEY ?? '',
  plexUrl: (process.env.PLEX_URL ?? '').replace(/\/$/, ''),
  plexToken: process.env.PLEX_TOKEN ?? '',
  plexAccountId: num('PLEX_ACCOUNT_ID', 1), // the server owner's account on this Plex server
  // Part of the webhook URL. Empty switches the webhook off (every call gets 404).
  plexWebhookSecret: webhookSecret(process.env.PLEX_WEBHOOK_SECRET),
  tvmazeUrl: (process.env.TVMAZE_URL ?? 'https://api.tvmaze.com').replace(/\/$/, ''),
  tvmazeGapMs: num('TVMAZE_GAP_MS', 700), // ~1.4 req/s: well under their limit, gentle on the router
  // Outgoing calls (http.ts): extra tries after the first, and the first wait, which doubles each time.
  httpRetries: num('HTTP_RETRIES', 3),
  httpBackoffMs: num('HTTP_BACKOFF_MS', 2000),
  disableScheduler: process.env.DISABLE_SCHEDULER === 'true',
};
