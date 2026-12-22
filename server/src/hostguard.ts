// Host check against DNS rebinding: a web page whose own name points at this server could otherwise make the
// visitor's browser talk to Seenarr as if same-site. Answer only under an IP address, localhost, or a name the owner
// lists in ALLOWED_HOSTS (e.g. the reverse proxy's name). 421 = "not the server you meant".
import { isIP } from 'node:net';
import type { FastifyInstance } from 'fastify';

// True when a Host header is one we answer to. The header is untrusted. Missing or malformed counts as not allowed.
// Proven: test/hostguard.test.ts "host names".
export function hostAllowed(hostHeader: string | undefined, allowed: readonly string[]): boolean {
  if (!hostHeader) return false;
  let host = hostHeader.trim().toLowerCase();
  // [::1]:3000 -> ::1. Only a whole, well-formed bracket counts: '[localhostx' must not be read as 'localhost'.
  if (host.startsWith('[')) return isIP(/^\[([^\]]+)\](?::\d*)?$/.exec(host)?.[1] ?? '') === 6;
  host = host.replace(/^([^:]+):\d*$/, '$1');                                 // name:port -> name
  host = host.replace(/\.$/, '');                                            // "name." is the same name
  return isIP(host) !== 0 || host === 'localhost' || allowed.includes(host);
}

// Applies the check to every request. Must be the first hook added, so it runs before the login check and all routes.
// Proven: test/hostguard.test.ts "a rebinding name gets 421 on every route, an allowed one passes".
export function registerHostGuard(app: FastifyInstance, allowed: readonly string[]): void {
  app.addHook('onRequest', async (req, reply) => {
    if (!hostAllowed(req.headers.host, allowed)) {
      return reply.code(421).send({ error: 'Unknown host name: open Seenarr by IP address or add the name to ALLOWED_HOSTS' });
    }
  });
}
