// Anime and daily shows: turn "episode 105" or "2026-12-04" into the season and episode TMDB uses.

const cache = new Map(); // tmdb show id → { at, list }

/** Every regular episode of a show, in order: [{ season, episode, airDate, title }]. Specials left out. */
export async function episodeList(tmdb, showId, details = null) {
  const hit = cache.get(showId);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.list;
  const d = details || await tmdb.tv(showId);
  if (!d) return [];
  const list = [];
  for (const s of (d.seasons || []).filter((x) => x.season_number > 0).sort((a, b) => a.season_number - b.season_number)) {
    const full = await tmdb.season(showId, s.season_number).catch(() => null);
    for (const e of (full?.episodes || []).sort((a, b) => a.episode_number - b.episode_number)) {
      list.push({ season: s.season_number, episode: e.episode_number, airDate: e.air_date || null, title: e.name || null });
    }
  }
  cache.set(showId, { at: Date.now(), list });
  return list;
}

/** Absolute number (1-based, specials excluded) → { season, episode }. */
export const byAbsolute = (list, n) => (n >= 1 && n <= list.length ? list[n - 1] : null);

/** Air date → the episode(s) that aired that day. */
export const byDate = (list, date) => list.filter((e) => e.airDate === date);

/** Same, from the wanted list's own episode table (no TMDB call). */
export function mapsFromWanted(episodes) {
  const regular = episodes.filter((e) => e.season > 0).sort((a, b) => a.season - b.season || a.episode - b.episode);
  const absolute = new Map(regular.map((e, i) => [i + 1, [e.season, e.episode]]));
  const dates = new Map();
  for (const e of regular) if (e.air_date) dates.set(e.air_date, dates.has(e.air_date) ? null : [e.season, e.episode]); // two on one day: ambiguous
  const toAbsolute = new Map(regular.map((e, i) => [`${e.season}x${e.episode}`, i + 1]));
  return { absolute, dates, toAbsolute };
}
