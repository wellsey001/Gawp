// Importer: works out what a downloaded file is, names it properly and puts it in a library.
//
// Two steps so the UI can review before anything moves:
//   planImport(source)      → candidates (what each file is, where it would go, whether it's an upgrade)
//   runImport(candidates)   → hardlink / copy / move, subtitles alongside, old versions to the recycle bin
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isVideoFile, isExtra, parseMovie, parseEpisode, parseQuality, splitTitleYear, extractIds, cleanTitle } from './parser.js';
import { episodeList, byAbsolute, byDate } from './numbering.js';
import { pickBest, TmdbError } from './tmdb.js';
import { tmdbClient } from './metadata.js';
import { getSetting } from './db.js';
import { DEFAULT_NAMING, render, sanitize, episodeValues, qualityValues, qualityScore } from './naming.js';
import { LANG_WORDS } from './playback.js';
import { probeFile } from './probe.js';

const SUB_EXT = new Set(['.srt', '.ass', '.ssa', '.vtt', '.sub', '.idx', '.sup']);
const RECYCLE_DIR = '.gawp-recycle';

export function namingSettings(db) {
  return { ...DEFAULT_NAMING, ...getSetting(db, 'naming', {}) };
}

// ---------- finding files ----------

async function walkFiles(dir, out = [], depth = 0) {
  if (depth > 6) return out;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === '@eaDir') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walkFiles(full, out, depth + 1);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

/** Video files in a download, skipping samples and extras. Also reports RAR-only downloads. */
export async function findVideos(source) {
  const st = await fsp.stat(source).catch(() => null);
  if (!st) return { videos: [], all: [], missing: true };
  const all = st.isDirectory() ? await walkFiles(source) : [source];
  const root = st.isDirectory() ? source : path.dirname(source);
  const videos = all.filter((f) => isVideoFile(f) && !isExtra(f, root) && !/\.gawp-partial$/.test(f));
  // Tiny files that slipped past the sample check
  const sized = await Promise.all(videos.map(async (f) => ({ f, size: (await fsp.stat(f)).size })));
  const big = sized.filter((x) => x.size > 30 * 1024 * 1024 || sized.length === 1);
  return { videos: (big.length ? big : sized).map((x) => x.f), all, root, isDir: st.isDirectory() };
}

/** Subtitle files belonging to a video: same-name files next to it, or a Subs/ folder in the download. */
function findSubtitles(video, allFiles, videoCount) {
  const dir = path.dirname(video);
  const base = path.basename(video, path.extname(video)).toLowerCase();
  return allFiles.filter((f) => {
    if (!SUB_EXT.has(path.extname(f).toLowerCase())) return false;
    const name = path.basename(f).toLowerCase();
    if (path.dirname(f) === dir && name.startsWith(base)) return true;
    const rel = path.relative(dir, f).split(path.sep);
    if (rel[0]?.toLowerCase() !== 'subs') return false;
    // Subs/<episode name>/2_English.srt for packs; Subs/*.srt for a single film
    return rel.length === 2 ? videoCount === 1 : rel[1].toLowerCase() === base;
  });
}

function subtitleSuffix(file) {
  const tokens = path.basename(file, path.extname(file)).toLowerCase().split(/[._\s\-\]\[()]+/).filter(Boolean);
  const lang = tokens.map((t) => LANG_WORDS[t.replace(/^\d+_?/, '')] || null).find(Boolean)
    || tokens.reverse().find((t) => /^[a-z]{2}$/.test(t) && t !== 'hi') || null;
  const tags = [];
  if (tokens.includes('forced')) tags.push('forced');
  if (tokens.includes('sdh') || tokens.includes('hi') || tokens.includes('cc')) tags.push('sdh');
  return [lang, ...tags].filter(Boolean).join('.');
}

// ---------- identifying ----------

const tvCache = new Map();

