// Postgres storage: app settings, accounts (encrypted credentials) and usage snapshots.
import pg from 'pg';

const RETENTION_DAYS = 90;

export function createDb(connectionString) {
  const pool = new pg.Pool({ connectionString, max: 5 });
  pool.on('error', (err) => console.error('[db] idle client error:', err.message));
  return pool;
}

export async function initSchema(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS accounts (
      id              TEXT PRIMARY KEY,
      name            TEXT NOT NULL,
      provider        TEXT NOT NULL CHECK (provider IN ('claude', 'gpt')),
      credential      TEXT NOT NULL,
      credential_hint TEXT NOT NULL DEFAULT '',
      enabled         BOOLEAN NOT NULL DEFAULT true,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE IF NOT EXISTS snapshots (
      id                   BIGSERIAL PRIMARY KEY,
      account_id           TEXT NOT NULL,
      ts                   TIMESTAMPTZ NOT NULL DEFAULT now(),
      five_hour_pct        REAL,
      seven_day_pct        REAL,
      seven_day_sonnet_pct REAL,
      five_hour_resets_at  TIMESTAMPTZ,
      seven_day_resets_at  TIMESTAMPTZ,
      raw_json             JSONB
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_account_ts ON snapshots (account_id, ts);
  `);
}

// ── settings ────────────────────────────────────────────────────────────────

export async function getSetting(db, key) {
  const { rows } = await db.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}

export async function setSetting(db, key, value) {
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [key, String(value)],
  );
}

// ── accounts ────────────────────────────────────────────────────────────────

const ACCOUNT_COLS = 'id, name, provider, credential, credential_hint, enabled, created_at, updated_at';

export async function listAccounts(db, { enabledOnly = false } = {}) {
  const { rows } = await db.query(
    `SELECT ${ACCOUNT_COLS} FROM accounts ${enabledOnly ? 'WHERE enabled' : ''} ORDER BY created_at, id`,
  );
  return rows;
}

export async function getAccount(db, id) {
  const { rows } = await db.query(`SELECT ${ACCOUNT_COLS} FROM accounts WHERE id = $1`, [id]);
  return rows[0] || null;
}

export async function insertAccount(db, { id, name, provider, credential, credentialHint, enabled = true }) {
  const { rows } = await db.query(
    `INSERT INTO accounts (id, name, provider, credential, credential_hint, enabled)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${ACCOUNT_COLS}`,
    [id, name, provider, credential, credentialHint, enabled],
  );
  return rows[0];
}

// With `ifCredential`, the update only applies while the stored credential is still that exact
// ciphertext (a fresh random IV makes every write unique), so a background token refresh never
// overwrites a credential the user saved in the meantime. Returns null when nothing was updated.
export async function updateAccount(db, id, { name, enabled, credential, credentialHint }, { ifCredential } = {}) {
  const { rows } = await db.query(
    `UPDATE accounts SET
       name            = COALESCE($2, name),
       enabled         = COALESCE($3, enabled),
       credential      = COALESCE($4, credential),
       credential_hint = COALESCE($5, credential_hint),
       updated_at      = clock_timestamp()
     WHERE id = $1 AND ($6::text IS NULL OR credential = $6) RETURNING ${ACCOUNT_COLS}`,
    [id, name ?? null, enabled ?? null, credential ?? null, credentialHint ?? null, ifCredential ?? null],
  );
  return rows[0] || null;
}

// Deletes the account and its usage history.
export async function deleteAccount(db, id) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query('DELETE FROM accounts WHERE id = $1', [id]);
    await client.query('DELETE FROM snapshots WHERE account_id = $1', [id]);
    await client.query('COMMIT');
    return rowCount > 0;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ── snapshots ───────────────────────────────────────────────────────────────

export async function saveSnapshot(db, accountId, data) {
  await db.query(
    `DELETE FROM snapshots WHERE account_id = $1 AND ts < now() - make_interval(days => $2)`,
    [accountId, RETENTION_DAYS],
  );
  // Only while the account exists: a scrape that finishes after the account was deleted
  // must not leave history behind.
  await db.query(
    `INSERT INTO snapshots (account_id, five_hour_pct, seven_day_pct, seven_day_sonnet_pct,
                            five_hour_resets_at, seven_day_resets_at, raw_json)
     SELECT $1, $2, $3, $4, $5, $6, $7 WHERE EXISTS (SELECT 1 FROM accounts WHERE id = $1)`,
    [
      accountId,
      data.session_pct ?? null,
      data.weekly_pct ?? null,
      data.sonnet_pct ?? null,
      data.session_resets_at ?? null,
      data.weekly_resets_at ?? null,
      JSON.stringify(data.raw ?? {}),
    ],
  );
}

const SNAPSHOT_COLS = `id, account_id, ts AS timestamp, five_hour_pct, seven_day_pct, seven_day_sonnet_pct,
  five_hour_resets_at, seven_day_resets_at`;

export async function getLatest(db, accountId) {
  const { rows } = await db.query(
    `SELECT ${SNAPSHOT_COLS}, raw_json FROM snapshots WHERE account_id = $1 ORDER BY ts DESC, id DESC LIMIT 1`,
    [accountId],
  );
  return rows[0] || null;
}

export async function getLatestForAccounts(db, accountIds) {
  if (accountIds.length === 0) return new Map();
  const { rows } = await db.query(
    `SELECT DISTINCT ON (account_id) ${SNAPSHOT_COLS}, raw_json FROM snapshots
     WHERE account_id = ANY($1) ORDER BY account_id, ts DESC, id DESC`,
    [accountIds],
  );
  return new Map(rows.map((r) => [r.account_id, r]));
}

// Snapshots in [since, now], plus the last one before `since` so the first bucket has a baseline.
export async function getSnapshotsSince(db, accountId, since) {
  const { rows } = await db.query(
    `(SELECT ts, seven_day_pct, seven_day_resets_at FROM snapshots
        WHERE account_id = $1 AND ts < $2 ORDER BY ts DESC LIMIT 1)
     UNION ALL
     (SELECT ts, seven_day_pct, seven_day_resets_at FROM snapshots
        WHERE account_id = $1 AND ts >= $2)
     ORDER BY ts`,
    [accountId, since],
  );
  return rows;
}

export async function getTotalCount(db, accountId) {
  const { rows } = await db.query('SELECT count(*)::int AS cnt FROM snapshots WHERE account_id = $1', [accountId]);
  return rows[0].cnt;
}
