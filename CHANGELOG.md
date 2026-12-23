# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.1] - 2026-12-23

### Fixed
- Two Plex shows were on hold for every user because of a mix-up in one private library. New installs no longer get these
  holds. Existing installs lose them too, unless plays from that show are waiting for you or were placed by hand.
- With a `PLEX_ACCOUNT_ID` other than the server owner, the owner's viewing no longer lands in that person's history, and
  their own plays count even if the owner never watched the episode. Plays recorded wrongly before stay; mark them unwatched by hand.
- Deleting a show whose episodes were watched and later marked unwatched now says that it has history and asks for its name.
- A TVmaze episode list that suddenly lost most of its episodes is not believed until it stays that way for half a day.
- Shows that use Sonarr's episode list get Sonarr's new titles and dates ("TBA" episodes stayed unaired for ever).
- An unplaced play keeps its first explanation after Plex removes the item.
- Import page: the "Imported" message stays after a Prime Video import, and a Trakt import shows what is left afterwards.
- Settings shows an error instead of "Loading" for ever when the server does not answer, and gives the address for the Plex webhook.

## [0.3.0] - 2026-12-22

### Added
- **First visitor creates the login.** A new install opens on a set-up page (user name, password of at least 12
  characters, typed twice). `PASSWORD_HASH_B64` in the environment is optional now; where it is set nothing changes.
  `docker exec seenarr node server/dist/cli.js reset-login` removes a login made on the page and signs everyone out.
- `/health`, the health address all H0m3Lab apps share. `/api/v1/health` stays.
- Trakt import: with several export folders you choose which one; only the first could be imported.

### Security
- 10 sign-in attempts per 15 minutes (was per 5).
- Answers with your data carry `Cache-Control: no-store`; a request that takes over a minute to arrive is dropped.
- A Plex webhook secret under 16 characters is not used: the webhook stays off and the log says so.
- The base image is fixed by digest.

### Fixed
- A Sonarr series that matches two shows here marked both as "removed from Sonarr".
- A Prime Video name linked to a show you deleted since broke the import of that name.
- Trakt shows without a Trakt ID were all treated as one show.
- "Link to TVmaze" that was refused still changed the show's conflict rule.
- An empty number setting such as `PORT=` counted as 0; it means the default now.
- A crash while saving a poster could leave half a picture, and a stop during the copy made before an import half a copy that
  looked complete.
- `docker stop` lets a running sync finish (up to 8 seconds) and closes the database cleanly.

### Changed
- Compose example: container logs capped at 30 MB.

### Docs
- Plain-English code comments, section by section (no code changes).

## [0.2.8] - 2026-12-16

### Added
- App logo: browser tab icon, iPhone home-screen icon, and the logo beside the name in the header and on the sign-in page.

## [0.2.7] - 2026-12-14

### Security
- The host name check read a malformed `Host` header such as `[localhostx` or `[::1]evil` as a name it trusts. Only a
  well-formed `[IPv6]` address, with or without a port, is accepted now.

### Fixed
- An empty episode list from TVmaze withdrew every known episode of the show, so new plays went to the review queue.
  It is now treated as a failed refresh: nothing changes and the next pass tries again. A show without any episodes
  yet still refreshes normally, and a show whose episodes come from Sonarr keeps them.
- A show that the Plex webhook added while a Plex sync was running could be added a second time by the sync, as an
  empty double. A show deleted during a sync could come back the same way. Both are looked up again before adding.
- A show that is not on TVmaze keeps using Sonarr's episode list when a TVmaze lookup fails, so plays can still be
  placed on it.

## [0.2.6] - 2026-12-09

### Security
- Changing the password did not end existing sessions, so a stolen cookie kept working for up to 30 days. Seenarr
  now signs everyone out when it starts with a different password.
- The Plex webhook's error handler could itself throw (e.g. a busy database), which ended the process.
- IDs from a Trakt import file are URL-encoded before the TVmaze lookup.
- New test: a signed-in POST without the `x-tv-tracker` header is refused (the CSRF check had no test).
  (Claude weekly audit 2026-12-09.)

## [0.2.5] - 2026-12-09

### Security
- The Plex webhook checks the secret in its URL before reading the body (up to 20 MB), so wrong URLs cost nothing.
- The log redaction of webhook URLs now matches the decoded path in any case (`/%61pi/v1/webhooks/...` was logged
  in full).
