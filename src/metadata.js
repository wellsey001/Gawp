// Fetches metadata from TMDB and writes it onto items.
import { Tmdb, TmdbError, pickBest } from './tmdb.js';
import { episodeList, byAbsolute, byDate } from './numbering.js';
import { getSetting, tx, sortTitle } from './db.js';
import { scanState } from './scanner.js';

export function tmdbClient(db) {
  return new Tmdb({
    apiKey: getSetting(db, 'tmdb_api_key', process.env.TMDB_API_KEY || ''),
    language: getSetting(db, 'metadata_language', 'en-GB'),
    region: getSetting(db, 'metadata_region', 'GB'),
  });
}

const tmdbImg = (p) => (p ? `tmdb:${p}` : null);
const isLocal = (v) => typeof v === 'string' && v.startsWith('local:');
const year = (d) => (d ? Number(d.slice(0, 4)) : null);
const json = (v) => (v == null ? null : JSON.stringify(v));

/** Match and fill every pending movie/series in a library. */
export async function refreshPending(ctx, libraryId) {
  const { db, log } = ctx;
  const tmdb = tmdbClient(db);
  const pending = db.prepare(`SELECT * FROM items WHERE library_id = ? AND type IN ('movie','series') AND match_status = 'pending' ORDER BY id`).all(libraryId);
  // Series that are already matched but have new episodes still need their episode details filled.
  const seriesWithNewEpisodes = db.prepare(`SELECT DISTINCT s.* FROM items s JOIN items e ON e.series_id = s.id
      WHERE s.library_id = ? AND s.type = 'series' AND s.match_status IN ('matched','locked') AND e.type = 'episode' AND e.match_status = 'pending'`).all(libraryId);
  const work = [...pending, ...seriesWithNewEpisodes];
  if (!work.length) return;
  if (!tmdb.configured) {
    scanState.errors.push('No TMDB API key set, so no posters or descriptions yet. Add one in Settings, then scan again.');
    return;
  }
  scanState.total = work.length;
  scanState.done = 0;
  let stop = false;
  const workers = Array.from({ length: 4 }, async () => {
    while (work.length && !stop) {
      const item = work.shift();
      try {
        if (item.type === 'movie') await refreshMovie(db, tmdb, item);
        else await refreshSeries(db, tmdb, item);
      } catch (err) {
        if (err instanceof TmdbError && (err.status === 401 || err.status === 0)) {
          stop = true;
          scanState.errors.push(err.message);
        } else {
          scanState.errors.push(`Metadata for "${item.title}": ${err.message}`);
          log(err.stack || String(err));
        }
      }
      scanState.done++;
    }
  });
  await Promise.all(workers);
}

async function resolveId(tmdb, item, kind) {
  if (item.tmdb_id) return item.tmdb_id;
  const parsed = item.parsed ? JSON.parse(item.parsed) : {};
  const ids = parsed.ids || {};
  if (ids.imdb || ids.tvdb || item.imdb_id || item.tvdb_id) {
    const found = ids.imdb || item.imdb_id
      ? await tmdb.findByExternal(ids.imdb || item.imdb_id, 'imdb_id')
      : await tmdb.findByExternal(ids.tvdb || item.tvdb_id, 'tvdb_id');
    const hit = kind === 'movie' ? found?.movie_results?.[0] : found?.tv_results?.[0];
    if (hit) return hit.id;
  }
  const title = parsed.title || item.title;
  const y = parsed.year || item.year;
  const search = kind === 'movie' ? (q, yy) => tmdb.searchMovie(q, yy) : (q, yy) => tmdb.searchTv(q, yy);
  let res = await search(title, y);
  let best = pickBest(res?.results, title, y, kind);
  if (!best && y) {
    res = await search(title);
    best = pickBest(res?.results, title, y, kind);
  }
  // "The Office (US)" → try "The Office" too
  if (!best && /\(.*\)$/.test(title)) {
    const short = title.replace(/\s*\(.*\)$/, '');
    res = await search(short, y);
    best = pickBest(res?.results, short, y, kind);
  }
  return best?.id ?? null;
}

