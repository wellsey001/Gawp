// Filename / folder parsing for movies and TV episodes.
// Pure functions, no I/O — easy to unit test.

import path from 'node:path';

export const VIDEO_EXTENSIONS = new Set([
  '.mkv', '.mp4', '.m4v', '.avi', '.mov', '.wmv', '.ts', '.m2ts', '.webm', '.mpg', '.mpeg', '.flv', '.ogv',
]);

const EXTRAS_FOLDERS = /^(extras?|featurettes?|behind the scenes|deleted scenes|interviews|scenes|shorts|trailers?|samples?|other)$/i;

// Words that mark the end of the "title" part of a scene-style release name.
const STOP_TOKENS = /\b(2160p|1080p|1080i|720p|576p|480p|4k|uhd|bluray|blu-ray|bdrip|brrip|remux|web[- .]?dl|webrip|web|hdtv|dvdrip|dvd|hdrip|x264|x265|h\.?264|h\.?265|hevc|av1|xvid|divx|10bit|hdr10?|dv|dovi|proper|repack|extended|unrated|directors?[ .]cut|imax|multi|dual[ .]audio)\b/i;

export function isVideoFile(filePath) {
  return VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/** True for samples, trailers and files inside "Extras"-style folders. */
export function isExtra(filePath, libraryRoot = '') {
  const rel = libraryRoot ? path.relative(libraryRoot, filePath) : filePath;
  const parts = rel.split(/[\\/]/);
  const base = path.basename(filePath, path.extname(filePath));
  if (/(^|[ ._-])(sample|trailer)$/i.test(base) || /^sample[ ._-]/i.test(base)) return true;
  return parts.slice(0, -1).some((p) => EXTRAS_FOLDERS.test(p));
}

/** Pull ids out of Jellyfin/Radarr/Sonarr style tags: [tmdbid-603], {tmdb-603}, [tvdbid=123], {imdb-tt0133093} */
export function extractIds(text) {
  const ids = {};
  const re = /[[{(]\s*(tmdb|tmdbid|tvdb|tvdbid|imdb|imdbid)\s*[-=:]\s*([a-z0-9]+)\s*[\]})]/gi;
  let m;
  while ((m = re.exec(text))) {
    const key = m[1].toLowerCase().replace(/id$/, '');
    ids[key] = key === 'imdb' ? m[2] : Number(m[2]);
  }
  return ids;
}

function stripIdTags(text) {
  return text.replace(/[[{(]\s*(tmdb|tmdbid|tvdb|tvdbid|imdb|imdbid)\s*[-=:]\s*[a-z0-9]+\s*[\]})]/gi, ' ');
}

/** Turn "The.Matrix_Reloaded" into "The Matrix Reloaded". Keeps dots in initialisms like "S.W.A.T." */
export function cleanTitle(raw) {
  let t = stripIdTags(raw);
  t = t.replace(/\[[^\]]*\]/g, ' '); // [anything] (group tags, hashes)
  t = t.replace(/_/g, ' ');
  // Dot-separated scene names → spaces, but keep initialisms like S.W.A.T. or Mr.
  if (/\w\.\w/.test(t)) {
    const keep = [];
    t = t.replace(/\b(?:[A-Za-z]\.){2,}|\b(?:Mr|Mrs|Ms|Dr|St|Jr|Vol)\.(?=\s|\.|$)/g, (s) => {
      keep.push(s.endsWith('.') ? s : s);
      return `\u0000${keep.length - 1}\u0000`;
    });
    t = t.replace(/\./g, ' ');
    t = t.replace(/\u0000(\d+)\u0000/g, (_, i) => keep[Number(i)]);
  }
  t = t.replace(/\(\s*\)/g, ' ');
  t = t.replace(/\s+-\s*$/, '');
  t = t.replace(/\s{2,}/g, ' ').trim();
  if (/\b(?:[A-Za-z]\.){2,}$/.test(t)) t = t.replace(/[\s\-–:,]+$/, '').trim();
  else t = t.replace(/[\s\-–:,.]+$/, '').trim();
  return t;
}

