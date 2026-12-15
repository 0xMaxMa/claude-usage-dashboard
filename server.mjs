import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from './config.mjs';
import { createDeviceLogins } from './providers/gpt.mjs';
import { fetchAllStatus, UNKNOWN_STATUS } from './status.mjs';
import * as store from './db.mjs';
import { parseEncKey } from './secrets.mjs';
import { authConfigError, createAuth, parseTrustProxy } from './auth.mjs';
import {
  createAccountService, prepareCredential, publicAccount, validateName, usageSummary, usageWindows, weeklyWindowMs, ValidationError, PROVIDERS,
} from './accounts.mjs';
import { importEnvAccounts, importSqliteHistory, seedPassword, seedScrapeInterval } from './migrate.mjs';
import { RANGES, computeTrend, rangeStart } from './trend.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function fatal(msg) {
  console.error(`FATAL: ${msg}`);
  process.exit(1);
}

const authError = authConfigError();
if (authError) fatal(`refusing to start without authentication: ${authError}`);
const encKey = parseEncKey(process.env.ACCOUNTS_ENC_KEY);
if (!encKey) fatal('ACCOUNTS_ENC_KEY must be 64 hex chars (openssl rand -hex 32)');
if (!process.env.DATABASE_URL) fatal('DATABASE_URL is not set');
let trustProxy;
try {
  trustProxy = parseTrustProxy(process.env.TRUST_PROXY);
} catch (err) {
  fatal(err.message);
}

const db = store.createDb(process.env.DATABASE_URL);

