// The wanted list: films and shows you want, what's missing, and finding and grabbing releases for them.
import { tmdbClient } from './metadata.js';
import { getSetting } from './db.js';
import { Indexer, IndexerError, resolveTorrent } from './indexers.js';
import { evaluate, rankReleases, profileFromRow, qualityKey, rank, normTitle, QUALITIES } from './quality.js';
import { CLIENT_TYPES } from './clients.js';
import { connectorFor, tick, hooks } from './downloads.js';
import { notify } from './notify.js';
import { parseQuality } from './parser.js';
import { mapsFromWanted } from './numbering.js';

const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400_000).toISOString().slice(0, 10);

// ---------- adding and refreshing ----------

/** When a film can be watched at home: digital or physical release, else cinema + 90 days. */
function homeRelease(d) {
  const dates = { home: [], cinema: [] };
  for (const r of d.release_dates?.results || []) {
    for (const x of r.release_dates || []) {
      if (!x.release_date) continue;
      const day = x.release_date.slice(0, 10);
      if (x.type === 4 || x.type === 5) dates.home.push(day);
      if (x.type === 2 || x.type === 3) dates.cinema.push(day);
    }
  }
  if (dates.home.length) return dates.home.sort()[0];
  if (dates.cinema.length) return addDays(dates.cinema.sort()[0], 90);
  return d.release_date ? addDays(d.release_date, 90) : null;
}

function defaultLibrary(db, kind) {
  const type = kind === 'movie' ? 'movies' : 'tv';
  const set = getSetting(db, `default_${type}_library`, null);
  return (set && db.prepare('SELECT id FROM libraries WHERE id = ? AND type = ?').get(set, type)?.id)
    || db.prepare('SELECT id FROM libraries WHERE type = ? ORDER BY id').get(type)?.id || null;
}
function defaultProfile(db) {
  const set = getSetting(db, 'default_profile', null);
  return (set && db.prepare('SELECT id FROM quality_profiles WHERE id = ?').get(set)?.id) || db.prepare('SELECT id FROM quality_profiles ORDER BY id').get()?.id || null;
}