- Posters are fetched only over https from TVmaze's own hosts, without following redirects, image types only, at
  most 5 MB (the URL comes from TVmaze's API response).

## [0.2.4] - 2026-12-09

### Security
- `TRUST_PROXY` now accepts only explicit reverse-proxy IP addresses or CIDRs (comma-separated). `true`, hop counts
  and named ranges are refused at startup with a message saying what to set. With `TRUST_PROXY=true` a client that
  reached Seenarr directly (not through the proxy) could send a new fake `X-Forwarded-For` with every login attempt
  and never hit the login rate limit. New tests check a direct client and a client behind a trusted proxy
  separately. **If your `TRUST_PROXY` is `true` or a number, change it to your proxy's IP before updating**, or
  Seenarr will not start. Found by an outside AI audit (Codex).

## [0.2.3] - 2026-12-08

### Security
- Host check against DNS rebinding: the app now answers only under an IP address, `localhost` or a name listed in
  the new `ALLOWED_HOSTS` setting; any other name gets 421. **If you open Seenarr under a host name (reverse proxy),
  add that name to `ALLOWED_HOSTS` before updating.** Found by Codebrief's weekly AI audit.

## [0.2.2] - 2026-12-08

### Security
- **Login bypass (critical):** the login check compared the raw request path with `/api/`, but the router decodes the
  path first, so a URL like `/%61pi/v1/shows` reached the API without signing in: anyone who could reach Seenarr could
  read the whole watch history and use the write routes (delete shows, apply imports). The check now uses the route
  the router actually matched. New tests send encoded spellings of API paths and require a 401. Found by the weekly
  AI audit (Codebrief), confirmed against a running instance. **Update now** if Seenarr is reachable by anyone else.

## [0.2.1] - 2026-12-08

### Security
- Vite 5.4 → 6.4 (and `@vitejs/plugin-react` 4.7) for GHSA-587h-7wmj-h5pm in vite's development server.
  Seenarr only uses Vite to build the web page, so the running app was not exposed; this clears the
  advisory. No setting or data changes.

## [0.2.0] - 2026-12-08

### Security
- The server trusted `X-Forwarded-For` from anyone, so a client could send a new fake IP with every login
  attempt and get around the login rate limit (10 per 5 minutes). Forwarded headers are now ignored unless
  the new `TRUST_PROXY` names your reverse proxy. **Behind a reverse proxy, set `TRUST_PROXY`** (else every
  user shares the proxy's IP for the rate limit).
- A login over HTTPS (seen directly or through a trusted proxy) now always gets a secure cookie, even with
  `COOKIE_SECURE` unset.

### Fixed
- A sync whose first database write failed (database locked or disk full) stopped every later sync until a
  restart, and could crash the server with an unhandled rejection. Each run is now isolated and the queue
  always continues.
- A Plex item id containing `%` or `_` could mark the wrong episode as available in Plex (SQL `LIKE`
  wildcards); they are now matched literally.

### Changed
- Login now asks for a username as well as the password. The username comes from
  `LOGIN_USERNAME` (default `admin`, not case-sensitive). Wrong username or password gives one
  shared error message.

## [0.1.1] - 2026-11-19

Security update. No changes to settings or data; upgrading is a rebuild (`docker compose build && docker compose up -d`).

### Security
- `@fastify/static` 8 → 10: fixes path traversal in directory listing, route guard bypass via
  encoded path separators, and authorization bypass via non-canonical URL paths. Pulls in fixed
  `glob` and `minimatch` (filesystem traversal after timeout, denial of service).
- `zod` 3 → 4: fixes memory exhaustion while validating oversized collections. Validation errors
  keep the same `{"error": "Invalid input", "issues": [...]}` shape; issue messages are worded differently.
- `react-router-dom` 6 → 7: fixes an open redirect via backslashes in links and navigation.
- `npm audit` now reports no known vulnerabilities in production dependencies.

## [0.1.0] - 2026-11-19

First public release.

### Added
- Dashboard with Continue Watching, new episodes, and Coming Soon.
- My Shows and Show pages with season progress; mark episodes, seasons, or whole shows watched
  or unwatched, with a "hide fully watched" toggle.
- Sonarr sync (series list) and TVmaze episode data, with retries after failed syncs.
- Plex history sync (hourly) and optional webhook; only `PLEX_ACCOUNT_ID`'s plays count.
- Review queue for plays that cannot be placed with confidence; Plex bonus files set aside.
- Matching by file and episode title when dates or numbering disagree, ignoring apostrophes.
- Trakt data export import (ID matching, bulk-click dates kept unknown, missing shows added by ID).
- Prime Video history import with preview, show linking, and a database copy before writing.
- Recently Watched page with source badges and source filter; archived shows hidden.
- Show deletion from the web app only, remembered so syncs do not re-create it.
- Docker image, example Compose file, `.env.example`, MIT license.
- Project docs (CLAUDE.md, this changelog), CI (build, tests, Docker build, secret scan), `npm test`.

[Unreleased]: https://github.com/H0m3Lab/seenarr/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/H0m3Lab/seenarr/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/H0m3Lab/seenarr/compare/v0.2.7...v0.3.0
[0.2.7]: https://github.com/H0m3Lab/seenarr/compare/v0.2.6...v0.2.7
[0.2.6]: https://github.com/H0m3Lab/seenarr/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/H0m3Lab/seenarr/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/H0m3Lab/seenarr/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/H0m3Lab/seenarr/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/H0m3Lab/seenarr/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/H0m3Lab/seenarr/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/H0m3Lab/seenarr/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/H0m3Lab/seenarr/releases/tag/v0.1.1
[0.1.0]: https://github.com/H0m3Lab/seenarr/releases/tag/v0.1.0