async function lookupMovie(tmdb, title, year, ids) {
  if (!tmdb.configured) return null;
  if (ids?.tmdb) return tmdb.movie(ids.tmdb);
  if (ids?.imdb) {
    const r = await tmdb.findByExternal(ids.imdb, 'imdb_id');
    if (r?.movie_results?.[0]) return tmdb.movie(r.movie_results[0].id);
  }
  let res = await tmdb.searchMovie(title, year);
  let best = pickBest(res?.results, title, year, 'movie');
  if (!best && year) { res = await tmdb.searchMovie(title); best = pickBest(res?.results, title, year, 'movie'); }
  return best ? tmdb.movie(best.id) : null;
}

async function lookupSeries(tmdb, title, year, ids) {
  if (!tmdb.configured) return null;
  const key = ids?.tmdb ? `id:${ids.tmdb}` : `${title.toLowerCase()}|${year || ''}`;
  if (tvCache.has(key)) return tvCache.get(key);
  let id = ids?.tmdb || null;
  if (!id && ids?.tvdb) id = (await tmdb.findByExternal(ids.tvdb, 'tvdb_id'))?.tv_results?.[0]?.id || null;
  if (!id) {
    let res = await tmdb.searchTv(title, year);
    let best = pickBest(res?.results, title, year, 'tv');
    if (!best && year) { res = await tmdb.searchTv(title); best = pickBest(res?.results, title, year, 'tv'); }
    if (!best && /\(.*\)$/.test(title)) {
      const short = title.replace(/\s*\(.*\)$/, '');
      res = await tmdb.searchTv(short, year);
      best = pickBest(res?.results, short, year, 'tv');
    }
    id = best?.id || null;
  }
  const show = id ? { ...(await tmdb.tv(id)), seasonCache: new Map() } : null;
  tvCache.set(key, show);
  setTimeout(() => tvCache.delete(key), 10 * 60_000);
  return show;
}

async function episodeTitles(tmdb, show, season, numbers) {
  if (!show) return [];
  if (!show.seasonCache.has(season)) show.seasonCache.set(season, await tmdb.season(show.id, season).catch(() => null));
  const s = show.seasonCache.get(season);
  return numbers.map((n) => s?.episodes?.find((e) => e.episode_number === n)?.name || null);
}

/** Season from a pack name like "Show.S02.1080p" or "Show Season 2". */
function seasonFromName(name) {
  const m = name.match(/\bS(\d{1,2})(?!\d|E\d)/i) || name.match(/\bseason[ ._-]?(\d{1,2})\b/i) || name.match(/\bseries[ ._-]?(\d{1,2})\b/i);
  return m ? Number(m[1]) : null;
}

// ---------- where things already live ----------

function libraryRoots(lib) { return JSON.parse(lib.paths); }

function rootFor(lib, file) {
  return libraryRoots(lib).find((r) => file.startsWith(r.endsWith(path.sep) ? r : r + path.sep)) || null;
}

/** Existing files for a film (by TMDB id) in a library. */
function existingMovie(db, lib, tmdbId) {
  if (!tmdbId) return null;
  const item = db.prepare("SELECT id FROM items WHERE library_id = ? AND type = 'movie' AND tmdb_id = ?").get(lib.id, tmdbId);
  if (!item) return null;
  const files = db.prepare('SELECT f.* FROM media_files f JOIN file_items fi ON fi.file_id = f.id WHERE fi.item_id = ?').all(item.id);
  return { itemId: item.id, files };
}

function existingSeries(db, lib, tmdbId, title) {
  let s = tmdbId ? db.prepare("SELECT * FROM items WHERE library_id = ? AND type = 'series' AND tmdb_id = ?").get(lib.id, tmdbId) : null;
  if (!s && title) s = db.prepare("SELECT * FROM items WHERE library_id = ? AND type = 'series' AND lower(title) = lower(?)").get(lib.id, title);
  if (!s) return null;
  const anyFile = db.prepare(`SELECT f.path FROM media_files f JOIN file_items fi ON fi.file_id = f.id JOIN items e ON e.id = fi.item_id
                              WHERE e.series_id = ? LIMIT 1`).get(s.id);
  let folder = null;
  if (anyFile) {
    const root = rootFor(lib, anyFile.path);
    if (root) {
      const first = path.relative(root, anyFile.path).split(path.sep)[0];
      if (first && first !== path.basename(anyFile.path)) folder = path.join(root, first);
    }
  }
  return { id: s.id, folder };
}

