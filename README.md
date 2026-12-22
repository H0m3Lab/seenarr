<p align="center"><img src="web/public/logo.svg" alt="Seenarr logo" width="120"></p>

# Seenarr

**A self-hosted, permanent TV watch history. A Trakt replacement that you own.** By H0m3Lab.

Seenarr keeps one person's complete record of every episode they've watched, fed automatically
from Plex and organised by your Sonarr library, with episode data from TVmaze. Your history lives
in a single SQLite file on your own server, and nothing gets lost when Plex or Sonarr is rebuilt.

## Features

- **Dashboard:** Continue Watching ("next: S03E05"), new episodes, Coming Soon.
- **My Shows / Show pages:** season-by-season progress. Mark episodes, seasons or whole shows watched or unwatched.
- **Recently Watched:** with a source badge (Plex, Trakt, Prime Video, Netflix, by hand) and filters.
- **Plex:** an hourly history sync plus an optional webhook for instant updates. Only your account's plays
  count (`PLEX_ACCOUNT_ID`), so family members' viewing doesn't land in your history.
- **Sonarr:** your series list becomes your show list. New series arrive as "discovered", off the
  dashboard, until you watch them.
- **Imports:** Trakt data export (matched by TVDB/IMDb/TMDB ids), Prime Video history. Every import has a
  preview first and makes a database copy before it writes anything.
- **Review queue:** plays it can't place with confidence are parked for you, never guessed. Bonus files and
  extras are filtered out.
- **History you can trust:** watch events are append-only and the "watched" state is derived from them, so a
  resync can't undo your manual changes. Episodes are never deleted, only flagged. Deleting a show is
  GUI-only, and it is remembered so syncs don't bring it back.

## Install (Docker)

```bash
git clone https://github.com/H0m3Lab/seenarr.git && cd seenarr
cp docker-compose.example.yml docker-compose.yml   # adjust the data path, Plex/Sonarr URLs, port
cp .env.example .env && chmod 600 .env
docker compose up -d --build
```

Open `http://<host>:8210` right away: **the first person to open it creates the login**. Forgot it?
`docker exec seenarr node server/dist/cli.js reset-login`, and the next visitor creates a new one. Then add your Sonarr and Plex details (see below), or start by adding
shows by hand. Seenarr is single-user and meant for your LAN. If you put it behind a reverse proxy, set
`TRUST_PROXY` to the proxy's IP address (not `true`), `ALLOWED_HOSTS` to the name you open it under, and, with HTTPS,
`COOKIE_SECURE=true`. Over plain HTTP the session cookie
travels unencrypted on your network.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOGIN_USERNAME` | `admin` | login username (not case-sensitive) |
| `PASSWORD_HASH_B64` | | optional: a fixed login. It replaces one made on the set-up page. Make it with `printf '%s' 'your-password' \| docker run --rm -i --network none seenarr:local node server/dist/cli.js hash-password` |
| `SONARR_URL`, `SONARR_API_KEY` | | your Sonarr (Settings → General → API Key). Read-only use |
| `PLEX_URL`, `PLEX_TOKEN` | | your Plex server and a Plex token. Read-only use |
| `PLEX_ACCOUNT_ID` | `1` | whose plays count: `1` is the Plex server owner |
| `PLEX_WEBHOOK_SECRET` | | optional, at least 16 characters. In Plex, add the webhook `http://<host>:8210/api/v1/webhooks/plex/<this secret>` (needs Plex Pass) |
| `COOKIE_SECURE` | `false` | `true` when served over HTTPS (behind a proxy named in `TRUST_PROXY` that says https, the cookie is secure anyway) |
| `TRUST_PROXY` | | your reverse proxy's IP address or CIDR, comma-separated for several (e.g. `192.0.2.10` or `192.0.2.10,192.0.2.11`). Only these may set `X-Forwarded-For`. Empty = no proxy: the header is ignored, so nobody can fake their IP to get around the login limit. `true` and hop counts are refused at startup |
| `ALLOWED_HOSTS` | | host names the page may be opened under (comma-separated), e.g. your reverse proxy's name. IP addresses and `localhost` always work; any other name gets 421, so a DNS-rebinding web page can't reach Seenarr through your browser |
| `DATA_DIR` | `/data` | where the SQLite database lives (back it up) |
| `TVMAZE_GAP_MS` | `700` | pause between TVmaze requests |
| `DISABLE_SCHEDULER` | `false` | `true` turns off the background syncs (for test copies) |

## Backups

Everything is in `DATA_DIR/tv-tracker.db` (SQLite, WAL mode). Back up the whole `DATA_DIR` folder,
or use `sqlite3 tv-tracker.db ".backup copy.db"` for a consistent copy while it runs.

## Development

Fastify + TypeScript server, React + Vite + TanStack Query front end, better-sqlite3. With Node 22:
`npm ci && npm run build && npm test`. Or run the tests in the built image:
`docker run --rm seenarr:local node --test 'server/dist/test/*.test.js'`.
The internal name is still `tv-tracker` (package names, database file, container); only the display name
is Seenarr. Architecture and rules for contributors (and AI agents) are in [CLAUDE.md](CLAUDE.md).

## Troubleshooting

- **Login fails right after logging in (no session):** `COOKIE_SECURE=true` only works over HTTPS. Use
  `false` on plain HTTP.
- **Plex plays don't show up:** check `PLEX_URL`, `PLEX_TOKEN`, and `PLEX_ACCOUNT_ID` (only that account's
  plays count). Plays Seenarr can't place with confidence wait on the **Review** page.
- **A deleted show doesn't come back from Sonarr:** that's intended. Deletions are remembered so syncs
  can't re-create them.
- **Container can't write the database:** the data folder must be writable by uid 1000 (see the
  example Compose file).
- Logs: `docker compose logs seenarr`.

## Releases and contributing

Versions and changes: [Releases](https://github.com/H0m3Lab/seenarr/releases) and [CHANGELOG.md](CHANGELOG.md).
Bug reports and ideas are welcome as issues; see the
[contribution guide](https://github.com/H0m3Lab/.github/blob/main/CONTRIBUTING.md). Report security
problems privately through the **Security** tab.

## License

MIT - see [LICENSE](LICENSE). Show data from [TVmaze](https://www.tvmaze.com/api) (CC BY-SA).
Not affiliated with Plex, Sonarr, Trakt or TVmaze.
