// Telly server: JSON API + web UI + image cache. No external dependencies.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase, getSetting, setSetting } from './db.js';
import { requestScan, scanState, pruneEmpty } from './scanner.js';
import { tmdbClient, searchCandidates, identify, refreshMovie, refreshSeries } from './metadata.js';
import { IMAGE_BASE } from './tmdb.js';
import { resolutionLabel } from './probe.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, '..', 'web');
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;

const DATA_DIR = path.resolve(process.env.TELLY_DATA || './data');
const PORT = Number(process.env.TELLY_PORT || 8420);
const HOST = process.env.TELLY_HOST || '0.0.0.0';
const BROWSE_ROOT = path.resolve(process.env.TELLY_BROWSE_ROOT || '/');
const IMAGE_CACHE = path.join(DATA_DIR, 'cache', 'images');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const db = openDatabase(DATA_DIR);
const ctx = { db, log };

// ---------- helpers ----------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const data = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, { 'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8', ...headers });
  res.end(data);
}

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) { size += c.length; if (size > 1e6) throw new HttpError(413, 'Body too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'Invalid JSON'); }
}

const parseJson = (v, fallback = null) => { if (v == null) return fallback; try { return JSON.parse(v); } catch { return fallback; } };

function imageUrl(item, kind) {
  if (!item[kind]) return null;
  const v = Buffer.from(String(item[kind])).toString('base64url').slice(-10);
  return `/images/${item.id}/${kind}?v=${v}`;
}

function card(item) {
  return {
    id: item.id,
    type: item.type,
    title: item.title,
    year: item.year,
    rating: item.rating,
    certification: item.certification,
    poster: imageUrl(item, 'poster'),
    backdrop: imageUrl(item, 'backdrop'),
    still: imageUrl(item, 'still'),
    matchStatus: item.match_status,
    seasonNumber: item.season_number,
    episodeNumber: item.episode_number,
    airDate: item.air_date,
    runtime: item.runtime,
    addedAt: item.added_at,
    ...(item.episode_count != null ? { episodeCount: item.episode_count } : {}),
    ...(item.series_title ? { seriesTitle: item.series_title, seriesId: item.series_id } : {}),
  };
}

function fileInfo(f) {
  const probe = parseJson(f.probe, {});
  const quality = parseJson(f.quality, {});
  return {
    id: f.id,
    name: path.basename(f.path),
    path: f.path,
    size: f.size,
    part: f.part,
    resolution: resolutionLabel(probe) || quality.resolution || null,
    quality,
    container: probe.container,
    duration: probe.duration,
    bitrate: probe.bitrate,
    video: probe.video,
    audio: probe.audio || [],
    subtitles: probe.subtitles || [],
    probeError: probe.error || null,
  };
}

function libraryOut(lib) {
  const counts = db.prepare(`SELECT
      SUM(type = 'movie') AS movies, SUM(type = 'series') AS series, SUM(type = 'episode') AS episodes,
      SUM(type IN ('movie','series') AND match_status = 'unmatched') AS unmatched
    FROM items WHERE library_id = ?`).get(lib.id);
  return {
    id: lib.id, name: lib.name, type: lib.type, paths: JSON.parse(lib.paths), lastScan: lib.last_scan,
    counts: { movies: counts.movies || 0, series: counts.series || 0, episodes: counts.episodes || 0, unmatched: counts.unmatched || 0 },
  };
}

function getItem(id) {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(id));
  if (!item) throw new HttpError(404, 'Not found');
  return item;
}