function existingEpisodeFiles(db, seriesId, season, episodes) {
  if (!seriesId) return { files: [], seasonDir: null };
  const files = db.prepare(`SELECT DISTINCT f.* FROM media_files f JOIN file_items fi ON fi.file_id = f.id JOIN items e ON e.id = fi.item_id
                            WHERE e.series_id = ? AND e.season_number = ? AND e.episode_number IN (${episodes.map(() => '?').join(',')})`).all(seriesId, season, ...episodes);
  const sib = db.prepare(`SELECT f.path FROM media_files f JOIN file_items fi ON fi.file_id = f.id JOIN items e ON e.id = fi.item_id
                          WHERE e.series_id = ? AND e.season_number = ? LIMIT 1`).get(seriesId, season);
  return { files, seasonDir: sib ? path.dirname(sib.path) : null };
}

// ---------- planning ----------

/**
 * Work out what's in `source` and where each video should go.
 * opts: { libraryId, hintName (release name), kind: 'movie'|'episode'|null }
 */
export async function planImport(ctx, source, opts = {}) {
  const { db } = ctx;
  const lib = opts.libraryId ? db.prepare('SELECT * FROM libraries WHERE id = ?').get(opts.libraryId) : null;
  const found = await findVideos(source);
  if (found.missing) return { error: `Gawp can't see ${source}. Check the folder is mapped into the container (and the path mapping for the download client).`, candidates: [] };
  if (!found.videos.length) {
    const rar = found.all.some((f) => /\.(rar|r\d\d|7z|zip)$/i.test(f));
    return { error: rar ? 'Only compressed files (RAR/ZIP) here. Unpack them first, or turn on unpacking in your download client.' : 'No video files found here.', candidates: [] };
  }
  const tmdb = tmdbClient(db);
  const naming = namingSettings(db);
  // A download's name describes what's in it. A folder of loose files ("films to sort") doesn't,
  // unless it only holds one video.
  const hint = opts.hintName || (found.isDir && found.videos.length === 1 ? path.basename(source) : null);
  const kind = opts.kind || (lib ? (lib.type === 'tv' ? 'episode' : 'movie') : guessKind(found.videos, hint));
  const libs = db.prepare('SELECT * FROM libraries WHERE type = ? ORDER BY id').all(kind === 'episode' ? 'tv' : 'movies');
  const target = lib && lib.type === (kind === 'episode' ? 'tv' : 'movies') ? lib : libs[0] || null;

  const candidates = [];
  let tmdbError = null;
  for (const [i, video] of found.videos.entries()) {
    const size = (await fsp.stat(video)).size;
    const cand = { id: i, hint, tmdbId: opts.tmdbId || undefined, source: video, name: path.relative(found.root || path.dirname(video), video) || path.basename(video), size, kind, libraryId: target?.id || null };
    try {
      if (kind === 'movie') await planMovie(ctx, tmdb, naming, cand, { hint, target, multi: found.videos.length });
      else await planEpisode(ctx, tmdb, naming, cand, { hint, target });
    } catch (err) {
      if (err instanceof TmdbError) { tmdbError = err.message; cand.reason = `Couldn't look it up: ${err.message}`; }
      else { cand.reason = err.message; }
      cand.decision = 'skip';
    }
    cand.subtitles = findSubtitles(video, found.all, found.videos.length).map((s) => ({ source: s, suffix: subtitleSuffix(s) }));
    candidates.push(cand);
  }
  if (!target) for (const c of candidates) { c.decision = 'skip'; c.reason = `Add a ${kind === 'episode' ? 'TV' : 'films'} library first.`; }
  return { kind, libraryId: target?.id || null, candidates, tmdbError };
}

function guessKind(videos, hint) {
  const names = [hint, ...videos.map((v) => path.basename(v))].filter(Boolean).join(' ');
  return /\bS\d{1,2}[ ._-]?E\d{1,3}\b|\b\d{1,2}x\d{2}\b|\bS\d{2}\b(?!\d)|\bseason[ ._-]?\d/i.test(names) ? 'episode' : 'movie';
}