function certification(details, region, kind) {
  const regions = [region, 'GB', 'US'];
  if (kind === 'movie') {
    const list = details.release_dates?.results || [];
    for (const r of regions) {
      const entry = list.find((x) => x.iso_3166_1 === r);
      const cert = entry?.release_dates?.map((d) => d.certification).find(Boolean);
      if (cert) return cert;
    }
  } else {
    const list = details.content_ratings?.results || [];
    for (const r of regions) {
      const cert = list.find((x) => x.iso_3166_1 === r)?.rating;
      if (cert) return cert;
    }
  }
  return null;
}

function people(details) {
  const crew = (details.credits?.crew || []).filter((c) => c.job === 'Director').slice(0, 2)
    .map((c) => ({ name: c.name, role: 'Director', profile: c.profile_path || null }));
  const creators = (details.created_by || []).slice(0, 2).map((c) => ({ name: c.name, role: 'Creator', profile: c.profile_path || null }));
  const cast = (details.credits?.cast || []).slice(0, 20)
    .map((c) => ({ name: c.name, character: c.character || null, profile: c.profile_path || null }));
  return [...crew, ...creators, ...cast];
}

const pickLogo = (details) => details.images?.logos?.find((l) => l.iso_639_1 === 'en')?.file_path || details.images?.logos?.[0]?.file_path || null;

export async function refreshMovie(db, tmdb, item) {
  const id = await resolveId(tmdb, item, 'movie');
  if (!id) {
    db.prepare("UPDATE items SET match_status = 'unmatched', updated_at = datetime('now') WHERE id = ?").run(item.id);
    return false;
  }
  const d = await tmdb.movie(id);
  if (!d) {
    db.prepare("UPDATE items SET match_status = 'unmatched', tmdb_id = NULL WHERE id = ?").run(item.id);
    return false;
  }
  db.prepare(`UPDATE items SET
      title = ?, sort_title = ?, original_title = ?, year = ?, overview = ?, tagline = ?, runtime = COALESCE(?, runtime),
      rating = ?, certification = ?, genres = ?, people = ?, studios = ?, tmdb_id = ?, imdb_id = ?,
      poster = ?, backdrop = ?, logo = ?, air_date = ?, match_status = CASE WHEN match_status = 'locked' THEN 'locked' ELSE 'matched' END,
      updated_at = datetime('now')
    WHERE id = ?`).run(
    d.title, sortTitle(d.title), d.original_title !== d.title ? d.original_title : null, year(d.release_date),
    d.overview || null, d.tagline || null, d.runtime || null, d.vote_average || null, certification(d, tmdb.region, 'movie'),
    json((d.genres || []).map((g) => g.name)), json(people(d)), json((d.production_companies || []).slice(0, 4).map((c) => c.name)),
    d.id, d.imdb_id || d.external_ids?.imdb_id || null,
    isLocal(item.poster) ? item.poster : tmdbImg(d.poster_path), isLocal(item.backdrop) ? item.backdrop : tmdbImg(d.backdrop_path),
    pickLogo(d) ? tmdbImg(pickLogo(d)) : null, d.release_date || null, item.id,
  );
  return true;
}

