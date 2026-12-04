// Gawp server: JSON API + web UI + image cache. No external dependencies.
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
import { directStream, ffmpegStream, findKeyframe, subtitleTracks, subtitleVtt, sessions } from './playback.js';
import { registerDownloadRoutes } from './routes-downloads.js';
import { registerAuthRoutes } from './routes-auth.js';
import { registerWantedRoutes } from './routes-wanted.js';
import { registerNotifyRoutes } from './routes-notify.js';
import { registerListRoutes } from './routes-lists.js';
import { registerImportArrRoutes } from './routes-arr.js';
import { startLists } from './lists.js';
import { startWanted, wantedStatus } from './wanted.js';
import { registerPlaybackRoutes, playbackOptions, reportPlaying } from './routes-playback.js';
import { detect, ACCEL_LABELS } from './hwaccel.js';
import { als, uid, currentUser, userFromRequest } from './auth.js';
import { createJellyfin } from './jellyfin.js';
import { registerHomeRoutes } from './routes-home.js';
import { registerAchievementRoutes, recordFinish, maybeEvaluate, catchUp } from './achievements.js';
import { startMonitor } from './downloads.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(__dirname, '..', 'web');
const VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;

const DATA_DIR = path.resolve(process.env.GAWP_DATA || './data');
const PORT = Number(process.env.GAWP_PORT || 8420);
const HOST = process.env.GAWP_HOST || '0.0.0.0';
const BROWSE_ROOT = path.resolve(process.env.GAWP_BROWSE_ROOT || '/');
const IMAGE_CACHE = path.join(DATA_DIR, 'cache', 'images');

const log = (...a) => console.log(new Date().toISOString(), ...a);
const db = openDatabase(DATA_DIR);
const ctx = { db, log };

// ---------- helpers ----------

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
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

// ---------- watch state ----------

/** Add progress / watched info to a list of cards (movies, episodes, series, seasons). */
function withState(cards) {
  const leaf = cards.filter((c) => c.type === 'movie' || c.type === 'episode').map((c) => c.id);
  if (leaf.length) {
    const rows = db.prepare(`SELECT * FROM playstate WHERE user_id = ? AND item_id IN (${leaf.map(() => '?').join(',')})`).all(uid(), ...leaf);
    const byId = new Map(rows.map((r) => [r.item_id, r]));
    for (const c of cards) {
      const r = byId.get(c.id);
      if (!r) continue;
      c.played = !!r.played;
      if (r.position > 0 && r.duration) { c.position = r.position; c.progress = Math.min(1, r.position / r.duration); }
    }
  }
  for (const c of cards) {
    if (c.type !== 'series' && c.type !== 'season') continue;
    const col = c.type === 'series' ? 'series_id' : 'parent_id';
    const r = db.prepare(`SELECT COUNT(*) AS total, SUM(COALESCE(p.played, 0)) AS played FROM items e LEFT JOIN playstate p ON p.item_id = e.id AND p.user_id = ${uid()}
                          WHERE e.${col} = ? AND e.type = 'episode'`).get(c.id);
    c.unplayed = r.total - (r.played || 0);
    c.played = r.total > 0 && c.unplayed === 0;
  }
  return cards;
}

const getState = (id) => db.prepare('SELECT * FROM playstate WHERE user_id = ? AND item_id = ?').get(uid(), id);

const EP_ORDER = 'ORDER BY (season_number = 0), season_number, episode_number, air_date';

/** The next episode after this one (specials stay among specials). */
function nextEpisode(ep) {
  const eps = db.prepare(`SELECT id, season_number, episode_number, air_date FROM items WHERE series_id = ? AND type = 'episode' ${EP_ORDER}`).all(ep.series_id);
  const i = eps.findIndex((e) => e.id === ep.id);
  const next = i >= 0 ? eps[i + 1] : null;
  if (!next || (ep.season_number !== 0 && next.season_number === 0)) return null;
  return next.id;
}

