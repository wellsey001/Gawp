// Library scanner: walks folders, probes new/changed files, groups them into
// movies or series → seasons → episodes, then hands pending items to the metadata step.
import fs from 'node:fs/promises';
import path from 'node:path';
import { isVideoFile, isExtra, parseMovie, parseEpisode } from './parser.js';
import { probeFile } from './probe.js';
import { tx, sortTitle } from './db.js';
import { refreshPending } from './metadata.js';

const SKIP_DIRS = /^(\.|@eaDir$|#recycle$|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$|\.trash)/i;
const POSTER_NAMES = ['poster', 'folder', 'cover', 'default', 'movie'];
const BACKDROP_NAMES = ['fanart', 'backdrop', 'background', 'art'];
const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp'];

export const scanState = {
  running: false,
  libraryId: null,
  libraryName: null,
  phase: 'idle',      // walking | probing | metadata | idle
  done: 0,
  total: 0,
  started: null,
  finished: null,
  lastResult: null,   // { added, updated, removed, errors }
  errors: [],
};

const queue = [];

/** Queue a library scan (or all libraries when id is omitted). Returns immediately. */
export function requestScan(ctx, libraryId = null, opts = {}) {
  const libs = libraryId
    ? ctx.db.prepare('SELECT * FROM libraries WHERE id = ?').all(libraryId)
    : ctx.db.prepare('SELECT * FROM libraries ORDER BY id').all();
  for (const lib of libs) if (!queue.some((q) => q.id === lib.id)) queue.push({ id: lib.id, opts });
  if (!scanState.running) runQueue(ctx);
  return libs.length;
}

async function runQueue(ctx) {
  scanState.running = true;
  while (queue.length) {
    const { id, opts } = queue.shift();
    const lib = ctx.db.prepare('SELECT * FROM libraries WHERE id = ?').get(id);
    if (!lib) continue;
    try {
      scanState.lastResult = await scanLibrary(ctx, lib, opts);
    } catch (err) {
      ctx.log(`Scan of "${lib.name}" failed: ${err.stack || err}`);
      scanState.errors.push(`${lib.name}: ${err.message}`);
    }
  }
  Object.assign(scanState, { running: false, phase: 'idle', libraryId: null, libraryName: null, finished: new Date().toISOString() });
}

async function walk(root, out, libraryRoot) {
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (err) {
    scanState.errors.push(`Can't read ${root}: ${err.code}`);
    return;
  }
  for (const e of entries) {
    if (SKIP_DIRS.test(e.name)) continue;
    const full = path.join(root, e.name);
    if (e.isDirectory() || (e.isSymbolicLink() && (await fs.stat(full).catch(() => null))?.isDirectory())) {
      await walk(full, out, libraryRoot);
    } else if (isVideoFile(e.name) && !isExtra(full, libraryRoot)) {
      out.push({ path: full, root: libraryRoot });
    }
  }
}

async function findImage(dir, names, baseName = null) {
  let entries;
  try { entries = await fs.readdir(dir); } catch { return null; }
  const lower = new Map(entries.map((e) => [e.toLowerCase(), e]));
  const candidates = [];
  for (const n of names) for (const ext of IMAGE_EXT) {
    candidates.push(n + ext);
    if (baseName) candidates.push(`${baseName}-${n}${ext}`.toLowerCase());
  }
  for (const c of candidates) if (lower.has(c)) return path.join(dir, lower.get(c));
  return null;
}

async function pool(items, size, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) { const idx = i++; await fn(items[idx], idx); }
  });
  await Promise.all(workers);
}

