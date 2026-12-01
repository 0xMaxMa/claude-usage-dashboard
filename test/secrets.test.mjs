import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encryptJson, decryptJson, parseEncKey, maskSecret, hashPassword, verifyPassword } from '../secrets.mjs';

const key = parseEncKey('11'.repeat(32));

test('parseEncKey accepts only 64 hex chars', () => {
  assert.equal(parseEncKey('abc'), null);
  assert.equal(parseEncKey(undefined), null);
  assert.equal(parseEncKey('zz'.repeat(32)), null);
  assert.equal(key.length, 32);
});

test('credentials round-trip and the blob does not contain the plaintext', () => {
  const cred = { session_key: 'sk-ant-sid02-secretvalue123456789', org_id: 'x' };
  const blob = encryptJson(key, cred, 'acc1');
  assert.ok(blob.startsWith('v1:'));
  assert.ok(!blob.includes('secretvalue'));
  assert.deepEqual(decryptJson(key, blob, 'acc1'), cred);
});

test('decryption fails for another account id, a wrong key, or a tampered blob', () => {
  const blob = encryptJson(key, { a: 1 }, 'acc1');
  assert.throws(() => decryptJson(key, blob, 'acc2'));
  assert.throws(() => decryptJson(parseEncKey('22'.repeat(32)), blob, 'acc1'));
  const raw = Buffer.from(blob.slice(3), 'base64');
  raw[raw.length - 1] ^= 1;
  assert.throws(() => decryptJson(key, 'v1:' + raw.toString('base64'), 'acc1'));
});

test('maskSecret keeps only a short prefix and the last 4 chars', () => {
  assert.equal(maskSecret('sk-ant-sid02-abcdefghijklmnopqrstuvwxyz'), 'sk-ant-sid…wxyz');
  assert.equal(maskSecret(''), '');
});

test('password hashes verify, use a fresh salt, and reject wrong passwords', async () => {
  const h1 = await hashPassword('correct horse battery');
  const h2 = await hashPassword('correct horse battery');
  assert.match(h1, /^scrypt\$32768\$8\$1\$/);
  assert.notEqual(h1, h2);
  assert.equal(await verifyPassword('correct horse battery', h1), true);
  assert.equal(await verifyPassword('wrong', h1), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});