/** What "Play" on a series should start: an episode in progress, else the one after the last watched, else the first. */
function seriesNextUp(seriesId) {
  const inProgress = db.prepare(`SELECT e.id FROM items e JOIN playstate p ON p.item_id = e.id AND p.user_id = ${uid()}
                                 WHERE e.series_id = ? AND e.type = 'episode' AND p.position > 0 AND p.played = 0 ORDER BY p.last_played DESC LIMIT 1`).get(seriesId);
  if (inProgress) return inProgress.id;
  const eps = db.prepare(`SELECT e.id, e.season_number, COALESCE(p.played, 0) AS played, p.last_played FROM items e LEFT JOIN playstate p ON p.item_id = e.id AND p.user_id = ${uid()}
                          WHERE e.series_id = ? AND e.type = 'episode' ${EP_ORDER.replace(/season_number|episode_number|air_date/g, (m) => 'e.' + m)}`).all(seriesId);
  const regular = eps.filter((e) => e.season_number !== 0);
  const list = regular.length ? regular : eps;
  let lastIdx = -1;
  let lastTime = '';
  list.forEach((e, i) => { if (e.played && (e.last_played || '') >= lastTime) { lastTime = e.last_played || ''; lastIdx = i; } });
  const after = list.slice(lastIdx + 1).find((e) => !e.played);
  return (after || list.find((e) => !e.played) || null)?.id ?? null;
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
    subtitles: subtitleTracks(f, probe),
    ext: path.extname(f.path).slice(1).toLowerCase(),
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
  if (item.type === 'movie' || item.type === 'episode') {
    out.files = filesFor(item.id);
    const st = getState(item.id);
    out.played = !!st?.played;
    out.position = st?.position || 0;
    out.duration = st?.duration || null;
  }
  if (item.type === 'episode') out.nextEpisodeId = nextEpisode(item);
  if (item.type === 'series') {
    withState([out]);
    const up = seriesNextUp(item.id);
    if (up) {
      const e = db.prepare('SELECT * FROM items WHERE id = ?').get(up);
      out.nextUp = withState([card(e)])[0];
    }
  }
  if (out.seasons) withState(out.seasons);
  if (out.episodes) withState(out.episodes);
  out.favourite = !!db.prepare('SELECT 1 FROM favourites WHERE user_id = ? AND item_id = ?').get(uid(), item.id);
  out.household = household(item);
  // Is Gawp getting this (or new episodes of it)? Shows the profile, and on seasons the episodes still to come.
  const tmdb = item.type === 'movie' || item.type === 'series' ? item.tmdb_id : item.type === 'season' ? db.prepare('SELECT tmdb_id FROM items WHERE id = ?').get(item.series_id)?.tmdb_id : null;
  const w = tmdb ? db.prepare('SELECT * FROM wanted WHERE kind = ? AND tmdb_id = ?').get(item.type === 'movie' ? 'movie' : 'series', tmdb) : null;
  if (w) {
    const st = wantedStatus(db, w, { withEpisodes: item.type === 'season' });
    out.wanted = { id: w.id, monitor: w.monitor, status: st.status, profile: st.profile?.name || null, nextAirDate: st.nextAirDate || null, have: st.have || null };
    if (item.type === 'season') {
      const inLibrary = new Set(out.episodes.map((e) => e.episodeNumber));
      out.missing = st.episodes.filter((e) => e.season === item.season_number && !inLibrary.has(e.episode) && e.status !== 'downloaded' && e.status !== 'upgrade')
        .map((e) => ({ episodeNumber: e.episode, title: e.title, airDate: e.air_date, status: e.status }));
    }
  }
  return out;
}

