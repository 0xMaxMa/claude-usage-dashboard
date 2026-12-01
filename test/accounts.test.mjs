import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createAccountService } from '../accounts.mjs';
import { encryptJson, parseEncKey } from '../secrets.mjs';

const encKey = parseEncKey('33'.repeat(32));
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

// Minimal stand-in for the pg pool: getAccount() is the only query fetchUsageFor makes for Claude.
function fakeDb(row) {
  return { query: async () => ({ rows: [row] }) };
}

test('a failed scrape rejects to the caller without an unhandled rejection (regression: crash loop)', async () => {
  const row = {
    id: 'acc-x', name: 'X', provider: 'claude',
    credential: encryptJson(encKey, { session_key: 'sk-ant-sid02-x', org_id: 'o' }, 'acc-x'),
  };
  globalThis.fetch = async () => new Response('{}', { status: 403, statusText: 'Forbidden' });
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  try {
    const svc = createAccountService({ db: fakeDb(row), encKey });
    await assert.rejects(svc.fetchUsageFor(row), /403/);
    await assert.rejects(svc.fetchUsageFor(row), /403/); // the queue keeps working after a failure
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ── review fixes ────────────────────────────────────────────────────────────
import * as store from '../db.mjs';
import { decryptJson } from '../secrets.mjs';
import { prepareCredential, ValidationError } from '../accounts.mjs';
import { resolveClaudeOrg } from '../providers/claude.mjs';
import { freshDb, pgOptions } from './pg.mjs';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const CLAUDE_KEY = 'sk-ant-sid01-' + 'b'.repeat(30);
const ORG_A = '11111111-1111-1111-1111-111111111111';
const ORG_B = '22222222-2222-2222-2222-222222222222';
const stored = async (db, id) => decryptJson(encKey, (await store.getAccount(db, id)).credential, id);

test('a token refresh never overwrites a ChatGPT reconnect saved while it ran (regression: stale refresh wins)', pgOptions, async (t) => {
  const db = await freshDb(t);
  const svc = createAccountService({ db, encKey });
  const row = await svc.create({
    name: 'GPT', provider: 'gpt',
    credential: { access_token: jwt({ exp: 1 }), refresh_token: 'rt-old', account_id: 'acct', email: 'a@b.c', expires_at: 1 },
  });
  const reconnected = { access_token: jwt({ exp: 9e9 }), refresh_token: 'rt-reconnect', account_id: 'acct', email: 'a@b.c', expires_at: 9e12 };
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/oauth/token')) {
      await svc.saveCredential(row, reconnected); // the user finishes Reconnect mid-refresh
      return json(200, { access_token: jwt({ exp: 9e9 }), refresh_token: 'rt-refreshed', expires_in: 3600 });
    }
    return json(200, { rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 604800 } } });
  };
  const usage = await svc.fetchUsageFor(row);
  assert.equal(usage.weekly_pct, 5);
  assert.equal(calls.length, 2);
  assert.equal((await stored(db, row.id)).refresh_token, 'rt-reconnect');
});

test('a token refresh is still saved when nothing changed meanwhile', pgOptions, async (t) => {
  const db = await freshDb(t);
  const svc = createAccountService({ db, encKey });
  const row = await svc.create({
    name: 'GPT', provider: 'gpt',
    credential: { access_token: jwt({ exp: 1 }), refresh_token: 'rt-old', account_id: 'acct', email: '', expires_at: 1 },
  });
  globalThis.fetch = async (url) => (String(url).includes('/oauth/token')
    ? json(200, { access_token: jwt({ exp: 9e9 }), refresh_token: 'rt-new', expires_in: 3600 })
    : json(200, { rate_limit: {} }));
  await svc.fetchUsageFor(row);
  assert.equal((await stored(db, row.id)).refresh_token, 'rt-new');
});

test('renaming with an invalid key changes nothing (regression: rename persisted despite the 400)', pgOptions, async (t) => {
  const db = await freshDb(t);
  const svc = createAccountService({ db, encKey });
  const row = await svc.create({ name: 'Alpha', provider: 'claude', credential: { session_key: CLAUDE_KEY, org_id: ORG_A } });
  await assert.rejects(svc.update(row, { name: 'Renamed', enabled: false, credential: { session_key: 'not-a-key' } }), ValidationError);
  const after = await store.getAccount(db, row.id);
  assert.equal(after.name, 'Alpha');
  assert.equal(after.enabled, true);
  assert.equal(after.credential, row.credential);

  await assert.rejects(svc.update(row, { name: 'Renamed', enabled: 'no' }), ValidationError);
  assert.equal((await store.getAccount(db, row.id)).name, 'Alpha');

  const ok = await svc.update(row, { name: 'Renamed', enabled: false });
  assert.equal(ok.name, 'Renamed');
  assert.equal(ok.enabled, false);
});

