// Quality ladder, profiles, and deciding which releases to grab.
import { parseQuality, parseEpisode, splitTitleYear } from './parser.js';

/** Lowest to highest. */
export const QUALITIES = [
  'SDTV', 'DVD',
  'HDTV-720p', 'WEBRip-720p', 'WEBDL-720p', 'Bluray-720p',
  'HDTV-1080p', 'WEBRip-1080p', 'WEBDL-1080p', 'Bluray-1080p', 'Remux-1080p',
  'HDTV-2160p', 'WEBRip-2160p', 'WEBDL-2160p', 'Bluray-2160p', 'Remux-2160p',
];
export const rank = (key) => QUALITIES.indexOf(key);

const CAM = /\b(cam|camrip|hdcam|hd-?ts|ts|telesync|tc|telecine|hdtc|scr|screener|dvdscr|r5|workprint)\b/i;

/** "The.Film.2020.1080p.WEB-DL.x264" → "WEBDL-1080p". null when it can't tell. */
export function qualityKey(q, title = '') {
  if (CAM.test(title.replace(/[._]/g, ' '))) return 'CAM';
  let res = q.resolution;
  if (res === '1080i') res = '1080p';
  if (res === '576p' || res === '480p') res = 'SD';
  const src = { Remux: 'Remux', BluRay: 'Bluray', 'WEB-DL': 'WEBDL', WEB: 'WEBDL', WEBRip: 'WEBRip', HDTV: 'HDTV', DVD: 'DVD' }[q.source];
  if (!res) {
    if (src === 'DVD') return 'DVD';
    if (src === 'Bluray' || src === 'Remux') return `${src}-1080p`;
    if (src === 'HDTV' || src === 'WEBDL' || src === 'WEBRip') return 'SDTV';
    return null;
  }
  if (res === 'SD') return src === 'DVD' || src === 'Bluray' ? 'DVD' : 'SDTV';
  if (src === 'Remux' && res === '720p') return 'Bluray-720p';
  if (src === 'DVD') return 'DVD';
  return `${src || 'HDTV'}-${res}`; // no source given: treat as the lowest of that resolution
}

