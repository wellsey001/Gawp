// Minimal TMDB client. Accepts either a v3 API key or a v4 "API Read Access Token".
const API_BASE = process.env.TELLY_TMDB_API || 'https://api.themoviedb.org/3';
export const IMAGE_BASE = process.env.TELLY_TMDB_IMAGES || 'https://image.tmdb.org/t/p';

export class TmdbError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export class Tmdb {
  constructor({ apiKey, language = 'en-GB', region = 'GB' }) {
    this.apiKey = (apiKey || '').trim();
    this.language = language;
    this.region = region;
    this.active = 0;
    this.queue = [];
    this.maxConcurrent = 6;
  }

  get configured() { return !!this.apiKey; }

  async #slot() {
    if (this.active < this.maxConcurrent) { this.active++; return; }
    await new Promise((r) => this.queue.push(r));
    this.active++;
  }
  #release() { this.active--; const next = this.queue.shift(); if (next) next(); }

  async get(pathname, params = {}, attempt = 0) {
    if (!this.apiKey) throw new TmdbError('No TMDB API key set — add one in Settings', 401);
    const url = new URL(API_BASE + pathname);
    const isToken = this.apiKey.length > 40; // v4 tokens are long JWTs, v3 keys are 32 chars
    if (!isToken) url.searchParams.set('api_key', this.apiKey);
    if (!('language' in params)) url.searchParams.set('language', this.language);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    const headers = { accept: 'application/json' };
    if (isToken) headers.authorization = `Bearer ${this.apiKey}`;

    await this.#slot();
    let res;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      this.#release();
      if (attempt < 2) { await sleep(1000 * (attempt + 1)); return this.get(pathname, params, attempt + 1); }
      throw new TmdbError(`Could not reach TMDB: ${err.cause?.code || err.message}`, 0);
    }
    this.#release();
    if (res.status === 429 && attempt < 4) {
      const wait = Number(res.headers.get('retry-after') || 1) * 1000;
      await sleep(wait);
      return this.get(pathname, params, attempt + 1);
    }
    if (res.status === 401) throw new TmdbError('TMDB rejected the API key', 401);
    if (res.status === 404) return null;
    if (!res.ok) throw new TmdbError(`TMDB error ${res.status}`, res.status);
    return res.json();
  }

  searchMovie(query, year) {
    return this.get('/search/movie', { query, year, include_adult: false });
  }
  searchTv(query, year) {
    return this.get('/search/tv', { query, first_air_date_year: year, include_adult: false });
  }
  movie(id) {
    return this.get(`/movie/${id}`, { append_to_response: 'credits,external_ids,release_dates,images', include_image_language: `${this.language.slice(0, 2)},en,null` });
  }
  tv(id) {
    return this.get(`/tv/${id}`, { append_to_response: 'credits,external_ids,content_ratings,images', include_image_language: `${this.language.slice(0, 2)},en,null` });
  }
  season(tvId, seasonNumber) {
    return this.get(`/tv/${tvId}/season/${seasonNumber}`);
  }
  findByExternal(id, source) {
    return this.get(`/find/${id}`, { external_source: source });
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const norm = (s) => (s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').replace(/^(the|a|an) /, '').trim();

/**
 * Pick the best search result. Prefers exact title + year, then exact title,
 * then a year within one, then TMDB's own ranking (popularity-weighted).
 */
export function pickBest(results, title, year, kind) {
  if (!results?.length) return null;
  const t = norm(title);
  const score = (r) => {
    const names = kind === 'movie' ? [r.title, r.original_title] : [r.name, r.original_name];
    const date = kind === 'movie' ? r.release_date : r.first_air_date;
    const ry = date ? Number(date.slice(0, 4)) : null;
    let s = 0;
    if (names.some((n) => norm(n) === t)) s += 100;
    else if (names.some((n) => norm(n).startsWith(t) || t.startsWith(norm(n)))) s += 40;
    if (year && ry) {
      if (ry === year) s += 50;
      else if (Math.abs(ry - year) === 1) s += 25;
      else s -= 30;
    }
    s += Math.min(20, Math.log10((r.popularity || 0) + 1) * 8);
    return s;
  };
  let best = null;
  let bestScore = -Infinity;
  for (const r of results.slice(0, 10)) {
    const s = score(r);
    if (s > bestScore) { best = r; bestScore = s; }
  }
  return bestScore >= 20 ? best : null;
}
