// Lists: keep Wanted in step with TMDB lists and collections, Trakt lists and watchlists, and IMDb lists.
import { getSetting } from './db.js';
import { tmdbClient } from './metadata.js';
import { addWanted } from './wanted.js';
import { notify } from './notify.js';

export const LIST_TYPES = {
  tmdb_list: { name: 'TMDB list', hint: 'The list’s number or address, like themoviedb.org/list/8204859' },
  tmdb_collection: { name: 'Film collection', hint: 'A collection such as “The Lord of the Rings Collection”' },
  trakt_list: { name: 'Trakt list', hint: 'The list’s address, like trakt.tv/users/sean/lists/top-films' },
  trakt_watchlist: { name: 'Trakt watchlist', hint: 'A Trakt username (the watchlist must be public)' },
  imdb_list: { name: 'IMDb list', hint: 'The list’s address, like imdb.com/list/ls055592025, or a public watchlist (ur…)' },
};

/** Tidy what people paste into the bit each service needs. */
export function normaliseSource(type, raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('Say which list');
  switch (type) {
    case 'tmdb_list': { const m = s.match(/list\/(\d+)/) || s.match(/^(\d+)$/); if (!m) throw new Error('That doesn’t look like a TMDB list'); return m[1]; }
    case 'tmdb_collection': { const m = s.match(/collection\/(\d+)/) || s.match(/^(\d+)$/); if (!m) throw new Error('Pick a collection from the search'); return m[1]; }
    case 'trakt_list': { const m = s.match(/users\/([^/]+)\/lists\/([^/?#]+)/); if (!m) throw new Error('Paste the list’s trakt.tv address'); return `${m[1]}/${m[2]}`; }
    case 'trakt_watchlist': return s.replace(/^.*users\//, '').replace(/\/.*$/, '');
    case 'imdb_list': { const m = s.match(/(ls\d+|ur\d+)/); if (!m) throw new Error('Paste the list’s imdb.com address'); return m[1]; }
    default: throw new Error('Unknown kind of list');
  }
}

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers }, signal: AbortSignal.timeout(20_000) });
  if (res.status === 404) throw new Error('That list doesn’t exist, or it’s private');
  if (!res.ok) throw new Error(`${new URL(url).hostname} said ${res.status}`);
  return res.json();
}

/** Everything on a list, as { kind: 'movie' | 'series', tmdbId, title }. */
export async function fetchList(db, list) {
  const tmdb = tmdbClient(db);
  const tvOrMovie = (x) => (x.media_type === 'tv' ? { kind: 'series', tmdbId: x.id, title: x.name } : { kind: 'movie', tmdbId: x.id, title: x.title });
  switch (list.type) {
    case 'tmdb_list': {
      const out = [];
      for (let page = 1; page <= 20; page++) {
        const d = await tmdb.get(`/list/${list.source}`, { page });
        if (!d) throw new Error('That TMDB list doesn’t exist, or it’s private');
        out.push(...(d.items || []).filter((x) => x.media_type === 'movie' || x.media_type === 'tv').map(tvOrMovie));
        if (!d.total_pages || page >= d.total_pages) break;
      }
      return out;
    }
    case 'tmdb_collection': {
      const d = await tmdb.get(`/collection/${list.source}`);
      if (!d) throw new Error('TMDB doesn’t know that collection');
      return (d.parts || []).map((x) => ({ kind: 'movie', tmdbId: x.id, title: x.title, released: x.release_date }));
    }
    case 'trakt_list':
    case 'trakt_watchlist': {
      const key = getSetting(db, 'trakt_client_id', '');
      if (!key) throw new Error('Add a Trakt client ID first (top of this page)');
      const headers = { 'trakt-api-version': '2', 'trakt-api-key': key };
      const [user, slug] = list.source.split('/');
      const url = list.type === 'trakt_watchlist' ? `https://api.trakt.tv/users/${encodeURIComponent(user)}/watchlist` : `https://api.trakt.tv/users/${encodeURIComponent(user)}/lists/${encodeURIComponent(slug)}/items`;
      const items = await getJson(url, headers);
      return items.map((x) => (x.movie?.ids?.tmdb ? { kind: 'movie', tmdbId: x.movie.ids.tmdb, title: x.movie.title }
        : x.show?.ids?.tmdb ? { kind: 'series', tmdbId: x.show.ids.tmdb, title: x.show.title } : null)).filter(Boolean);
    }
    case 'imdb_list': {
      // IMDb has no API; read the public page and look each title up on TMDB
      const url = list.source.startsWith('ur') ? `https://www.imdb.com/user/${list.source}/watchlist/` : `https://www.imdb.com/list/${list.source}/`;
      const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (Gawp)', 'accept-language': 'en' }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`IMDb said ${res.status}. Is the list public?`);
      const ids = [...new Set([...(await res.text()).matchAll(/\/title\/(tt\d{7,9})/g)].map((m) => m[1]))].slice(0, 500);
      if (!ids.length) throw new Error('Couldn’t find any titles on that IMDb page');
      const out = [];
      for (const id of ids) {
        const f = await tmdb.findByExternal(id, 'imdb_id').catch(() => null);
        const m = f?.movie_results?.[0];
        const t = f?.tv_results?.[0];
        if (m) out.push({ kind: 'movie', tmdbId: m.id, title: m.title });
        else if (t) out.push({ kind: 'series', tmdbId: t.id, title: t.name });
      }
      return out;
    }
    default: throw new Error('Unknown kind of list');
  }
}

/** Add whatever's new on one list. Returns { added, skipped, total }. */
export async function syncList(ctx, listId) {
  const { db } = ctx;
  const list = db.prepare('SELECT * FROM lists WHERE id = ?').get(listId);
  if (!list) throw new Error('Not found');
  let items;
  try {
    items = await fetchList(db, list);
  } catch (err) {
    db.prepare("UPDATE lists SET last_sync = datetime('now'), last_result = ? WHERE id = ?").run(`Failed: ${err.message}`, list.id);
    throw err;
  }
  const excluded = new Set(db.prepare('SELECT kind, tmdb_id FROM list_exclusions').all().map((r) => `${r.kind}:${r.tmdb_id}`));
  const have = new Set(db.prepare('SELECT kind, tmdb_id FROM wanted').all().map((r) => `${r.kind}:${r.tmdb_id}`));
  const added = [];
  let failed = 0;
  for (const it of items) {
    const k = `${it.kind}:${it.tmdbId}`;
    if (have.has(k) || excluded.has(k)) continue;
    have.add(k);
    try {
      await addWanted(ctx, {
        kind: it.kind, tmdbId: it.tmdbId, listId: list.id, profileId: list.profile_id, monitor: list.monitor,
        libraryId: it.kind === 'movie' ? list.library_id : list.tv_library_id, search: !!list.search,
      });
      added.push(it.title);
    } catch (err) {
      failed++;
      ctx.log?.(`List "${list.name}": couldn’t add ${it.title}: ${err.message}`);
    }
  }
  const result = `${items.length} on the list, ${added.length} new${failed ? `, ${failed} couldn’t be added` : ''}`;
  db.prepare("UPDATE lists SET last_sync = datetime('now'), last_result = ? WHERE id = ?").run(result, list.id);
  if (added.length) notify(ctx, 'list', { list: list.name, count: added.length, titles: added });
  return { added: added.length, failed, total: items.length, titles: added };
}

let timer = null;
export function startLists(ctx) {
  clearInterval(timer);
  const run = async () => {
    for (const l of ctx.db.prepare("SELECT id FROM lists WHERE enabled = 1 AND (last_sync IS NULL OR last_sync < datetime('now', '-6 hours'))").all()) {
      await syncList(ctx, l.id).catch((e) => ctx.log(`List sync failed: ${e.message}`));
    }
  };
  timer = setInterval(() => run().catch(() => {}), 30 * 60_000);
  setTimeout(() => run().catch(() => {}), 60_000);
}