export async function scanLibrary(ctx, lib, { refreshMetadata = false } = {}) {
  const { db, log } = ctx;
  const paths = JSON.parse(lib.paths);
  Object.assign(scanState, {
    libraryId: lib.id, libraryName: lib.name, phase: 'walking', done: 0, total: 0,
    started: new Date().toISOString(), errors: [],
  });
  log(`Scanning "${lib.name}" (${paths.join(', ')})`);

  // 1. Walk. Track which roots were reachable so an unmounted share doesn't wipe the library.
  const found = [];
  const onlineRoots = [];
  for (const root of paths) {
    const st = await fs.stat(root).catch(() => null);
    if (!st?.isDirectory()) { scanState.errors.push(`Folder not found: ${root}`); continue; }
    const before = found.length;
    await walk(root, found, root);
    const hadFiles = db.prepare("SELECT 1 FROM media_files WHERE library_id = ? AND path LIKE ? || '%' LIMIT 1")
      .get(lib.id, root.endsWith(path.sep) ? root : root + path.sep);
    if (found.length === before && hadFiles) {
      scanState.errors.push(`${root} looks empty — skipping removals in case the share isn't mounted`);
      continue;
    }
    onlineRoots.push(root);
  }

  // 2. Work out what's new or changed.
  const existing = new Map(db.prepare('SELECT id, path, size, mtime FROM media_files WHERE library_id = ?').all(lib.id).map((r) => [r.path, r]));
  const seen = new Set();
  const toProcess = [];
  for (const f of found) {
    seen.add(f.path);
    const st = await fs.stat(f.path).catch(() => null);
    if (!st) continue;
    f.size = st.size;
    f.mtime = Math.floor(st.mtimeMs);
    const prev = existing.get(f.path);
    if (!prev || prev.size !== f.size || prev.mtime !== f.mtime) toProcess.push(f);
  }

  // 3. Probe + add.
  scanState.phase = 'probing';
  scanState.total = toProcess.length;
  let added = 0;
  let updated = 0;
  await pool(toProcess, 4, async (f) => {
    const probe = await probeFile(f.path);
    if (probe.error) scanState.errors.push(`ffprobe: ${path.basename(f.path)}: ${probe.error}`);
    try {
      const isNew = !existing.has(f.path);
      if (lib.type === 'movies') await addMovieFile(db, lib, f, probe);
      else await addEpisodeFile(db, lib, f, probe);
      if (isNew) added++; else updated++;
    } catch (err) {
      scanState.errors.push(`${path.basename(f.path)}: ${err.message}`);
      log(err.stack);
    }
    scanState.done++;
  });

  // 4. Remove files that have gone (only under roots we could actually read).
  let removed = 0;
  tx(db, () => {
    for (const [p, row] of existing) {
      if (seen.has(p)) continue;
      if (!onlineRoots.some((r) => p.startsWith(r.endsWith(path.sep) ? r : r + path.sep))) continue;
      db.prepare('DELETE FROM media_files WHERE id = ?').run(row.id);
      removed++;
    }
    pruneEmpty(db, lib.id);
  });

  db.prepare("UPDATE libraries SET last_scan = datetime('now') WHERE id = ?").run(lib.id);
  log(`"${lib.name}": ${added} added, ${updated} updated, ${removed} removed`);

  // 5. Metadata for anything new (or everything if asked).
  scanState.phase = 'metadata';
  if (refreshMetadata) {
    db.prepare("UPDATE items SET match_status = 'pending' WHERE library_id = ? AND match_status = 'matched' AND type IN ('movie','series')").run(lib.id);
  }
  await refreshPending(ctx, lib.id);
  return { library: lib.name, added, updated, removed, errors: scanState.errors.length };
}

/** Delete items that no longer have any files. */
export function pruneEmpty(db, libraryId) {
  db.prepare(`DELETE FROM items WHERE library_id = ? AND type IN ('movie','episode')
              AND NOT EXISTS (SELECT 1 FROM file_items fi WHERE fi.item_id = items.id)`).run(libraryId);
  db.prepare(`DELETE FROM items WHERE library_id = ? AND type = 'season'
              AND NOT EXISTS (SELECT 1 FROM items e WHERE e.parent_id = items.id)`).run(libraryId);
  db.prepare(`DELETE FROM items WHERE library_id = ? AND type = 'series'
              AND NOT EXISTS (SELECT 1 FROM items s WHERE s.parent_id = items.id)`).run(libraryId);
}

