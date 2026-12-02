// Accounts: validation, encryption at rest, and per-provider usage scraping.
import crypto from 'crypto';
import * as store from './db.mjs';
import { encryptJson, decryptJson } from './secrets.mjs';
import { parseClaudeCredential, claudeHint, resolveClaudeOrg, fetchClaudeUsage } from './providers/claude.mjs';
import { parseGptCredential, gptHint, fetchGptUsage, normalizeGptUsage } from './providers/gpt.mjs';

export const PROVIDERS = ['claude', 'gpt'];

// Bad input from the settings page (answered with HTTP 400).
export class ValidationError extends Error {}

function slugify(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'account';
}

export function validateName(name) {
  const n = String(name ?? '').trim();
  if (!n || n.length > 60) throw new ValidationError('Name must be 1–60 characters');
  return n;
}

export function hintFor(provider, cred) {
  return provider === 'gpt' ? gptHint(cred) : claudeHint(cred);
}

// Parses what the settings form sent into a credential object (never stored in plaintext).
// `current` is the account's existing credential when updating one.
export async function prepareCredential(provider, input, current = null) {
  try {
    if (provider === 'claude') {
      return await resolveClaudeOrg(parseClaudeCredential(input), { currentOrgId: current?.org_id || '' });
    }
    if (provider === 'gpt') return parseGptCredential(input?.auth_json ?? input);
  } catch (err) {
    throw new ValidationError(err.message);
  }
  throw new ValidationError('Unknown provider');
}

// The one place a limit window's length becomes words: "5-hour", "Daily", "Weekly", "30-day".
// Every window label on the dashboard comes from here.
export function windowLabel(seconds) {
  const s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return null;
  const days = s / 86400;
  if (days === 1) return 'Daily';
  if (days === 7) return 'Weekly';
  if (Number.isInteger(days)) return `${days}-day`;
  const hours = s / 3600;
  if (Number.isInteger(hours)) return `${hours}-hour`;
  return `${Math.round(s / 60)}-minute`;
}

const CLAUDE_WINDOWS = { session: windowLabel(5 * 3600), weekly: windowLabel(7 * 86400) };

// Window labels for the session / weekly numbers. Claude's windows are fixed; ChatGPT reports
// its own lengths, so they come from the stored response.
export function usageWindows(provider, raw) {
  if (provider !== 'gpt') return CLAUDE_WINDOWS;
  const u = normalizeGptUsage(raw || {});
  return { session: windowLabel(u.session_window_seconds), weekly: windowLabel(u.weekly_window_seconds) };
}

// Length of the weekly window used for the pace line: fixed 7 days for Claude, reported by ChatGPT.
export function weeklyWindowMs(provider, raw) {
  if (provider !== 'gpt') return 7 * 86400 * 1000;
  const s = normalizeGptUsage(raw || {}).weekly_window_seconds;
  return s ? s * 1000 : null;
}

// Public view of an account. Credentials never leave the server; only the masked hint does.
export function publicAccount(row, state = {}) {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    enabled: row.enabled,
    credential_hint: row.credential_hint,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_fetched_at: state.lastFetchedAt ?? null,
    last_error: state.lastError ?? null,
  };
}

export function createAccountService({ db, encKey }) {
  const locks = new Map();

  // Serialize work per account so two scrapes never spend the same rotating refresh token.
  function withLock(id, fn) {
    const prev = locks.get(id) || Promise.resolve();
    const run = prev.then(fn);
    // The queue tail must never reject: the caller handles `run`'s error, nobody awaits `tail`.
    const tail = run.then(() => {}, () => {});
    locks.set(id, tail);
    tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
    return run;
  }

  const decrypt = (row) => decryptJson(encKey, row.credential, row.id);
  const encryptedFields = (row, credential) => ({
    credential: encryptJson(encKey, credential, row.id),
    credentialHint: hintFor(row.provider, credential),
  });

  async function create({ name, provider, credential, id }) {
    if (!PROVIDERS.includes(provider)) throw new ValidationError('Unknown provider');
    const accountId = id || `${slugify(name)}-${crypto.randomBytes(3).toString('hex')}`;
    return store.insertAccount(db, {
      id: accountId,
      name: validateName(name),
      provider,
      ...encryptedFields({ id: accountId, provider }, credential),
    });
  }

  // A credential the user just provided: always wins.
  async function saveCredential(row, credential) {
    return store.updateAccount(db, row.id, encryptedFields(row, credential));
  }

  // Settings edit: everything is validated before anything is written, then one UPDATE.
  async function update(row, { name, enabled, credential }) {
    const fields = {};
    if (name !== undefined) fields.name = validateName(name);
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') throw new ValidationError('enabled must be true or false');
      fields.enabled = enabled;
    }
    if (credential !== undefined) {
      const cred = await prepareCredential(row.provider, credential, decrypt(row));
      Object.assign(fields, encryptedFields(row, cred));
    }
    return store.updateAccount(db, row.id, fields);
  }

  async function fetchUsageFor(row) {
    return withLock(row.id, async () => {
      const fresh = (await store.getAccount(db, row.id)) || row; // re-read: tokens may have rotated
      const cred = decrypt(fresh);
      if (fresh.provider === 'claude') return fetchClaudeUsage(cred);
      let expected = fresh.credential;
      return fetchGptUsage(cred, {
        // Only replace the credential we refreshed; a reconnect saved meanwhile is newer.
        onRefresh: async (credential) => {
          const saved = await store.updateAccount(db, fresh.id, encryptedFields(fresh, credential), { ifCredential: expected });
          if (saved) expected = saved.credential;
          else console.warn(`[${fresh.name}] credential changed during token refresh; kept the newer one`);
        },
      });
    });
  }

  return { create, saveCredential, update, fetchUsageFor };
}

export function usageSummary(usage) {
  return {
    session_pct: usage.session_pct ?? null,
    weekly_pct: usage.weekly_pct ?? null,
    weekly_resets_at: usage.weekly_resets_at ?? null,
    plan: usage.plan ?? null,
  };
}
