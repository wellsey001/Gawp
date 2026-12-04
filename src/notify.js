// Notifications: tell Discord, ntfy, Pushover, Gotify, Telegram or any webhook when things happen.
import { getSetting } from './db.js';

export const EVENTS = {
  grabbed: 'Sent to download',
  ready: 'Ready to watch',
  failed: 'Download failed',
  stuck: 'Download stuck',
  requested: 'Someone asked for something',
  list: 'Added from a list',
  badge: 'Badge unlocked',
};

export const TYPES = {
  discord: { name: 'Discord', fields: [['url', 'Webhook URL', 'https://discord.com/api/webhooks/…']] },
  ntfy: { name: 'ntfy', fields: [['server', 'Server', 'https://ntfy.sh'], ['topic', 'Topic', 'gawp'], ['token', 'Access token (optional)', '']] },
  pushover: { name: 'Pushover', fields: [['user', 'User key', ''], ['token', 'App token', '']] },
  gotify: { name: 'Gotify', fields: [['url', 'Server', 'http://gotify:80'], ['token', 'App token', '']] },
  telegram: { name: 'Telegram', fields: [['botToken', 'Bot token', '123456:ABC…'], ['chatId', 'Chat ID', '']] },
  webhook: { name: 'Webhook', fields: [['url', 'URL', 'http://…'], ['secret', 'Secret header (optional)', '']] },
};

const eps = (keys) => {
  if (!keys?.length) return '';
  if (keys.length === 1) return ` S${String(keys[0][0]).padStart(2, '0')}E${String(keys[0][1]).padStart(2, '0')}`;
  const seasons = [...new Set(keys.map(([s]) => s))];
  return seasons.length === 1 ? ` season ${seasons[0]} (${keys.length} episodes)` : ` (${keys.length} episodes)`;
};

/** Words for each event. */
export function messageFor(event, d) {
  const what = `${d.title || 'Something'}${eps(d.episodes)}`;
  switch (event) {
    case 'grabbed': return { title: `Downloading ${what}`, body: `${d.release}${d.quality ? ` (${d.quality})` : ''} via ${d.client}.` };
    case 'ready': return { title: `${what} is ready to watch`, body: d.quality ? `Added in ${d.quality}.` : 'Added to your library.' };
    case 'failed': return { title: `${what} failed to download`, body: `${d.reason}. Gawp has blocklisted that release and is looking for another.` };
    case 'stuck': return { title: `${what} is stuck`, body: `${d.release} hasn’t moved in a while (${d.reason}).` };
    case 'requested': return { title: `${d.who} asked for ${d.title}`, body: d.kind === 'movie' ? 'A film has been added to Wanted.' : 'A show has been added to Wanted.' };
    case 'list': return { title: `${d.count} new from ${d.list}`, body: d.titles.slice(0, 8).join(', ') + (d.count > 8 ? ` and ${d.count - 8} more` : '') };
    case 'badge': return { title: `${d.who} unlocked ${d.badge}`, body: d.tier ? `${d.tier} level.` : 'Nice.' };
    case 'test': return { title: 'Gawp test', body: 'If you can read this, notifications work.' };
    default: return { title: event, body: '' };
  }
}

async function post(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text().catch(() => '')).slice(0, 160)}`);
}

/** Send one message through one service. */
export async function send(type, cfg, msg, link) {
  switch (type) {
    case 'discord':
      return post(cfg.url, { username: 'Gawp', embeds: [{ title: msg.title, description: msg.body, color: 0xFF5A36, ...(link ? { url: link } : {}) }] });
    case 'ntfy': {
      // ntfy takes JSON at the server root, which keeps non-English titles intact
      const server = String(cfg.server || 'https://ntfy.sh').replace(/\/+$/, '');
      return post(server, { topic: cfg.topic, title: msg.title, message: msg.body, tags: ['tv'], ...(link ? { click: link } : {}) }, cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {});
    }
    case 'pushover':
      return post('https://api.pushover.net/1/messages.json', { token: cfg.token, user: cfg.user, title: msg.title, message: msg.body, ...(link ? { url: link } : {}) });
    case 'gotify':
      return post(`${String(cfg.url).replace(/\/+$/, '')}/message?token=${encodeURIComponent(cfg.token)}`, { title: msg.title, message: msg.body, priority: 5 });
    case 'telegram':
      return post(`https://api.telegram.org/bot${cfg.botToken}/sendMessage`, { chat_id: cfg.chatId, text: `${msg.title}\n${msg.body}${link ? `\n${link}` : ''}` });
    case 'webhook':
      return post(cfg.url, { event: msg.event, title: msg.title, message: msg.body, link: link || null, data: msg.data || null, at: new Date().toISOString() }, cfg.secret ? { 'x-gawp-secret': cfg.secret } : {});
    default: throw new Error('Unknown service');
  }
}

const linkFor = (db, d) => {
  const base = getSetting(db, 'jf_address', null);
  return base && d.wantedId ? `${base}/#/wanted/${d.wantedId}` : base || null;
};

/** Tell every service that wants this event. Never throws; failures are saved on the service. */
export function notify(ctx, event, data) {
  const db = ctx.db || ctx;
  let rows;
  try { rows = db.prepare('SELECT * FROM notifications WHERE enabled = 1').all(); } catch { return; }
  for (const n of rows) {
    let events;
    try { events = JSON.parse(n.events); } catch { events = []; }
    if (!events.includes(event)) continue;
    const msg = { ...messageFor(event, data), event, data };
    send(n.type, JSON.parse(n.config || '{}'), msg, linkFor(db, data))
      .then(() => { if (n.last_error) db.prepare('UPDATE notifications SET last_error = NULL WHERE id = ?').run(n.id); })
      .catch((err) => {
        db.prepare('UPDATE notifications SET last_error = ? WHERE id = ?').run(`${new Date().toISOString().slice(0, 16).replace('T', ' ')}: ${err.message}`, n.id);
        ctx.log?.(`Notification "${n.name}" failed: ${err.message}`);
      });
  }
}
