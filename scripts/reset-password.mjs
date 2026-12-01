#!/usr/bin/env node
// Reset the dashboard login password stored (as a scrypt hash) in Postgres.
//   docker compose exec -it claude-usage-dashboard node scripts/reset-password.mjs            # type a new one
//   docker compose exec claude-usage-dashboard node scripts/reset-password.mjs --generate   # print a random one
// Every existing login session is invalidated within ~30 seconds.
import crypto from 'crypto';
import readline from 'readline';
import '../config.mjs';
import { createDb, initSchema, setSetting } from '../db.mjs';
import { hashPassword } from '../secrets.mjs';
import { passwordProblem } from '../auth.mjs';

function generate() {
  const alpha = 'abcdefghjkmnpqrstuvwxyz23456789';
  const group = (n) => Array.from({ length: n }, () => alpha[crypto.randomInt(alpha.length)]).join('');
  return [group(5), group(5), group(5), group(4)].join('-');
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(s); };
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
  });
}

const generated = process.argv.includes('--generate');
let password;
if (generated) {
  password = generate();
} else {
  if (!process.stdin.isTTY) {
    console.error('No terminal: run with "docker compose exec -it …" or pass --generate');
    process.exit(1);
  }
  password = await askHidden('New dashboard password: ');
  if ((await askHidden('Repeat it: ')) !== password) {
    console.error('Passwords do not match');
    process.exit(1);
  }
}
const problem = passwordProblem(password);
if (problem) {
  console.error(problem);
  process.exit(1);
}

const db = createDb(process.env.DATABASE_URL);
await initSchema(db);
await setSetting(db, 'auth.password_hash', await hashPassword(password));
await db.end();
console.log(generated ? `New dashboard password: ${password}` : 'Dashboard password updated.');
console.log('All existing sessions are logged out within ~30 seconds.');
