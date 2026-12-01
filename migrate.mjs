// One-time bootstrap into Postgres. Each step records a settings flag, so restarts are no-ops.
import fs from 'fs';
import * as store from './db.mjs';
import { hashPassword } from './secrets.mjs';
import { passwordProblem } from './auth.mjs';

// Same ids the old env-based config.mjs gave each account, so imported accounts keep the
// usage history the old version recorded under them (snapshots.account_id).
function legacySlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'account';
}

// Legacy ACCOUNT_N_* (and single SESSION_KEY/ORG_ID) from the old env-based config.
export function readEnvAccounts(env) {
  const accounts = [];
  for (let i = 1; ; i++) {
    const name = env[`ACCOUNT_${i}_NAME`];
    const sessionKey = env[`ACCOUNT_${i}_SESSION_KEY`];
    const orgId = env[`ACCOUNT_${i}_ORG_ID`];
    if (!name && !sessionKey && !orgId) break;
    if (!sessionKey) continue;
    accounts.push({
      id: env[`ACCOUNT_${i}_ID`]?.trim() || legacySlug(name || `account-${i}`),
      name: name || `Account ${i}`,
      credential: { session_key: sessionKey.trim(), org_id: (orgId || '').trim() },
    });
  }
  if (accounts.length === 0 && env.SESSION_KEY) {
    accounts.push({ id: 'default', name: 'Default', credential: { session_key: env.SESSION_KEY, org_id: env.ORG_ID || '' } });
  }
  return accounts;
}

// `fn` returns { done, note }; the flag is only recorded when done, so a step that found
// nothing to do yet (e.g. env vars not passed in) runs again on the next start.
async function once(db, flag, fn) {
  if (await store.getSetting(db, flag)) return;
  const { done = true, note } = (await fn()) || {};
  if (done) await store.setSetting(db, flag, new Date().toISOString());
  if (note) console.log(`[bootstrap] ${note}`);
}

export async function importEnvAccounts(db, accountService, env) {
  await once(db, 'import.env_accounts', async () => {
    const found = readEnvAccounts(env);
    if (found.length === 0) return { done: false };
    let created = 0;
    for (const acc of found) {
      if (await store.getAccount(db, acc.id)) continue;
      await accountService.create({ id: acc.id, name: acc.name, provider: 'claude', credential: acc.credential });
      created++;
    }
    return { note: `imported ${created} of ${found.length} account(s) from env; you can now remove ACCOUNT_N_* from .env` };
  });
}

export async function importSqliteHistory(db, sqlitePath) {
  await once(db, 'import.sqlite_history', async () => {
    if (!fs.existsSync(sqlitePath)) return { note: `no SQLite file at ${sqlitePath}, nothing to import` };
    const { default: Database } = await import('better-sqlite3');
    const sqlite = new Database(sqlitePath, { readonly: true, fileMustExist: true });
    const rows = sqlite.prepare('SELECT * FROM snapshots ORDER BY id').all();
    sqlite.close();

    const client = await db.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < rows.length; i += 500) {
        const batch = rows.slice(i, i + 500);
        const values = [];
        const params = [];
        batch.forEach((r, j) => {
          const b = j * 8;
          values.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}, $${b + 7}, $${b + 8})`);
          params.push(
            r.account_id || 'default',
            `${r.timestamp.replace(' ', 'T')}Z`, // SQLite datetime('now') is UTC without a zone
            r.five_hour_pct, r.seven_day_pct, r.seven_day_sonnet_pct,
            r.five_hour_resets_at || null, r.seven_day_resets_at || null,
            r.raw_json || '{}',
          );
        });
        await client.query(
          `INSERT INTO snapshots (account_id, ts, five_hour_pct, seven_day_pct, seven_day_sonnet_pct,
                                  five_hour_resets_at, seven_day_resets_at, raw_json)
           VALUES ${values.join(', ')}`,
          params,
        );
      }
      // the flag commits with the rows, so a crash in between can never import them twice
      await client.query(
        `INSERT INTO settings (key, value) VALUES ('import.sqlite_history', $1) ON CONFLICT (key) DO NOTHING`,
        [new Date().toISOString()],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return { note: `imported ${rows.length} snapshot(s) from ${sqlitePath} (file kept as backup)` };
  });
}

// Seeds the login password hash from DASHBOARD_PASSWORD the first time only. Fails closed:
// a short or sample password is refused instead of becoming a working login.
export async function seedPassword(db, env) {
  if (await store.getSetting(db, 'auth.password_hash')) return;
  if (!env.DASHBOARD_PASSWORD) return;
  const problem = passwordProblem(env.DASHBOARD_PASSWORD);
  if (problem) throw new Error(`DASHBOARD_PASSWORD rejected: ${problem}`);
  await store.setSetting(db, 'auth.password_hash', await hashPassword(env.DASHBOARD_PASSWORD));
  console.log('[bootstrap] stored dashboard password hash from DASHBOARD_PASSWORD; you can now remove it from .env');
}

export async function seedScrapeInterval(db, env) {
  if (await store.getSetting(db, 'scrape.interval_min')) return;
  const n = parseInt(env.SCRAPE_INTERVAL_MIN, 10);
  await store.setSetting(db, 'scrape.interval_min', Number.isInteger(n) && n >= 1 && n <= 60 ? n : 5); // same bounds as Settings
}