/** Who else in the house has watched this (only shown when there's more than one account). */
function household(item) {
  const users = db.prepare('SELECT id, username FROM users ORDER BY id').all();
  if (users.length < 2) return null;
  return users.map((u) => {
    const name = u.id === uid() ? 'You' : u.username;
    if (item.type === 'movie' || item.type === 'episode') {
      const p = db.prepare('SELECT * FROM playstate WHERE user_id = ? AND item_id = ?').get(u.id, item.id);
      if (p?.played && p.play_count > 1) return { name, state: `Watched ${p.play_count} times` };
      if (p?.played) return { name, state: 'Watched' };
      if (p?.position > 0 && p.duration) return { name, state: `${Math.round((p.position / p.duration) * 100)}% through` };
      return { name, state: 'Not yet' };
    }
    if (item.type === 'series' || item.type === 'season') {
      const col = item.type === 'series' ? 'series_id' : 'parent_id';
      const r = db.prepare(`SELECT COUNT(*) AS total, SUM(COALESCE(p.played, 0)) AS played FROM items e LEFT JOIN playstate p ON p.item_id = e.id AND p.user_id = ?
                            WHERE e.${col} = ? AND e.type = 'episode'`).get(u.id, item.id);
      const played = r.played || 0;
      return { name, state: !played ? 'Not started' : played === r.total ? 'Seen it all' : `${played} of ${r.total} episodes` };
    }
    return { name, state: '' };
  });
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

async function handleItemImage(req, res, id, kind, sizeHint = null) {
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
    const size = sizeHint || new URL(req.url, 'http://x').searchParams.get('w') || TMDB_SIZES[kind];
    return serveFile(req, res, await cachedTmdbImage(size, ref.slice(5)));
  }
  throw new HttpError(404, 'No image');
}

// ---------- routes ----------

const routes = [];
// access: 'public' (no sign-in), 'member' (anyone signed in) or 'admin' (the default, so nothing is left open by accident)
const route = (method, pattern, handler, access = 'admin') => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '/?$');
  routes.push({ method, re, keys, handler, access });
};

route('GET', '/api/health', () => ({ ok: true, version: VERSION }), 'public');

route('GET', '/api/settings', () => {
  const key = getSetting(db, 'tmdb_api_key', process.env.TMDB_API_KEY || '');
  return {
    tmdbConfigured: !!key,
    tmdbKeyHint: key && currentUser()?.role === 'admin' ? `…${key.slice(-4)}` : null,
    tmdbFromEnv: !getSetting(db, 'tmdb_api_key') && !!process.env.TMDB_API_KEY,
    language: getSetting(db, 'metadata_language', 'en-GB'),
    region: getSetting(db, 'metadata_region', 'GB'),
    scanIntervalHours: getSetting(db, 'scan_interval_hours', 6),
    transcodeAccel: playbackOptions(db).accel,
    version: VERSION,
  };
}, 'member');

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

route('GET', '/api/libraries', () => db.prepare('SELECT * FROM libraries ORDER BY id').all().map(libraryOut), 'member');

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

route('GET', '/api/scan/status', () => ({ ...scanState, errors: currentUser()?.role === 'admin' ? scanState.errors.slice(-50) : [] }), 'member');

const SORTS = {
  title: 'sort_title COLLATE NOCASE ASC',
  added: 'added_at DESC, id DESC',
  year: 'year DESC, sort_title ASC',
  rating: 'rating DESC NULLS LAST, sort_title ASC',
  length: 'runtime IS NULL, runtime ASC, sort_title ASC',
};