test('updating a session key without an Org ID keeps the account\'s org', pgOptions, async (t) => {
  const db = await freshDb(t);
  const svc = createAccountService({ db, encKey });
  const row = await svc.create({ name: 'Alpha', provider: 'claude', credential: { session_key: CLAUDE_KEY, org_id: ORG_B } });
  globalThis.fetch = async () => { throw new Error('must not look up organizations'); };
  const newKey = 'sk-ant-sid01-' + 'c'.repeat(30);
  await svc.update(row, { credential: { session_key: newKey, org_id: '' } });
  assert.deepEqual(await stored(db, row.id), { session_key: newKey, org_id: ORG_B });
});

test('a session key with several orgs is not silently bound to the first one', async () => {
  globalThis.fetch = async () => json(200, [{ uuid: ORG_A, name: 'Personal' }, { uuid: ORG_B, name: 'Team' }]);
  await assert.rejects(resolveClaudeOrg({ session_key: CLAUDE_KEY, org_id: '' }), (err) => {
    assert.match(err.message, /2 organizations/);
    assert.ok(err.message.includes(ORG_A) && err.message.includes(ORG_B));
    return true;
  });
  globalThis.fetch = async () => json(200, [{ uuid: ORG_A, name: 'Personal' }]);
  assert.deepEqual(await resolveClaudeOrg({ session_key: CLAUDE_KEY, org_id: '' }), { session_key: CLAUDE_KEY, org_id: ORG_A });
});

test('ChatGPT credentials from the settings form are parsed, never stored as sent (regression: any object with access_token)', async () => {
  const at = jwt({ exp: 9e9, 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-9' } });
  const cred = await prepareCredential('gpt', { access_token: at, refresh_token: 'rt', injected: { huge: 'x'.repeat(100) } });
  assert.deepEqual(Object.keys(cred).sort(), ['access_token', 'account_id', 'email', 'expires_at', 'refresh_token']);
  assert.equal(cred.account_id, 'acct-9');
  await assert.rejects(prepareCredential('gpt', { access_token: 'not-a-jwt' }), /JWT/);
  await assert.rejects(prepareCredential('gpt', { access_token: at, refresh_token: { x: 1 } }), /refresh_token must be a string/);
  await assert.rejects(prepareCredential('gpt', '[1,2]'), /auth\.json/);
});

test('window labels: one helper turns window lengths into words', async () => {
  const { windowLabel, usageWindows } = await import('../accounts.mjs');
  assert.equal(windowLabel(5 * 3600), '5-hour');
  assert.equal(windowLabel(24 * 3600), 'Daily');
  assert.equal(windowLabel(168 * 3600), 'Weekly');
  assert.equal(windowLabel(30 * 86400), '30-day');
  assert.equal(windowLabel(90 * 60), '90-minute');
  assert.equal(windowLabel(3 * 3600), '3-hour');
  assert.equal(windowLabel(null), null);
  assert.deepEqual(usageWindows('claude'), { session: '5-hour', weekly: 'Weekly' });
  assert.deepEqual(usageWindows('gpt', { rate_limit: { primary_window: { used_percent: 9, limit_window_seconds: 604800 }, secondary_window: null } }),
    { session: null, weekly: 'Weekly' });
});

test('a rotated refresh token is saved even when the usage call after the refresh fails (regression: account needed reconnect)', pgOptions, async (t) => {
  const db = await freshDb(t);
  const svc = createAccountService({ db, encKey });
  const row = await svc.create({
    name: 'GPT', provider: 'gpt',
    credential: { access_token: jwt({ exp: 1 }), refresh_token: 'rt-old', account_id: 'acct', email: '', expires_at: 1 },
  });
  globalThis.fetch = async (url) => (String(url).includes('/oauth/token')
    ? json(200, { access_token: jwt({ exp: 9e9 }), refresh_token: 'rt-rotated', expires_in: 3600 })
    : new Response('upstream down', { status: 503 }));
  await assert.rejects(svc.fetchUsageFor(row), /HTTP 503/);
  assert.equal((await stored(db, row.id)).refresh_token, 'rt-rotated');
});

test('a scrape that finishes after its account was deleted stores no history', pgOptions, async (t) => {
  const db = await freshDb(t);
  const svc = createAccountService({ db, encKey });
  const row = await svc.create({ name: 'Gone', provider: 'claude', credential: { session_key: CLAUDE_KEY, org_id: ORG_A } });
  await store.saveSnapshot(db, row.id, { weekly_pct: 1 });
  await store.deleteAccount(db, row.id);
  await store.saveSnapshot(db, row.id, { weekly_pct: 2 }); // the in-flight scrape lands now
  const { rows } = await db.query('SELECT count(*)::int AS n FROM snapshots WHERE account_id = $1', [row.id]);
  assert.equal(rows[0].n, 0);
});