function upsertFile(db, lib, f, probe, quality, part) {
  const row = db.prepare('SELECT id FROM media_files WHERE path = ?').get(f.path);
  if (row) {
    db.prepare('UPDATE media_files SET size = ?, mtime = ?, probe = ?, quality = ?, part = ? WHERE id = ?')
      .run(f.size, f.mtime, JSON.stringify(probe), JSON.stringify(quality), part, row.id);
    db.prepare('DELETE FROM file_items WHERE file_id = ?').run(row.id);
    return row.id;
  }
  return Number(db.prepare('INSERT INTO media_files (library_id, path, size, mtime, probe, quality, part) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(lib.id, f.path, f.size, f.mtime, JSON.stringify(probe), JSON.stringify(quality), part).lastInsertRowid);
}

async function addMovieFile(db, lib, f, probe) {
  const parsed = parseMovie(f.path, f.root);
  const dir = path.dirname(f.path);
  const inRoot = path.resolve(dir) === path.resolve(f.root);
  const base = path.basename(f.path, path.extname(f.path)).replace(/[ ._-]+(?:part|pt|cd|disc|disk)[ ._-]?\d{1,2}$/i, '');
  // One folder = one movie (multiple versions/parts share it). Loose files in the root are keyed by name.
  const folderKey = inRoot ? path.relative(f.root, path.join(dir, base)) : path.relative(f.root, dir);
  const poster = await findImage(dir, inRoot ? [] : POSTER_NAMES, base);
  const backdrop = await findImage(dir, inRoot ? [] : BACKDROP_NAMES, base);

  tx(db, () => {
    let item = db.prepare("SELECT id FROM items WHERE library_id = ? AND type = 'movie' AND folder_key = ?").get(lib.id, folderKey);
    if (!item) {
      const id = db.prepare(`INSERT INTO items (library_id, type, folder_key, title, sort_title, year, tmdb_id, imdb_id, parsed, poster, backdrop, runtime)
                             VALUES (?, 'movie', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(lib.id, folderKey, parsed.title, sortTitle(parsed.title), parsed.year, parsed.ids.tmdb ?? null, parsed.ids.imdb ?? null,
          JSON.stringify(parsed), poster ? `local:${poster}` : null, backdrop ? `local:${backdrop}` : null,
          probe.duration ? Math.round(probe.duration / 60) : null).lastInsertRowid;
      item = { id: Number(id) };
    } else {
      if (poster) db.prepare('UPDATE items SET poster = ? WHERE id = ?').run(`local:${poster}`, item.id);
      if (backdrop) db.prepare('UPDATE items SET backdrop = ? WHERE id = ?').run(`local:${backdrop}`, item.id);
    }
    const fileId = upsertFile(db, lib, f, probe, parsed.quality, parsed.part);
    db.prepare('INSERT OR IGNORE INTO file_items (file_id, item_id) VALUES (?, ?)').run(fileId, item.id);
  });
}

async function addEpisodeFile(db, lib, f, probe) {
  const p = parseEpisode(f.path, f.root);
  if (!p.episodes.length && !p.airDate) {
    scanState.errors.push(`Couldn't work out the episode number: ${path.relative(f.root, f.path)}`);
    return;
  }
  const seriesKey = p.seriesFolder || p.seriesTitle.toLowerCase();
  const seriesDir = p.seriesFolder ? path.join(f.root, p.seriesFolder) : null;
  const poster = seriesDir ? await findImage(seriesDir, POSTER_NAMES) : null;
  const backdrop = seriesDir ? await findImage(seriesDir, BACKDROP_NAMES) : null;
  const seasonNumber = p.airDate ? Number(p.airDate.slice(0, 4)) : p.season;

  tx(db, () => {
    let series = db.prepare("SELECT id FROM items WHERE library_id = ? AND type = 'series' AND folder_key = ?").get(lib.id, seriesKey);
    if (!series) {
      const id = db.prepare(`INSERT INTO items (library_id, type, folder_key, title, sort_title, year, tmdb_id, tvdb_id, imdb_id, parsed, poster, backdrop)
                             VALUES (?, 'series', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(lib.id, seriesKey, p.seriesTitle, sortTitle(p.seriesTitle), p.seriesYear, p.ids.tmdb ?? null, p.ids.tvdb ?? null, p.ids.imdb ?? null,
          JSON.stringify({ title: p.seriesTitle, year: p.seriesYear, ids: p.ids }), poster ? `local:${poster}` : null, backdrop ? `local:${backdrop}` : null)
        .lastInsertRowid;
      series = { id: Number(id) };
    }
    let season = db.prepare("SELECT id FROM items WHERE series_id = ? AND type = 'season' AND season_number = ?").get(series.id, seasonNumber);
    if (!season) {
      const title = seasonNumber === 0 ? 'Specials' : `Season ${seasonNumber}`;
      const id = db.prepare(`INSERT INTO items (library_id, type, parent_id, series_id, title, sort_title, season_number)
                             VALUES (?, 'season', ?, ?, ?, ?, ?)`)
        .run(lib.id, series.id, series.id, title, String(seasonNumber).padStart(4, '0'), seasonNumber).lastInsertRowid;
      season = { id: Number(id) };
    }
    const fileId = upsertFile(db, lib, f, probe, p.quality, null);
    const numbers = p.airDate ? [null] : p.episodes;
    for (const num of numbers) {
      let ep = p.airDate
        ? db.prepare("SELECT id FROM items WHERE series_id = ? AND type = 'episode' AND air_date = ?").get(series.id, p.airDate)
        : db.prepare("SELECT id FROM items WHERE series_id = ? AND type = 'episode' AND season_number = ? AND episode_number = ?").get(series.id, seasonNumber, num);
      if (!ep) {
        const title = p.episodeTitle && numbers.length === 1 ? p.episodeTitle : (p.airDate ? p.airDate : `Episode ${num}`);
        const id = db.prepare(`INSERT INTO items (library_id, type, parent_id, series_id, title, sort_title, season_number, episode_number, air_date, runtime, parsed)
                               VALUES (?, 'episode', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(lib.id, season.id, series.id, title, String(num ?? 0).padStart(5, '0'), seasonNumber, num, p.airDate,
            probe.duration ? Math.round(probe.duration / 60 / numbers.length) : null, JSON.stringify(p)).lastInsertRowid;
        ep = { id: Number(id) };
      }
      db.prepare('INSERT OR IGNORE INTO file_items (file_id, item_id) VALUES (?, ?)').run(fileId, ep.id);
    }
  });
}
