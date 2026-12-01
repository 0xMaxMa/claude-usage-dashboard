// Password login + HMAC-signed session cookie. No extra deps: node:crypto + express only.
import crypto from 'crypto';
import express from 'express';
import { hashPassword, verifyPassword } from './secrets.mjs';

const COOKIE_NAME = 'cud_session';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RENEW_BELOW_MS = 15 * 24 * 60 * 60 * 1000;
const FAIL_WINDOW_MS = 60 * 1000;
const MAX_FAILS_PER_WINDOW = 5;
const BASE_LOCK_MS = 60 * 1000;
const MAX_LOCK_MS = 60 * 60 * 1000;
const MIN_SECRET_LENGTH = 32;
export const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 200;
// Sample values from .env.example and the like: they are public, so never accept them.
const PLACEHOLDER_PASSWORD = /^(change[-_ ]?me|changeme|replace[-_ ]?me|your[-_ ]?password|password|example)/i;

// Returns null for an acceptable dashboard password, otherwise why it is not.
export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
    return `Password must be ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} characters`;
  }
  if (PLACEHOLDER_PASSWORD.test(password.trim())) return 'Password is a placeholder value; choose your own';
  return null;
}

// TRUST_PROXY → Express "trust proxy": true/false, a hop count, or a comma-separated list of
// addresses/subnets/names (loopback, linklocal, uniquelocal). Throws on anything else.
export function parseTrustProxy(value) {
  const v = String(value ?? '').trim();
  if (v === '' || /^false$/i.test(v)) return false;
  if (/^true$/i.test(v)) return true;
  if (/^\d+$/.test(v)) return Number(v);
  const list = v.split(',').map((s) => s.trim()).filter(Boolean);
  const app = express();
  try {
    app.set('trust proxy', list); // compiles the list now, so a typo fails at startup
  } catch (err) {
    throw new Error(`TRUST_PROXY must be true, false, a hop count or a list of IPs/subnets (${err.message})`);
  }
  return list;
}

// Returns null when config is usable, otherwise the reason auth cannot run.
export function authConfigError(env = process.env) {
  if (!env.SESSION_SECRET) return 'SESSION_SECRET is not set';
  if (env.SESSION_SECRET.length < MIN_SECRET_LENGTH) {
    return `SESSION_SECRET must be at least ${MIN_SECRET_LENGTH} characters (use: openssl rand -hex 32)`;
  }
  return null;
}

const sign = (key, payload) => crypto.createHmac('sha256', key).update(payload).digest('base64url');

function safeEqual(a, b) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

