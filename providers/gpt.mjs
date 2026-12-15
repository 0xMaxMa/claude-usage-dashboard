// ChatGPT subscription (Codex) usage:
//   wham/usage parsing (primary = session, secondary = weekly)
//   refresh_token grant, 5-minute refresh skew, rotation
//   device-code login + id_token claims (email, chatgpt_account_id)
// Credential: { access_token, refresh_token, account_id, email, expires_at (ms) }.

export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const DEVICE_USERCODE_URL = 'https://auth.openai.com/api/accounts/deviceauth/usercode';
const DEVICE_TOKEN_URL = 'https://auth.openai.com/api/accounts/deviceauth/token';
const DEVICE_REDIRECT_URI = 'https://auth.openai.com/deviceauth/callback';
const DEVICE_VERIFY_URL = 'https://auth.openai.com/codex/device';
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 30000;

export class GptAuthError extends Error {}

export function decodeJwtClaims(jwt) {
  const parts = String(jwt || '').split('.');
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function accountIdFromClaims(claims) {
  if (!claims) return '';
  return claims.chatgpt_account_id || claims['https://api.openai.com/auth']?.chatgpt_account_id || '';
}

// Builds a stored credential from an OAuth token response (or a Codex CLI auth.json).
export function credentialFromTokens(tokens, previous = {}) {
  const access = tokens.access_token;
  if (!access) throw new Error('missing access_token');
  const idClaims = decodeJwtClaims(tokens.id_token);
  const accessClaims = decodeJwtClaims(access);
  const expiresAt = tokens.expires_in
    ? Date.now() + Number(tokens.expires_in) * 1000
    : accessClaims?.exp ? accessClaims.exp * 1000 : null;
  return {
    access_token: access,
    // OpenAI rotates refresh tokens; keep the old one only if no new one was returned.
    refresh_token: tokens.refresh_token || previous.refresh_token || '',
    account_id: tokens.account_id || accountIdFromClaims(idClaims) || accountIdFromClaims(accessClaims)
      || previous.account_id || '',
    email: idClaims?.email || accessClaims?.['https://api.openai.com/profile']?.email || previous.email || '',
    expires_at: expiresAt,
  };
}

const isJwt = (v) => typeof v === 'string' && decodeJwtClaims(v) !== null;
const optString = (v) => v === undefined || v === null || typeof v === 'string';

// Accepts the Codex CLI ~/.codex/auth.json ({ tokens: {...} }) or a flat token object, and keeps
// only the fields we use: nothing else from the pasted JSON is stored.
export function parseGptCredential(input) {
  let obj = input;
  if (typeof input === 'string') {
    try { obj = JSON.parse(input); } catch { throw new Error('Paste the JSON from ~/.codex/auth.json'); }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Paste the JSON from ~/.codex/auth.json');
  const tokens = obj.tokens && typeof obj.tokens === 'object' ? obj.tokens : obj;
  if (!tokens.access_token) throw new Error('JSON has no access_token');
  if (!isJwt(tokens.access_token)) throw new Error('access_token is not a ChatGPT token (expected a JWT)');
  for (const k of ['refresh_token', 'account_id']) {
    if (!optString(tokens[k])) throw new Error(`${k} must be a string`);
  }
  return credentialFromTokens(tokens);
}

export function gptHint(cred) {
  if (cred.email) return cred.email;
  const id = cred.account_id || '';
  return id ? `account …${id.slice(-6)}` : 'ChatGPT account';
}

async function postForm(url, form) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return res;
}

export async function refreshGptCredential(cred) {
  if (!cred.refresh_token) throw new GptAuthError('Token expired and no refresh_token stored — reconnect the account');
  const res = await postForm(TOKEN_URL, {
    grant_type: 'refresh_token', refresh_token: cred.refresh_token, client_id: CODEX_CLIENT_ID,
  });
  if (!res.ok) {
    // 4xx = the refresh token was revoked/rotated away: the user must log in again.
    if (res.status >= 400 && res.status < 500 && res.status !== 429) {
      throw new GptAuthError(`Token refresh rejected (HTTP ${res.status}) — reconnect the account`);
    }
    throw new Error(`Token refresh failed: HTTP ${res.status}`);
  }
  return credentialFromTokens(await res.json(), cred);
}

export function needsRefresh(cred, now = Date.now()) {
  return !cred.expires_at || cred.expires_at - now < REFRESH_SKEW_MS;
}

// ── usage parsing ───────────────────────────────────────────────────────────

function asObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
}

function rateLimitBody(v) {
  const m = asObject(v);
  if (!m) return null;
  return asObject(m.rate_limit) || m;
}