export async function refreshSeries(db, tmdb, item) {
  const id = await resolveId(tmdb, item, 'tv');
  if (!id) {
    db.prepare("UPDATE items SET match_status = 'unmatched', updated_at = datetime('now') WHERE id = ?").run(item.id);
    return false;
  }
  const d = await tmdb.tv(id);
  if (!d) {
    db.prepare("UPDATE items SET match_status = 'unmatched', tmdb_id = NULL WHERE id = ?").run(item.id);
    return false;
  }
  db.prepare(`UPDATE items SET
      title = ?, sort_title = ?, original_title = ?, year = ?, overview = ?, tagline = ?, runtime = ?,
      rating = ?, certification = ?, genres = ?, people = ?, studios = ?, status = ?, tmdb_id = ?, imdb_id = ?, tvdb_id = ?,
      poster = ?, backdrop = ?, logo = ?, air_date = ?, match_status = CASE WHEN match_status = 'locked' THEN 'locked' ELSE 'matched' END,
      updated_at = datetime('now')
    WHERE id = ?`).run(
    d.name, sortTitle(d.name), d.original_name !== d.name ? d.original_name : null, year(d.first_air_date),
    d.overview || null, d.tagline || null, d.episode_run_time?.[0] || null, d.vote_average || null, certification(d, tmdb.region, 'tv'),
    json((d.genres || []).map((g) => g.name)), json(people(d)), json((d.networks || []).slice(0, 3).map((n) => n.name)), d.status || null,
    d.id, d.external_ids?.imdb_id || null, d.external_ids?.tvdb_id || null,
    isLocal(item.poster) ? item.poster : tmdbImg(d.poster_path), isLocal(item.backdrop) ? item.backdrop : tmdbImg(d.backdrop_path),
    pickLogo(d) ? tmdbImg(pickLogo(d)) : null, d.first_air_date || null, item.id,
  );

  // Fill in the seasons and episodes we actually have.
  const tmdbSeasons = new Set((d.seasons || []).map((s) => s.season_number));
  const seasons = db.prepare("SELECT * FROM items WHERE series_id = ? AND type = 'season'").all(item.id);
  for (const season of seasons) {
    if (!tmdbSeasons.has(season.season_number)) continue; // e.g. daily shows stored by year
    const s = await tmdb.season(d.id, season.season_number);
    if (!s) continue;
    tx(db, () => {
      db.prepare(`UPDATE items SET title = ?, overview = ?, poster = COALESCE(?, poster), air_date = ?, tmdb_id = ?, match_status = 'matched' WHERE id = ?`)
        .run(s.name || season.title, s.overview || null, tmdbImg(s.poster_path), s.air_date || null, s.id, season.id);
      const byNumber = new Map((s.episodes || []).map((e) => [e.episode_number, e]));
      const eps = db.prepare("SELECT * FROM items WHERE parent_id = ? AND type = 'episode'").all(season.id);
      for (const ep of eps) {
        const e = byNumber.get(ep.episode_number);
        if (!e) { db.prepare("UPDATE items SET match_status = 'unmatched' WHERE id = ?").run(ep.id); continue; }
        db.prepare(`UPDATE items SET title = ?, overview = ?, still = ?, air_date = ?, runtime = COALESCE(?, runtime), rating = ?, tmdb_id = ?,
                    people = ?, match_status = 'matched', updated_at = datetime('now') WHERE id = ?`)
          .run(e.name || ep.title, e.overview || null, tmdbImg(e.still_path), e.air_date || null, e.runtime || null, e.vote_average || null, e.id,
            json([...(e.crew || []).filter((c) => c.job === 'Director').slice(0, 1).map((c) => ({ name: c.name, role: 'Director', profile: c.profile_path || null })),
              ...(e.guest_stars || []).slice(0, 8).map((c) => ({ name: c.name, character: c.character || null, profile: c.profile_path || null }))]),
            ep.id);
      }
    });
  }
  await renumber(db, tmdb, d, item).catch(() => {});
  db.prepare("UPDATE items SET match_status = 'matched' WHERE series_id = ? AND type IN ('season','episode') AND match_status = 'pending'").run(item.id);
  return true;
}

/** Manual "Identify": search TMDB for candidates. */
export async function searchCandidates(db, item, query, y) {
  const tmdb = tmdbClient(db);
  const kind = item.type === 'movie' ? 'movie' : 'tv';
  const res = kind === 'movie' ? await tmdb.searchMovie(query, y) : await tmdb.searchTv(query, y);
  return (res?.results || []).slice(0, 12).map((r) => ({
    tmdbId: r.id,
    title: r.title || r.name,
    year: year(r.release_date || r.first_air_date),
    overview: r.overview,
    poster: r.poster_path || null,
  }));
}