async function planMovie(ctx, tmdb, naming, cand, { hint, target, multi }) {
  const { db } = ctx;
  const fileParsed = parseMovie(cand.source, path.dirname(cand.source));
  const hintParsed = hint ? splitTitleYear(hint) : null;
  // Release names are usually better than file names inside them ("grp-tm-1080p.mkv")
  const title = (hintParsed?.year && hintParsed.title) || fileParsed.title || hintParsed?.title;
  const year = hintParsed?.year || fileParsed.year;
  const ids = { ...extractIds(hint || ''), ...fileParsed.ids };
  const quality = cand.quality || { ...parseQuality(hint || ''), ...stripEmpty(parseQuality(path.basename(cand.source))) };
  const probe = await probeFile(cand.source, 30_000);
  cand.quality = quality;
  cand.score = qualityScore(quality, probe.error ? null : probe);
  cand.part = fileParsed.part;

  const d = cand.tmdbId ? await tmdb.movie(cand.tmdbId) : await lookupMovie(tmdb, title, year, ids);
  cand.title = d?.title || title;
  cand.year = d?.release_date ? Number(d.release_date.slice(0, 4)) : year;
  cand.tmdbId = d?.id || null;
  cand.poster = d?.poster_path || null;
  cand.matched = !!d;
  if (!target) return;

  const values = { Title: cand.title, Year: cand.year, TmdbId: cand.tmdbId, ImdbId: d?.imdb_id, ...qualityValues(quality) };
  const existing = existingMovie(db, target, cand.tmdbId);
  // Reuse the folder the film already lives in, so upgrades replace rather than duplicate.
  let folder = null;
  if (existing?.files.length) {
    const p = existing.files[0].path;
    const root = rootFor(target, p);
    if (root && path.dirname(p) !== root) folder = path.dirname(p);
  }
  folder = folder || path.join(libraryRoots(target)[0], sanitize(render(naming.movieFolder, values)));
  let base = sanitize(render(naming.movieFile, values));
  if (multi > 1 && cand.part) base += ` - part${cand.part}`;
  cand.dest = path.join(folder, base + path.extname(cand.source).toLowerCase());
  decide(cand, existing?.files || []);
  if (!cand.matched && cand.decision !== 'skip') cand.warning = 'No TMDB match, so it’ll be named from the file name.';
}