route('GET', '/api/items', ({ query }) => {
  const where = ["type IN ('movie','series')"];
  const args = [];
  if (query.get('library')) { where.push('library_id = ?'); args.push(Number(query.get('library'))); }
  if (query.get('type')) { where[0] = 'type = ?'; args.unshift(query.get('type')); }
  if (query.get('q')) { where.push('(title LIKE ? OR original_title LIKE ?)'); const q = `%${query.get('q')}%`; args.push(q, q); }
  if (query.get('genre')) { where.push("EXISTS (SELECT 1 FROM json_each(items.genres) WHERE value = ?)"); args.push(query.get('genre')); }
  if (query.get('unmatched') === '1') where.push("match_status = 'unmatched'");
  if (query.get('unplayed') === '1') where.push(`(CASE WHEN type = 'series'
      THEN EXISTS (SELECT 1 FROM items e LEFT JOIN playstate p ON p.item_id = e.id AND p.user_id = ${uid()} WHERE e.series_id = items.id AND e.type = 'episode' AND COALESCE(p.played, 0) = 0)
      ELSE NOT EXISTS (SELECT 1 FROM playstate p WHERE p.user_id = ${uid()} AND p.item_id = items.id AND p.played = 1) END)`);
  if (query.get('inprogress') === '1') where.push(`(CASE WHEN type = 'series'
      THEN EXISTS (SELECT 1 FROM items e JOIN playstate p ON p.item_id = e.id AND p.user_id = ${uid()} WHERE e.series_id = items.id AND (p.played = 1 OR p.position > 0))
        AND EXISTS (SELECT 1 FROM items e LEFT JOIN playstate p ON p.item_id = e.id AND p.user_id = ${uid()} WHERE e.series_id = items.id AND e.type = 'episode' AND COALESCE(p.played, 0) = 0)
      ELSE EXISTS (SELECT 1 FROM playstate p WHERE p.user_id = ${uid()} AND p.item_id = items.id AND p.position > 0 AND p.played = 0) END)`);
  if (query.get('favourites') === '1') where.push(`EXISTS (SELECT 1 FROM favourites f WHERE f.user_id = ${uid()} AND f.item_id = items.id)`);
  const sort = SORTS[query.get('sort')] || SORTS.title;
  const limit = Math.min(500, Number(query.get('limit')) || 200);
  const offset = Number(query.get('offset')) || 0;
  const sql = `SELECT *, CASE WHEN type = 'series' THEN (SELECT COUNT(*) FROM items e WHERE e.series_id = items.id AND e.type = 'episode') END AS episode_count
               FROM items WHERE ${where.join(' AND ')}`;
  const total = db.prepare(`SELECT COUNT(*) AS n FROM items WHERE ${where.join(' AND ')}`).get(...args).n;
  const items = withState(db.prepare(`${sql} ORDER BY ${sort} LIMIT ? OFFSET ?`).all(...args, limit, offset).map(card));
  return { total, items };
}, 'member');

route('GET', '/api/libraries/:id/stats', ({ params }) => {
  const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(Number(params.id));
  if (!lib) throw new HttpError(404, 'Not found');
  const files = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS size FROM media_files WHERE library_id = ?').get(lib.id);
  const uhd = db.prepare(`SELECT COUNT(DISTINCT fi.item_id) AS n FROM media_files f JOIN file_items fi ON fi.file_id = f.id
                          WHERE f.library_id = ? AND (CAST(json_extract(f.probe, '$.video.width') AS INTEGER) >= 3200 OR CAST(json_extract(f.probe, '$.video.height') AS INTEGER) >= 2000)`).get(lib.id).n;
  const top = lib.type === 'movies' ? "type = 'movie'" : "type = 'series'";
  const count = (extra) => db.prepare(`SELECT COUNT(*) AS n FROM items WHERE library_id = ? AND ${top} AND ${extra}`).get(lib.id).n;
  const u = uid();
  return {
    size: files.size, files: files.n, uhd,
    counts: {
      all: count('1'),
      unwatched: lib.type === 'movies'
        ? count(`NOT EXISTS (SELECT 1 FROM playstate p WHERE p.user_id = ${u} AND p.item_id = items.id AND p.played = 1)`)
        : count(`EXISTS (SELECT 1 FROM items e LEFT JOIN playstate p ON p.item_id = e.id AND p.user_id = ${u} WHERE e.series_id = items.id AND e.type = 'episode' AND COALESCE(p.played, 0) = 0)`),
      inprogress: lib.type === 'movies'
        ? count(`EXISTS (SELECT 1 FROM playstate p WHERE p.user_id = ${u} AND p.item_id = items.id AND p.position > 0 AND p.played = 0)`)
        : count(`EXISTS (SELECT 1 FROM items e JOIN playstate p ON p.item_id = e.id AND p.user_id = ${u} WHERE e.series_id = items.id AND (p.played = 1 OR p.position > 0))
                 AND EXISTS (SELECT 1 FROM items e LEFT JOIN playstate p ON p.item_id = e.id AND p.user_id = ${u} WHERE e.series_id = items.id AND e.type = 'episode' AND COALESCE(p.played, 0) = 0)`),
      favourites: count(`EXISTS (SELECT 1 FROM favourites f WHERE f.user_id = ${u} AND f.item_id = items.id)`),
    },
  };
}, 'member');