export function parseQuality(name) {
  name = name.replace(/_/g, ' '); // underscores are separators in release names
  const q = {};
  const res = name.match(/\b(2160p|1080p|1080i|720p|576p|480p)\b/i) || (/\b(4k|uhd)\b/i.test(name) ? ['2160p'] : null);
  if (res) q.resolution = res[0].toLowerCase().replace('4k', '2160p').replace('uhd', '2160p');
  if (/\bremux\b/i.test(name)) q.source = 'Remux';
  else if (/\b(blu-?ray|bdrip|brrip|bd)\b/i.test(name)) q.source = 'BluRay';
  else if (/\bweb[- .]?dl\b/i.test(name)) q.source = 'WEB-DL';
  else if (/\bwebrip\b/i.test(name)) q.source = 'WEBRip';
  else if (/\bweb\b/i.test(name)) q.source = 'WEB';
  else if (/\bhdtv\b/i.test(name)) q.source = 'HDTV';
  else if (/\bdvd(rip)?\b/i.test(name)) q.source = 'DVD';
  if (/\b(x265|h\.?265|hevc)\b/i.test(name)) q.codec = 'HEVC';
  else if (/\b(x264|h\.?264|avc)\b/i.test(name)) q.codec = 'H.264';
  else if (/\bav1\b/i.test(name)) q.codec = 'AV1';
  else if (/\bxvid\b/i.test(name)) q.codec = 'XviD';
  if (/\b(dv|dovi|dolby[ .]?vision)\b/i.test(name)) q.hdr = 'Dolby Vision';
  else if (/\bhdr10\+|hdr10plus\b/i.test(name)) q.hdr = 'HDR10+';
  else if (/\bhdr(10)?\b/i.test(name)) q.hdr = 'HDR';
  if (/\b(proper|repack)\b/i.test(name)) q.proper = true;
  const group = name.match(/-([A-Za-z0-9]+)(?:\[[^\]]+\])?$/);
  if (group && STOP_TOKENS.test(name) && !/^(dl|rip)$/i.test(group[1])) q.group = group[1];
  return q;
}

const YEAR_RE = /(?:^|[^\d])((?:19|20)\d{2})(?![\dp])/g;

