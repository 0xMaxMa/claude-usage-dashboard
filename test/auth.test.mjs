import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createAuth } from '../auth.mjs';
import { hashPassword } from '../secrets.mjs';

async function startApp() {
  let hash = await hashPassword('original-password-1');
  const passwords = { get: () => hash, reload: async () => {}, set: async (h) => { hash = h; } };
  const app = express();
  app.use(createAuth({ secret: 's'.repeat(64), passwords }));
  app.get('/api/x', (req, res) => res.json({ ok: true }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

const login = (base, password) => fetch(`${base}/login`, {
  method: 'POST', redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ password }).toString(),
});
const cookieOf = (res) => (res.headers.get('set-cookie') || '').split(';')[0];
const changePw = (base, cookie, body) => fetch(`${base}/api/settings/password`, {
  method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('login uses the stored hash; changing the password logs out other sessions', async () => {
  const { server, base } = await startApp();
  try {
    assert.equal((await login(base, 'nope')).status, 401);
    const first = cookieOf(await login(base, 'original-password-1'));
    const second = cookieOf(await login(base, 'original-password-1'));
    assert.equal((await fetch(`${base}/api/x`, { headers: { cookie: second } })).status, 200);

    assert.equal((await changePw(base, first, { current_password: 'bad', new_password: 'new-password-123' })).status, 403);
    assert.equal((await changePw(base, first, { current_password: 'original-password-1', new_password: 'short' })).status, 400);
    const ok = await changePw(base, first, { current_password: 'original-password-1', new_password: 'new-password-123' });
    assert.equal(ok.status, 200);
    const renewed = cookieOf(ok);

    assert.equal((await fetch(`${base}/api/x`, { headers: { cookie: second } })).status, 401); // other session out
    assert.equal((await fetch(`${base}/api/x`, { headers: { cookie: renewed } })).status, 200); // changer stays in
    assert.equal((await login(base, 'original-password-1')).status, 401);
    assert.equal((await login(base, 'new-password-123')).status, 303);
  } finally {
    server.close();
  }
});

test('change-password endpoint itself requires a session', async () => {
  const { server, base } = await startApp();
  try {
    const res = await changePw(base, '', { current_password: 'original-password-1', new_password: 'whatever-123456' });
    assert.equal(res.status, 401);
  } finally {
    server.close();
  }
});

// ── TRUST_PROXY and password policy ─────────────────────────────────────────
import { parseTrustProxy, passwordProblem } from '../auth.mjs';

test('TRUST_PROXY accepts Express values and never crashes startup (regression: TRUST_PROXY=true)', () => {
  const cases = { true: true, TRUE: true, false: false, '': false, 2: 2, 'loopback, 10.0.0.0/8': ['loopback', '10.0.0.0/8'] };
  for (const [input, want] of Object.entries(cases)) {
    const value = parseTrustProxy(input);
    assert.deepEqual(value, want, input);
    const app = express();
    assert.doesNotThrow(() => app.set('trust proxy', value), input);
  }
  assert.equal(parseTrustProxy(undefined), false);
  assert.throws(() => parseTrustProxy('banana'), /TRUST_PROXY must be/);
});

test('password policy rejects sample and short passwords', () => {
  assert.match(passwordProblem('change-me-to-a-long-password'), /placeholder/);
  assert.match(passwordProblem('changeme123456'), /placeholder/);
  assert.match(passwordProblem('short'), /12–200/);
  assert.equal(passwordProblem('correct horse battery'), null);
});

test('parallel wrong passwords cannot get around the 5-per-minute limit (regression: all passed the lock check)', async () => {
  const { server, base } = await startApp();
  try {
    const statuses = (await Promise.all(Array.from({ length: 20 }, () => login(base, 'wrong-guess')))).map((r) => r.status);
    assert.equal(statuses.filter((s) => s === 401).length, 5, statuses.join(','));
    assert.equal(statuses.filter((s) => s === 429).length, 15);
  } finally {
    server.close();
  }
});