route('POST', '/api/items/:id/favourite', ({ params, body }) => {
  const item = getItem(params.id);
  if (body.favourite === false) db.prepare('DELETE FROM favourites WHERE user_id = ? AND item_id = ?').run(uid(), item.id);
  else db.prepare('INSERT OR IGNORE INTO favourites (user_id, item_id) VALUES (?, ?)').run(uid(), item.id);
  return { favourite: body.favourite !== false };
}, 'member');

route('GET', '/api/genres', ({ query }) => {
  const lib = query.get('library');
  return db.prepare(`SELECT value AS genre, COUNT(*) AS count FROM items, json_each(items.genres)
                     WHERE items.type IN ('movie','series') ${lib ? 'AND items.library_id = ?' : ''} GROUP BY value ORDER BY value`)
    .all(...(lib ? [Number(lib)] : []));
}, 'member');

registerAchievementRoutes({ route, db, HttpError, uid, currentUser, imageUrl });

const home = registerHomeRoutes({ route, db, HttpError, card, withState, imageUrl, seriesNextUp, uid, currentUser });

route('GET', '/api/home', () => {
  const libs = db.prepare('SELECT * FROM libraries ORDER BY id').all();
  const rows = [];
  const withSeries = (i) => {
    const c = card(i);
    if (i.type === 'episode') { const s = db.prepare('SELECT title FROM items WHERE id = ?').get(i.series_id); c.seriesTitle = s?.title; c.seriesId = i.series_id; }
    if (!c.still && !c.backdrop && i.type === 'episode') {
      const s = db.prepare('SELECT * FROM items WHERE id = ?').get(i.series_id);
      c.backdrop = imageUrl(s, 'backdrop');
    }
    return c;
  };
  const resume = db.prepare(`SELECT i.* FROM playstate p JOIN items i ON i.id = p.item_id
                             WHERE p.user_id = ${uid()} AND p.position > 0 AND p.played = 0 ORDER BY p.last_played DESC LIMIT 20`).all();
  if (resume.length) rows.push({ title: 'Carry on watching', wide: true, play: true, items: withState(resume.map(withSeries)) });
  const recentSeries = db.prepare(`SELECT e.series_id, MAX(p.last_played) AS t FROM playstate p JOIN items e ON e.id = p.item_id
                                   WHERE p.user_id = ${uid()} AND e.type = 'episode' GROUP BY e.series_id ORDER BY t DESC LIMIT 20`).all();
  const resumeIds = new Set(resume.map((r) => r.id));
  const nextUp = [];
  for (const r of recentSeries) {
    const id = seriesNextUp(r.series_id);
    if (!id || resumeIds.has(id)) continue;
    nextUp.push(withSeries(db.prepare('SELECT * FROM items WHERE id = ?').get(id)));
  }
  if (nextUp.length) rows.push({ title: 'Next up', wide: true, play: true, items: withState(nextUp) });
  for (const lib of libs) {
    if (lib.type === 'movies') {
      const items = withState(db.prepare("SELECT * FROM items WHERE library_id = ? AND type = 'movie' ORDER BY added_at DESC, id DESC LIMIT 24").all(lib.id).map(card));
      if (items.length) rows.push({ title: `Recently added in ${lib.name}`, libraryId: lib.id, items });
    } else {
      const eps = db.prepare(`SELECT e.*, s.title AS series_title FROM items e JOIN items s ON s.id = e.series_id
                              WHERE e.library_id = ? AND e.type = 'episode' ORDER BY e.added_at DESC, e.id DESC LIMIT 24`).all(lib.id);
      if (eps.length) rows.push({ title: `Latest episodes in ${lib.name}`, libraryId: lib.id, wide: true, items: withState(eps.map(card)) });
      const series = db.prepare(`SELECT s.*, MAX(e.added_at) AS latest FROM items s JOIN items e ON e.series_id = s.id
                                 WHERE s.library_id = ? AND s.type = 'series' GROUP BY s.id ORDER BY latest DESC LIMIT 24`).all(lib.id).map(card);
      withState(series);
      if (series.length) rows.push({ title: `Recently updated in ${lib.name}`, libraryId: lib.id, items: series });
    }
  }
  const featured = db.prepare(`SELECT * FROM items WHERE type IN ('movie','series') AND backdrop IS NOT NULL AND overview IS NOT NULL
                               ORDER BY added_at DESC LIMIT 8`).all().map((i) => ({ ...card(i), overview: i.overview, logo: imageUrl(i, 'logo'), genres: parseJson(i.genres, []) }));
  return { featured, rows, widgets: home.widgets() };
}, 'member');