async function planEpisode(ctx, tmdb, naming, cand, { hint, target }) {
  const { db } = ctx;
  const base = path.basename(cand.source);
  const pFile = parseEpisode(cand.source, path.dirname(cand.source)); // file name only
  const pDir = parseEpisode(cand.source, path.dirname(path.dirname(cand.source))); // allows "05 - Title.mkv" inside a pack folder
  const hp = hint ? parseEpisode(`/x/${hint}.mkv`, '/x') : null;
  const marker = /S\d{1,4}[ ._-]?E\d{1,4}|\b\d{1,2}x\d{2,3}\b/i.test(base);
  const p = pFile.episodes.length ? pFile : pDir;
  let episodes = p.episodes;
  let season = p.season ?? null;
  if (!episodes.length && hp?.episodes.length) { episodes = hp.episodes; season = hp.season; }
  if (!marker && hint) season = seasonFromName(hint) ?? season;
  // Show name: from the file when it has "Show.S01E02", otherwise from the release name.
  const hintShow = hint ? splitTitleYear(hint.replace(/[ ._-](S\d{1,2}(E\d+)?|season[ ._-]?\d+|series[ ._-]?\d+|complete)\b.*$/i, '')) : null;
  const fromFile = marker && pFile.seriesTitle && !/^\d+$/.test(pFile.seriesTitle) ? pFile.seriesTitle : null;
  const seriesTitle = fromFile || hintShow?.title || pDir.seriesTitle;
  const seriesYear = (fromFile ? pFile.seriesYear : hintShow?.year) || null;
  const ids = { ...extractIds(hint || ''), ...p.ids };
  const quality = cand.quality || { ...parseQuality(hint || ''), ...stripEmpty(parseQuality(path.basename(cand.source))) };
  const probe = await probeFile(cand.source, 30_000);
  cand.quality = quality;
  cand.score = qualityScore(quality, probe.error ? null : probe);

  if ((!episodes.length || season === null) && !p.airDate) {
    cand.decision = 'skip';
    cand.reason = 'Couldn’t work out the season and episode from the name.';
    cand.title = seriesTitle;
    return;
  }
  const show = cand.tmdbId ? await lookupSeries(tmdb, '', null, { tmdb: cand.tmdbId }) : await lookupSeries(tmdb, seriesTitle, seriesYear, ids);
  // Daily shows (named by date) and anime (numbered 1 to 1000-odd) need TMDB's episode list to place them.
  if (show && !marker && (p.airDate || p.absolute != null)) {
    const list = await episodeList(tmdb, show.id).catch(() => []);
    const type = db.prepare("SELECT series_type FROM wanted WHERE kind = 'series' AND tmdb_id = ?").get(show.id)?.series_type;
    if (p.airDate) {
      const hits = byDate(list, p.airDate);
      if (hits.length === 1) { season = hits[0].season; episodes = [hits[0].episode]; }
    } else {
      const inSeason = list.some((e) => e.season === season && e.episode === episodes[0]);
      const hit = byAbsolute(list, p.absolute);
      if (hit && (type === 'anime' || !inSeason)) { season = hit.season; episodes = [hit.episode]; }
    }
  }
  if (!episodes.length || season === null) {
    cand.decision = 'skip';
    cand.reason = p.airDate ? `Couldn’t find an episode that aired on ${p.airDate}.` : 'Couldn’t work out the season and episode from the name.';
    cand.title = show?.name || seriesTitle;
    return;
  }
  const titles = show ? await episodeTitles(tmdb, show, season, episodes) : episodes.map(() => null);
  cand.title = show?.name || seriesTitle;
  cand.year = show?.first_air_date ? Number(show.first_air_date.slice(0, 4)) : seriesYear;
  cand.tmdbId = show?.id || null;
  cand.poster = show?.poster_path || null;
  cand.season = season;
  cand.episodes = episodes;
  cand.episodeTitles = titles.map((t, i) => t || (episodes.length === 1 && p.episodeTitle) || null);
  cand.matched = !!show;
  if (!target) return;

  const values = episodeValues({ series: cand.title, year: cand.year, season, episodes, titles: cand.episodeTitles, quality, tmdbId: cand.tmdbId });
  const existing = existingSeries(db, target, cand.tmdbId, cand.title);
  const seriesFolder = existing?.folder || path.join(libraryRoots(target)[0], sanitize(render(naming.seriesFolder, values)));
  const prev = existingEpisodeFiles(db, existing?.id, season, episodes);
  const seasonDir = prev.seasonDir && prev.seasonDir.startsWith(seriesFolder) ? prev.seasonDir
    : season === 0 ? path.join(seriesFolder, 'Specials') : path.join(seriesFolder, sanitize(render(naming.seasonFolder, values)));
  cand.dest = path.join(seasonDir, sanitize(render(naming.episodeFile, values)) + path.extname(cand.source).toLowerCase());
  decide(cand, prev.files);
  if (!cand.matched && cand.decision !== 'skip') cand.warning = 'No TMDB match, so episode titles are missing.';
}

const stripEmpty = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v));

/** Import, upgrade or skip, compared with the files already in the library. */
function decide(cand, existingFiles) {
  cand.existing = existingFiles.map((f) => {
    const q = f.quality ? JSON.parse(f.quality) : {};
    const probe = f.probe ? JSON.parse(f.probe) : null;
    return { path: f.path, score: qualityScore(q, probe?.error ? null : probe), label: qualityValues(q).Quality };
  });
  if (cand.existing.some((e) => path.resolve(e.path) === path.resolve(cand.source))) {
    cand.decision = 'skip';
    cand.reason = 'This file is already in the library.';
    return;
  }
  if (!cand.existing.length) { cand.decision = fs.existsSync(cand.dest) ? 'skip' : 'import'; if (cand.decision === 'skip') cand.reason = 'A file with that name is already there.'; return; }
  const best = Math.max(...cand.existing.map((e) => e.score));
  if (cand.score > best) {
    cand.decision = 'upgrade';
    cand.reason = `Better than what you have${cand.existing[0].label ? ` (${cand.existing[0].label})` : ''}. The old file goes to the recycle bin.`;
  } else {
    cand.decision = 'skip';
    cand.reason = `You already have ${cand.score === best ? 'the same' : 'better'} quality${cand.existing[0].label ? ` (${cand.existing[0].label})` : ''}.`;
  }
}

