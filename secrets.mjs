// At-rest encryption for account credentials and hashing for the dashboard password.
import crypto from 'crypto';
import { promisify } from 'util';

const scryptAsync = promisify(crypto.scrypt);

// ACCOUNTS_ENC_KEY: 32 random bytes as 64 hex chars (openssl rand -hex 32).
export function parseEncKey(value) {
  if (!value || !/^[0-9a-fA-F]{64}$/.test(value)) return null;
  return Buffer.from(value, 'hex');
}

// Format: "v1:" + base64(iv[12] | tag[16] | ciphertext). The account id is bound as AAD,
// so a ciphertext copied onto another account row fails to decrypt.
export function encryptJson(key, obj, aad = '') {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return 'v1:' + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

export function decryptJson(key, blob, aad = '') {
  if (typeof blob !== 'string' || !blob.startsWith('v1:')) throw new Error('unknown credential format');
  const raw = Buffer.from(blob.slice(3), 'base64');
  if (raw.length < 29) throw new Error('credential blob too short');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(raw.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
}

// "sk-ant-sid…ab12": enough to recognise a key, useless to an attacker.
export function maskSecret(secret, keepStart = 10) {
  if (!secret || typeof secret !== 'string') return '';
  if (secret.length <= 12) return '…' + secret.slice(-2);
  return secret.slice(0, Math.min(keepStart, secret.length - 8)) + '…' + secret.slice(-4);
}

// scrypt N=2^15, r=8, p=1 (~32 MiB, ~100 ms). Stored as scrypt$N$r$p$salt$hash.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scryptAsync(password, salt, 32, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scryptAsync(String(password), Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: 256 * 1024 * 1024,
  });
  return crypto.timingSafeEqual(actual, expected);
}