route('GET', '/api/items/:id', ({ params }) => itemDetail(getItem(params.id)), 'member');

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

// ---------- playback ----------

function getFile(id) {
  const f = db.prepare('SELECT * FROM media_files WHERE id = ?').get(Number(id));
  if (!f) throw new HttpError(404, 'File not found');
  return f;
}

route('GET', '/api/files/:id/seek', async ({ params, query }) => {
  const f = getFile(params.id);
  const t = Math.max(0, Number(query.get('t')) || 0);
  return { start: await findKeyframe(f.path, t) };
}, 'member');

route('GET', '/api/files/:id/subtitles', ({ params }) => {
  const f = getFile(params.id);
  return subtitleTracks(f, parseJson(f.probe, {}));
}, 'member');

route('GET', '/api/sessions', () => [...sessions.values()].map(({ proc, ...s }) => s));

function progressItem(id) {
  const item = getItem(id);
  if (item.type !== 'movie' && item.type !== 'episode') throw new HttpError(400, 'Only films and episodes have progress');
  return item;
}

/** Save where someone is in a film or episode. Shared with the Jellyfin API. */
const lastReport = new Map(); // "user:item" → { pos, at }, to count real watching time

/** Add the time between two progress reports to today's total (ignores jumps from seeking). */
function logWatchTime(item, position) {
  const key = `${uid()}:${item.id}`;
  const prev = lastReport.get(key);
  const now = Date.now();
  lastReport.set(key, { pos: position, at: now });
  if (lastReport.size > 2000) lastReport.delete(lastReport.keys().next().value);
  if (!prev) return;
  const delta = position - prev.pos;
  const wall = (now - prev.at) / 1000;
  if (delta <= 0 || delta > wall * 2.5 + 5 || delta > 600) return;
  const day = new Date().toLocaleDateString('en-CA'); // the server's own time zone (TZ)
  db.prepare(`INSERT INTO watch_days (user_id, day, seconds) VALUES (?, ?, ?)
              ON CONFLICT(user_id, day) DO UPDATE SET seconds = seconds + excluded.seconds`).run(uid(), day, Math.round(delta));
  maybeEvaluate(db, uid());
}

function saveProgress(item, positionSecs, durationSecs) {
  const position = Math.max(0, Number(positionSecs) || 0);
  const duration = Number(durationSecs) || null;
  logWatchTime(item, position);
  const prev = getState(item.id);
  let played = prev?.played || 0;
  let playCount = prev?.play_count || 0;
  let pos = position;
  const finished = duration && position / duration >= 0.9; // credits usually start around here
  if (finished) {
    const alreadyCounted = prev?.played && !(prev.position > 0);
    if (!alreadyCounted) {
      playCount += 1;
      recordFinish(db, uid(), item); // counts towards achievements and shows in the feed
    }
    played = 1;
    pos = 0;
  } else if (position < 20) {
    pos = 0; // not worth resuming
  }
  db.prepare(`INSERT INTO playstate (user_id, item_id, position, duration, played, play_count, last_played) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
              ON CONFLICT(user_id, item_id) DO UPDATE SET position = excluded.position, duration = COALESCE(excluded.duration, duration),
              played = excluded.played, play_count = excluded.play_count, last_played = excluded.last_played`)
    .run(uid(), item.id, pos, duration, played, playCount);
  return { position: pos, played: !!played };
}