export function parseResetTime(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' || /^\d+$/.test(String(v).trim())) {
    const n = Number(v);
    return new Date(n > 1e12 ? n : n * 1000).toISOString();
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function windowOf(w) {
  if (!w) return null;
  const used = Number(w.used_percent ?? w.percent_used);
  return {
    used_pct: Number.isFinite(used) ? Math.min(100, Math.max(0, used)) : null,
    resets_at: parseResetTime(w.reset_at ?? w.resets_at ?? w.resetAt),
    window_seconds: Number(w.limit_window_seconds) || null,
  };
}

const DAY_SECONDS = 86400;

// OpenAI does not keep "primary = session, secondary = weekly": a Pro plan returns a single
// 7-day primary window and no secondary. Place each window by its own length instead, and
// fall back to position only when a window does not say how long it is.
export function classifyGptWindows(primary, secondary) {
  const windows = [primary, secondary].filter(Boolean);
  if (windows.length === 0 || windows.some((w) => !w.window_seconds)) {
    return { session: primary, weekly: secondary };
  }
  if (windows.length === 2) {
    const [short, long] = windows.sort((a, b) => a.window_seconds - b.window_seconds);
    return { session: short, weekly: long };
  }
  const [only] = windows;
  return only.window_seconds < DAY_SECONDS ? { session: only, weekly: null } : { session: null, weekly: only };
}

export function normalizeGptUsage(data) {
  const rl = rateLimitBody(data?.rate_limit) || rateLimitBody(data?.rate_limits);
  const { session, weekly } = classifyGptWindows(
    windowOf(rl && asObject(rl.primary_window || rl.primary)),
    windowOf(rl && asObject(rl.secondary_window || rl.secondary)),
  );
  return {
    session_pct: session?.used_pct ?? null,
    weekly_pct: weekly?.used_pct ?? null,
    sonnet_pct: null,
    session_resets_at: session?.resets_at ?? null,
    weekly_resets_at: weekly?.resets_at ?? null,
    plan: data?.plan_type || data?.summary?.plan || null,
    session_window_seconds: session?.window_seconds ?? null,
    weekly_window_seconds: weekly?.window_seconds ?? null,
    limit_reached: rl?.limit_reached === true,
    raw: data,
  };
}

async function getUsage(cred) {
  const headers = { Authorization: `Bearer ${cred.access_token}`, Accept: 'application/json' };
  if (cred.account_id) headers['ChatGPT-Account-Id'] = cred.account_id;
  return fetch(USAGE_URL, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
}

// OpenAI rotates the refresh token on every refresh, so `onRefresh(credential)` runs (and must
// persist it) right after each refresh, before the usage call that may still fail.
export async function fetchGptUsage(cred, { onRefresh = async () => {} } = {}) {
  let current = cred;
  let refreshed = false;
  const refresh = async () => {
    current = await refreshGptCredential(current);
    refreshed = true;
    await onRefresh(current);
  };
  if (needsRefresh(current) && current.refresh_token) await refresh();
  let res = await getUsage(current);
  if (res.status === 401 && !refreshed && current.refresh_token) {
    await refresh();
    res = await getUsage(current);
  }
  if (res.status === 401 || res.status === 403) {
    throw new GptAuthError(`ChatGPT usage API rejected the token (HTTP ${res.status})`);
  }
  if (!res.ok) throw new Error(`ChatGPT usage API error: HTTP ${res.status}`);
  return normalizeGptUsage(await res.json());
}

// ── device-code login (port of handler/subscription.go) ─────────────────────

export async function startDeviceLogin() {
  const res = await fetch(DEVICE_USERCODE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`OpenAI device login unavailable (HTTP ${res.status})`);
  const body = await res.json();
  const deviceAuthId = body.device_auth_id;
  const userCode = body.user_code || body.usercode;
  if (!deviceAuthId || !userCode) throw new Error('OpenAI returned an unexpected device login response');
  return {
    device_auth_id: deviceAuthId,
    user_code: userCode,
    verification_url: body.verification_uri || body.verification_url || DEVICE_VERIFY_URL,
    interval: Number(body.interval) || 5,
    expires_in: Number(body.expires_in) || 900,
  };
}

// Returns null while the user has not approved yet, otherwise a stored credential.
export async function pollDeviceLogin(deviceAuthId, userCode) {
  const poll = await fetch(DEVICE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (poll.status === 403 || poll.status === 404) return null;
  if (!poll.ok) throw new Error(`OpenAI device login returned HTTP ${poll.status}`);
  const { authorization_code: code, code_verifier: verifier } = await poll.json();
  if (!code || !verifier) throw new Error('OpenAI device login returned no authorization code');

  const tok = await postForm(TOKEN_URL, {
    grant_type: 'authorization_code', code, redirect_uri: DEVICE_REDIRECT_URI,
    client_id: CODEX_CLIENT_ID, code_verifier: verifier,
  });
  if (!tok.ok) throw new Error(`Token exchange failed (HTTP ${tok.status})`);
  return credentialFromTokens(await tok.json());
}

// Pending device logins, kept in memory for their lifetime (15 min by default).
// OpenAI hands out the authorization code once, so each login is single-flight: concurrent
// polls share one OpenAI round-trip, and once the user has approved, `complete` runs exactly
// once and every later poll for that login gets the same result. If `complete` fails (e.g. the
// DB is briefly down), the credential is kept so the next poll retries it without a new code.
export function createDeviceLogins({ start = startDeviceLogin, poll = pollDeviceLogin, now = Date.now } = {}) {
  const logins = new Map(); // device_auth_id → { userCode, expiresAt, target, cred, inflight, done }

  function prune() {
    for (const [id, l] of logins) if (l.expiresAt < now()) logins.delete(id);
  }

  // `target` is fixed at start (which account to reconnect, or the name for a new one),
  // so a later poll cannot redirect the credential to another account.
  async function begin(target = {}) {
    prune();
    const login = await start();
    logins.set(login.device_auth_id, {
      userCode: login.user_code, expiresAt: now() + login.expires_in * 1000, target, cred: null, inflight: null, done: null,
    });
    return login;
  }

  // Resolves { expired: true } | { pending: true } | { pending: false, ...complete(cred, target) }.
  function check(id, complete) {
    const login = logins.get(id);
    if (!login || login.expiresAt < now()) {
      logins.delete(id);
      return Promise.resolve({ expired: true });
    }
    if (login.done) return login.done;
    if (login.inflight) return login.inflight;
    login.inflight = (async () => {
      if (!login.cred) {
        login.cred = await poll(id, login.userCode);
        if (!login.cred) return { pending: true };
      }
      const result = { pending: false, ...(await complete(login.cred, login.target)) };
      login.done = Promise.resolve(result);
      return result;
    })().finally(() => { login.inflight = null; });
    return login.inflight;
  }

  return { begin, check };
}
