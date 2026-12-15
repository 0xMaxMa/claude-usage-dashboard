import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeGptUsage, credentialFromTokens, parseGptCredential, needsRefresh, fetchGptUsage,
  GptAuthError, parseResetTime, gptHint,
} from '../providers/gpt.mjs';
import { normalizeClaudeUsage, parseClaudeCredential, claudeHint } from '../providers/claude.mjs';
import { readEnvAccounts } from '../migrate.mjs';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'none' })}.${b64(claims)}.sig`;

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function mockFetch(handlers) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const h = handlers.shift();
    if (!h) throw new Error(`unexpected fetch ${url}`);
    return h(String(url), init);
  };
  return calls;
}
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// Response shapes of the ChatGPT wham/usage endpoint
test('GPT usage: primary = session window, secondary = weekly window', () => {
  const u = normalizeGptUsage({
    plan_type: 'plus',
    rate_limit: {
      limit_reached: false,
      primary_window: { used_percent: 30, reset_at: 1782000000, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 12.5, reset_at: '2026-12-05T00:00:00Z' },
    },
  });
  assert.equal(u.session_pct, 30);
  assert.equal(u.weekly_pct, 12.5);
  assert.equal(u.session_resets_at, new Date(1782000000 * 1000).toISOString());
  assert.equal(u.weekly_resets_at, '2026-12-05T00:00:00.000Z');
  assert.equal(u.plan, 'plus');
  assert.equal(u.session_window_seconds, 18000);
});

test('GPT usage: nested rate_limits.rate_limit, percent_used alias, clamping, missing windows', () => {
  const u = normalizeGptUsage({ rate_limits: { rate_limit: { primary: { percent_used: 140, reset_at: null } } } });
  assert.equal(u.session_pct, 100);
  assert.equal(u.weekly_pct, null);
  assert.equal(normalizeGptUsage({}).session_pct, null);
  assert.equal(parseResetTime(1782000000000), new Date(1782000000000).toISOString());
});

test('GPT credential from token response reads account id + email from id_token claims', () => {
  const cred = credentialFromTokens({
    access_token: jwt({ exp: 2000000000 }),
    refresh_token: 'rt-1',
    id_token: jwt({ email: 'me@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acct-123456' } }),
  });
  assert.equal(cred.account_id, 'acct-123456');
  assert.equal(cred.email, 'me@example.com');
  assert.equal(cred.expires_at, 2000000000 * 1000);
  assert.equal(gptHint(cred), 'me@example.com');
});

test('GPT credential: Codex CLI auth.json is accepted; junk is rejected', () => {
  const cred = parseGptCredential(JSON.stringify({
    OPENAI_API_KEY: null,
    tokens: { access_token: jwt({ exp: 2000000000 }), refresh_token: 'rt', account_id: 'acct-9', id_token: 'x' },
  }));
  assert.equal(cred.account_id, 'acct-9');
  assert.equal(cred.refresh_token, 'rt');
  assert.throws(() => parseGptCredential('not json'), /auth\.json/);
  assert.throws(() => parseGptCredential('{"tokens":{}}'), /access_token/);
});

test('GPT: an expiring token is refreshed first, the rotated refresh token is returned for saving', async () => {
  const calls = mockFetch([
    (url, init) => {
      assert.equal(url, 'https://auth.openai.com/oauth/token');
      const form = new URLSearchParams(init.body);
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('refresh_token'), 'rt-old');
      assert.equal(form.get('client_id'), 'app_EMoamEEZ73f0CkXaXp7hrann');
      return json(200, { access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 });
    },
    (url, init) => {
      assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
      assert.equal(init.headers.Authorization, 'Bearer at-new');
      assert.equal(init.headers['ChatGPT-Account-Id'], 'acct-1');
      return json(200, { rate_limit: { primary_window: { used_percent: 7 } } });
    },
  ]);
  const old = { access_token: 'at-old', refresh_token: 'rt-old', account_id: 'acct-1', expires_at: Date.now() + 60000 };
  assert.equal(needsRefresh(old), true);
  let credential;
  const usage = await fetchGptUsage(old, { onRefresh: async (c) => { credential = c; } });
  assert.equal(calls.length, 2);
  assert.equal(usage.session_pct, 7);
  assert.equal(credential.access_token, 'at-new');
  assert.equal(credential.refresh_token, 'rt-new');
  assert.equal(credential.account_id, 'acct-1');
});

test('GPT: a 401 from the usage API triggers one refresh and a retry', async () => {
  mockFetch([
    () => json(401, { error: 'expired' }),
    () => json(200, { access_token: 'at2', expires_in: 3600 }),
    () => json(200, { rate_limit: { secondary_window: { used_percent: 40 } } }),
  ]);
  const fresh = { access_token: 'at1', refresh_token: 'rt1', expires_at: Date.now() + 3600000 };
  let credential;
  const usage = await fetchGptUsage(fresh, { onRefresh: async (c) => { credential = c; } });
  assert.equal(usage.weekly_pct, 40);
  assert.equal(credential.refresh_token, 'rt1'); // no rotation returned → keep the old one
});

test('GPT: a revoked refresh token is reported as needing reconnect', async () => {
  mockFetch([() => json(401, { error: { code: 'refresh_token_invalidated' } })]);
  await assert.rejects(
    fetchGptUsage({ access_token: 'a', refresh_token: 'r', expires_at: 0 }),
    (err) => err instanceof GptAuthError && /reconnect/.test(err.message),
  );
});

test('Claude usage with five_hour = null (current API for these plans) yields null session', () => {
  const u = normalizeClaudeUsage({ five_hour: null, seven_day: { utilization: 48, resets_at: '2026-12-02T17:00:00Z' } });
  assert.equal(u.session_pct, null);
  assert.equal(u.weekly_pct, 48);
  assert.equal(u.weekly_resets_at, '2026-12-02T17:00:00Z');
});

test('Claude credential validation and hint', () => {
  const c = parseClaudeCredential({ session_key: ' sk-ant-sid02-AbCdEfGhIjKlMnOpQrStUvWx ', org_id: '' });
  assert.equal(claudeHint(c), 'sk-ant-sid…UvWx');
  assert.throws(() => parseClaudeCredential({ session_key: 'hello' }), /sk-ant/);
  assert.throws(() => parseClaudeCredential({ session_key: c.session_key, org_id: 'nope' }), /UUID/);
});

test('legacy env accounts are read for the one-time import', () => {
  const accs = readEnvAccounts({
    ACCOUNT_1_ID: 'account1', ACCOUNT_1_NAME: 'Alpha', ACCOUNT_1_SESSION_KEY: 'sk-1', ACCOUNT_1_ORG_ID: 'o1',
    ACCOUNT_2_NAME: 'Beta', ACCOUNT_2_SESSION_KEY: 'sk-2',
  });
  // no ACCOUNT_2_ID: the old config derived the id from the name, and history is stored under it
  assert.deepEqual(accs.map((a) => [a.id, a.name, a.credential.session_key]), [['account1', 'Alpha', 'sk-1'], ['beta', 'Beta', 'sk-2']]);
  assert.deepEqual(readEnvAccounts({}), []);
});

// ── window mapping (live shape from a ChatGPT Pro account, 2026-12-01) ─────
test('GPT: a lone 7-day primary window is the weekly limit, not a session (regression: shown as 5h/168h session)', () => {
  const u = normalizeGptUsage({
    plan_type: 'pro',
    rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { reset_at: 1796197218, used_percent: 9, reset_after_seconds: 83445, limit_window_seconds: 604800 },
      secondary_window: null,
    },
  });
  assert.equal(u.session_pct, null);
  assert.equal(u.session_resets_at, null);
  assert.equal(u.weekly_pct, 9);
  assert.equal(u.weekly_resets_at, '2026-12-02T07:40:18.000Z');
  assert.equal(u.weekly_window_seconds, 604800);
});

test('GPT: windows are placed by length, whatever their position', () => {
  const u = normalizeGptUsage({
    rate_limit: {
      primary_window: { used_percent: 40, limit_window_seconds: 604800, reset_at: 1796197218 },
      secondary_window: { used_percent: 70, limit_window_seconds: 18000, reset_at: 1796000000 },
    },
  });
  assert.equal(u.session_pct, 70);
  assert.equal(u.session_window_seconds, 18000);
  assert.equal(u.weekly_pct, 40);
  const short = normalizeGptUsage({ rate_limit: { primary_window: { used_percent: 3, limit_window_seconds: 18000 } } });
  assert.equal(short.session_pct, 3);
  assert.equal(short.weekly_pct, null);
});
