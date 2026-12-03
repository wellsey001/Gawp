// Sign-in, first-run setup, and user management.
import {
  hashPassword, verifyPassword, passwordProblem, usernameProblem, createSession, sessionCookie, endSession,
  currentUser, loginBlocked, loginFailed, loginSucceeded,
} from './auth.js';

export function registerAuthRoutes({ route, db, HttpError }) {
  const userCount = () => db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const userOut = (u) => ({ id: u.id, username: u.username, role: u.role, createdAt: u.created_at, lastLogin: u.last_login });
  const me = () => { const u = currentUser(); return u ? { id: u.id, username: u.username, role: u.role } : null; };

  route('GET', '/api/auth/state', () => ({ setupNeeded: userCount() === 0, user: me() }), 'public');

  // First run: whoever opens Gawp first creates the admin account.
  route('POST', '/api/auth/setup', ({ req, res, body }) => {
    if (userCount() > 0) throw new HttpError(409, 'Gawp is already set up. Sign in instead.');
    const username = String(body.username || '').trim();
    const bad = usernameProblem(username) || passwordProblem(body.password);
    if (bad) throw new HttpError(400, bad);
    // id 1 on purpose: watch progress from before accounts existed belongs to this person.
    db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, ?, ?, 'admin')").run(username, hashPassword(body.password));
    const token = createSession(db, 1, req);
    res.setHeader('set-cookie', sessionCookie(token, req));
    return { user: { id: 1, username, role: 'admin' } };
  }, 'public');

  route('POST', '/api/auth/login', ({ req, res, body }) => {
    const wait = loginBlocked(req);
    if (wait) throw new HttpError(429, `Too many tries. Wait ${wait} minute${wait === 1 ? '' : 's'} and try again.`);
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(body.username || '').trim());
    // Always do the slow hash, so you can't tell real usernames by timing.
    const ok = verifyPassword(String(body.password || ''), u?.password_hash || 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA==$' + 'A'.repeat(86) + '==');
    if (!u || !ok) { loginFailed(req); throw new HttpError(401, 'That username and password don’t match.'); }
    loginSucceeded(req);
    const token = createSession(db, u.id, req);
    res.setHeader('set-cookie', sessionCookie(token, req, body.remember === false ? 1 : 30));
    return { user: { id: u.id, username: u.username, role: u.role } };
  }, 'public');

  route('POST', '/api/auth/logout', ({ req, res }) => {
    endSession(db, req);
    res.setHeader('set-cookie', sessionCookie('', req, 0));
    return { ok: true };
  }, 'public');

  route('POST', '/api/auth/password', ({ body }) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(currentUser().id);
    if (!verifyPassword(String(body.current || ''), u.password_hash)) throw new HttpError(400, 'Your current password isn’t right.');
    const bad = passwordProblem(body.password);
    if (bad) throw new HttpError(400, bad);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(body.password), u.id);
    // Sign out everywhere else.
    db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND id != ?').run(u.id, currentUser().sessionId);
    return { ok: true };
  }, 'member');

  // ---------- managing people (admins) ----------
  route('GET', '/api/users', () => db.prepare('SELECT * FROM users ORDER BY role, username').all().map(userOut));

  route('POST', '/api/users', ({ body }) => {
    const username = String(body.username || '').trim();
    const bad = usernameProblem(username) || passwordProblem(body.password);
    if (bad) throw new HttpError(400, bad);
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw new HttpError(409, 'Someone already has that username.');
    const role = body.role === 'admin' ? 'admin' : 'member';
    const id = Number(db.prepare('INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)').run(username, hashPassword(body.password), role).lastInsertRowid);
    return userOut(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  });

  route('PUT', '/api/users/:id', ({ params, body }) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(params.id));
    if (!u) throw new HttpError(404, 'Not found');
    if (body.role && body.role !== u.role) {
      const role = body.role === 'admin' ? 'admin' : 'member';
      if (u.role === 'admin' && role !== 'admin' && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n <= 1) {
        throw new HttpError(400, 'Gawp needs at least one admin.');
      }
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, u.id);
    }
    if (body.password) {
      const bad = passwordProblem(body.password);
      if (bad) throw new HttpError(400, bad);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(body.password), u.id);
      db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(u.id);
    }
    return userOut(db.prepare('SELECT * FROM users WHERE id = ?').get(u.id));
  });

  route('DELETE', '/api/users/:id', ({ params }) => {
    const id = Number(params.id);
    if (id === currentUser().id) throw new HttpError(400, 'You can’t remove yourself. Ask another admin.');
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    if (!u) throw new HttpError(404, 'Not found');
    db.prepare('DELETE FROM playstate WHERE user_id = ?').run(id);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    return { ok: true };
  });
}
