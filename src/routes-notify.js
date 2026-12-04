// Settings → Notifications
import { EVENTS, TYPES, send, messageFor } from './notify.js';

const SECRET = /token|secret|key/i;

export function registerNotifyRoutes({ route, db, HttpError }) {
  const out = (n) => {
    const cfg = JSON.parse(n.config || '{}');
    // Tokens never go back to the browser; a blank field on save keeps the old one
    for (const k of Object.keys(cfg)) if (SECRET.test(k) && cfg[k]) cfg[k] = '';
    return { id: n.id, name: n.name, type: n.type, config: cfg, hasSecret: Object.fromEntries(Object.entries(JSON.parse(n.config || '{}')).filter(([k, v]) => SECRET.test(k) && v).map(([k]) => [k, true])),
      events: JSON.parse(n.events || '[]'), enabled: !!n.enabled, lastError: n.last_error };
  };
  const fields = (body, existing) => {
    const type = existing?.type || body.type;
    if (!TYPES[type]) throw new HttpError(400, 'Pick a service');
    const old = JSON.parse(existing?.config || '{}');
    const cfg = {};
    for (const [k, label] of TYPES[type].fields) {
      const v = String(body.config?.[k] ?? '').trim();
      cfg[k] = v || (SECRET.test(k) ? old[k] || '' : '');
      if (!cfg[k] && !/optional/i.test(label)) throw new HttpError(400, `${label} is needed`);
    }
    const events = (Array.isArray(body.events) ? body.events : []).filter((e) => EVENTS[e]);
    return { name: String(body.name || TYPES[type].name).trim().slice(0, 60), type, config: JSON.stringify(cfg), events: JSON.stringify(events), enabled: body.enabled === false ? 0 : 1 };
  };

  route('GET', '/api/notifications', () => ({
    services: db.prepare('SELECT * FROM notifications ORDER BY id').all().map(out),
    types: Object.entries(TYPES).map(([k, t]) => ({ key: k, name: t.name, fields: t.fields.map(([key, label, placeholder]) => ({ key, label, placeholder, secret: SECRET.test(key) })) })),
    events: Object.entries(EVENTS).map(([key, label]) => ({ key, label })),
  }));
  route('POST', '/api/notifications', ({ body }) => {
    const f = fields(body);
    const id = db.prepare('INSERT INTO notifications (name, type, config, events, enabled) VALUES (?, ?, ?, ?, ?)').run(f.name, f.type, f.config, f.events, f.enabled).lastInsertRowid;
    return out(db.prepare('SELECT * FROM notifications WHERE id = ?').get(id));
  });
  route('PUT', '/api/notifications/:id', ({ params, body }) => {
    const n = db.prepare('SELECT * FROM notifications WHERE id = ?').get(Number(params.id));
    if (!n) throw new HttpError(404, 'Not found');
    const f = fields(body, n);
    db.prepare('UPDATE notifications SET name = ?, config = ?, events = ?, enabled = ?, last_error = NULL WHERE id = ?').run(f.name, f.config, f.events, f.enabled, n.id);
    return out(db.prepare('SELECT * FROM notifications WHERE id = ?').get(n.id));
  });
  route('DELETE', '/api/notifications/:id', ({ params }) => {
    db.prepare('DELETE FROM notifications WHERE id = ?').run(Number(params.id));
    return { ok: true };
  });
  route('POST', '/api/notifications/test', async ({ body }) => {
    const existing = body.id ? db.prepare('SELECT * FROM notifications WHERE id = ?').get(Number(body.id)) : null;
    const f = fields({ ...body, events: [] }, existing);
    try {
      await send(f.type, JSON.parse(f.config), { ...messageFor('test', {}), event: 'test' }, null);
      return { ok: true };
    } catch (err) { return { ok: false, error: err.message }; }
  });
}
