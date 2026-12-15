// Load .env file manually (no dotenv dependency needed)
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
(function loadEnv() {
  try {
    const envPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '.env');
    const content = fs.readFileSync(envPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch (_) {}
})();

// Accounts, the login password and the scrape interval live in Postgres (see migrate.mjs
// for the one-time import of the old ACCOUNT_N_* / DASHBOARD_PASSWORD env vars).
export const CONFIG = {
  PORT: process.env.PORT || 3737,
};
