import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as store from '../db.mjs';
import { readEnvAccounts, importEnvAccounts, seedPassword } from '../migrate.mjs';
import { createAccountService } from '../accounts.mjs';
import { parseEncKey } from '../secrets.mjs';
import { verifyPassword } from '../secrets.mjs';
import { freshDb, pgOptions } from './pg.mjs';

const encKey = parseEncKey('44'.repeat(32));
const KEY = 'sk-ant-sid01-' + 'a'.repeat(30);

test('imported env accounts keep the ids the old version stored history under (regression: account1 vs slug)', () => {
  const ids = readEnvAccounts({
    ACCOUNT_1_NAME: 'Work Main', ACCOUNT_1_SESSION_KEY: KEY,
    ACCOUNT_2_ID: 'account2', ACCOUNT_2_NAME: 'Beta', ACCOUNT_2_SESSION_KEY: KEY,
    ACCOUNT_3_SESSION_KEY: KEY,
    ACCOUNT_4_NAME: 'A very long account name that is longer than 24', ACCOUNT_4_SESSION_KEY: KEY,
  }).map((a) => a.id);
  // old config.mjs: explicit ACCOUNT_N_ID, else slugify(name || `account-${i}`), no length cap
  assert.deepEqual(ids, ['work-main', 'account2', 'account-3', 'a-very-long-account-name-that-is-longer-than-24']);
  assert.deepEqual(readEnvAccounts({ SESSION_KEY: KEY }).map((a) => a.id), ['default']);
});

test('an import that finds no env accounts is not recorded as done (regression: Docker saw no ACCOUNT_N_*)', pgOptions, async (t) => {
  const db = await freshDb(t);
  const svc = createAccountService({ db, encKey });
  await importEnvAccounts(db, svc, {}); // first start: vars not passed into the container
  assert.equal(await store.getSetting(db, 'import.env_accounts'), null);

  await importEnvAccounts(db, svc, { ACCOUNT_1_NAME: 'Alpha', ACCOUNT_1_ID: 'account1', ACCOUNT_1_SESSION_KEY: KEY });
  assert.deepEqual((await store.listAccounts(db)).map((a) => a.id), ['account1']);
  assert.ok(await store.getSetting(db, 'import.env_accounts'));

  // already migrated: later starts never import again, even with different env
  await importEnvAccounts(db, svc, { ACCOUNT_1_NAME: 'Other', ACCOUNT_1_SESSION_KEY: KEY });
  assert.deepEqual((await store.listAccounts(db)).map((a) => a.id), ['account1']);
});

test('DASHBOARD_PASSWORD from .env.example or too short never becomes a login (fails closed)', pgOptions, async (t) => {
  const db = await freshDb(t);
  await assert.rejects(seedPassword(db, { DASHBOARD_PASSWORD: 'change-me-to-a-long-password' }), /placeholder/);
  await assert.rejects(seedPassword(db, { DASHBOARD_PASSWORD: 'short-pw' }), /12–200 characters/);
  assert.equal(await store.getSetting(db, 'auth.password_hash'), null);

  await seedPassword(db, { DASHBOARD_PASSWORD: 'a-real-passphrase-42' });
  assert.ok(await verifyPassword('a-real-passphrase-42', await store.getSetting(db, 'auth.password_hash')));
});
