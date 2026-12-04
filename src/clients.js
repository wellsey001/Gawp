// Download clients. Each connector turns its client's API into one shape:
//   { id, name, category, status, progress (0–1), size, speed, eta, remotePath, error, finished }
// status: queued | downloading | paused | stalled | checking | completed | seeding | failed

class ClientError extends Error {
  constructor(message, status = 0) { super(message); this.status = status; }
}

async function request(url, opts = {}) {
  let res;
  try {
    res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout || 15_000) });
  } catch (err) {
    const code = err.cause?.code || err.name;
    const hint = code === 'ECONNREFUSED' ? 'nothing is listening there' : code === 'ENOTFOUND' ? 'that host name doesn’t exist' : code === 'TimeoutError' ? 'it took too long to answer' : code;
    throw new ClientError(`Couldn't reach ${new URL(url).host}: ${hint}`);
  }
  return res;
}

// ---------- qBittorrent (Web API v2, qBittorrent 4.1+ and 5.x) ----------

const QBIT_STATES = {
  error: 'failed', missingFiles: 'failed', unknown: 'failed',
  downloading: 'downloading', forcedDL: 'downloading', metaDL: 'downloading', forcedMetaDL: 'downloading', allocating: 'downloading',
  stalledDL: 'stalled', queuedDL: 'queued', pausedDL: 'paused', stoppedDL: 'paused',
  checkingDL: 'checking', checkingUP: 'checking', checkingResumeData: 'checking', moving: 'checking',
  uploading: 'seeding', forcedUP: 'seeding', stalledUP: 'seeding', queuedUP: 'seeding', pausedUP: 'completed', stoppedUP: 'completed',
};

export class QBittorrent {
  constructor(cfg) {
    this.cfg = cfg;
    this.base = cfg.url.replace(/\/+$/, '');
    this.cookies = '';
  }

