// Repairs stored usage history. Dry run by default; --apply writes, in one transaction.
//   docker compose exec claude-usage-dashboard node scripts/repair-history.mjs [--apply]
// 1. ChatGPT snapshots stored before windows were placed by length: the session/weekly columns
//    are recomputed from the stored raw response (a 7-day primary window was saved as "session").
// 2. Reports snapshots whose account_id matches no account (they are not shown anywhere).
import { createDb } from '../db.mjs';
import { normalizeGptUsage } from '../providers/gpt.mjs';

const apply = process.argv.includes('--apply');
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
const db = createDb(process.env.DATABASE_URL);
const client = await db.connect();

const countsByAccount = async () => (await client.query(
  `SELECT s.account_id, a.name, count(*)::int AS rows,
          count(s.five_hour_pct)::int AS with_session, count(s.seven_day_pct)::int AS with_weekly
     FROM snapshots s LEFT JOIN accounts a ON a.id = s.account_id
    GROUP BY s.account_id, a.name ORDER BY s.account_id`,
)).rows;

try {
  await client.query('BEGIN');
  console.log('before:');
  console.table(await countsByAccount());

  const { rows } = await client.query(
    `SELECT s.id, s.raw_json, s.five_hour_pct, s.seven_day_pct, s.five_hour_resets_at, s.seven_day_resets_at
       FROM snapshots s JOIN accounts a ON a.id = s.account_id WHERE a.provider = 'gpt' FOR UPDATE OF s`,
  );
  let changed = 0;
  for (const r of rows) {
    const u = normalizeGptUsage(r.raw_json || {});
    const same = (a, b) => (a === null ? null : new Date(a).getTime()) === (b === null ? null : new Date(b).getTime());
    if (r.five_hour_pct === u.session_pct && r.seven_day_pct === u.weekly_pct
      && same(r.five_hour_resets_at, u.session_resets_at) && same(r.seven_day_resets_at, u.weekly_resets_at)) continue;
    await client.query(
      `UPDATE snapshots SET five_hour_pct = $2, seven_day_pct = $3, five_hour_resets_at = $4, seven_day_resets_at = $5
        WHERE id = $1`,
      [r.id, u.session_pct, u.weekly_pct, u.session_resets_at, u.weekly_resets_at],
    );
    changed++;
  }
  console.log(`ChatGPT snapshots: ${rows.length} checked, ${changed} recomputed`);

  const orphans = (await countsByAccount()).filter((r) => r.name === null);
  for (const o of orphans) console.log(`orphaned history: account_id "${o.account_id}" has ${o.rows} rows and no account`);

  console.log('after:');
  console.table(await countsByAccount());
  await client.query(apply ? 'COMMIT' : 'ROLLBACK');
  console.log(apply ? 'committed' : 'dry run: rolled back (pass --apply to write)');
} catch (err) {
  await client.query('ROLLBACK');
  throw err;
} finally {
  client.release();
  await db.end();
}