function itemDetail(item) {
  const out = {
    ...card(item),
    libraryId: item.library_id,
    originalTitle: item.original_title,
    overview: item.overview,
    tagline: item.tagline,
    genres: parseJson(item.genres, []),
    studios: parseJson(item.studios, []),
    people: parseJson(item.people, []).map((p) => ({ ...p, profile: p.profile ? `/images/tmdb/w185${p.profile}` : null })),
    status: item.status,
    logo: imageUrl(item, 'logo'),
    ids: { tmdb: item.tmdb_id, imdb: item.imdb_id, tvdb: item.tvdb_id },
    parentId: item.parent_id,
    seriesId: item.series_id,
  };
  if (item.type === 'series') {
    out.seasons = db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM items e WHERE e.parent_id = s.id) AS episode_count
                              FROM items s WHERE s.parent_id = ? AND s.type = 'season' ORDER BY s.season_number = 0, s.season_number`).all(item.id).map(card);
    out.episodeCount = db.prepare("SELECT COUNT(*) AS n FROM items WHERE series_id = ? AND type = 'episode'").get(item.id).n;
  }
  if (item.type === 'season') {
    const series = db.prepare('SELECT * FROM items WHERE id = ?').get(item.series_id);
    out.series = card(series);
    out.backdrop = out.backdrop || imageUrl(series, 'backdrop');
    out.poster = out.poster || imageUrl(series, 'poster');
    out.episodes = db.prepare("SELECT * FROM items WHERE parent_id = ? AND type = 'episode' ORDER BY episode_number, air_date").all(item.id)
      .map((e) => ({ ...card(e), overview: e.overview, files: filesFor(e.id) }));
    out.seasons = db.prepare("SELECT * FROM items WHERE parent_id = ? AND type = 'season' ORDER BY season_number = 0, season_number").all(item.series_id).map(card);
  }
  if (item.type === 'episode') {
    const series = db.prepare('SELECT * FROM items WHERE id = ?').get(item.series_id);
    out.series = card(series);
    out.backdrop = imageUrl(series, 'backdrop');
  }
  if (item.type === 'movie' || item.type === 'episode') out.files = filesFor(item.id);
  return out;
}

function filesFor(itemId) {
  return db.prepare('SELECT f.* FROM media_files f JOIN file_items fi ON fi.file_id = f.id WHERE fi.item_id = ? ORDER BY f.part, f.path')
    .all(itemId).map(fileInfo);
}

// ---------- images ----------

const inflight = new Map();
const TMDB_SIZES = { poster: 'w500', backdrop: 'w1280', still: 'w500', logo: 'w500' };
const ALLOWED_SIZES = new Set(['w92', 'w154', 'w185', 'w300', 'w342', 'w500', 'w780', 'w1280', 'original']);

async function cachedTmdbImage(size, file) {
  if (!ALLOWED_SIZES.has(size) || !/^\/[A-Za-z0-9_-]+\.(jpg|png|svg|webp)$/.test(file)) throw new HttpError(400, 'Bad image');
  const dest = path.join(IMAGE_CACHE, size, file.slice(1));
  if (fs.existsSync(dest)) return dest;
  if (!inflight.has(dest)) {
    inflight.set(dest, (async () => {
      const r = await fetch(`${IMAGE_BASE}/${size}${file}`, { signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new HttpError(502, `Image fetch failed (${r.status})`);
      const buf = Buffer.from(await r.arrayBuffer());
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest + '.tmp', buf);
      await fsp.rename(dest + '.tmp', dest);
      return dest;
    })().finally(() => inflight.delete(dest)));
  }
  return inflight.get(dest);
}

function serveFile(req, res, file, cache = 'public, max-age=31536000, immutable') {
  const st = fs.statSync(file);
  res.writeHead(200, {
    'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'content-length': st.size,
    'cache-control': cache,
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

async function handleItemImage(req, res, id, kind) {
  if (!['poster', 'backdrop', 'still', 'logo'].includes(kind)) throw new HttpError(404, 'Not found');
  const item = getItem(id);
  const ref = item[kind];
  if (!ref) throw new HttpError(404, 'No image');
  if (ref.startsWith('local:')) {
    const file = ref.slice(6);
    const lib = db.prepare('SELECT paths FROM libraries WHERE id = ?').get(item.library_id);
    const roots = JSON.parse(lib.paths).map((p) => path.resolve(p) + path.sep);
    if (!roots.some((r) => path.resolve(file).startsWith(r)) || !fs.existsSync(file)) throw new HttpError(404, 'No image');
    return serveFile(req, res, file, 'public, max-age=86400');
  }
  if (ref.startsWith('tmdb:')) {
    const size = new URL(req.url, 'http://x').searchParams.get('w') || TMDB_SIZES[kind];
    return serveFile(req, res, await cachedTmdbImage(size, ref.slice(5)));
  }
  throw new HttpError(404, 'No image');
}

// ---------- routes ----------

const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handler });
};

route('GET', '/api/health', () => ({ ok: true, version: VERSION }));

route('GET', '/api/settings', () => {
  const key = getSetting(db, 'tmdb_api_key', process.env.TMDB_API_KEY || '');
  return {
    tmdbConfigured: !!key,
    tmdbKeyHint: key ? `…${key.slice(-4)}` : null,
    tmdbFromEnv: !getSetting(db, 'tmdb_api_key') && !!process.env.TMDB_API_KEY,
    language: getSetting(db, 'metadata_language', 'en-GB'),
    region: getSetting(db, 'metadata_region', 'GB'),
    scanIntervalHours: getSetting(db, 'scan_interval_hours', 6),
    version: VERSION,
  };
});

route('PUT', '/api/settings', async ({ body }) => {
  if (typeof body.tmdbApiKey === 'string') {
    const key = body.tmdbApiKey.trim();
    if (key) {
      const { Tmdb } = await import('./tmdb.js');
      const t = new Tmdb({ apiKey: key });
      try { await t.get('/configuration', { language: null }); } catch (err) { throw new HttpError(400, err.message); }
    }
    setSetting(db, 'tmdb_api_key', key);
  }
  if (typeof body.language === 'string' && /^[a-z]{2}(-[A-Z]{2})?$/.test(body.language)) setSetting(db, 'metadata_language', body.language);
  if (typeof body.region === 'string' && /^[A-Z]{2}$/.test(body.region)) setSetting(db, 'metadata_region', body.region);
  if (Number.isFinite(body.scanIntervalHours) && body.scanIntervalHours >= 0 && body.scanIntervalHours <= 168) {
    setSetting(db, 'scan_interval_hours', body.scanIntervalHours);
    scheduleScans();
  }
  return { ok: true };
});

route('GET', '/api/browse', ({ query }) => {
  const target = path.resolve(query.get('path') || BROWSE_ROOT);
  const rel = path.relative(BROWSE_ROOT, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new HttpError(403, 'Outside browse root');
  let entries;
  try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch (err) { throw new HttpError(400, `Can't open ${target}: ${err.code}`); }
  const dirs = entries.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.'))
    .filter((e) => { try { return fs.statSync(path.join(target, e.name)).isDirectory(); } catch { return false; } })
    .map((e) => ({ name: e.name, path: path.join(target, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { path: target, parent: target === BROWSE_ROOT ? null : path.dirname(target), dirs };
});

route('GET', '/api/libraries', () => db.prepare('SELECT * FROM libraries ORDER BY id').all().map(libraryOut));

function validateLibrary(body) {
  const name = String(body.name || '').trim();
  const type = body.type;
  const paths = Array.isArray(body.paths) ? [...new Set(body.paths.map((p) => path.resolve(String(p).trim())).filter(Boolean))] : [];
  if (!name) throw new HttpError(400, 'Give the library a name');
  if (!['movies', 'tv'].includes(type)) throw new HttpError(400, 'Type must be movies or tv');
  if (!paths.length) throw new HttpError(400, 'Add at least one folder');
  for (const p of paths) if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) throw new HttpError(400, `Folder not found: ${p}`);
  return { name, type, paths };
}

route('POST', '/api/libraries', ({ body }) => {
  const { name, type, paths } = validateLibrary(body);
  const id = Number(db.prepare('INSERT INTO libraries (name, type, paths) VALUES (?, ?, ?)').run(name, type, JSON.stringify(paths)).lastInsertRowid);
  requestScan(ctx, id);
  return libraryOut(db.prepare('SELECT * FROM libraries WHERE id = ?').get(id));
});

route('PUT', '/api/libraries/:id', ({ params, body }) => {
  const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(Number(params.id));
  if (!lib) throw new HttpError(404, 'Not found');
  const { name, paths } = validateLibrary({ ...body, type: lib.type });
  db.prepare('UPDATE libraries SET name = ?, paths = ? WHERE id = ?').run(name, JSON.stringify(paths), lib.id);
  // Drop files that are no longer under any of the library's folders.
  const roots = paths.map((p) => p + path.sep);
  for (const f of db.prepare('SELECT id, path FROM media_files WHERE library_id = ?').all(lib.id)) {
    if (!roots.some((r) => f.path.startsWith(r))) db.prepare('DELETE FROM media_files WHERE id = ?').run(f.id);
  }
  pruneEmpty(db, lib.id);
  requestScan(ctx, lib.id);
  return libraryOut(db.prepare('SELECT * FROM libraries WHERE id = ?').get(lib.id));
});

route('DELETE', '/api/libraries/:id', ({ params }) => {
  db.prepare('DELETE FROM libraries WHERE id = ?').run(Number(params.id));
  return { ok: true };
});

route('POST', '/api/libraries/:id/scan', ({ params, body }) => {
  const n = requestScan(ctx, Number(params.id), { refreshMetadata: !!body.refreshMetadata });
  if (!n) throw new HttpError(404, 'Not found');
  return { ok: true };
});

route('POST', '/api/scan', ({ body }) => ({ ok: true, queued: requestScan(ctx, null, { refreshMetadata: !!body.refreshMetadata }) }));

route('GET', '/api/scan/status', () => ({ ...scanState, errors: scanState.errors.slice(-50) }));

const SORTS = {
  title: 'sort_title COLLATE NOCASE ASC',
  added: 'added_at DESC, id DESC',
  year: 'year DESC, sort_title ASC',
  rating: 'rating DESC NULLS LAST, sort_title ASC',
};

route('GET', '/api/items', ({ query }) => {
  const where = ["type IN ('movie','series')"];
  const args = [];
  if (query.get('library')) { where.push('library_id = ?'); args.push(Number(query.get('library'))); }
  if (query.get('type')) { where[0] = 'type = ?'; args.unshift(query.get('type')); }
  if (query.get('q')) { where.push('(title LIKE ? OR original_title LIKE ?)'); const q = `%${query.get('q')}%`; args.push(q, q); }
  if (query.get('genre')) { where.push("EXISTS (SELECT 1 FROM json_each(items.genres) WHERE value = ?)"); args.push(query.get('genre')); }
  if (query.get('unmatched') === '1') where.push("match_status = 'unmatched'");
  const sort = SORTS[query.get('sort')] || SORTS.title;
  const limit = Math.min(500, Number(query.get('limit')) || 200);
  const offset = Number(query.get('offset')) || 0;
  const sql = `SELECT *, CASE WHEN type = 'series' THEN (SELECT COUNT(*) FROM items e WHERE e.series_id = items.id AND e.type = 'episode') END AS episode_count
               FROM items WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM items WHERE ${where.join(' AND ')}`).get(...args).n;
  const items = db.prepare(`${sql} ORDER BY ${sort} LIMIT ? OFFSET ?`).all(...args, limit, offset).map(card);
  return { total, items };
});

route('GET', '/api/genres', ({ query }) => {
  const lib = query.get('library');
  return db.prepare(`SELECT value AS genre, COUNT(*) AS count FROM items, json_each(items.genres)
                     WHERE items.type IN ('movie','series') ${lib ? 'AND items.library_id = ?' : ''} GROUP BY value ORDER BY value`)
    .all(...(lib ? [Number(lib)] : []));
});

route('GET', '/api/home', () => {
  const libs = db.prepare('SELECT * FROM libraries ORDER BY id').all();
  const rows = [];
  for (const lib of libs) {
    if (lib.type === 'movies') {
      const items = db.prepare("SELECT * FROM items WHERE library_id = ? AND type = 'movie' ORDER BY added_at DESC, id DESC LIMIT 24").all(lib.id).map(card);
      if (items.length) rows.push({ title: `Recently added in ${lib.name}`, libraryId: lib.id, items });
    } else {
      const eps = db.prepare(`SELECT e.*, s.title AS series_title FROM items e JOIN items s ON s.id = e.series_id
                              WHERE e.library_id = ? AND e.type = 'episode' ORDER BY e.added_at DESC, e.id DESC LIMIT 24`).all(lib.id);
      if (eps.length) rows.push({ title: `Latest episodes in ${lib.name}`, libraryId: lib.id, wide: true, items: eps.map(card) });
      const series = db.prepare(`SELECT s.*, MAX(e.added_at) AS latest FROM items s JOIN items e ON e.series_id = s.id
                                 WHERE s.library_id = ? AND s.type = 'series' GROUP BY s.id ORDER BY latest DESC LIMIT 24`).all(lib.id).map(card);
      if (series.length) rows.push({ title: `Recently updated in ${lib.name}`, libraryId: lib.id, items: series });
    }
  }
  const featured = db.prepare(`SELECT * FROM items WHERE type IN ('movie','series') AND backdrop IS NOT NULL AND overview IS NOT NULL
                               ORDER BY added_at DESC LIMIT 8`).all().map((i) => ({ ...card(i), overview: i.overview, logo: imageUrl(i, 'logo'), genres: parseJson(i.genres, []) }));
  return { featured, rows };
});

route('GET', '/api/items/:id', ({ params }) => itemDetail(getItem(params.id)));

route('GET', '/api/items/:id/identify', async ({ params, query }) => {
  const item = getItem(params.id);
  if (!['movie', 'series'].includes(item.type)) throw new HttpError(400, 'Only movies and series can be identified');
  const parsed = parseJson(item.parsed, {});
  const q = query.get('q') || parsed.title || item.title;
  const y = query.get('year') ? Number(query.get('year')) : (query.get('q') ? null : parsed.year || null);
  try {
    return { query: q, year: y, results: (await searchCandidates(db, item, q, y)).map((r) => ({ ...r, poster: r.poster ? `/images/tmdb/w185${r.poster}` : null })) };
  } catch (err) { throw new HttpError(502, err.message); }
});

route('POST', '/api/items/:id/identify', async ({ params, body }) => {
  const item = getItem(params.id);
  if (!Number.isInteger(body.tmdbId)) throw new HttpError(400, 'tmdbId required');
  try { await identify(db, item, body.tmdbId); } catch (err) { throw new HttpError(502, err.message); }
  return itemDetail(getItem(params.id));
});

route('POST', '/api/items/:id/refresh', async ({ params }) => {
  let item = getItem(params.id);
  if (item.type === 'season' || item.type === 'episode') item = getItem(item.series_id);
  const tmdb = tmdbClient(db);
  try {
    if (item.type === 'movie') await refreshMovie(db, tmdb, item);
    else await refreshSeries(db, tmdb, item);
  } catch (err) { throw new HttpError(502, err.message); }
  return itemDetail(getItem(params.id));
});

// ---------- server ----------

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);

  let m;
  if ((m = pathname.match(/^\/images\/(\d+)\/(\w+)$/))) return handleItemImage(req, res, m[1], m[2]);
  if ((m = pathname.match(/^\/images\/tmdb\/(\w+)(\/[^/]+)$/))) return serveFile(req, res, await cachedTmdbImage(m[1], m[2]));

  if (pathname.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const mm = pathname.match(r.re);
      if (!mm) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, mm[i + 1]]));
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {};
      const out = await r.handler({ req, params, query: url.searchParams, body });
      return send(res, 200, out, { 'cache-control': 'no-store' });
    }
    throw new HttpError(404, 'Unknown endpoint');
  }

  // Static web UI (single-page app)
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
  let file = path.join(WEB_DIR, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(WEB_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(WEB_DIR, 'index.html');
  return serveFile(req, res, file, file.endsWith('index.html') ? 'no-cache' : 'public, max-age=300');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    const status = err.status || 500;
    if (status >= 500) log(`${req.method} ${req.url} → ${err.stack || err}`);
    if (!res.headersSent) send(res, status, { error: err.message || 'Server error' });
    else res.destroy();
  });
});

let scanTimer = null;
function scheduleScans() {
  clearInterval(scanTimer);
  const hours = getSetting(db, 'scan_interval_hours', 6);
  if (hours > 0) scanTimer = setInterval(() => requestScan(ctx), hours * 3600 * 1000);
}

server.listen(PORT, HOST, () => {
  log(`Telly ${VERSION} listening on http://${HOST}:${PORT} (data: ${DATA_DIR})`);
  scheduleScans();
  if (process.env.TELLY_SCAN_ON_START !== '0') requestScan(ctx);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { log('Shutting down'); server.close(); db.close(); process.exit(0); });
}