  async login() {
    const res = await request(`${this.base}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', referer: this.base, origin: this.base },
      body: new URLSearchParams({ username: this.cfg.username || '', password: this.cfg.password || '' }),
    });
    const text = await res.text();
    if (res.status === 403) throw new ClientError('qBittorrent has temporarily banned this IP after too many failed logins', 403);
    if (!res.ok || /fails/i.test(text)) throw new ClientError('qBittorrent rejected the username or password', 401);
    const set = res.headers.getSetCookie?.() || [];
    // The cookie is "SID" on 4.x and can be renamed on 5.x, so keep whatever it sends.
    this.cookies = set.map((c) => c.split(';')[0]).join('; ');
  }

  async call(path, { method = 'GET', form, multipart, raw = false, retried = false } = {}) {
    if (!this.cookies && !retried) await this.login();
    const res = await request(`${this.base}/api/v2${path}`, {
      method,
      headers: { cookie: this.cookies, referer: this.base, ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      body: form ? new URLSearchParams(form) : multipart || undefined,
      timeout: multipart ? 60_000 : undefined,
    });
    if (res.status === 403 && !retried) { this.cookies = ''; await this.login(); return this.call(path, { method, form, multipart, raw, retried: true }); }
    if (!res.ok) throw new ClientError(`qBittorrent said ${res.status} for ${path}`, res.status);
    return raw ? res.text() : res.json();
  }

  async test() {
    await this.login();
    const version = await this.call('/app/version', { raw: true });
    const cats = await this.call('/torrents/categories').catch(() => ({}));
    return { version: version.trim(), categories: Object.keys(cats) };
  }

  async ensureCategory(category) {
    if (!category) return;
    const cats = await this.call('/torrents/categories').catch(() => ({}));
    if (!cats[category]) await this.call('/torrents/createCategory', { method: 'POST', form: { category, savePath: '' }, raw: true }).catch(() => {});
  }

  async list(categories) {
    const all = await this.call('/torrents/info');
    return all.filter((t) => categories.includes(t.category)).map((t) => {
      const status = QBIT_STATES[t.state] || (t.progress >= 1 ? 'completed' : 'downloading');
      return {
        id: t.hash,
        name: t.name,
        category: t.category,
        status,
        progress: t.progress,
        size: t.size || t.total_size || 0,
        speed: t.dlspeed || 0,
        eta: t.eta > 0 && t.eta < 8640000 ? t.eta : null,
        remotePath: t.content_path || (t.save_path ? `${t.save_path.replace(/\/$/, '')}/${t.name}` : null),
        error: status === 'failed' ? (t.state === 'missingFiles' ? 'Files are missing' : 'qBittorrent reports an error') : null,
        finished: t.progress >= 1 && status !== 'checking',
        torrent: true,
        ratio: typeof t.ratio === 'number' ? t.ratio : null,
        seedingSeconds: typeof t.seeding_time === 'number' ? t.seeding_time : null,
      };
    });
  }

  /** Add a magnet/URL, or a .torrent file's bytes. */
  async add({ url, file, category }) {
    await this.ensureCategory(category);
    let text;
    if (file) {
      const fd = new FormData();
      fd.append('torrents', new Blob([file], { type: 'application/x-bittorrent' }), 'release.torrent');
      if (category) fd.append('category', category);
      text = await this.call('/torrents/add', { method: 'POST', multipart: fd, raw: true });
    } else {
      text = await this.call('/torrents/add', { method: 'POST', form: { urls: url, category }, raw: true });
    }
    if (/fails/i.test(text)) throw new ClientError('qBittorrent refused that torrent');
    return null; // qBittorrent doesn't say; the caller knows the info-hash
  }

  async remove(id, deleteFiles = false) {
    await this.call('/torrents/delete', { method: 'POST', form: { hashes: id, deleteFiles: String(deleteFiles) }, raw: true });
  }
}

// ---------- SABnzbd ----------

const SAB_QUEUE = { Downloading: 'downloading', Queued: 'queued', Paused: 'paused', Fetching: 'downloading', Grabbing: 'downloading', Propagating: 'queued', Checking: 'checking' };
const SAB_HISTORY = { Completed: 'completed', Failed: 'failed', Extracting: 'checking', Verifying: 'checking', Repairing: 'checking', Moving: 'checking', Running: 'checking', Queued: 'checking', Fetching: 'checking' };

function sabTime(s) {
  if (!s) return null;
  const parts = s.split(':').map(Number);
  if (parts.some(Number.isNaN)) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export class SABnzbd {
  constructor(cfg) {
    this.cfg = cfg;
    this.base = cfg.url.replace(/\/+$/, '');
  }

  async call(params) {
    const qs = new URLSearchParams({ ...params, output: 'json', apikey: this.cfg.apiKey || '' });
    const res = await request(`${this.base}/api?${qs}`);
    const text = await res.text();
    if (/API Key (Incorrect|Required)/i.test(text)) throw new ClientError('SABnzbd rejected the API key', 401);
    if (!res.ok) throw new ClientError(`SABnzbd said ${res.status}`, res.status);
    try { return JSON.parse(text); } catch { throw new ClientError('SABnzbd sent something unexpected. Is the URL right?'); }
  }

  async test() {
    const v = await this.call({ mode: 'version' });
    // The version call works without a key, so check the key with a real call.
    const cats = await this.call({ mode: 'get_cats' });
    if (cats.error) throw new ClientError(cats.error);
    return { version: v.version, categories: (cats.categories || []).filter((c) => c !== '*') };
  }

  async list(categories) {
    const [q, h] = await Promise.all([this.call({ mode: 'queue', limit: 500 }), this.call({ mode: 'history', limit: 100 })]);
    const out = [];
    for (const s of q.queue?.slots || []) {
      if (!categories.includes(s.cat)) continue;
      const mb = Number(s.mb) || 0;
      out.push({
        id: s.nzo_id, name: s.filename, category: s.cat,
        status: SAB_QUEUE[s.status] || 'queued',
        progress: (Number(s.percentage) || 0) / 100,
        size: mb * 1024 * 1024,
        speed: s.status === 'Downloading' ? Number(q.queue.kbpersec || 0) * 1024 : 0,
        eta: sabTime(s.timeleft),
        remotePath: null, error: null, finished: false, torrent: false,
      });
    }
    for (const s of h.history?.slots || []) {
      if (!categories.includes(s.category)) continue;
      const status = SAB_HISTORY[s.status] || 'checking';
      out.push({
        id: s.nzo_id, name: s.name, category: s.category, status,
        progress: 1, size: s.bytes || 0, speed: 0, eta: null,
        remotePath: s.storage || null,
        error: status === 'failed' ? s.fail_message || 'Download failed' : null,
        finished: status === 'completed', torrent: false,
      });
    }
    return out;
  }

  async add({ url, category, name }) {
    const r = await this.call({ mode: 'addurl', name: url, cat: category || '*', ...(name ? { nzbname: name } : {}) });
    if (r.status === false) throw new ClientError(r.error || 'SABnzbd refused that link');
    return r.nzo_ids?.[0] || null;
  }

  async remove(id) {
    await this.call({ mode: 'history', name: 'delete', value: id, del_files: 0 });
  }
}

export const CLIENT_TYPES = {
  qbittorrent: { label: 'qBittorrent', Class: QBittorrent, kind: 'torrent', defaultUrl: 'http://192.168.1.10:8080' },
  sabnzbd: { label: 'SABnzbd', Class: SABnzbd, kind: 'usenet', defaultUrl: 'http://192.168.1.10:8081' },
};

export function makeClient(row) {
  const type = CLIENT_TYPES[row.type];
  if (!type) throw new ClientError(`Unknown client type ${row.type}`);
  return new type.Class({ url: row.url, username: row.username, password: row.password, apiKey: row.api_key });
}

/**
 * Translate a path as the download client sees it into a path Gawp can open.
 * maps: [{ remote: '/downloads', local: '/data/downloads' }] — longest match wins.
 */
export function mapPath(remotePath, maps = []) {
  if (!remotePath) return remotePath;
  const norm = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const rp = remotePath.replace(/\\/g, '/');
  const hit = [...maps]
    .filter((m) => m.remote && m.local)
    .sort((a, b) => norm(b.remote).length - norm(a.remote).length)
    .find((m) => rp === norm(m.remote) || rp.startsWith(norm(m.remote) + '/'));
  if (!hit) return rp;
  return norm(hit.local) + rp.slice(norm(hit.remote).length);
}

export { ClientError };