export async function addWanted(ctx, { kind, tmdbId, libraryId, profileId, monitor, userId, search = true, seriesType = null, listId = null }) {
  const { db } = ctx;
  const existing = db.prepare('SELECT id FROM wanted WHERE kind = ? AND tmdb_id = ?').get(kind, tmdbId);
  if (existing) return existing.id;
  const tmdb = tmdbClient(db);
  if (!tmdb.configured) throw new Error('Add a TMDB key in Settings first. Gawp needs it to know what to look for.');
  const lib = libraryId || defaultLibrary(db, kind);
  if (!lib) throw new Error(`Add a ${kind === 'movie' ? 'films' : 'TV'} library first.`);
  const profile = profileId || defaultProfile(db);
  const mon = kind === 'movie' ? (monitor === 'none' ? 'none' : 'all') : (['all', 'future', 'latest', 'first', 'none'].includes(monitor) ? monitor : 'all');
  let id;
  if (kind === 'movie') {
    const d = await tmdb.movie(tmdbId);
    if (!d) throw new Error('TMDB doesn’t know that film');
    id = Number(db.prepare(`INSERT INTO wanted (kind, tmdb_id, imdb_id, title, original_title, year, overview, poster, backdrop, library_id, profile_id, monitor, release_date, added_by, refreshed_at)
                            VALUES ('movie', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`)
      .run(d.id, d.imdb_id || d.external_ids?.imdb_id || null, d.title, d.original_title !== d.title ? d.original_title : null,
        d.release_date ? Number(d.release_date.slice(0, 4)) : null, d.overview || null, d.poster_path || null, d.backdrop_path || null,
        lib, profile, mon, homeRelease(d), userId || null).lastInsertRowid);
  } else {
    const d = await tmdb.tv(tmdbId);
    if (!d) throw new Error('TMDB doesn’t know that show');
    id = Number(db.prepare(`INSERT INTO wanted (kind, tmdb_id, imdb_id, tvdb_id, title, original_title, year, overview, poster, backdrop, library_id, profile_id, monitor, series_status, added_by)
                            VALUES ('series', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(d.id, d.external_ids?.imdb_id || null, d.external_ids?.tvdb_id || null, d.name, d.original_name !== d.name ? d.original_name : null,
        d.first_air_date ? Number(d.first_air_date.slice(0, 4)) : null, d.overview || null, d.poster_path || null, d.backdrop_path || null,
        lib, profile, mon, d.status || null, userId || null).lastInsertRowid);
    // Anime is usually numbered from 1 straight through; TMDB marks it with the Animation genre and a Japanese origin
    const type = ['standard', 'daily', 'anime'].includes(seriesType) ? seriesType
      : (d.genres || []).some((g) => g.id === 16) && (d.origin_country || []).includes('JP') ? 'anime'
        : (d.genres || []).some((g) => g.id === 10763 || g.id === 10767) ? 'daily' : 'standard';
    db.prepare('UPDATE wanted SET series_type = ? WHERE id = ?').run(type, id);
    await refreshEpisodes(ctx, db.prepare('SELECT * FROM wanted WHERE id = ?').get(id), d, true);
  }
  if (listId) db.prepare('UPDATE wanted SET list_id = ? WHERE id = ?').run(listId, id);
  if (search) searchWanted(ctx, id).catch((e) => ctx.log(`Search after adding failed: ${e.message}`));
  return id;
}

/** Pull the episode list from TMDB; new episodes are monitored according to the show's setting. */
async function refreshEpisodes(ctx, w, details, initial = false) {
  const { db } = ctx;
  const tmdb = tmdbClient(db);
  const d = details || await tmdb.tv(w.tmdb_id);
  if (!d) return;
  const seasons = (d.seasons || []).map((s) => s.season_number);
  const regular = seasons.filter((n) => n > 0);
  const latest = Math.max(0, ...regular);
  const added = (w.added_at || today()).slice(0, 10);
  const insert = db.prepare(`INSERT INTO wanted_episodes (wanted_id, season, episode, title, air_date, monitored) VALUES (?, ?, ?, ?, ?, ?)
                             ON CONFLICT(wanted_id, season, episode) DO UPDATE SET title = excluded.title, air_date = excluded.air_date`);
  for (const n of seasons) {
    const s = await tmdb.season(d.id, n).catch(() => null);
    for (const e of s?.episodes || []) {
      const isNew = !db.prepare('SELECT 1 FROM wanted_episodes WHERE wanted_id = ? AND season = ? AND episode = ?').get(w.id, n, e.episode_number);
      let monitored = 0;
      if (n > 0) {
        if (w.monitor === 'all') monitored = 1;
        else if (w.monitor === 'future') monitored = !e.air_date || e.air_date >= added ? 1 : 0;
        else if (w.monitor === 'latest') monitored = n === latest ? 1 : 0;
        else if (w.monitor === 'first') monitored = n === Math.min(...regular) ? 1 : 0;
      }
      if (isNew || initial) insert.run(w.id, n, e.episode_number, e.name || null, e.air_date || null, monitored);
      else insert.run(w.id, n, e.episode_number, e.name || null, e.air_date || null, 0); // monitored left as it was (ON CONFLICT keeps it)
    }
  }
  db.prepare("UPDATE wanted SET title = ?, series_status = ?, poster = COALESCE(?, poster), refreshed_at = datetime('now') WHERE id = ?")
    .run(d.name, d.status || null, d.poster_path || null, w.id);
}

export async function refreshWanted(ctx, w) {
  if (w.kind === 'series') return refreshEpisodes(ctx, w);
  const d = await tmdbClient(ctx.db).movie(w.tmdb_id);
  if (d) ctx.db.prepare("UPDATE wanted SET title = ?, release_date = ?, poster = COALESCE(?, poster), refreshed_at = datetime('now') WHERE id = ?").run(d.title, homeRelease(d), d.poster_path || null, w.id);
}

// ---------- what's in the library already ----------

function fileRank(f) {
  const q = f.quality ? JSON.parse(f.quality) : {};
  const probe = f.probe ? JSON.parse(f.probe) : null;
  const h = probe?.video?.height;
  const w = probe?.video?.width;
  if (w && h) q.resolution = w >= 3200 || h >= 2000 ? '2160p' : w >= 1800 || h >= 1000 ? '1080p' : w >= 1200 || h >= 700 ? '720p' : '480p';
  const key = qualityKey(q, f.path.split('/').pop());
  return key && key !== 'CAM' ? rank(key) : 0;
}

function movieFiles(db, tmdbId) {
  return db.prepare(`SELECT f.* FROM media_files f JOIN file_items fi ON fi.file_id = f.id JOIN items i ON i.id = fi.item_id
                     WHERE i.type = 'movie' AND i.tmdb_id = ?`).all(tmdbId);
}

function episodeFiles(db, seriesTmdbId) {
  const rows = db.prepare(`SELECT e.season_number AS s, e.episode_number AS ep, f.* FROM items e
                           JOIN items sr ON sr.id = e.series_id AND sr.tmdb_id = ?
                           JOIN file_items fi ON fi.item_id = e.id JOIN media_files f ON f.id = fi.file_id
                           WHERE e.type = 'episode'`).all(seriesTmdbId);
  const map = new Map();
  for (const r of rows) {
    const k = `${r.s}x${r.ep}`;
    map.set(k, Math.max(map.get(k) ?? -1, fileRank(r)));
  }
  return map; // "2x3" → best rank
}

function activeGrabs(db, wantedId) {
  return db.prepare(`SELECT g.* FROM grabs g LEFT JOIN downloads d ON d.grab_id = g.id
                     WHERE g.wanted_id = ? AND g.status = 'grabbed'
                     AND (d.id IS NULL OR (d.status != 'removed' AND d.import_status IN ('waiting','pending','importing')))`).all(wantedId);
}

/**
 * Status of a wanted item (and its episodes).
 * downloaded | upgrade (has it, below cutoff) | downloading | missing | unreleased | unmonitored
 */
export function wantedStatus(db, w, { withEpisodes = false } = {}) {
  const profile = profileFromRow(db.prepare('SELECT * FROM quality_profiles WHERE id = ?').get(w.profile_id) || db.prepare('SELECT * FROM quality_profiles ORDER BY id').get());
  const cutoff = rank(profile.cutoff);
  const grabbing = activeGrabs(db, w.id);
  if (w.kind === 'movie') {
    const files = movieFiles(db, w.tmdb_id);
    const best = files.length ? Math.max(...files.map(fileRank)) : -1;
    let status;
    if (w.monitor === 'none') status = best >= 0 ? 'downloaded' : 'unmonitored';
    else if (grabbing.length) status = 'downloading';
    else if (best >= 0) status = best >= cutoff || !profile.upgrades ? 'downloaded' : 'upgrade';
    else if (w.release_date && w.release_date > today()) status = 'unreleased';
    else status = 'missing';
    return { status, have: best >= 0 ? QUALITIES[best] : null, haveRank: best, profile };
  }
  const have = episodeFiles(db, w.tmdb_id);
  const grabbedKeys = new Set(grabbing.flatMap((g) => JSON.parse(g.episode_keys || '[]').map(([s, e]) => `${s}x${e}`)));
  const eps = db.prepare('SELECT * FROM wanted_episodes WHERE wanted_id = ? ORDER BY season, episode').all(w.id).map((e) => {
    const k = `${e.season}x${e.episode}`;
    const r = have.get(k) ?? -1;
    let status;
    if (r >= 0) status = r >= cutoff || !profile.upgrades || !e.monitored ? 'downloaded' : 'upgrade';
    else if (grabbedKeys.has(k)) status = 'downloading';
    else if (!e.monitored) status = 'unmonitored';
    else if (!e.air_date || e.air_date > today()) status = 'unreleased';
    else status = 'missing';
    return { ...e, status, have: r >= 0 ? QUALITIES[r] : null, haveRank: r };
  });
  const count = (st) => eps.filter((e) => e.status === st).length;
  const monitored = eps.filter((e) => e.monitored && e.season > 0);
  const aired = monitored.filter((e) => e.status !== 'unreleased');
  const summary = { downloaded: count('downloaded') + count('upgrade'), missing: count('missing'), downloading: count('downloading'), unreleased: monitored.filter((e) => e.status === 'unreleased').length, monitored: monitored.length, aired: aired.length };
  let status = 'downloaded';
  if (w.monitor === 'none' && !summary.missing) status = summary.downloaded ? 'downloaded' : 'unmonitored';
  else if (summary.missing) status = 'missing';
  else if (summary.downloading) status = 'downloading';
  else if (!summary.downloaded && summary.unreleased) status = 'unreleased';
  const next = eps.find((e) => e.monitored && e.air_date && e.air_date >= today());
  return { status, summary, nextAirDate: next?.air_date || null, profile, ...(withEpisodes ? { episodes: eps } : {}) };
}

// ---------- searching ----------

function indexers(db) {
  return db.prepare('SELECT * FROM indexers WHERE enabled = 1 ORDER BY priority, id').all().map((r) => Object.assign(new Indexer(r), { id: r.id, name: r.name }));
}

const blocklistFor = (db, wantedId) => new Set(db.prepare('SELECT release_title, guid FROM blocklist WHERE wanted_id = ?').all(wantedId).flatMap((b) => [b.release_title, b.guid].filter(Boolean)));

/** Ask every indexer; failures are reported, not fatal. */
async function askAll(db, fn) {
  const list = indexers(db);
  if (!list.length) throw new Error('Add an indexer in Settings first (Prowlarr or Jackett work well).');
  const results = [];
  const errors = [];
  await Promise.all(list.map(async (ix) => {
    try {
      const r = await fn(ix);
      for (const x of r) results.push({ ...x, indexerId: ix.id, indexer: ix.name });
    } catch (err) { errors.push(`${ix.name}: ${err.message}`); }
  }));
  // The same release often comes from several indexers; keep the best-seeded copy.
  const seen = new Map();
  for (const r of results) {
    const k = normTitle(r.title) + r.protocol;
    if (!seen.has(k) || (r.seeders ?? 0) > (seen.get(k).seeders ?? 0)) seen.set(k, r);
  }
  return { results: [...seen.values()], errors };
}

const titlesOf = (w) => [w.title, w.original_title].filter(Boolean);

/** Interactive search: every release with its verdict. */
export async function findReleases(ctx, wantedId, { season = null, episode = null } = {}) {
  const { db } = ctx;
  const w = db.prepare('SELECT * FROM wanted WHERE id = ?').get(wantedId);
  if (!w) throw new Error('Not found');
  const st = wantedStatus(db, w, { withEpisodes: true });
  const blocklist = blocklistFor(db, w.id);
  if (w.kind === 'movie') {
    const { results, errors } = await askAll(db, (ix) => ix.searchMovie({ title: w.title, year: w.year, imdbId: w.imdb_id, tmdbId: w.tmdb_id }));
    const target = { kind: 'movie', titles: titlesOf(w), year: w.year, tmdbId: w.tmdb_id, imdbId: w.imdb_id };
    return { releases: rankReleases(results.map((r) => evaluate(r, target, st.profile, { existingRank: st.haveRank, blocklist })), { preferProtocol: preferOf(db) }), errors };
  }
  const eps = st.episodes.filter((e) => e.season === Number(season) && (episode == null || e.episode === Number(episode)));
  const maps = mapsFromWanted(st.episodes);
  const type = w.series_type || 'standard';
  const one = episode != null ? eps[0] : null;
  const { results, errors } = await askAll(db, (ix) => ix.searchEpisode({
    title: w.title, tvdbId: w.tvdb_id, tmdbId: w.tmdb_id, season: Number(season), episode: episode == null ? null : Number(episode),
    airDate: type === 'daily' && one?.air_date ? one.air_date : null,
    absolute: type === 'anime' && one ? maps.toAbsolute.get(`${one.season}x${one.episode}`) : null,
  }));
  const wantedEps = episode == null ? eps.filter((e) => e.status === 'missing' || e.status === 'upgrade').map((e) => e.episode) : [Number(episode)];
  const target = { kind: episode == null ? 'season' : 'episode', titles: titlesOf(w), season: Number(season), episodes: wantedEps.length ? wantedEps : eps.map((e) => e.episode), tvdbId: w.tvdb_id, seriesType: type, absolute: maps.absolute, dates: maps.dates };
  const existingRank = episode != null ? (eps[0]?.haveRank ?? -1) : Math.min(...eps.map((e) => e.haveRank), 99);
  return { releases: rankReleases(results.map((r) => evaluate(r, target, st.profile, { existingRank: existingRank === 99 ? -1 : existingRank, blocklist })), { preferProtocol: preferOf(db) }), errors };
}

/** Automatic search: grab the best acceptable release for whatever's missing. */
export async function searchWanted(ctx, wantedId, { episodeIds = null } = {}) {
  const { db, log } = ctx;
  const w = db.prepare('SELECT * FROM wanted WHERE id = ?').get(wantedId);
  if (!w || w.monitor === 'none' && !episodeIds) return { grabbed: 0 };
  db.prepare("UPDATE wanted SET searched_at = datetime('now') WHERE id = ?").run(w.id);
  const st = wantedStatus(db, w, { withEpisodes: true });
  let grabbed = 0;
  if (w.kind === 'movie') {
    if (!['missing', 'upgrade'].includes(st.status)) return { grabbed, note: st.status };
    const { releases } = await findReleases(ctx, w.id);
    const r = await offer(ctx, releases, { wantedId: w.id, profile: st.profile });
    if (r === 'grabbed') grabbed++;
    return { grabbed, ...(r === 'pending' ? { note: 'pending' } : {}) };
  }
  let todo = st.episodes.filter((e) => (e.status === 'missing' || e.status === 'upgrade') && (episodeIds ? episodeIds.includes(e.id) : e.monitored));
  const bySeason = new Map();
  for (const e of todo) bySeason.set(e.season, [...(bySeason.get(e.season) || []), e]);
  for (const [season, eps] of bySeason) {
    const all = st.episodes.filter((e) => e.season === season && e.air_date && e.air_date <= today());
    // Most of an aired season missing? A season pack is quicker and kinder to indexers.
    if (eps.length >= 3 && eps.length >= all.length * 0.75) {
      const { releases } = await findReleases(ctx, w.id, { season });
      const pack = releases.find((r) => r.accepted && r.covers?.length > 1);
      if (pack) {
        if (await offer(ctx, [pack], { wantedId: w.id, episodeKeys: eps.map((e) => [season, e.episode]), profile: st.profile }) === 'grabbed') grabbed++;
        todo = todo.filter((e) => e.season !== season);
        continue;
      }
    }
    for (const e of eps.slice(0, 25)) {
      db.prepare("UPDATE wanted_episodes SET searched_at = datetime('now') WHERE id = ?").run(e.id);
      const { releases } = await findReleases(ctx, w.id, { season, episode: e.episode });
      const best = releases.find((r) => r.accepted);
      if (best) {
        const keys = (best.covers || [e.episode]).filter((n) => eps.some((x) => x.episode === n)).map((n) => [season, n]);
        if (await offer(ctx, [best], { wantedId: w.id, episodeKeys: keys.length ? keys : [[season, e.episode]], profile: st.profile }) === 'grabbed') grabbed++;
      }
    }
  }
  if (grabbed) log(`Search for "${w.title}" grabbed ${grabbed} release${grabbed === 1 ? '' : 's'}`);
  return { grabbed };
}

// ---------- delay profiles: give a better release a chance to turn up ----------

export function delaySettings(db) {
  return {
    usenet: Math.max(0, Number(getSetting(db, 'delay_usenet', 0)) || 0),
    torrent: Math.max(0, Number(getSetting(db, 'delay_torrent', 0)) || 0),
    prefer: getSetting(db, 'prefer_protocol', 'either'),
    bypass: getSetting(db, 'delay_bypass', true) !== false,
  };
}
export const preferOf = (db) => { const p = delaySettings(db).prefer; return p === 'usenet' || p === 'torrent' ? p : null; };

/**
 * Grab the best release now, or hold it for the delay. Returns 'grabbed', 'pending' or null.
 * `releases` must already be ranked; only accepted ones count.
 */
export async function offer(ctx, releases, { wantedId, episodeKeys = null, profile }) {
  const { db, log } = ctx;
  const best = releases.find((r) => r.accepted);
  if (!best) return null;
  const d = delaySettings(db);
  const wait = d[best.protocol] || 0;
  const published = Date.parse(best.publishedAt || '') || Date.now();
  const readyAt = published + wait * 60_000;
  const atCutoff = profile && best.rank >= rank(profile.cutoff);
  const keyStr = episodeKeys ? JSON.stringify(episodeKeys) : null;
  if (wait && readyAt > Date.now() && !(d.bypass && atCutoff)) {
    const existing = db.prepare('SELECT * FROM pending_releases WHERE wanted_id = ? AND COALESCE(episode_keys, \'\') = ?').get(wantedId, keyStr || '');
    if (existing) {
      const old = JSON.parse(existing.release);
      if (rankReleases([old, best], { preferProtocol: preferOf(db) })[0] === old) return 'pending';
      db.prepare('DELETE FROM pending_releases WHERE id = ?').run(existing.id);
    }
    db.prepare('INSERT INTO pending_releases (wanted_id, episode_keys, title, release, available_at) VALUES (?, ?, ?, ?, ?)')
      .run(wantedId, keyStr, best.title, JSON.stringify(best), new Date(Math.max(readyAt, Date.now())).toISOString());
    log(`Holding "${best.title}" until ${new Date(readyAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} in case something better turns up`);
    return 'pending';
  }
  await grab(ctx, best, { wantedId, episodeKeys });
  return 'grabbed';
}

/** Grab held releases whose wait is over (if they're still needed). */
export async function processPending(ctx) {
  const { db, log } = ctx;
  for (const p of db.prepare("SELECT * FROM pending_releases WHERE available_at <= ?").all(new Date().toISOString())) {
    db.prepare('DELETE FROM pending_releases WHERE id = ?').run(p.id);
    const w = db.prepare('SELECT * FROM wanted WHERE id = ?').get(p.wanted_id);
    if (!w) continue;
    const st = wantedStatus(db, w, { withEpisodes: w.kind === 'series' });
    const keys = p.episode_keys ? JSON.parse(p.episode_keys) : null;
    const stillNeeded = w.kind === 'movie' ? ['missing', 'upgrade'].includes(st.status)
      : keys.some(([s, e]) => st.episodes.some((x) => x.season === s && x.episode === e && (x.status === 'missing' || x.status === 'upgrade')));
    if (!stillNeeded) continue;
    try { await grab(ctx, JSON.parse(p.release), { wantedId: w.id, episodeKeys: keys }); } catch (err) { log(`Couldn't grab held release "${p.title}": ${err.message}`); }
  }
}

// ---------- grabbing ----------

function clientFor(db, protocol) {
  const kind = protocol === 'torrent' ? 'torrent' : 'usenet';
  const c = db.prepare('SELECT * FROM download_clients WHERE enabled = 1 ORDER BY id').all().find((x) => CLIENT_TYPES[x.type]?.kind === kind);
  if (!c) throw new Error(`Add a ${kind === 'torrent' ? 'torrent client (qBittorrent)' : 'Usenet client (SABnzbd)'} to grab this.`);
  return c;
}

export async function grab(ctx, release, { wantedId, episodeKeys = null, userId = null }) {
  const { db, log } = ctx;
  const w = db.prepare('SELECT * FROM wanted WHERE id = ?').get(wantedId);
  const client = clientFor(db, release.protocol);
  const category = w.kind === 'movie' ? client.movie_category : client.tv_category;
  const conn = connectorFor(client);
  let remoteId;
  try {
    if (release.protocol === 'torrent') {
      const t = await resolveTorrent(release);
      await conn.add({ url: t.magnet, file: t.file, category });
      remoteId = t.hash;
    } else {
      remoteId = await conn.add({ url: release.downloadUrl, category, name: release.title });
    }
  } catch (err) {
    throw new Error(err instanceof IndexerError ? err.message : `${client.name}: ${err.message}`);
  }
  const g = Number(db.prepare(`INSERT INTO grabs (wanted_id, episode_keys, indexer_id, release_title, guid, protocol, quality, size, client_id, remote_id, grabbed_by)
                               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(w.id, episodeKeys ? JSON.stringify(episodeKeys) : null, release.indexerId || null, release.title, release.guid || null, release.protocol,
      release.quality || qualityKey(parseQuality(release.title), release.title), release.size || null, client.id, remoteId, userId).lastInsertRowid);
  // Put it on the downloads list now, linked to this grab, so the import knows exactly what it is.
  if (remoteId) {
    db.prepare(`INSERT INTO downloads (client_id, remote_id, title, category, kind, library_id, status, size, is_torrent, import_status, grab_id)
                VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, 'waiting', ?)
                ON CONFLICT(client_id, remote_id) DO UPDATE SET grab_id = excluded.grab_id, kind = excluded.kind, library_id = excluded.library_id`)
      .run(client.id, remoteId, release.title, category, w.kind === 'movie' ? 'movie' : 'episode', w.library_id, release.size || null, release.protocol === 'torrent' ? 1 : 0, g);
  }
  // A held release for the same thing is no longer needed
  for (const p of db.prepare('SELECT * FROM pending_releases WHERE wanted_id = ?').all(w.id)) {
    const pk = p.episode_keys ? JSON.parse(p.episode_keys) : null;
    if (!pk || !episodeKeys || pk.some(([s, e]) => episodeKeys.some(([s2, e2]) => s === s2 && e === e2))) db.prepare('DELETE FROM pending_releases WHERE id = ?').run(p.id);
  }
  log(`Grabbed "${release.title}" for ${w.title} via ${client.name}`);
  notify(ctx, 'grabbed', { title: w.title, kind: w.kind, release: release.title, quality: release.quality, episodes: episodeKeys, client: client.name, wantedId: w.id });
  setTimeout(() => tick(ctx).catch(() => {}), 3000);
  return { grabId: g, client: client.name };
}

// When a grabbed download fails, blocklist it and look for another.
hooks.onFailed = (ctx, d) => {
  const { db, log } = ctx;
  if (!d.grab_id) return;
  const g = db.prepare('SELECT * FROM grabs WHERE id = ?').get(d.grab_id);
  if (!g || g.status !== 'grabbed') return;
  db.prepare("UPDATE grabs SET status = 'failed', message = ? WHERE id = ?").run(d.error || 'Download failed', g.id);
  db.prepare('INSERT INTO blocklist (wanted_id, release_title, guid, reason) VALUES (?, ?, ?, ?)').run(g.wanted_id, g.release_title, g.guid, d.error || 'Download failed');
  log(`"${g.release_title}" failed; blocklisted it and searching again`);
  const fw = db.prepare('SELECT title, kind FROM wanted WHERE id = ?').get(g.wanted_id);
  notify(ctx, 'failed', { title: fw?.title || g.release_title, kind: fw?.kind, release: g.release_title, reason: d.error || 'Download failed', wantedId: g.wanted_id });
  const eps = g.episode_keys ? JSON.parse(g.episode_keys) : null;
  const ids = eps ? db.prepare(`SELECT id, season, episode FROM wanted_episodes WHERE wanted_id = ?`).all(g.wanted_id).filter((e) => eps.some(([s, n]) => s === e.season && n === e.episode)).map((e) => e.id) : null;
  setTimeout(() => searchWanted(ctx, g.wanted_id, { episodeIds: ids }).catch((e) => log(`Re-search failed: ${e.message}`)), 5000);
};
hooks.onImported = (ctx, d, ok, message) => {
  if (!d.grab_id) return;
  ctx.db.prepare('UPDATE grabs SET status = ?, message = ? WHERE id = ?').run(ok ? 'imported' : 'failed', message || null, d.grab_id);
  if (ok) {
    const g = ctx.db.prepare('SELECT g.*, w.title, w.kind FROM grabs g JOIN wanted w ON w.id = g.wanted_id WHERE g.id = ?').get(d.grab_id);
    if (g) notify(ctx, 'ready', { title: g.title, kind: g.kind, release: g.release_title, quality: g.quality, episodes: g.episode_keys ? JSON.parse(g.episode_keys) : null, wantedId: g.wanted_id });
  }
};
hooks.tmdbFor = (ctx, d) => {
  if (!d.grab_id) return null;
  return ctx.db.prepare('SELECT w.tmdb_id FROM grabs g JOIN wanted w ON w.id = g.wanted_id WHERE g.id = ?').get(d.grab_id)?.tmdb_id || null;
};

// ---------- RSS sync: catch new releases as they appear ----------

export async function rssSync(ctx) {
  const { db, log } = ctx;
  const wanted = db.prepare("SELECT * FROM wanted WHERE monitor != 'none'").all();
  if (!wanted.length || !indexers(db).length) return { grabbed: 0 };
  const byTitle = new Map();
  for (const w of wanted) for (const t of titlesOf(w)) byTitle.set(normTitle(t), [...(byTitle.get(normTitle(t)) || []), w]);
  let grabbed = 0;
  for (const kind of ['movie', 'tv']) {
    const { results } = await askAll(db, (ix) => ix.recent(kind)).catch(() => ({ results: [] }));
    const best = new Map(); // target key → best release
    for (const r of results) {
      const n = normTitle(r.title.replace(/[._]/g, ' '));
      for (const [t, list] of byTitle) {
        if (!n.startsWith(`${t} `)) continue;
        for (const w of list) {
          if ((kind === 'movie') !== (w.kind === 'movie')) continue;
          const st = wantedStatus(db, w, { withEpisodes: w.kind === 'series' });
          const blocklist = blocklistFor(db, w.id);
          if (w.kind === 'movie') {
            if (!['missing', 'upgrade'].includes(st.status)) continue;
            const ev = evaluate(r, { kind: 'movie', titles: titlesOf(w), year: w.year, tmdbId: w.tmdb_id, imdbId: w.imdb_id }, st.profile, { existingRank: st.haveRank, blocklist });
            const key = `m${w.id}`;
            if (ev.accepted && (!best.has(key) || rankReleases([ev, best.get(key).ev], { preferProtocol: preferOf(db) })[0] === ev)) best.set(key, { ev, w, profile: st.profile });
          } else {
            const open = st.episodes.filter((e) => e.status === 'missing' || e.status === 'upgrade');
            for (const s of new Set(open.map((e) => e.season))) {
              const eps = open.filter((e) => e.season === s);
              const maps = mapsFromWanted(st.episodes);
              const ev = evaluate(r, { kind: 'episode', titles: titlesOf(w), season: s, episodes: eps.map((e) => e.episode), tvdbId: w.tvdb_id, seriesType: w.series_type, absolute: maps.absolute, dates: maps.dates }, st.profile, { existingRank: Math.min(...eps.map((e) => e.haveRank)), blocklist });
              if (!ev.accepted) continue;
              const key = `s${w.id}x${s}x${ev.covers.join('-')}`;
              if (!best.has(key) || rankReleases([ev, best.get(key).ev], { preferProtocol: preferOf(db) })[0] === ev) best.set(key, { ev, w, keys: ev.covers.map((n) => [s, n]), profile: st.profile });
            }
          }
        }
      }
    }
    for (const { ev, w, keys, profile } of best.values()) {
      try { if (await offer(ctx, [ev], { wantedId: w.id, episodeKeys: keys || null, profile }) === 'grabbed') grabbed++; } catch (err) { log(`RSS grab failed: ${err.message}`); }
    }
  }
  if (grabbed) log(`RSS sync grabbed ${grabbed} release${grabbed === 1 ? '' : 's'}`);
  return { grabbed };
}

// ---------- schedule ----------

let timers = [];
let busy = false;
async function guarded(fn) { if (busy) return; busy = true; try { await fn(); } finally { busy = false; } }

export function startWanted(ctx) {
  for (const t of timers) clearInterval(t);
  const { db, log } = ctx;
  const rssMins = Math.max(10, Number(process.env.GAWP_RSS_MINUTES || getSetting(db, 'rss_minutes', 30)));
  timers = [
    setInterval(() => processPending(ctx).catch((e) => log(`Held releases: ${e.message}`)), 60_000),
    setInterval(() => guarded(() => rssSync(ctx)).catch((e) => log(`RSS sync failed: ${e.message}`)), rssMins * 60_000),
    // Every 6 hours, search for a handful of missing things (oldest-searched first).
    setInterval(() => guarded(async () => {
      for (const w of db.prepare("SELECT * FROM wanted WHERE monitor != 'none' ORDER BY COALESCE(searched_at, '') LIMIT 10").all()) {
        const st = wantedStatus(db, w);
        if (st.status === 'missing' || st.status === 'upgrade') await searchWanted(ctx, w.id).catch((e) => log(`Search for ${w.title} failed: ${e.message}`));
      }
    }), 6 * 3600_000),
    // Twice a day, refresh shows (new episodes) and release dates.
    setInterval(() => guarded(async () => {
      for (const w of db.prepare("SELECT * FROM wanted WHERE COALESCE(refreshed_at, '') < datetime('now', '-12 hours')").all()) {
        await refreshWanted(ctx, w).catch((e) => log(`Refresh of ${w.title} failed: ${e.message}`));
      }
    }), 3600_000),
  ];
}
