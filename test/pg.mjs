// Real-Postgres tests: each test gets its own schema in TEST_DATABASE_URL (see scripts/test-with-pg.sh).
// Without TEST_DATABASE_URL these tests are skipped.
import crypto from 'crypto';
import pg from 'pg';
import * as store from '../db.mjs';

export const PG_URL = process.env.TEST_DATABASE_URL;
export const pgOptions = PG_URL ? {} : { skip: 'TEST_DATABASE_URL not set (run: npm run test:pg)' };

export async function freshDb(t) {
  const schema = `t_${crypto.randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  const db = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema}` });
  await store.initSchema(db);
  t.after(async () => {
    await db.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  return db;
}
