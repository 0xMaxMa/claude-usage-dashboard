# Claude Code Usage Dashboard

A real-time utilization monitor for Claude (claude.ai) and ChatGPT (Codex) subscriptions. Tracks session and weekly limits for several accounts, with a dark-themed web dashboard and optional retro / RPG themes.

![Dashboard](https://img.shields.io/badge/stack-Node.js%20%7C%20Postgres%20%7C%20Express-blue)
![License](https://img.shields.io/badge/license-MIT-green)

---

## Features

- **Real-time usage tracking** — weekly limit for every account; the session window (Claude 5-hour) and Sonnet-only limit are shown only when the API reports them. ChatGPT windows are placed by their reported length (a Pro plan's single 7-day window is the weekly limit)
- **Claude + ChatGPT accounts** — added, renamed, enabled/disabled, tested and deleted on the Settings page
- **Usage trend chart** — how much of the weekly limit was used per hour (24h) or per 6 hours (7d); weekly resets are handled
- **Postgres storage** — 90-day snapshot history; credentials encrypted at rest (AES-256-GCM)
- **Login** — password (scrypt hash in the DB), 30-day signed cookie, rate-limited logins
- **Service status** — Claude (`status.claude.com`) and OpenAI (`status.openai.com`) in one box; shows "Status unknown" when a feed cannot be fetched
- **Theme switcher** — 🌙 Default / 🎮 Retro / ⚔️ RPG (persisted via localStorage)
- **Docker ready** — `docker-compose.yml` runs the app and Postgres

---

## Quick Start

```bash
cp .env.example .env
# Fill in POSTGRES_PASSWORD, ACCOUNTS_ENC_KEY, SESSION_SECRET and a first DASHBOARD_PASSWORD
docker compose up -d --build
# Dashboard → http://localhost:4747 → log in → Settings → Add account
```

The app publishes host port `4747` on all interfaces (`4747:3737` — host 4747 → in-container 3737), so a reverse proxy running elsewhere on the host network (e.g. a proxy service pointing at `<host-ip>:4747`) can reach it. The login page is then reachable by anything that can reach that port, so restrict it with a firewall or keep it behind an authenticated HTTPS proxy if the host is exposed to untrusted networks.

After the first start the password is stored as a hash in Postgres; delete `DASHBOARD_PASSWORD` from `.env`.

### Adding accounts (Settings page)

- **Claude**: paste the `sessionKey` cookie from claude.ai (DevTools → Application → Cookies). The org ID is detected automatically.
- **ChatGPT**: either *Sign in with ChatGPT* (device code, same as the Codex CLI; enable device code authorization in ChatGPT's security settings first), or paste the contents of `~/.codex/auth.json` after `codex login`. Access tokens are refreshed automatically and the rotated refresh token is saved.

Stored credentials are never sent back to the browser; the page shows only a masked hint.

---

## Docker

### Using Make

```bash
make build    # docker compose down → rebuild → up -d
make up       # docker compose up -d
make down     # docker compose down
make logs     # tail logs
```

### Manual

```bash
docker compose up -d --build
npm test          # unit tests (node:test, needs `npm install` on the host); Postgres tests are skipped
npm run test:pg   # everything, against a throwaway Postgres container (needs Docker)
```

---

## Configuration

`.env` holds only what is needed before the database is reachable:

| Variable | Default | Description |
|----------|---------|-------------|
| `POSTGRES_PASSWORD` | *(required)* | Postgres password; compose builds `DATABASE_URL` from it |
| `ACCOUNTS_ENC_KEY` | *(required)* | 64 hex chars (`openssl rand -hex 32`) encrypting stored credentials. Back it up; never store it in the DB |
| `SESSION_SECRET` | *(required)* | Cookie signing key, 32+ chars (`openssl rand -hex 32`) |
| `DASHBOARD_PASSWORD` | *(first start only)* | Seeds the login password hash when the DB has none (12+ characters; sample values are refused) |
| `PORT` | `3737` | In-container port (published on host port `4747`) |
| `COOKIE_SECURE` | `false` | Always set the `Secure` cookie flag (auto-set on HTTPS / `X-Forwarded-Proto: https`) |
| `TRUST_PROXY` | *(unset)* | Express `trust proxy`: `true`, `false`, a hop count (e.g. `1`) or a comma-separated list of IPs/subnets, so the login rate limit sees real client IPs |

Only set `TRUST_PROXY` if your proxy really passes the client IP. Check what reaches the app first. A proxy that sends `X-Forwarded-For: 127.0.0.1` for everyone (some HTTPS forwards do) gains nothing from it, so leave it unset there.

The fetch interval, accounts and the password hash live in Postgres and are edited on the Settings page.
On first start the app also imports any legacy `ACCOUNT_N_*` / `SESSION_KEY` env vars and the old `data/usage.db` SQLite history (the file is kept as a backup).

### Authentication

Every page and API endpoint requires a login. The app refuses to start without `SESSION_SECRET`, `ACCOUNTS_ENC_KEY`, `DATABASE_URL`, or a password (hash in the DB, or `DASHBOARD_PASSWORD` on first start).
Signing in sets a signed `HttpOnly` cookie that lasts 30 days and renews itself while you keep using the dashboard.
Changing the password (Settings page) or `SESSION_SECRET` signs everyone else out. Failed logins are limited to 5 per minute per IP, then locked out with increasing delays (max 1 hour).

Forgot the password? Reset it from the host:

```bash
docker compose exec -it claude-usage-dashboard node scripts/reset-password.mjs            # type a new one
docker compose exec claude-usage-dashboard node scripts/reset-password.mjs --generate   # print a random one
```

Run `DASHBOARD_PASSWORD=… scripts/verify-auth.sh [base_url]` to check auth and the settings API end to end.

---

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /` | Dashboard UI |
| `GET /settings` | Settings page |
| `GET /api/usage?account=` | Latest usage snapshot (JSON) |
| `GET /api/trend?account=&range=24h\|7d` | Weekly-limit % used per hour / 6 hours |
| `GET /api/accounts`, `/api/accounts-summary` | Enabled accounts (+ latest %) |
| `POST /api/scrape` | Fetch all accounts now |
| `GET /api/health` | Fetch status |
| `GET /api/status` | Claude + OpenAI service status (cached, refreshed every fetch round) |
| `GET /api/settings` | Accounts (masked), fetch interval |
| `POST /api/settings/accounts` | Add an account (and test it) |
| `PATCH /api/settings/accounts/:id` | Rename, enable/disable, replace credential |
| `DELETE /api/settings/accounts/:id` | Delete an account and its history |
| `POST /api/settings/accounts/:id/test` | Test the connection |
| `POST /api/settings/gpt/device/start`, `/poll` | ChatGPT device-code login |
| `PUT /api/settings/scrape-interval` | Fetch interval (minutes) |
| `POST /api/settings/password` | Change the login password |
| `GET /login`, `POST /login` | Login page and form (the only unauthenticated routes) |
| `POST /logout` | Clear the session cookie |

---

## Project Structure

```
claude-usage-dashboard/
├── server.mjs          # Express app: routes, scrape loop
├── auth.mjs            # Login page, session cookie, rate limit, change password
├── accounts.mjs        # Account service: validation, encryption, per-provider scraping
├── providers/
│   ├── claude.mjs      # claude.ai usage
│   └── gpt.mjs         # ChatGPT/Codex usage, token refresh, device login
├── db.mjs              # Postgres schema + queries
├── migrate.mjs         # One-time import of env accounts + SQLite history
├── trend.mjs           # Usage-per-period calculation
├── status.mjs          # Claude / OpenAI status page feeds
├── secrets.mjs         # AES-GCM credential encryption, scrypt password hashing
├── config.mjs          # Loads .env for local runs
├── scripts/            # reset-password.mjs, verify-auth.sh, repair-history.mjs, test-with-pg.sh
├── test/               # node:test unit tests
├── public/
│   ├── index.html      # Dashboard UI
│   └── settings.html   # Settings UI
├── Dockerfile
└── docker-compose.yml  # app + postgres
```

---

## Themes

Toggle between themes using the button in the top-right corner of the dashboard. The selected theme is saved to `localStorage` and persists across sessions.

| Theme | Description |
|-------|-------------|
| 🌙 **Default** | Dark Material Design theme |
| 🎮 **Retro** | Pixel art style — cream cards, brown diamond background |
| ⚔️ **RPG** | Pixel RPG style |

---

## Public Access (optional)

Expose the dashboard publicly using [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/):

```bash
cloudflared tunnel --protocol http2 --url http://localhost:4747
```

For a persistent URL, configure a named Cloudflare tunnel or use Caddy as a reverse proxy.

---

## License

MIT
