import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceLogins } from '../providers/gpt.mjs';

function setup() {
  let polls = 0;
  let completions = 0;
  let approved = false;
  const logins = createDeviceLogins({
    start: async () => ({ device_auth_id: 'dev-1', user_code: 'ABCD-1234', expires_in: 900, interval: 5 }),
    poll: async () => {
      polls++;
      await new Promise((r) => setTimeout(r, 20)); // OpenAI round-trip
      // OpenAI hands out the authorization code once; a second exchange fails.
      if (!approved) return null;
      if (polls > 2) throw new Error('Token exchange failed (HTTP 400)');
      return { access_token: 'at', refresh_token: 'rt', account_id: 'acct', email: 'a@b.c' };
    },
  });
  const complete = async (cred, target) => {
    completions++;
    return { account: { id: `gpt-${completions}`, name: target.name } };
  };
  return { logins, complete, approve: () => { approved = true; }, counts: () => ({ polls, completions }) };
}

test('concurrent polls of one device login exchange the code once and create one account (regression: duplicates)', async () => {
  const { logins, complete, approve, counts } = setup();
  await logins.begin({ name: 'Work GPT' });
  assert.deepEqual(await logins.check('dev-1', complete), { pending: true });

  approve();
  const results = await Promise.all([logins.check('dev-1', complete), logins.check('dev-1', complete), logins.check('dev-1', complete)]);
  for (const r of results) assert.deepEqual(r, { pending: false, account: { id: 'gpt-1', name: 'Work GPT' } });

  // a repeated poll after completion gets the same answer without another exchange
  assert.deepEqual(await logins.check('dev-1', complete), results[0]);
  assert.deepEqual(counts(), { polls: 2, completions: 1 });
});

test('unknown or expired device logins report expired', async () => {
  let t = 0;
  const logins = createDeviceLogins({
    start: async () => ({ device_auth_id: 'dev-2', user_code: 'X', expires_in: 1, interval: 5 }),
    poll: async () => null,
    now: () => t,
  });
  assert.deepEqual(await logins.check('nope', async () => ({})), { expired: true });
  await logins.begin();
  t = 5000;
  assert.deepEqual(await logins.check('dev-2', async () => ({})), { expired: true });
});

test('a failed completion is retried with the same approval, without a new code exchange', async () => {
  let polls = 0;
  let attempts = 0;
  const logins = createDeviceLogins({
    start: async () => ({ device_auth_id: 'dev-3', user_code: 'C', expires_in: 900, interval: 5 }),
    poll: async () => { polls++; return polls === 1 ? { access_token: 'at' } : Promise.reject(new Error('Token exchange failed')); },
  });
  const complete = async () => {
    attempts++;
    if (attempts === 1) throw new Error('database is starting up');
    return { account: { id: 'gpt-1' } };
  };
  await logins.begin();
  await assert.rejects(logins.check('dev-3', complete), /starting up/);
  assert.deepEqual(await logins.check('dev-3', complete), { pending: false, account: { id: 'gpt-1' } });
  assert.deepEqual(await logins.check('dev-3', complete), { pending: false, account: { id: 'gpt-1' } });
  assert.equal(polls, 1);
  assert.equal(attempts, 2);
});