// ---------- doing it ----------

async function transfer(src, dest, action) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest)) throw new Error(`${path.basename(dest)} already exists`);
  if (action === 'hardlink') {
    try { await fsp.link(src, dest); return 'hardlink'; } catch (err) {
      if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EMLINK', 'EACCES'].includes(err.code)) throw err;
    }
  }
  if (action === 'move') {
    try { await fsp.rename(src, dest); return 'move'; } catch (err) { if (err.code !== 'EXDEV') throw err; }
  }
  // Copy to a temporary name so the scanner never sees half a file.
  const tmp = `${dest}.gawp-partial`;
  try {
    await fsp.copyFile(src, tmp, fs.constants.COPYFILE_FICLONE);
    await fsp.rename(tmp, dest);
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
  if (action === 'move') await fsp.unlink(src).catch(() => {});
  return 'copy';
}

/** Move an old file into <library root>/.gawp-recycle/<date>/… instead of deleting it. */
async function recycle(lib, file) {
  const root = rootFor(lib, file) || libraryRoots(lib)[0];
  const stamp = new Date().toISOString().slice(0, 10);
  const dest = path.join(root, RECYCLE_DIR, stamp, path.relative(root, file));
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try { await fsp.rename(file, dest); } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.copyFile(file, dest);
    await fsp.unlink(file);
  }
  // Take the old file's subtitles with it.
  const base = path.basename(file, path.extname(file));
  for (const n of await fsp.readdir(path.dirname(file)).catch(() => [])) {
    if (n.startsWith(base) && SUB_EXT.has(path.extname(n).toLowerCase())) await fsp.rename(path.join(path.dirname(file), n), path.join(path.dirname(dest), n)).catch(() => {});
  }
  return dest;
}

/** Empty out recycle bins older than `days`. */
export async function emptyRecycleBins(db, days) {
  for (const lib of db.prepare('SELECT * FROM libraries').all()) {
    for (const root of libraryRoots(lib)) {
      const bin = path.join(root, RECYCLE_DIR);
      for (const d of await fsp.readdir(bin).catch(() => [])) {
        const t = Date.parse(d);
        if (Number.isFinite(t) && Date.now() - t > days * 86400_000) await fsp.rm(path.join(bin, d), { recursive: true, force: true });
      }
    }
  }
}

/**
 * Import the chosen candidates. action: 'hardlink' (torrents still seeding), 'move' (usenet) or 'copy'.
 * Returns one result per candidate and records them in import_history.
 */
