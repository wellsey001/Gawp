// Command line helpers. On Unraid:  docker exec -it gawp node src/cli.js reset-password <username>
import crypto from 'node:crypto';
import path from 'node:path';
import { openDatabase } from './db.js';
import { hashPassword } from './auth.js';

const [cmd, name] = process.argv.slice(2);
const db = openDatabase(path.resolve(process.env.GAWP_DATA || './data'));

if (cmd === 'reset-password' && name) {
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(name);
  if (!u) { console.error(`No user called "${name}". Users: ${db.prepare('SELECT username FROM users').all().map((r) => r.username).join(', ') || 'none'}`); process.exit(1); }
  const pw = crypto.randomBytes(9).toString('base64url');
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(pw), u.id);
  db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(u.id);
  console.log(`New password for ${u.username}: ${pw}\nSign in with it, then change it under your name in the sidebar.`);
} else if (cmd === 'users') {
  for (const u of db.prepare('SELECT username, role, last_login FROM users ORDER BY id').all()) console.log(`${u.username}\t${u.role}\t${u.last_login || 'never signed in'}`);
} else {
  console.log('Usage:\n  node src/cli.js users\n  node src/cli.js reset-password <username>');
}
