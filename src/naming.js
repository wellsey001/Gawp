// Folder and file naming for imports, plus quality ranking for upgrades.

export const DEFAULT_NAMING = {
  movieFolder: '{Title} ({Year}) [tmdbid-{TmdbId}]',
  movieFile: '{Title} ({Year}) - {Quality}',
  seriesFolder: '{Series} ({Year}) [tmdbid-{TmdbId}]',
  seasonFolder: 'Season {Season:00}',
  episodeFile: '{Series} - S{Season:00}E{Episode:00} - {EpisodeTitle} [{Quality}]',
};

export const TOKENS = {
  movie: ['Title', 'Year', 'Quality', 'Resolution', 'Source', 'Codec', 'TmdbId', 'ImdbId', 'Edition'],
  episode: ['Series', 'Year', 'Season', 'Episode', 'EpisodeTitle', 'Quality', 'Resolution', 'Source', 'Codec', 'TmdbId', 'AirDate'],
};

/** Make a string safe as one path segment on Linux, Windows (SMB shares) and macOS. */
export function sanitize(s) {
  return String(s ?? '')
    .replace(/: /g, ' - ')
    .replace(/:/g, '-')
    .replace(/[<>"|?*\\/\u0000-\u001f]/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '')
    .slice(0, 200);
}

/**
 * Fill a template. Supports {Token} and zero-padding with {Token:00}.
 * Empty tokens take their surrounding brackets and separators with them:
 *   "{Title} ({Year})" with no year → "Title"
 */
export function render(template, values) {
  let out = template.replace(/\{(\w+)(?::(0+))?\}/g, (_, key, pad) => {
    const v = values[key];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) return '\u0000';
    if (Array.isArray(v)) return v.map((n) => (pad ? String(n).padStart(pad.length, '0') : n)).join(pad ? `-E` : '-');
    return pad && /^\d+$/.test(String(v)) ? String(v).padStart(pad.length, '0') : String(v);
  });
  // Drop brackets that only held an empty token, then any separator left dangling next to it.
  out = out.replace(/[([{][^()[\]{}]*\u0000[^()[\]{}]*[)\]}]/g, '\u0000');
  out = out.replace(/\s*[-–]\s*\u0000/g, '').replace(/\u0000\s*[-–]\s*/g, '').replace(/\u0000/g, '');
  return out.replace(/\s{2,}/g, ' ').trim();
}

/** Multi-episode files get "S01E01-E02" — handled by passing an array for {Episode}. */
export function episodeValues({ series, year, season, episodes, titles, quality, tmdbId, airDate }) {
  const uniqueTitles = [...new Set((titles || []).filter(Boolean))];
  // "Part 1"/"Part 2" style pairs collapse to the shared title.
  let episodeTitle = uniqueTitles.join(' + ');
  if (uniqueTitles.length > 1) {
    const stripped = uniqueTitles.map((t) => t.replace(/\s*\(?(part|pt\.?)\s*\d+\)?$/i, ''));
    if (stripped.every((t) => t === stripped[0])) episodeTitle = stripped[0];
  }
  return {
    Series: series, Year: year, Season: season,
    Episode: episodes.length > 1 ? episodes : episodes[0],
    EpisodeTitle: episodeTitle || null,
    TmdbId: tmdbId, AirDate: airDate,
    ...qualityValues(quality),
  };
}

export function qualityValues(q = {}) {
  const res = q.resolution || null;
  const src = { Remux: 'Remux', BluRay: 'Bluray', 'WEB-DL': 'WEBDL', WEBRip: 'WEBRip', WEB: 'WEBDL', HDTV: 'HDTV', DVD: 'DVD' }[q.source] || null;
  const label = src && res ? (src === 'Remux' ? `Remux-${res}` : `${src}-${res}`) : src || res || null;
  return { Quality: label, Resolution: res, Source: q.source || null, Codec: q.codec || null };
}

// ---------- quality ranking ----------

const RES_RANK = { '480p': 1, SD: 1, '576p': 2, '720p': 3, '1080i': 4, '1080p': 5, '2160p': 7, '4K': 7 };
const SRC_RANK = { DVD: 1, HDTV: 2, WEBRip: 3, WEB: 4, 'WEB-DL': 4, BluRay: 5, Remux: 6 };

/**
 * A comparable score for a file. Resolution matters most, then source, then a small nudge for
 * PROPER/REPACK. Probe data (real resolution) beats what the filename claims.
 */
export function qualityScore(quality = {}, probe = null) {
  let res = quality.resolution;
  const h = probe?.video?.height;
  const w = probe?.video?.width;
  if (w && h) res = w >= 3200 || h >= 2000 ? '2160p' : w >= 1800 || h >= 1000 ? '1080p' : w >= 1200 || h >= 700 ? '720p' : '480p';
  return (RES_RANK[res] || 0) * 100 + (SRC_RANK[quality.source] || 0) * 10 + (quality.proper ? 1 : 0);
}