export async function runImport(ctx, candidates, { action = 'copy', downloadId = null } = {}) {
  const { db, log } = ctx;
  const results = [];
  const libs = new Set();
  for (const c of candidates) {
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(c.libraryId);
    const record = (result, message, dest = null, method = null) => {
      db.prepare(`INSERT INTO import_history (download_id, source_path, dest_path, library_id, title, kind, action, result, message)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(downloadId, c.source, dest, c.libraryId, describe(c), c.kind, method, result, message);
      results.push({ id: c.id, source: c.source, dest, result, message });
    };
    if (!lib) { record('failed', 'Library not found'); continue; }
    if (c.decision === 'skip' && !c.force) { record('skipped', c.reason || 'Skipped'); continue; }
    try {
      // Keep the destination inside the library, whatever the client sent.
      const roots = libraryRoots(lib).map((r) => path.resolve(r) + path.sep);
      if (!roots.some((r) => path.resolve(c.dest).startsWith(r))) throw new Error('That destination is outside the library folders');
      // Only ever recycle files Gawp itself has on record for this library.
      const known = (f) => !!db.prepare('SELECT 1 FROM media_files WHERE path = ? AND library_id = ?').get(f, lib.id);
      const old = c.decision === 'upgrade' ? (c.existing || []).map((e) => e.path).filter(known) : [];
      for (const f of old) if (path.resolve(f) !== path.resolve(c.dest)) await recycle(lib, f).catch((e) => log(`Recycle failed for ${f}: ${e.message}`));
      if (old.some((f) => path.resolve(f) === path.resolve(c.dest))) await recycle(lib, c.dest);
      const method = await transfer(c.source, c.dest, action);
      const destBase = c.dest.slice(0, -path.extname(c.dest).length);
      const used = new Set();
      for (const s of c.subtitles || []) {
        let name = `${destBase}${s.suffix ? `.${s.suffix}` : ''}`;
        let n = 1;
        while (used.has(name) || fs.existsSync(name + path.extname(s.source).toLowerCase())) name = `${destBase}.${s.suffix || 'sub'}.${++n}`;
        used.add(name);
        await transfer(s.source, name + path.extname(s.source).toLowerCase(), action === 'move' ? 'move' : 'copy').catch((e) => log(`Subtitle import failed: ${e.message}`));
      }
      libs.add(lib.id);
      record(c.decision === 'upgrade' ? 'upgraded' : 'imported', method === 'hardlink' ? 'Hardlinked (no extra space used)' : method === 'move' ? 'Moved' : 'Copied', c.dest, method);
      log(`Imported ${path.basename(c.source)} → ${c.dest} (${method})`);
    } catch (err) {
      record('failed', err.code === 'EACCES' || err.code === 'EROFS' ? `No permission to write to ${path.dirname(c.dest)}. Is the media folder mapped read-only?` : err.message);
      log(`Import failed for ${c.source}: ${err.message}`);
    }
  }
  return { results, libraries: [...libs] };
}

function describe(c) {
  if (c.kind === 'episode' && c.episodes?.length) return `${c.title} S${String(c.season).padStart(2, '0')}E${c.episodes.map((e) => String(e).padStart(2, '0')).join('-E')}`;
  return c.year ? `${c.title} (${c.year})` : c.title || path.basename(c.source);
}

/** Recompute destination/decision after the user changes the match in the review screen. */
export async function replan(ctx, cand, changes) {
  const { db } = ctx;
  const tmdb = tmdbClient(db);
  const naming = namingSettings(db);
  const next = { ...cand, ...changes, decision: null, reason: null, warning: null };
  const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(next.libraryId);
  if (next.kind === 'movie') await planMovie(ctx, tmdb, naming, next, { hint: next.hint || null, target: lib, multi: 1 });
  else {
    // Keep the user's season/episode; re-derive names from TMDB.
    const show = next.tmdbId ? await lookupSeries(tmdb, '', null, { tmdb: next.tmdbId }) : null;
    const titles = show ? await episodeTitles(tmdb, show, next.season, next.episodes) : next.episodes.map(() => null);
    next.title = show?.name || next.title;
    next.year = show?.first_air_date ? Number(show.first_air_date.slice(0, 4)) : next.year;
    next.poster = show?.poster_path || next.poster;
    next.episodeTitles = titles;
    next.matched = !!show;
    const values = episodeValues({ series: next.title, year: next.year, season: next.season, episodes: next.episodes, titles, quality: next.quality, tmdbId: next.tmdbId });
    const existing = existingSeries(db, lib, next.tmdbId, next.title);
    const seriesFolder = existing?.folder || path.join(libraryRoots(lib)[0], sanitize(render(naming.seriesFolder, values)));
    const prev = existingEpisodeFiles(db, existing?.id, next.season, next.episodes);
    const seasonDir = prev.seasonDir || (next.season === 0 ? path.join(seriesFolder, 'Specials') : path.join(seriesFolder, sanitize(render(naming.seasonFolder, values))));
    next.dest = path.join(seasonDir, sanitize(render(naming.episodeFile, values)) + path.extname(next.source).toLowerCase());
    decide(next, prev.files);
  }
  return next;
}