/** Mark a film/episode (or a whole season/series) watched or not. Shared with the Jellyfin API. */
function setPlayed(item, played) {
  let ids = [item.id];
  if (item.type === 'series') ids = db.prepare("SELECT id FROM items WHERE series_id = ? AND type = 'episode'").all(item.id).map((r) => r.id);
  if (item.type === 'season') ids = db.prepare("SELECT id FROM items WHERE parent_id = ? AND type = 'episode'").all(item.id).map((r) => r.id);
  const stmt = played
    ? db.prepare(`INSERT INTO playstate (user_id, item_id, position, played, play_count, last_played) VALUES (${uid()}, ?, 0, 1, 1, datetime('now'))
                  ON CONFLICT(user_id, item_id) DO UPDATE SET position = 0, played = 1, play_count = MAX(play_count, 1), last_played = datetime('now')`)
    : db.prepare(`UPDATE playstate SET played = 0, position = 0 WHERE user_id = ${uid()} AND item_id = ?`);
  db.exec('BEGIN');
  try { for (const id of ids) stmt.run(id); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
}

route('POST', '/api/items/:id/progress', ({ params, body }) => {
  const item = progressItem(params.id);
  reportPlaying(db, item, body);
  return saveProgress(item, body.position, body.duration);
}, 'member');

route('POST', '/api/items/:id/played', ({ params, body }) => {
  setPlayed(getItem(params.id), body.played !== false);
  return itemDetail(getItem(params.id));
}, 'member');

async function handleStream(req, res, fileId, kind, query) {
  const f = getFile(fileId);
  if (!fs.existsSync(f.path)) throw new HttpError(404, 'The file has gone missing. Try scanning the library again.');
  if (kind === 'direct') return directStream(req, res, f.path);
  if (kind === 'stream') {
    const probe = parseJson(f.probe, {});
    const mode = query.get('mode') === 'transcode' ? 'transcode' : 'remux';
    const num = (k) => (query.get(k) !== null && query.get(k) !== '' ? Number(query.get(k)) : null);
    const audioIndex = num('audio');
    const burnIndex = num('burn');
    if (audioIndex !== null && !probe.audio?.some((a) => a.index === audioIndex)) throw new HttpError(400, 'Unknown audio track');
    if (burnIndex !== null && !probe.subtitles?.some((s) => s.index === burnIndex)) throw new HttpError(400, 'Unknown subtitle track');
    return ffmpegStream(req, res, {
      ...playbackOptions(db),
      filePath: f.path, probe, mode,
      start: Math.max(0, num('start') || 0),
      audioIndex, audioCopy: query.get('acopy') === '1',
      burnIndex: mode === 'transcode' ? burnIndex : null,
      maxHeight: Math.min(2160, Math.max(240, num('height') || 1080)),
      bitrate: num('bitrate'),
      playId: query.get('play') || null,
      userId: uid(),
      log,
    });
  }
  if (kind.startsWith('subs/')) {
    const key = kind.slice(5).replace(/\.vtt$/, '');
    if (!/^[ix]\d+$/.test(key)) throw new HttpError(400, 'Bad subtitle');
    const file = await subtitleVtt(f, key, path.join(DATA_DIR, 'cache')).catch((err) => { throw new HttpError(err.status || 500, err.message); });
    return serveFile(req, res, file, 'private, max-age=86400');
  }
  throw new HttpError(404, 'Not found');
}

registerDownloadRoutes({ route, db, ctx, HttpError });
registerAuthRoutes({ route, db, HttpError });
registerWantedRoutes({ route, db, ctx, HttpError });
registerNotifyRoutes({ route, db, HttpError });
registerListRoutes({ route, db, ctx, HttpError });
registerImportArrRoutes({ route, db, ctx, HttpError });
registerPlaybackRoutes({ route, db, ctx, HttpError });

// Jellyfin-compatible API for Findroid, Swiftfin, Infuse and the Jellyfin TV apps
const jellyfin = createJellyfin({
  db, log, HttpError, send, readJson, getItem, saveProgress, setPlayed, handleItemImage, serveFile, nextEpisode, seriesNextUp, DATA_DIR, PORT,
  tmdbImage: async (req, res, size, file) => serveFile(req, res, await cachedTmdbImage(size, file)),
});
route('GET', '/api/apps', ({ req }) => {
  const host = req.headers['x-forwarded-host'] || req.headers.host || '';
  return {
    enabled: jellyfin.enabled(), serverName: jellyfin.serverName(), address: getSetting(db, 'jf_address', null),
    suggestedAddress: host ? `${req.headers['x-forwarded-proto'] || 'http'}://${host}` : null,
    devices: jellyfin.devices(currentUser()), unhandled: currentUser().role === 'admin' ? jellyfin.unhandled.slice(0, 15) : [],
  };
}, 'member');
route('PUT', '/api/apps', ({ body }) => {
  if (typeof body.enabled === 'boolean') setSetting(db, 'jellyfin_api', body.enabled);
  if (typeof body.serverName === 'string') setSetting(db, 'server_name', body.serverName.trim().slice(0, 60) || null);
  if (typeof body.address === 'string') {
    const a = body.address.trim().replace(/\/+$/, '');
    if (a && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/i.test(a)) throw new HttpError(400, 'Type the address like http://192.168.1.20:8420');
    setSetting(db, 'jf_address', a || null);
  }
  return { ok: true };
});
route('DELETE', '/api/apps/devices/:id', ({ params }) => {
  const u = currentUser();
  const row = db.prepare('SELECT user_id FROM app_tokens WHERE id = ?').get(Number(params.id));
  if (!row) throw new HttpError(404, 'Not found');
  if (row.user_id !== u.id && u.role !== 'admin') throw new HttpError(403, 'That’s someone else’s device');
  db.prepare('DELETE FROM app_tokens WHERE id = ?').run(Number(params.id));
  return { ok: true };
}, 'member');

// ---------- server ----------

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = decodeURIComponent(url.pathname);
  const user = currentUser();
  const needUser = () => { if (!user) throw new HttpError(401, 'Sign in first'); };

  if (jellyfin.matches(pathname)) return jellyfin.handle(req, res, url);

  let m;
  // Pictures and video need a signed-in user too (the browser sends the session cookie with them).
  if (/^\/(images|media)\//.test(pathname)) needUser();
  if ((m = pathname.match(/^\/images\/(\d+)\/(\w+)$/))) return handleItemImage(req, res, m[1], m[2]);
  if ((m = pathname.match(/^\/images\/tmdb\/(\w+)(\/[^/]+)$/))) return serveFile(req, res, await cachedTmdbImage(m[1], m[2]));
  if ((m = pathname.match(/^\/media\/(\d+)\/(direct|stream|subs\/[ix]\d+\.vtt)$/))) return handleStream(req, res, m[1], m[2], url.searchParams);

  if (pathname.startsWith('/api/')) {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const mm = pathname.match(r.re);
      if (!mm) continue;
      if (r.access !== 'public') {
        needUser();
        if (r.access === 'admin' && user.role !== 'admin') throw new HttpError(403, 'Only an admin can do that');
      }
      // Changes must come from Gawp's own pages: other sites can't add this header without permission.
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-gawp'] !== '1') throw new HttpError(403, 'Missing x-gawp header');
      const params = Object.fromEntries(r.keys.map((k, i) => [k, mm[i + 1]]));
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readJson(req) : {};
      const out = await r.handler({ req, res, params, query: url.searchParams, body });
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
  let user = null;
  try { user = userFromRequest(db, req); } catch (err) { log(`Session lookup failed: ${err.message}`); }
  als.run({ user }, () => handle(req, res)).catch((err) => {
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
  log(`Gawp ${VERSION} listening on http://${HOST}:${PORT} (data: ${DATA_DIR})`);
  scheduleScans();
  startMonitor(ctx);
  startWanted(ctx);
  startLists(ctx);
  jellyfin.startDiscovery();
  setTimeout(() => catchUp(db), 3000);
  detect({ vaapiDevice: getSetting(db, 'vaapi_device', null) }).then((d) => {
    log(`Conversion: ${ACCEL_LABELS[d.best]} (${d.version}). NVIDIA: ${d.nvenc.ok ? 'working' : d.nvenc.error}. VA-API: ${d.vaapi.ok ? `working${d.vaapi.lowPower ? ', low-power' : ''}` : d.vaapi.error}`);
  }).catch((e) => log(`Hardware detection failed: ${e.message}`));
  if (process.env.GAWP_SCAN_ON_START !== '0') requestScan(ctx);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    log('Shutting down');
    for (const s of sessions.values()) s.proc.kill('SIGKILL');
    server.close(); db.close(); process.exit(0);
  });
}