async function waitForDb() {
  for (let i = 1; ; i++) {
    try {
      await db.query('SELECT 1');
      return;
    } catch (err) {
      if (i >= 30) throw err;
      console.log(`[db] waiting for Postgres (${err.message})`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

await waitForDb().catch((err) => fatal(`cannot reach Postgres: ${err.message}`));
await store.initSchema(db);
const accounts = createAccountService({ db, encKey });
await seedPassword(db, process.env).catch((err) => fatal(err.message));
await seedScrapeInterval(db, process.env);
await importEnvAccounts(db, accounts, process.env).catch((err) => fatal(`importing env accounts: ${err.message}`));
await importSqliteHistory(db, path.join(__dirname, 'data', 'usage.db')).catch((err) => fatal(`importing SQLite history: ${err.message}`));

let passwordHash = await store.getSetting(db, 'auth.password_hash');
if (!passwordHash) {
  fatal('no dashboard password in the database. Set DASHBOARD_PASSWORD for one start, '
    + 'or run: docker compose exec claude-usage-dashboard node scripts/reset-password.mjs');
}
const passwords = {
  get: () => passwordHash,
  reload: async () => { passwordHash = (await store.getSetting(db, 'auth.password_hash')) || passwordHash; },
  set: async (hash) => { await store.setSetting(db, 'auth.password_hash', hash); passwordHash = hash; },
};
setInterval(() => passwords.reload().catch(() => {}), 30000).unref();

const app = express();
app.disable('x-powered-by');
// Behind a reverse proxy set TRUST_PROXY (e.g. 1) so the login rate limit sees the real client IP.
app.set('trust proxy', trustProxy);
// Must stay first: everything below (pages, static files, API) requires a session.
app.use(createAuth({
  secret: process.env.SESSION_SECRET,
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  passwords,
}));
app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── scraping ────────────────────────────────────────────────────────────────

let latestStatus = { claude: UNKNOWN_STATUS, openai: UNKNOWN_STATUS };
let scrapeTimer = null;
let scrapeIntervalMin = Number(await store.getSetting(db, 'scrape.interval_min')) || 5;
const accountState = {}; // id → { lastFetchedAt, nextFetchAt, lastError }
const stateOf = (id) => (accountState[id] ||= { lastFetchedAt: null, nextFetchAt: null, lastError: null });

async function scrapeAccount(row) {
  const state = stateOf(row.id);
  try {
    const usage = await accounts.fetchUsageFor(row);
    await store.saveSnapshot(db, row.id, usage);
    state.lastFetchedAt = new Date().toISOString();
    state.lastError = null;
    console.log(`[${state.lastFetchedAt}] [${row.name}] ${row.provider}: session=${usage.session_pct}% weekly=${usage.weekly_pct}%`);
    return usage;
  } catch (err) {
    state.lastError = err.message;
    console.error(`Scrape failed for [${row.name}]:`, err.message);
    throw err;
  } finally {
    state.nextFetchAt = new Date(Date.now() + scrapeIntervalMin * 60000).toISOString();
  }
}

async function scrapeAll() {
  const rows = await store.listAccounts(db, { enabledOnly: true });
  const [status] = await Promise.allSettled([fetchAllStatus(), ...rows.map(scrapeAccount)]);
  if (status.status === 'fulfilled') latestStatus = status.value;
}

function scheduleScrapes() {
  clearTimeout(scrapeTimer);
  scrapeTimer = setTimeout(async () => {
    await scrapeAll().catch((err) => console.error('Scrape loop error:', err.message));
    scheduleScrapes();
  }, scrapeIntervalMin * 60000);
}

// ── dashboard API ───────────────────────────────────────────────────────────

const enabledAccounts = () => store.listAccounts(db, { enabledOnly: true });

async function resolveAccount(req) {
  const rows = await enabledAccounts();
  return rows.find((a) => a.id === req.query.account) || rows[0] || null;
}

const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);

app.get('/api/accounts', wrap(async (req, res) => {
  res.json((await enabledAccounts()).map((a) => ({ id: a.id, name: a.name, provider: a.provider })));
}));

app.get('/api/accounts-summary', wrap(async (req, res) => {
  const rows = await enabledAccounts();
  const latest = await store.getLatestForAccounts(db, rows.map((a) => a.id));
  res.json(rows.map((a) => {
    const l = latest.get(a.id);
    return {
      id: a.id,
      name: a.name,
      provider: a.provider,
      session_pct: l?.five_hour_pct ?? null,
      session_resets_at: l?.five_hour_resets_at ?? null,
      weekly_pct: l?.seven_day_pct ?? null,
      weekly_resets_at: l?.seven_day_resets_at ?? null,
      windows: usageWindows(a.provider, l?.raw_json),
      last_error: stateOf(a.id).lastError,
    };
  }));
}));

app.get('/api/usage', wrap(async (req, res) => {
  const acc = await resolveAccount(req);
  if (!acc) return res.json({ ok: false, data: null, error: 'No accounts configured — add one in Settings' });
  const latest = await store.getLatest(db, acc.id);
  const state = stateOf(acc.id);
  if (!latest) return res.json({ ok: false, data: null, account_id: acc.id, error: state.lastError });
  const { raw_json: raw, ...rest } = latest;
  res.json({
    ok: true,
    data: { ...rest, raw },
    last_fetched_at: state.lastFetchedAt,
    next_fetch_at: state.nextFetchAt,
    last_error: state.lastError,
    account_id: acc.id,
    account_name: acc.name,
    provider: acc.provider,
    windows: usageWindows(acc.provider, raw),
  });
}));

app.get('/api/trend', wrap(async (req, res) => {
  const range = RANGES[req.query.range] ? req.query.range : '24h';
  const acc = await resolveAccount(req);
  if (!acc) return res.json({ ok: false, data: null });
  const [rows, latest] = await Promise.all([
    store.getSnapshotsSince(db, acc.id, new Date(rangeStart(range))),
    store.getLatest(db, acc.id),
  ]);
  const window = latest?.seven_day_resets_at
    ? { resets_at: latest.seven_day_resets_at, window_ms: weeklyWindowMs(acc.provider, latest.raw_json) }
    : null;
  res.json({ ok: true, account_id: acc.id, data: computeTrend(rows, range, Date.now(), window) });
}));

// Claude and OpenAI service status, refreshed with every scrape round.
app.get('/api/status', (req, res) => res.json(latestStatus));

app.post('/api/scrape', wrap(async (req, res) => {
  await scrapeAll();
  res.json({ ok: true });
}));

app.get('/api/health', wrap(async (req, res) => {
  const acc = await resolveAccount(req);
  const state = acc ? stateOf(acc.id) : {};
  res.json({
    ok: true,
    last_fetched_at: state.lastFetchedAt ?? null,
    next_fetch_at: state.nextFetchAt ?? null,
    total_snapshots: acc ? await store.getTotalCount(db, acc.id) : 0,
    accounts: (await enabledAccounts()).map((a) => ({ id: a.id, name: a.name, provider: a.provider })),
  });
}));

// ── settings API ────────────────────────────────────────────────────────────

async function testAccount(row) {
  try {
    const usage = await scrapeAccount(row);
    return { ok: true, ...usageSummary(usage) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

app.get('/api/settings', wrap(async (req, res) => {
  const rows = await store.listAccounts(db);
  res.json({
    ok: true,
    accounts: rows.map((r) => publicAccount(r, stateOf(r.id))),
    scrape_interval_min: scrapeIntervalMin,
    providers: PROVIDERS,
  });
}));

app.put('/api/settings/scrape-interval', wrap(async (req, res) => {
  const n = Number(req.body?.minutes);
  if (!Number.isInteger(n) || n < 1 || n > 60) throw new ValidationError('Interval must be 1–60 minutes');
  await store.setSetting(db, 'scrape.interval_min', n);
  scrapeIntervalMin = n;
  scheduleScrapes();
  res.json({ ok: true, scrape_interval_min: n });
}));

app.post('/api/settings/accounts', wrap(async (req, res) => {
  const { name, provider, credential } = req.body || {};
  if (!PROVIDERS.includes(provider)) throw new ValidationError('Unknown provider');
  const cleanName = validateName(name);
  const cred = await prepareCredential(provider, credential);
  const row = await accounts.create({ name: cleanName, provider, credential: cred });
  const test = await testAccount(row);
  res.status(201).json({ ok: true, account: publicAccount(row, stateOf(row.id)), test });
}));

app.patch('/api/settings/accounts/:id', wrap(async (req, res) => {
  const row = await store.getAccount(db, req.params.id);
  if (!row) return res.status(404).json({ ok: false, error: 'Account not found' });
  const { name, enabled, credential } = req.body || {};
  const updated = await accounts.update(row, { name, enabled, credential });
  if (!updated) return res.status(404).json({ ok: false, error: 'Account not found' });
  if (credential !== undefined) stateOf(row.id).lastError = null;
  res.json({ ok: true, account: publicAccount(updated, stateOf(row.id)) });
}));

app.delete('/api/settings/accounts/:id', wrap(async (req, res) => {
  if (!(await store.deleteAccount(db, req.params.id))) {
    return res.status(404).json({ ok: false, error: 'Account not found' });
  }
  delete accountState[req.params.id];
  res.json({ ok: true });
}));

app.post('/api/settings/accounts/:id/test', wrap(async (req, res) => {
  const row = await store.getAccount(db, req.params.id);
  if (!row) return res.status(404).json({ ok: false, error: 'Account not found' });
  res.json({ ok: true, test: await testAccount(row) });
}));

// ChatGPT device-code login (single-flight per login, see createDeviceLogins).
const deviceLogins = createDeviceLogins();

app.post('/api/settings/gpt/device/start', wrap(async (req, res) => {
  const { name, account_id: reconnectId } = req.body || {};
  let target;
  if (reconnectId) {
    const existing = await store.getAccount(db, reconnectId);
    if (!existing || existing.provider !== 'gpt') return res.status(404).json({ ok: false, error: 'Account not found' });
    target = { reconnectId };
  } else {
    target = { name: name ? validateName(name) : '' };
  }
  res.json({ ok: true, ...(await deviceLogins.begin(target)) });
}));

async function completeDeviceLogin(cred, { reconnectId, name }) {
  let row;
  if (reconnectId) {
    row = await accounts.saveCredential({ id: reconnectId, provider: 'gpt' }, cred);
    if (!row) throw new ValidationError('Account was deleted during login');
    stateOf(row.id).lastError = null;
  } else {
    // name was validated at start; an email can be longer than a name may be
    const label = name || (cred.email && cred.email.length <= 60 ? cred.email : 'ChatGPT');
    row = await accounts.create({ name: label, provider: 'gpt', credential: cred });
  }
  const test = await testAccount(row);
  return { account: publicAccount(row, stateOf(row.id)), test };
}

app.post('/api/settings/gpt/device/poll', wrap(async (req, res) => {
  const result = await deviceLogins.check(req.body?.device_auth_id, completeDeviceLogin);
  if (result.expired) return res.status(410).json({ ok: false, error: 'Login code expired — start again' });
  res.json({ ok: true, ...result });
}));

// ── pages ───────────────────────────────────────────────────────────────────

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/settings', (req, res) => res.sendFile(path.join(__dirname, 'public', 'settings.html')));

app.get('/rpg-preview', (req, res) => {
  let html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
  html = html.replace('data-theme="default"', 'data-theme="rpg"');
  html = html.replace('<head>', '<head><script>localStorage.setItem("claude-usage-theme","rpg");</script>');
  res.send(html);
});

app.use((err, req, res, next) => {
  if (err instanceof ValidationError) {
    return res.status(400).json({ ok: false, error: err.message });
  }
  if (err?.code === '23505') return res.status(409).json({ ok: false, error: 'An account with this id already exists' });
  console.error('Request failed:', err.message);
  res.status(500).json({ ok: false, error: err.message || 'Internal error' });
});

app.listen(CONFIG.PORT, async () => {
  const rows = await store.listAccounts(db);
  console.log(`Claude Usage Dashboard running on http://localhost:${CONFIG.PORT}`);
  console.log(`Accounts: ${rows.map((a) => `${a.name} (${a.provider}${a.enabled ? '' : ', disabled'})`).join(', ') || 'none — add one in Settings'}`);
  scrapeAll().catch((err) => console.error('Initial scrape failed:', err.message)).finally(scheduleScrapes);
});