/** Split "Title (Year) extra tokens" into title + year. Picks the last plausible year after the start. */
export function splitTitleYear(raw) {
  const s = stripIdTags(raw);
  const maxYear = new Date().getFullYear() + 2;
  // "Title (2021)" is the Jellyfin/Radarr convention, so a year in brackets always wins,
  // even if the title contains words like "Remux" or "HEVC".
  const bracketed = s.match(/^(.+?)[\s_]*\(((?:18|19|20)\d{2})\)/);
  if (bracketed && Number(bracketed[2]) >= 1888 && Number(bracketed[2]) <= maxYear) {
    const title = cleanTitle(bracketed[1]);
    if (title) return { title, year: Number(bracketed[2]) };
  }
  const candidates = [];
  let m;
  YEAR_RE.lastIndex = 0;
  while ((m = YEAR_RE.exec(s))) {
    const year = Number(m[1]);
    const idx = m.index + m[0].indexOf(m[1]);
    if (year >= 1888 && year <= maxYear && idx > 0) candidates.push({ year, idx });
  }
  // Title ends at the year, or at the first scene token, whichever is earlier-but-sensible.
  const stop = s.search(STOP_TOKENS);
  let chosen = null;
  for (const c of candidates) {
    if (stop === -1 || c.idx < stop) chosen = c; // last year before quality tokens
  }
  if (!chosen && candidates.length && stop === -1) chosen = candidates[candidates.length - 1];
  let titlePart;
  if (chosen) titlePart = s.slice(0, chosen.idx);
  else if (stop > 0) titlePart = s.slice(0, stop);
  else titlePart = s;
  titlePart = titlePart.replace(/[([{]\s*$/, '');
  return { title: cleanTitle(titlePart), year: chosen ? chosen.year : null };
}

function isGenericFolder(name) {
  return /^(movies?|films?|media|downloads?|complete|video|videos|tv|shows?|series)$/i.test(name);
}

/**
 * Parse a movie file. Uses the parent folder name when it looks like "Title (Year)",
 * because folders are usually cleaner than release filenames.
 */
export function parseMovie(filePath, libraryRoot = '') {
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  const parentDir = path.dirname(filePath);
  const parent = path.basename(parentDir);
  const inRoot = libraryRoot && path.resolve(parentDir) === path.resolve(libraryRoot);

  const fromFile = splitTitleYear(base);
  const fromFolder = !inRoot && parent && !isGenericFolder(parent) ? splitTitleYear(parent) : null;

  let pick = fromFile;
  if (fromFolder && fromFolder.title && (fromFolder.year || !fromFile.year)) pick = fromFolder;
  if (!pick.title) pick = fromFolder?.title ? fromFolder : fromFile;

  const ids = { ...extractIds(parent), ...extractIds(base) };
  // Part / CD numbers: "Movie (2000) - part1.mkv", "cd2"
  const part = base.match(/[ ._-](?:part|pt|cd|disc|disk)[ ._-]?(\d{1,2})$/i);
  // Jellyfin-style versions: "Movie (2000) - 4K.mkv"
  return {
    kind: 'movie',
    title: pick.title || cleanTitle(base),
    year: pick.year || fromFile.year || null,
    ids,
    part: part ? Number(part[1]) : null,
    quality: parseQuality(base),
  };
}

const SEASON_FOLDER = /^(?:season|series|s|staffel|saison|temporada)[ ._-]*(\d{1,4})$/i;
const SPECIALS_FOLDER = /^specials?$/i;

/**
 * Parse an episode. Works out the series folder (the first folder under the library root),
 * season from the filename or a "Season NN" folder, and episode number(s).
 */
export function parseEpisode(filePath, libraryRoot = '') {
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  const rel = libraryRoot ? path.relative(libraryRoot, filePath) : filePath;
  const folders = rel.split(/[\\/]/).slice(0, -1);

  let season = null;
  let episodes = [];
  let airDate = null;
  let titleEnd = -1;
  let hit = false;
  let absolute = null; // anime-style numbering with no season: "Show - 105"
  let m;

  // S01E02, S01E02E03, S01E02-E03, S01E02-03, s1e2
  if ((m = base.match(/\bS(\d{1,4})[ ._-]?E(\d{1,4})((?:[ ._]?-[ ._]?E?\d{1,4}|[ ._-]?E\d{1,4})*)(?![\dp])/i)) && !/^\d{3,4}p$/i.test(m[0])) {
    season = Number(m[1]);
    const first = Number(m[2]);
    episodes = [first];
    const rest = m[3] || '';
    const more = [...rest.matchAll(/E?(\d{1,4})/gi)].map((x) => Number(x[1]));
    if (more.length) {
      const last = more[more.length - 1];
      // "E01-E03" or "E01-03" means a range
      if (/-/.test(rest) && last > first && last - first < 10) {
        episodes = [];
        for (let e = first; e <= last; e++) episodes.push(e);
      } else {
        for (const e of more) if (e > episodes[episodes.length - 1] && e - first < 10) episodes.push(e);
      }
    }
    hit = true;
    titleEnd = m.index;
  } else if ((m = base.match(/(?:^|[^\d])(\d{1,2})x(\d{1,3})(?:[x-](\d{1,3}))?(?!\d)/i))) {
    // 1x02, 1x02-03
    season = Number(m[1]);
    episodes = [Number(m[2])];
    if (m[3] && Number(m[3]) > episodes[0]) for (let e = episodes[0] + 1; e <= Number(m[3]); e++) episodes.push(e);
    hit = true;
    titleEnd = m.index;
  } else if ((m = base.match(/\b((?:19|20)\d{2})[ ._-](\d{2})[ ._-](\d{2})\b/))) {
    // Daily shows: Show 2024-03-15
    airDate = `${m[1]}-${m[2]}-${m[3]}`;
    hit = true;
    titleEnd = m.index;
  } else if ((m = base.match(/^(?:\[[^\]]*\][ ._]*)?(.+?)[ ._]+-[ ._]+(\d{2,4})(?:v\d)?(?=[ ._]*(?:\[|\(|-|$|[ ._](?:\d{3,4}p|END|FINAL)\b))/i)) && !/^(19|20)\d{2}$/.test(m[2])) {
    // Anime: "[SubsPlease] Show - 105 (1080p) [ABCD1234]", "Show - 05v2 [1080p]"
    episodes = [Number(m[2])];
    absolute = Number(m[2]);
    hit = true;
    titleEnd = m.index + m[0].slice(0, m[0].lastIndexOf(m[2])).replace(/[ ._]+-[ ._]+$/, '').length;
  } else if ((m = base.match(/(?:^|[ ._-])(?:ep?|episode)[ ._-]?(\d{1,4})\b/i))) {
    // "Episode 05", "E05", "Ep 5" — season from folder
    episodes = [Number(m[1])];
    absolute = Number(m[1]);
    hit = true;
    titleEnd = m.index;
  } else if ((m = base.match(/^(\d{1,3})(?:[ ._-]|$)/)) && folders.length) {
    // "05 - Title.mkv" inside a season folder
    episodes = [Number(m[1])];
    hit = true;
    titleEnd = 0;
  }

  // Season from folder, if not in filename
  let seasonFolderIndex = -1;
  for (let i = folders.length - 1; i >= 0; i--) {
    const f = folders[i].trim();
    if ((m = f.match(SEASON_FOLDER))) { seasonFolderIndex = i; if (season === null) season = Number(m[1]); break; }
    if (SPECIALS_FOLDER.test(f)) { seasonFolderIndex = i; if (season === null) season = 0; break; }
  }
  if (season === null && episodes.length) season = 1;

  // Series name: first folder under the root; otherwise text before SxxEyy in the filename.
  let seriesRaw = null;
  if (folders.length && !(seasonFolderIndex === 0)) seriesRaw = folders[0];
  if (!seriesRaw && titleEnd > 0) seriesRaw = base.slice(0, titleEnd);
  if (!seriesRaw) seriesRaw = folders[0] || base;
  const { title: seriesTitle, year: seriesYear } = splitTitleYear(seriesRaw);

  // Episode title: text after the episode marker, before quality tokens. "Show - S01E02 - Pilot"
  let episodeTitle = null;
  if (hit && titleEnd >= 0) {
    const after = base.slice(titleEnd).replace(/^.*?(?:S\d{1,4}[ ._-]?E\d{1,4}(?:[ ._]?-[ ._]?E?\d{1,4}|[ ._-]?E\d{1,4})*|\d{1,2}x\d{1,3}(?:[x-]\d{1,3})?|(?:19|20)\d{2}[ ._-]\d{2}[ ._-]\d{2}|(?:ep?|episode)[ ._-]?\d{1,4}|^\d{1,3})/i, '');
    const stop = after.search(STOP_TOKENS);
    const raw = (stop >= 0 ? after.slice(0, stop) : after).replace(/^[\s._-]+/, '');
    const cleaned = cleanTitle(raw);
    if (cleaned && !/^\d+$/.test(cleaned) && !(absolute != null && /^\d/.test(cleaned))) episodeTitle = cleaned;
  }

  return {
    kind: 'episode',
    seriesTitle: seriesTitle || cleanTitle(seriesRaw),
    seriesYear,
    seriesFolder: folders.length && seasonFolderIndex !== 0 ? folders[0] : null,
    ids: { ...extractIds(folders[0] || ''), ...extractIds(base) },
    season,
    episodes,
    absolute,
    airDate,
    episodeTitle,
    quality: parseQuality(base),
  };
}