/** Manual "Identify": apply a chosen TMDB id and lock the match so rescans keep it. */
export async function identify(db, item, tmdbId) {
  const tmdb = tmdbClient(db);
  db.prepare("UPDATE items SET tmdb_id = ?, match_status = 'locked' WHERE id = ?").run(tmdbId, item.id);
  const fresh = db.prepare('SELECT * FROM items WHERE id = ?').get(item.id);
  if (fresh.type === 'series') {
    db.prepare("UPDATE items SET match_status = 'pending' WHERE series_id = ?").run(item.id);
    return refreshSeries(db, tmdb, fresh);
  }
  return refreshMovie(db, tmdb, fresh);
}

/**
 * Files named by date (daily shows) or by absolute number (anime) don't fit TMDB's seasons straight away.
 * Move those episodes to the season and episode TMDB uses, then fill in their details.
 */
async function renumber(db, tmdb, d, series) {
  const tmdbSeasons = new Set((d.seasons || []).map((s) => s.season_number));
  const loose = db.prepare(`SELECT e.*, s.season_number AS sn FROM items e JOIN items s ON s.id = e.parent_id
                            WHERE e.series_id = ? AND e.type = 'episode' AND e.match_status IN ('unmatched', 'pending')`).all(series.id)
    .filter((e) => e.match_status === 'unmatched' || !tmdbSeasons.has(e.sn));
  if (!loose.length) return;
  const list = await episodeList(tmdb, d.id, d);
  const seasonCache = new Map();
  for (const ep of loose) {
    let parsed = {};
    try { parsed = JSON.parse(ep.parsed || '{}'); } catch { /* old rows */ }
    const date = parsed.airDate || (ep.episode_number == null ? ep.air_date : null);
    const hit = date ? (byDate(list, date).length === 1 ? byDate(list, date)[0] : null)
      : byAbsolute(list, parsed.absolute ?? ep.episode_number);
    if (!hit) continue;
    let s = db.prepare("SELECT id FROM items WHERE series_id = ? AND type = 'season' AND season_number = ?").get(series.id, hit.season);
    if (!s) {
      s = { id: Number(db.prepare(`INSERT INTO items (library_id, type, parent_id, series_id, title, sort_title, season_number, match_status)
                                   VALUES (?, 'season', ?, ?, ?, ?, ?, 'matched')`).run(series.library_id, series.id, series.id, `Season ${hit.season}`, String(hit.season).padStart(4, '0'), hit.season).lastInsertRowid) };
    }
    const already = db.prepare("SELECT id FROM items WHERE series_id = ? AND type = 'episode' AND season_number = ? AND episode_number = ? AND id != ?").get(series.id, hit.season, hit.episode, ep.id);
    let target = ep.id;
    if (already) {
      db.prepare('UPDATE OR IGNORE file_items SET item_id = ? WHERE item_id = ?').run(already.id, ep.id);
      db.prepare('DELETE FROM items WHERE id = ?').run(ep.id);
      target = already.id;
    } else {
      db.prepare('UPDATE items SET parent_id = ?, season_number = ?, episode_number = ?, sort_title = ? WHERE id = ?').run(s.id, hit.season, hit.episode, String(hit.episode).padStart(5, '0'), ep.id);
    }
    if (!seasonCache.has(hit.season)) seasonCache.set(hit.season, await tmdb.season(d.id, hit.season).catch(() => null));
    const e = seasonCache.get(hit.season)?.episodes?.find((x) => x.episode_number === hit.episode);
    if (e) {
      db.prepare(`UPDATE items SET title = ?, overview = ?, still = ?, air_date = ?, runtime = COALESCE(?, runtime), rating = ?, tmdb_id = ?, match_status = 'matched', updated_at = datetime('now') WHERE id = ?`)
        .run(e.name || `Episode ${hit.episode}`, e.overview || null, tmdbImg(e.still_path), e.air_date || null, e.runtime || null, e.vote_average || null, e.id, target);
    }
  }
  // Seasons left with nothing in them (the made-up "2026" season of a daily show, say)
  db.prepare(`DELETE FROM items WHERE series_id = ? AND type = 'season' AND NOT EXISTS (SELECT 1 FROM items e WHERE e.parent_id = items.id)`).run(series.id);
}
