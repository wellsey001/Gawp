// Fake qBittorrent (Web API v2) and SABnzbd servers for offline testing.
// The client sees files under /downloads; map that to MOCK_DL_DIR in Gawp's client settings.
//   node test/mock-clients.js   → qBittorrent on :18080 (admin / adminadmin), SABnzbd on :18081 (key: testkey)
// Seed items with MOCK_SEED='[{"client":"qbit","name":"...","category":"gawp-films","progress":1}]'
import http from 'node:http';

const QBIT_PORT = Number(process.env.MOCK_QBIT_PORT || 18080);
const SAB_PORT = Number(process.env.MOCK_SAB_PORT || 18081);
const seed = JSON.parse(process.env.MOCK_SEED || '[]');

const torrents = new Map();
const nzbs = new Map();
let n = 0;
const hash = () => (++n).toString(16).padStart(40, 'a');

for (const s of seed) {
  if (s.client === 'qbit') {
    const h = hash();
    torrents.set(h, { hash: h, name: s.name, category: s.category, progress: s.progress ?? 1, size: 1_500_000_000, state: s.state || (s.progress >= 1 ? 'stalledUP' : 'downloading') });
  } else {
    const id = `SABnzbd_nzo_${++n}`;
    nzbs.set(id, { id, name: s.name, category: s.category, done: (s.progress ?? 1) >= 1, failed: !!s.failed, percentage: Math.round((s.progress ?? 1) * 100) });
  }
}

const body = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(new URLSearchParams(b))); });

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const send = (code, data, headers = {}) => {
    res.writeHead(code, { 'content-type': typeof data === 'string' ? 'text/plain' : 'application/json', ...headers });
    res.end(typeof data === 'string' ? data : JSON.stringify(data));
  };
  if (p === '/api/v2/auth/login') {
    const f = await body(req);
    if (f.get('username') === 'admin' && f.get('password') === 'adminadmin') return send(200, 'Ok.', { 'set-cookie': 'SID=mock-session; HttpOnly; path=/' });
    return send(200, 'Fails.');
  }
  if (!/SID=mock-session/.test(req.headers.cookie || '')) return send(403, 'Forbidden');
  if (p === '/api/v2/app/version') return send(200, 'v5.0.2');
  if (p === '/api/v2/torrents/categories') return send(200, { 'gawp-films': { name: 'gawp-films', savePath: '' }, 'gawp-tv': { name: 'gawp-tv', savePath: '' } });
  if (p === '/api/v2/torrents/createCategory') return send(200, '');
  if (p === '/api/v2/torrents/info') {
    return send(200, [...torrents.values()].map((t) => {
      // Downloading torrents creep forward each time they're polled.
      if (t.progress < 1 && t.state === 'downloading') t.progress = Math.min(0.95, t.progress + 0.05);
      return {
        hash: t.hash, name: t.name, category: t.category, progress: t.progress, size: t.size, dlspeed: t.progress < 1 ? 4_200_000 : 0,
        eta: t.progress < 1 ? 600 : 8640000, state: t.state, save_path: '/downloads/complete/', content_path: `/downloads/complete/${t.name}`,
        amount_left: Math.round(t.size * (1 - t.progress)),
      };
    }));
  }
  if (p === '/api/v2/torrents/add') {
    const f = await body(req);
    const magnet = f.get('urls') || '';
    const name = new URLSearchParams(magnet.split('?')[1] || '').get('dn') || 'Unnamed';
    const h = hash();
    torrents.set(h, { hash: h, name, category: f.get('category'), progress: 0, size: 2_000_000_000, state: 'downloading' });
    return send(200, 'Ok.');
  }
  if (p === '/api/v2/torrents/delete') {
    const f = await body(req);
    torrents.delete(f.get('hashes'));
    return send(200, '');
  }
  send(404, 'Not found');
}).listen(QBIT_PORT, () => console.log(`Mock qBittorrent on :${QBIT_PORT}`));

http.createServer((req, res) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const send = (data) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  const mode = q.get('mode');
  if (mode === 'version') return send({ version: '4.4.1' });
  if (q.get('apikey') !== 'testkey') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('API Key Incorrect'); }
  if (mode === 'get_cats') return send({ categories: ['*', 'gawp-films', 'gawp-tv'] });
  if (mode === 'queue') {
    return send({ queue: { kbpersec: '8000', slots: [...nzbs.values()].filter((x) => !x.done).map((x) => ({ nzo_id: x.id, filename: x.name, cat: x.category, status: 'Downloading', percentage: String(x.percentage), mb: '1400', mbleft: '700', timeleft: '0:03:12' })) } });
  }
  if (mode === 'history' && q.get('name') === 'delete') { nzbs.delete(q.get('value')); return send({ status: true }); }
  if (mode === 'history') {
    return send({ history: { slots: [...nzbs.values()].filter((x) => x.done).map((x) => ({ nzo_id: x.id, name: x.name, category: x.category, status: x.failed ? 'Failed' : 'Completed', fail_message: x.failed ? 'Repair failed, not enough repair blocks' : '', storage: `/downloads/complete/${x.name}`, bytes: 1_400_000_000 })) } });
  }
  if (mode === 'addurl') {
    const id = `SABnzbd_nzo_${++n}`;
    nzbs.set(id, { id, name: q.get('nzbname') || 'From.URL', category: q.get('cat'), done: false, percentage: 0 });
    return send({ status: true, nzo_ids: [id] });
  }
  send({ status: false, error: 'not implemented' });
}).listen(SAB_PORT, () => console.log(`Mock SABnzbd on :${SAB_PORT}`));
