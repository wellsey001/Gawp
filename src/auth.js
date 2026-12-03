// Accounts: password hashing, cookie sessions, and who's asking (via AsyncLocalStorage).
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export const als = new AsyncLocalStorage();
/** The signed-in user for the current request (or null). */
export const currentUser = () => als.getStore()?.user || null;
/** Their id, for per-user rows like watch progress. */
export const uid = () => als.getStore()?.user?.id ?? 0;

const COOKIE = 'gawp_session';
const SESSION_DAYS = 30;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const [alg, N, r, p, salt, hash] = String(stored || '').split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hash, 'base64');
  const got = crypto.scryptSync(password, Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(expected, got);
}

export function passwordProblem(pw) {
  if (typeof pw !== 'string' || pw.length < 8) return 'Use at least 8 characters.';
  if (pw.length > 200) return 'That’s a bit long. Keep it under 200 characters.';
  return null;
}

export function usernameProblem(name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$/.test(name || '')) return 'Use 2 to 32 letters, numbers, dots, dashes or underscores.';
  return null;
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export function createSession(db, userId, req) {
  const token = crypto.randomBytes(32).toString('base64url');
  db.prepare(`INSERT INTO auth_sessions (token_hash, user_id, expires_at, user_agent, ip) VALUES (?, ?, datetime('now', '+${SESSION_DAYS} days'), ?, ?)`)
    .run(sha(token), userId, String(req.headers['user-agent'] || '').slice(0, 200), clientIp(req));
  db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(userId);
  return token;
}

export function sessionCookie(token, req, maxAgeDays = SESSION_DAYS) {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.round(maxAgeDays * 86400)}${secure}`;
}

function readCookie(req, name) {
  for (const part of String(req.headers.cookie || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}

/** Look up the user behind the request's session cookie. Slides the expiry forward on use. */
export function userFromRequest(db, req) {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const row = db.prepare(`SELECT s.id AS sid, s.last_seen, u.id, u.username, u.role FROM auth_sessions s JOIN users u ON u.id = s.user_id
                          WHERE s.token_hash = ? AND s.expires_at > datetime('now')`).get(sha(token));
  if (!row) return null;
  // Touch at most every 10 minutes to keep writes down.
  if (!row.last_seen || Date.now() - Date.parse(`${row.last_seen.replace(' ', 'T')}Z`) > 600_000) {
    db.prepare(`UPDATE auth_sessions SET last_seen = datetime('now'), expires_at = datetime('now', '+${SESSION_DAYS} days') WHERE id = ?`).run(row.sid);
  }
  return { id: row.id, username: row.username, role: row.role, sessionId: row.sid, token };
}

export function endSession(db, req) {
  const token = readCookie(req, COOKIE);
  if (token) db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha(token));
}

export function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}

// Login throttling: 8 failures per 10 minutes per IP, then wait.
const failures = new Map();
export function loginBlocked(req) {
  const f = failures.get(clientIp(req));
  if (!f) return 0;
  if (Date.now() - f.first > 600_000) { failures.delete(clientIp(req)); return 0; }
  return f.count >= 8 ? Math.ceil((600_000 - (Date.now() - f.first)) / 60_000) : 0;
}
export function loginFailed(req) {
  const ip = clientIp(req);
  const f = failures.get(ip) || { count: 0, first: Date.now() };
  f.count++;
  failures.set(ip, f);
}
export function loginSucceeded(req) { failures.delete(clientIp(req)); }