// Only same-origin absolute paths; blocks "//evil.com" and "/\evil.com".
function safeNext(value) {
  return typeof value === 'string' && /^\/(?![/\\])/.test(value) ? value : '/';
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

// passwords: { get(): current hash, reload(): Promise, set(hash): Promise } backed by the DB.
export function createAuth({ secret, cookieSecure = false, passwords }) {
  // The signing key depends on SESSION_SECRET and the stored password hash (fresh salt on
  // every change), so rotating either one logs everyone out.
  let keyFor = { hash: null, key: null };
  function signingKey() {
    const hash = passwords.get();
    if (keyFor.hash !== hash) {
      keyFor = { hash, key: crypto.createHmac('sha256', secret).update(`dashboard-session:${hash}`).digest() };
    }
    return keyFor.key;
  }

  function issueToken(now = Date.now()) {
    const exp = now + SESSION_TTL_MS;
    return { token: `${exp}.${sign(signingKey(), `v1.${exp}`)}`, exp };
  }

  // Returns the expiry (ms) of a valid token, or null.
  function verifyToken(token, now = Date.now()) {
    const m = /^(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(token || '');
    if (!m) return null;
    const exp = Number(m[1]);
    if (exp <= now || exp > now + SESSION_TTL_MS) return null;
    return safeEqual(m[2], sign(signingKey(), `v1.${exp}`)) ? exp : null;
  }

  const isHttps = (req) => cookieSecure || req.protocol === 'https'
    || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https';

  const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', path: '/', secure: isHttps(req) });

  function setSession(req, res) {
    const { token } = issueToken();
    res.cookie(COOKIE_NAME, token, { ...cookieOptions(req), maxAge: SESSION_TTL_MS });
  }

  // Per-IP failed-login limiter: 5 failures/minute, then a lockout that doubles each time (max 1h).
  const attempts = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [ip, s] of attempts) {
      if (s.lockedUntil < now && now - s.lastFailAt > MAX_LOCK_MS) attempts.delete(ip);
    }
  }, 10 * 60 * 1000).unref();

  function lockedFor(ip, now) {
    const s = attempts.get(ip);
    return s && s.lockedUntil > now ? s.lockedUntil - now : 0;
  }

  function recordFailure(ip, now) {
    let s = attempts.get(ip);
    if (!s || now - s.lastFailAt > MAX_LOCK_MS) s = { fails: [], strikes: 0, lockedUntil: 0, lastFailAt: 0 };
    s.lastFailAt = now;
    s.fails = s.fails.filter((t) => now - t < FAIL_WINDOW_MS);
    s.fails.push(now);
    if (s.fails.length >= MAX_FAILS_PER_WINDOW) {
      s.strikes += 1;
      s.lockedUntil = now + Math.min(BASE_LOCK_MS * 2 ** (s.strikes - 1), MAX_LOCK_MS);
      s.fails = [];
    }
    attempts.set(ip, s);
  }

  // An attempt is counted as a failure *before* the slow password check and forgiven if it
  // succeeds, so a burst of parallel requests cannot all pass the lock check at once.
  function forgiveAttempt(ip, at) {
    const s = attempts.get(ip);
    if (s) s.fails = s.fails.filter((t) => t !== at);
  }

  function renderLogin(res, status, { next = '/', error = '' } = {}) {
    res.status(status)
      .set('Cache-Control', 'no-store')
      .set('X-Frame-Options', 'DENY')
      .type('html')
      .send(loginPage({ next: escapeHtml(next), error: escapeHtml(error) }));
  }

  const router = express.Router();

  router.get('/login', (req, res) => {
    if (verifyToken(readCookie(req, COOKIE_NAME))) return res.redirect(303, safeNext(req.query.next));
    renderLogin(res, 200, { next: safeNext(req.query.next) });
  });

  router.post('/login', express.urlencoded({ extended: false, limit: '2kb' }), async (req, res) => {
    const now = Date.now();
    const next = safeNext(req.body?.next);
    const wait = lockedFor(req.ip, now);
    if (wait) {
      const secs = Math.ceil(wait / 1000);
      res.set('Retry-After', String(secs));
      return renderLogin(res, 429, { next, error: `Too many attempts. Try again in ${secs}s.` });
    }
    const given = typeof req.body?.password === 'string' ? req.body.password : '';
    recordFailure(req.ip, now);
    await passwords.reload().catch((err) => console.error('[auth] reload password hash:', err.message));
    if (!(await verifyPassword(given, passwords.get()).catch(() => false))) {
      console.warn(`[auth] failed login from ${req.ip}`);
      return renderLogin(res, 401, { next, error: 'Wrong password.' });
    }
    attempts.delete(req.ip);
    setSession(req, res);
    res.redirect(303, next);
  });

  const logout = (req, res) => {
    res.clearCookie(COOKIE_NAME, cookieOptions(req));
    res.redirect(303, '/login');
  };
  router.post('/logout', logout);
  router.get('/logout', logout);

  // Everything registered after this requires a valid session.
  router.use((req, res, next) => {
    const exp = verifyToken(readCookie(req, COOKIE_NAME));
    if (exp) {
      if (exp - Date.now() < RENEW_BELOW_MS) setSession(req, res);
      return next();
    }
    if (req.path.startsWith('/api/') || req.method !== 'GET') {
      return res.status(401).json({ ok: false, error: 'unauthorized' });
    }
    res.redirect(302, `/login?next=${encodeURIComponent(req.originalUrl)}`);
  });

  // Change password (session required: registered after the gate). Logs out every other session.
  router.post('/api/settings/password', express.json({ limit: '4kb' }), async (req, res) => {
    const now = Date.now();
    const wait = lockedFor(req.ip, now);
    if (wait) {
      res.set('Retry-After', String(Math.ceil(wait / 1000)));
      return res.status(429).json({ ok: false, error: 'Too many attempts, try again later' });
    }
    const { current_password: current, new_password: next } = req.body || {};
    recordFailure(req.ip, now);
    if (typeof current !== 'string' || !(await verifyPassword(current, passwords.get()).catch(() => false))) {
      return res.status(403).json({ ok: false, error: 'Current password is wrong' });
    }
    forgiveAttempt(req.ip, now);
    const problem = passwordProblem(next);
    if (problem) return res.status(400).json({ ok: false, error: `New password: ${problem}` });
    await passwords.set(await hashPassword(next));
    setSession(req, res); // new key: re-issue this browser's cookie so it stays logged in
    console.log(`[auth] dashboard password changed from ${req.ip}; other sessions invalidated`);
    res.json({ ok: true });
  });

  return router;
}

function loginPage({ next, error }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<meta name="robots" content="noindex"/>
<title>Sign in · Claude Code Usage</title>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;700;900&display=swap" rel="stylesheet"/>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
    font-family: 'Inter', system-ui, sans-serif; background: #0f0f0f; color: #e5e2e1; padding: 16px; }
  .card { width: 100%; max-width: 360px; padding: 32px 28px; border-radius: 12px;
    background: rgba(32, 31, 31, 0.6); backdrop-filter: blur(20px); border: 1px solid #353534; }
  h1 { margin: 0; font-size: 22px; font-weight: 900; letter-spacing: -0.02em; }
  .sub { margin: 4px 0 24px; font-size: 12px; color: #e0c0b1; }
  label { display: block; font-size: 10px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase;
    color: #e0c0b1; margin-bottom: 6px; }
  input { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #584237; background: #131313;
    color: #e5e2e1; font: inherit; font-size: 14px; outline: none; }
  input:focus { border-color: #f97316; box-shadow: 0 0 0 2px rgba(249, 115, 22, 0.25); }
  button { width: 100%; margin-top: 16px; padding: 10px 12px; border: 0; border-radius: 8px; background: #f97316;
    color: #0f0f0f; font: inherit; font-size: 14px; font-weight: 700; cursor: pointer; }
  button:hover { background: #fb8a3c; }
  .error { margin: 0 0 16px; padding: 8px 10px; border-radius: 8px; font-size: 12px;
    background: rgba(147, 0, 10, 0.35); color: #ffdad6; border: 1px solid #93000a; }
</style>
</head>
<body>
  <form class="card" method="post" action="/login">
    <h1>Claude Code Usage</h1>
    <p class="sub">Sign in to view the dashboard</p>
    ${error ? `<p class="error" role="alert">${error}</p>` : ''}
    <input type="hidden" name="next" value="${next}"/>
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" autofocus required/>
    <button type="submit">Sign in</button>
  </form>
</body>
</html>`;
}