export function normTitle(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ').replace(/['’`]/g, '').replace(/[^a-z0-9]+/g, ' ')
    .replace(/^(the|a|an) /, '').trim();
}

/** Things a release can have, by name, so rules can say "HDR" or "Dolby Vision" instead of every spelling. */
export const FORMATS = {
  'Dolby Vision': /\b(dv|dovi|dolby[ .-]?vision)\b/i,
  'HDR10+': /\bhdr10(\+|plus)/i,
  HDR: /\b(hdr|hdr10|hdr10plus|hlg|dv|dovi|dolby[ .-]?vision)\b|\bhdr10\+/i,
  HEVC: /\b(x265|h[ .]?265|hevc)\b/i,
  AV1: /\bav1\b/i,
  'H.264': /\b(x264|h[ .]?264|avc)\b/i,
  Atmos: /\batmos\b/i,
  TrueHD: /\btrue[ .-]?hd\b/i,
  'DTS-HD': /\bdts[ .-]?(hd|ma|x)\b/i,
  '10-bit': /\b10[ .-]?bits?\b/i,
  IMAX: /\bimax\b/i,
  Remux: /\bremux\b/i,
};
const FORMAT_ALIASES = {
  dv: 'Dolby Vision', dovi: 'Dolby Vision', 'dolby vision': 'Dolby Vision', 'hdr10+': 'HDR10+', hdr10plus: 'HDR10+', hdr: 'HDR',
  hevc: 'HEVC', x265: 'HEVC', h265: 'HEVC', 'h.265': 'HEVC', av1: 'AV1', h264: 'H.264', 'h.264': 'H.264', x264: 'H.264', avc: 'H.264',
  atmos: 'Atmos', truehd: 'TrueHD', 'dts-hd': 'DTS-HD', dtshd: 'DTS-HD', 'dts-x': 'DTS-HD', '10bit': '10-bit', '10-bit': '10-bit', imax: 'IMAX', remux: 'Remux',
};
export const formatsOf = (title) => Object.entries(FORMATS).filter(([, re]) => re.test(title.replace(/_/g, ' '))).map(([k]) => k);

/** "Film.2020.1080p.WEB-DL.x264-NTb" → "NTb". */
export function groupOf(title) {
  const t = String(title).replace(/\.(mkv|mp4|avi|nzb|torrent)$/i, '').replace(/\[[^\]]*\]\s*$/, '').trim();
  const m = t.match(/-([A-Za-z0-9][\w.]{1,24})$/);
  return m ? m[1] : null;
}

function words(list) {
  // One per line; commas also separate plain words (but not inside /regex/ lines)
  return String(list || '').split('\n').flatMap((l) => (/^\s*\/.+\/[a-z]*\s*$/.test(l) ? [l] : l.split(','))).map((w) => w.trim()).filter(Boolean);
}
function hasWord(title, word) {
  const t = ` ${title.toLowerCase().replace(/[._\-[\]()]/g, ' ')} `;
  return t.includes(` ${word.toLowerCase()} `) || (word.length > 4 && t.includes(word.toLowerCase()));
}
/** A rule term: plain word, a format name (HDR, Dolby Vision, x265…), "group: NTb", or /regex/. */
export function matchTerm(title, term) {
  const t = term.trim();
  const re = t.match(/^\/(.+)\/([a-z]*)$/);
  if (re) { try { return new RegExp(re[1], re[2].includes('i') ? re[2] : `${re[2]}i`).test(title); } catch { return false; } }
  const g = t.match(/^group\s*:\s*(.+)$/i);
  if (g) return (groupOf(title) || '').toLowerCase() === g[1].trim().toLowerCase();
  const f = FORMAT_ALIASES[t.toLowerCase()];
  if (f) return FORMATS[f].test(title.replace(/_/g, ' '));
  return hasWord(title, t);
}
export function preferredScore(title, preferred) {
  let score = 0;
  for (const line of String(preferred || '').split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^\s*(.+?)\s*=\s*(-?\d+)\s*$/);
    const term = m ? m[1] : line.trim();
    if (matchTerm(title, term)) score += m ? Number(m[2]) : 10;
  }
  return score;
}

export function profileFromRow(row) {
  return {
    id: row.id, name: row.name,
    qualities: JSON.parse(row.qualities), cutoff: row.cutoff, upgrades: !!row.upgrades,
    mustContain: row.must_contain, mustNotContain: row.must_not_contain, preferred: row.preferred,
    minSeeders: row.min_seeders, maxMovieGb: row.max_movie_gb, maxEpisodeGb: row.max_episode_gb,
    minMovieGb: row.min_movie_gb ?? null, minEpisodeGb: row.min_episode_gb ?? null, minScore: row.min_score ?? null,
  };
}

const sameTitle = (a, names) => names.filter(Boolean).some((n) => normTitle(n) === normTitle(a));

/**
 * Decide on one release.
 * target: { kind: 'movie', titles, year, tmdbId, imdbId }
 *       | { kind: 'episode', titles, season, episodes: [n…], tvdbId }   (episodes = the ones we want)
 *       | { kind: 'season', titles, season, episodes: [n…] }          (a pack is fine for these)
 * ctx: { existingRank (-1 if none), blocklist: Set of titles/guids, grabbed: Set }
 */
export function evaluate(release, target, profile, ctx = {}) {
  const reasons = [];
  const title = release.title;
  const q = parseQuality(title);
  const key = qualityKey(q, title);
  let covers = null; // episodes this release contains

  if (target.kind === 'movie') {
    const idMatch = (target.tmdbId && release.tmdbId === target.tmdbId) || (target.imdbId && release.imdbId === target.imdbId);
    const { title: t, year } = splitTitleYear(title);
    if (!idMatch) {
      if (!sameTitle(t, target.titles)) reasons.push(`Not ${target.titles[0]}`);
      else if (year && target.year && Math.abs(year - target.year) > 1) reasons.push(`Wrong year (${year})`);
    }
    if (release.tmdbId && target.tmdbId && release.tmdbId !== target.tmdbId) reasons.push('A different film with the same name');
  } else {
    const p = parseEpisode(`/x/${title.replace(/\//g, ' ')}.mkv`, '/x');
    const idMatch = target.tvdbId && release.tvdbId === target.tvdbId;
    // Daily shows are named by date and anime by absolute number: turn those into season + episode.
    let mapped = null;
    if (p.airDate && target.dates) {
      mapped = target.dates.get(p.airDate);
      if (!mapped) reasons.push(`No episode aired on ${p.airDate}`);
    } else if (p.absolute != null && target.absolute && (target.seriesType === 'anime' || !/\bS\d/i.test(title))) {
      mapped = target.absolute.get(p.absolute) || null;
      if (!mapped && target.seriesType === 'anime') reasons.push(`No episode ${p.absolute}`);
    }
    if (mapped) { p.season = mapped[0]; p.episodes = [mapped[1]]; }
    // Packs ("Show.S02.720p") have no episode marker, so cut the show name at the season.
    const showName = p.episodes.length || p.airDate ? p.seriesTitle
      : splitTitleYear(title.replace(/[ ._-](S\d{1,2}(?!\d|E\d)|season[ ._-]?\d+|series[ ._-]?\d+|complete)\b.*$/i, '')).title;
    if (!idMatch && !sameTitle(showName, target.titles)) reasons.push(`Not ${target.titles[0]}`);
    const packSeason = !p.episodes.length ? Number((title.match(/\bS(\d{1,2})(?!\d|E\d)/i) || title.match(/\bseason[ ._-]?(\d{1,2})\b/i) || [])[1]) : null;
    if (p.episodes.length) {
      covers = p.episodes;
      if (p.season !== target.season) reasons.push(`Wrong season (${p.season})`);
      else if (!covers.some((e) => target.episodes.includes(e))) reasons.push(`Wrong episode (E${covers.join('-E')})`);
    } else if (Number.isFinite(packSeason)) {
      if (target.kind !== 'season') reasons.push('Whole-season pack');
      else if (packSeason !== target.season) reasons.push(`Wrong season (${packSeason})`);
      covers = target.episodes;
    } else if (!p.airDate) {
      reasons.push('Can’t tell which episode this is');
    }
  }

  if (key === 'CAM') reasons.push('Cinema recording (cam/telesync)');
  else if (!key) reasons.push('Can’t tell the quality');
  else if (!profile.qualities.includes(key)) reasons.push(`${key} isn’t in the “${profile.name}” profile`);

  const r = rank(key);
  if (ctx.existingRank != null && ctx.existingRank >= 0 && key) {
    if (!profile.upgrades) reasons.push('Already in the library, and upgrades are off');
    else if (ctx.existingRank >= rank(profile.cutoff)) reasons.push(`What you have already meets the cutoff (${profile.cutoff})`);
    else if (r <= ctx.existingRank) reasons.push(`Not better than what you have (${QUALITIES[ctx.existingRank]})`);
  }

  for (const w of words(profile.mustNotContain)) if (matchTerm(title, w)) reasons.push(`Contains “${w}”`);
  const must = words(profile.mustContain);
  if (must.length && !must.some((w) => matchTerm(title, w))) reasons.push(`Doesn’t contain ${must.map((w) => `“${w}”`).join(' or ')}`);
  const score = preferredScore(title, profile.preferred);
  if (profile.minScore != null && score < profile.minScore) reasons.push(`Scores ${score}, below the minimum of ${profile.minScore}`);

  if (release.protocol === 'torrent' && release.seeders != null && release.seeders < (profile.minSeeders ?? 1)) {
    reasons.push(release.seeders === 0 ? 'No seeders' : `Only ${release.seeders} seeder${release.seeders === 1 ? '' : 's'}`);
  }
  const gb = (release.size || 0) / 1e9;
  if (target.kind === 'movie') {
    if (profile.maxMovieGb && gb > profile.maxMovieGb) reasons.push(`Too big (${gb.toFixed(1)} GB)`);
    if (release.size && profile.minMovieGb && gb < profile.minMovieGb) reasons.push(`Too small (${gb.toFixed(1)} GB)`);
    if (release.size && gb < 0.2) reasons.push('Suspiciously small for a film');
  } else if (covers?.length) {
    const per = gb / covers.length;
    if (profile.maxEpisodeGb && per > profile.maxEpisodeGb) reasons.push(`Too big (${per.toFixed(1)} GB an episode)`);
    if (release.size && profile.minEpisodeGb && per < profile.minEpisodeGb) reasons.push(`Too small (${per.toFixed(2)} GB an episode)`);
  }
  if (ctx.blocklist?.has(release.guid) || ctx.blocklist?.has(title)) reasons.push('Blocklisted after it failed before');
  if (/\.(exe|scr|bat|lnk|zipx)\b/i.test(title)) reasons.push('Looks like a program, not a video');

  return {
    ...release,
    quality: key,
    rank: r,
    proper: !!q.proper,
    preferred: score,
    formats: formatsOf(title),
    group: groupOf(title),
    covers,
    accepted: reasons.length === 0,
    reasons,
  };
}

/** Best first: quality, then the preferred protocol (delay settings), score, PROPER/REPACK, seeders, newest. */
export function rankReleases(list, { preferProtocol = null } = {}) {
  const pp = (r) => (preferProtocol && r.protocol === preferProtocol ? 1 : 0);
  return [...list].sort((a, b) =>
    (b.accepted - a.accepted)
    || (b.rank - a.rank)
    || (pp(b) - pp(a))
    || (b.preferred - a.preferred)
    || (b.proper - a.proper)
    || ((b.seeders ?? 50) - (a.seeders ?? 50))
    || (Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0)));
}
