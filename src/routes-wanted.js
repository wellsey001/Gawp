// API: discovering and adding titles, the wanted list, searching and grabbing, indexers and quality profiles.
import { tmdbClient } from './metadata.js';
import { getSetting, setSetting } from './db.js';
import { currentUser } from './auth.js';
import { addWanted, wantedStatus, searchWanted, findReleases, grab, refreshWanted, rssSync, startWanted, delaySettings } from './wanted.js';
import { notify } from './notify.js';
import { Indexer } from './indexers.js';
import { QUALITIES, rank } from './quality.js';

const img = (p, size = 'w342') => (p ? `/images/tmdb/${size}${p}` : null);

export function registerWantedRoutes({ route, db, ctx, HttpError }) {
  const isAdmin = () => currentUser()?.role === 'admin';
  const membersCanRequest = () => getSetting(db, 'members_can_request', true);

  // Already in a library, or already wanted? Used to label search results.
  function presence(kind, tmdbId) {
    const inLib = kind === 'movie'
      ? db.prepare("SELECT id FROM items WHERE type = 'movie' AND tmdb_id = ? LIMIT 1").get(tmdbId)
      : db.prepare("SELECT id FROM items WHERE type = 'series' AND tmdb_id = ? LIMIT 1").get(tmdbId);
    const w = db.prepare('SELECT id FROM wanted WHERE kind = ? AND tmdb_id = ?').get(kind === 'movie' ? 'movie' : 'series', tmdbId);
    return { itemId: inLib?.id || null, wantedId: w?.id || null };
  }

  // ---------- discover ----------
  route('GET', '/api/discover/search', async ({ query }) => {
    const q = String(query.get('q') || '').trim();
    if (!q) return [];
    const tmdb = tmdbClient(db);
    if (!tmdb.configured) throw new HttpError(400, 'Add a TMDB key in Settings first.');
    const kind = query.get('kind');
    const [m, t] = await Promise.all([
      kind === 'tv' ? null : tmdb.searchMovie(q).catch(() => null),
      kind === 'movie' ? null : tmdb.searchTv(q).catch(() => null),
    ]);
    const out = [
      ...(m?.results || []).map((r) => ({ kind: 'movie', tmdbId: r.id, title: r.title, year: Number((r.release_date || '').slice(0, 4)) || null, overview: r.overview, poster: img(r.poster_path), popularity: r.popularity || 0 })),
      ...(t?.results || []).map((r) => ({ kind: 'series', tmdbId: r.id, title: r.name, year: Number((r.first_air_date || '').slice(0, 4)) || null, overview: r.overview, poster: img(r.poster_path), popularity: r.popularity || 0 })),
    ].sort((a, b) => b.popularity - a.popularity).slice(0, 30);
    return out.map((r) => ({ ...r, ...presence(r.kind, r.tmdbId) }));
  }, 'member');

  route('GET', '/api/discover/:kind/:id', async ({ params }) => {
    const tmdb = tmdbClient(db);
    const id = Number(params.id);
    if (params.kind === 'movie') {
      const d = await tmdb.movie(id);
      if (!d) throw new HttpError(404, 'Not found');
      return { kind: 'movie', tmdbId: d.id, title: d.title, year: Number((d.release_date || '').slice(0, 4)) || null, overview: d.overview, poster: img(d.poster_path), backdrop: img(d.backdrop_path, 'w1280'), runtime: d.runtime, genres: (d.genres || []).map((g) => g.name), ...presence('movie', d.id) };
    }
    const d = await tmdb.tv(id);
    if (!d) throw new HttpError(404, 'Not found');
    return {
      kind: 'series', tmdbId: d.id, title: d.name, year: Number((d.first_air_date || '').slice(0, 4)) || null, overview: d.overview, poster: img(d.poster_path), backdrop: img(d.backdrop_path, 'w1280'),
      status: d.status, genres: (d.genres || []).map((g) => g.name),
      seasons: (d.seasons || []).filter((s) => s.season_number > 0).map((s) => ({ number: s.season_number, episodes: s.episode_count, airDate: s.air_date })),
      ...presence('series', d.id),
    };
  }, 'member');

  // ---------- wanted list ----------
  function wantedOut(w, opts = {}) {
    const st = wantedStatus(db, w, opts);
    const adder = w.added_by ? db.prepare('SELECT username FROM users WHERE id = ?').get(w.added_by)?.username : null;
    return {
      id: w.id, kind: w.kind, tmdbId: w.tmdb_id, title: w.title, year: w.year, overview: w.overview,
      poster: img(w.poster), backdrop: img(w.backdrop, 'w1280'), libraryId: w.library_id, profileId: w.profile_id, profile: st.profile?.name,
      monitor: w.monitor, releaseDate: w.release_date, seriesStatus: w.series_status, addedBy: adder, addedAt: w.added_at, searchedAt: w.searched_at,
      status: st.status, have: st.have || null, summary: st.summary || null, nextAirDate: st.nextAirDate || null,
      itemId: presence(w.kind === 'movie' ? 'movie' : 'series', w.tmdb_id).itemId,
      ...(opts.withEpisodes && st.episodes ? { episodes: st.episodes.map((e) => ({ id: e.id, season: e.season, episode: e.episode, title: e.title, airDate: e.air_date, monitored: !!e.monitored, status: e.status, have: e.have })) } : {}),
    };
  }

  route('GET', '/api/wanted', ({ query }) => {
    const rows = db.prepare('SELECT * FROM wanted ORDER BY added_at DESC').all().map((w) => wantedOut(w));
    const f = query.get('filter');
    const list = f === 'missing' ? rows.filter((r) => r.status === 'missing' || r.status === 'upgrade') : f === 'downloading' ? rows.filter((r) => r.status === 'downloading') : rows;
    // Coming up in the next fortnight
    const soon = new Date(Date.now() + 14 * 86400_000).toISOString().slice(0, 10);
    const now = new Date().toISOString().slice(0, 10);
    const upcoming = [
      ...db.prepare(`SELECT e.*, w.title AS show, w.id AS wid, w.poster FROM wanted_episodes e JOIN wanted w ON w.id = e.wanted_id
                     WHERE e.monitored = 1 AND e.air_date >= ? AND e.air_date <= ? ORDER BY e.air_date, e.season, e.episode LIMIT 40`).all(now, soon)
        .map((e) => ({ kind: 'episode', wantedId: e.wid, title: e.show, detail: `S${e.season} E${e.episode}${e.title ? `  ${e.title}` : ''}`, date: e.air_date, poster: img(e.poster, 'w185') })),
      ...db.prepare("SELECT * FROM wanted WHERE kind = 'movie' AND release_date >= ? AND release_date <= ?").all(now, soon)
        .map((w) => ({ kind: 'movie', wantedId: w.id, title: w.title, detail: 'Out to watch at home', date: w.release_date, poster: img(w.poster, 'w185') })),
    ].sort((a, b) => a.date.localeCompare(b.date));
    return { items: list, upcoming, canAdd: isAdmin() || membersCanRequest() };
  }, 'member');

  route('POST', '/api/wanted', async ({ body }) => {
    if (!isAdmin() && !membersCanRequest()) throw new HttpError(403, 'Ask an admin to add this for you.');
    const kind = body.kind === 'series' ? 'series' : 'movie';
    const tmdbId = Number(body.tmdbId);
    if (!tmdbId) throw new HttpError(400, 'Which title?');
    // Members request with the defaults; admins can choose.
    const opts = isAdmin()
      ? { libraryId: Number(body.libraryId) || null, profileId: Number(body.profileId) || null, monitor: body.monitor, search: body.search !== false }
      : { monitor: kind === 'series' ? (['all', 'future', 'latest', 'first'].includes(body.monitor) ? body.monitor : 'all') : 'all', search: true };
    try {
      const existed = db.prepare('SELECT id FROM wanted WHERE kind = ? AND tmdb_id = ?').get(kind, tmdbId);
      const id = await addWanted(ctx, { kind, tmdbId, userId: currentUser().id, seriesType: body.seriesType, ...opts });
      const w = db.prepare('SELECT * FROM wanted WHERE id = ?').get(id);
      if (!existed && !isAdmin()) notify(ctx, 'requested', { who: currentUser().username, title: w.title, kind: w.kind, wantedId: w.id });
      return wantedOut(w);
    } catch (err) { throw new HttpError(400, err.message); }
  }, 'member');

  const getWanted = (id) => {
    const w = db.prepare('SELECT * FROM wanted WHERE id = ?').get(Number(id));
    if (!w) throw new HttpError(404, 'Not found');
    return w;
  };

  route('GET', '/api/wanted/:id', ({ params }) => {
    const w = getWanted(params.id);
    const out = wantedOut(w, { withEpisodes: true });
    out.grabs = db.prepare(`SELECT g.*, i.name AS indexer FROM grabs g LEFT JOIN indexers i ON i.id = g.indexer_id WHERE g.wanted_id = ? ORDER BY g.id DESC LIMIT 30`).all(w.id)
      .map((g) => ({ id: g.id, title: g.release_title, quality: g.quality, size: g.size, status: g.status, message: g.message, indexer: g.indexer, at: g.grabbed_at, episodes: g.episode_keys ? JSON.parse(g.episode_keys) : null }));
    out.blocklist = db.prepare('SELECT id, release_title AS title, reason, created_at AS at FROM blocklist WHERE wanted_id = ? ORDER BY id DESC').all(w.id);
    out.pending = db.prepare('SELECT id, title, available_at AS until, episode_keys FROM pending_releases WHERE wanted_id = ? ORDER BY available_at').all(w.id)
      .map((p) => ({ id: p.id, title: p.title, until: p.until, episodes: p.episode_keys ? JSON.parse(p.episode_keys) : null }));
    out.seriesType = w.series_type || 'standard';
    return out;
  }, 'member');

  route('PUT', '/api/wanted/:id', ({ params, body }) => {
    const w = getWanted(params.id);
    if (body.profileId && db.prepare('SELECT 1 FROM quality_profiles WHERE id = ?').get(Number(body.profileId))) db.prepare('UPDATE wanted SET profile_id = ? WHERE id = ?').run(Number(body.profileId), w.id);
    if (body.libraryId) db.prepare('UPDATE wanted SET library_id = ? WHERE id = ?').run(Number(body.libraryId), w.id);
    if (['standard', 'daily', 'anime'].includes(body.seriesType) && w.kind === 'series') db.prepare('UPDATE wanted SET series_type = ? WHERE id = ?').run(body.seriesType, w.id);
    if (body.monitor) {
      const valid = w.kind === 'movie' ? ['all', 'none'] : ['all', 'future', 'latest', 'first', 'none'];
      if (valid.includes(body.monitor)) {
        db.prepare('UPDATE wanted SET monitor = ? WHERE id = ?').run(body.monitor, w.id);
        if (w.kind === 'series' && body.applyToEpisodes) {
          const eps = db.prepare('SELECT * FROM wanted_episodes WHERE wanted_id = ? AND season > 0').all(w.id);
          const regular = [...new Set(eps.map((e) => e.season))];
          const latest = Math.max(0, ...regular);
          const first = Math.min(...regular);
          const now = new Date().toISOString().slice(0, 10);
          const on = (e) => (body.monitor === 'all' ? 1 : body.monitor === 'future' ? (!e.air_date || e.air_date >= now ? 1 : 0)
            : body.monitor === 'latest' ? (e.season === latest ? 1 : 0) : body.monitor === 'first' ? (e.season === first ? 1 : 0) : 0);
          for (const e of eps) db.prepare('UPDATE wanted_episodes SET monitored = ? WHERE id = ?').run(on(e), e.id);
        }
      }
    }
    return wantedOut(getWanted(params.id), { withEpisodes: true });
  });

  route('PUT', '/api/wanted/:id/episodes', ({ params, body }) => {
    const w = getWanted(params.id);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number);
    const stmt = db.prepare('UPDATE wanted_episodes SET monitored = ? WHERE id = ? AND wanted_id = ?');
    for (const id of ids) stmt.run(body.monitored ? 1 : 0, id, w.id);
    return wantedOut(w, { withEpisodes: true });
  });

  route('DELETE', '/api/wanted/:id', ({ params, query }) => {
    const w = getWanted(params.id);
    // Removed something a list added? Don't let the list put it back.
    if (w.list_id || query?.get?.('exclude') === '1') db.prepare('INSERT OR IGNORE INTO list_exclusions (kind, tmdb_id, title) VALUES (?, ?, ?)').run(w.kind, w.tmdb_id, w.title);
    db.prepare('DELETE FROM wanted WHERE id = ?').run(w.id);
    return { ok: true };
  });

  route('POST', '/api/wanted/:id/refresh', async ({ params }) => {
    const w = getWanted(params.id);
    try { await refreshWanted(ctx, w); } catch (err) { throw new HttpError(502, err.message); }
    return wantedOut(getWanted(params.id), { withEpisodes: true });
  });

  route('POST', '/api/wanted/:id/search', async ({ params, body }) => {
    const w = getWanted(params.id);
    try {
      const r = await searchWanted(ctx, w.id, { episodeIds: Array.isArray(body.episodeIds) ? body.episodeIds.map(Number) : null });
      return { ...r, item: wantedOut(getWanted(params.id), { withEpisodes: true }) };
    } catch (err) { throw new HttpError(400, err.message); }
  });

  // Interactive search: results are kept server-side so a grab can only pick from what we found.
  const searches = new Map();
  route('GET', '/api/wanted/:id/releases', async ({ params, query }) => {
    const w = getWanted(params.id);
    let r;
    try {
      r = await findReleases(ctx, w.id, { season: query.get('season'), episode: query.get('episode') === '' ? null : query.get('episode') });
    } catch (err) { throw new HttpError(400, err.message); }
    const token = Math.random().toString(36).slice(2);
    searches.set(token, { wantedId: w.id, releases: r.releases, at: Date.now(), season: query.get('season') });
    for (const [k, v] of searches) if (Date.now() - v.at > 30 * 60_000) searches.delete(k);
    return {
      token,
      errors: r.errors,
      releases: r.releases.map((x, i) => ({
        id: i, title: x.title, indexer: x.indexer, protocol: x.protocol, size: x.size, seeders: x.seeders, peers: x.peers, age: x.publishedAt,
        quality: x.quality, accepted: x.accepted, reasons: x.reasons, preferred: x.preferred, covers: x.covers, infoUrl: x.infoUrl,
      })),
    };
  });

  route('POST', '/api/wanted/:id/grab', async ({ params, body }) => {
    const w = getWanted(params.id);
    const s = searches.get(String(body.token));
    if (!s || s.wantedId !== w.id) throw new HttpError(410, 'Those results have expired. Search again.');
    const r = s.releases[Number(body.releaseId)];
    if (!r) throw new HttpError(404, 'Release not found');
    const keys = w.kind === 'series' && s.season != null ? (r.covers || []).map((n) => [Number(s.season), n]) : null;
    try { return await grab(ctx, r, { wantedId: w.id, episodeKeys: keys, userId: currentUser().id }); } catch (err) { throw new HttpError(400, err.message); }
  });

  route('DELETE', '/api/blocklist/:id', ({ params }) => {
    db.prepare('DELETE FROM blocklist WHERE id = ?').run(Number(params.id));
    return { ok: true };
  });

  route('POST', '/api/wanted/rss', async () => ({ ...(await rssSync(ctx)) }));

  // ---------- indexers ----------
  const indexerOut = (r) => ({
    id: r.id, name: r.name, type: r.type, url: r.url, apiKeyHint: r.api_key ? `…${r.api_key.slice(-4)}` : null,
    movieCats: r.movie_cats, tvCats: r.tv_cats, priority: r.priority, enabled: !!r.enabled, caps: r.caps ? JSON.parse(r.caps) : null,
  });
  function indexerFields(body, existing = null) {
    const type = body.type === 'newznab' ? 'newznab' : existing?.type || (body.type === 'torznab' ? 'torznab' : null);
    if (!type) throw new HttpError(400, 'Pick Torznab (torrents) or Newznab (Usenet)');
    let url = String(body.url || existing?.url || '').trim();
    if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
    try { new URL(url); } catch { throw new HttpError(400, 'That address doesn’t look right'); }
    const cats = (v, d) => String(v ?? d).split(',').map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).join(',') || d;
    return {
      name: String(body.name || existing?.name || new URL(url).host).trim(), type, url,
      api_key: body.apiKey ? String(body.apiKey).trim() : existing?.api_key ?? null,
      movie_cats: cats(body.movieCats, existing?.movie_cats || '2000'), tv_cats: cats(body.tvCats, existing?.tv_cats || '5000'),
      priority: Math.max(1, Math.min(50, Number(body.priority) || existing?.priority || 25)), enabled: body.enabled === false ? 0 : 1,
    };
  }

  route('GET', '/api/indexers', () => db.prepare('SELECT * FROM indexers ORDER BY priority, id').all().map(indexerOut));

  route('POST', '/api/indexers/test', async ({ body }) => {
    const existing = body.id ? db.prepare('SELECT * FROM indexers WHERE id = ?').get(Number(body.id)) : null;
    const f = indexerFields(body, existing);
    try {
      const ix = new Indexer(f);
      const caps = await ix.fetchCaps();
      const probe = await ix.search({ t: 'search', q: 'test', limit: 5 }).then((r) => r.length).catch((e) => { throw e; });
      const modes = Object.entries(caps.modes).filter(([, m]) => m.available).map(([k, m]) => `${k} (${m.params.join(', ')})`);
      return { ok: true, title: caps.title, modes, categories: caps.categories.slice(0, 40), sample: probe };
    } catch (err) { return { ok: false, error: err.message }; }
  });

  route('POST', '/api/indexers', async ({ body }) => {
    const f = indexerFields(body);
    const caps = await new Indexer(f).fetchCaps().catch(() => null);
    const id = Number(db.prepare('INSERT INTO indexers (name, type, url, api_key, movie_cats, tv_cats, priority, enabled, caps) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(f.name, f.type, f.url, f.api_key, f.movie_cats, f.tv_cats, f.priority, f.enabled, caps ? JSON.stringify(caps) : null).lastInsertRowid);
    return indexerOut(db.prepare('SELECT * FROM indexers WHERE id = ?').get(id));
  });

  route('PUT', '/api/indexers/:id', async ({ params, body }) => {
    const existing = db.prepare('SELECT * FROM indexers WHERE id = ?').get(Number(params.id));
    if (!existing) throw new HttpError(404, 'Not found');
    const f = indexerFields(body, existing);
    const caps = await new Indexer(f).fetchCaps().catch(() => null);
    db.prepare('UPDATE indexers SET name = ?, url = ?, api_key = ?, movie_cats = ?, tv_cats = ?, priority = ?, enabled = ?, caps = COALESCE(?, caps) WHERE id = ?')
      .run(f.name, f.url, f.api_key, f.movie_cats, f.tv_cats, f.priority, f.enabled, caps ? JSON.stringify(caps) : null, existing.id);
    return indexerOut(db.prepare('SELECT * FROM indexers WHERE id = ?').get(existing.id));
  });

  route('DELETE', '/api/indexers/:id', ({ params }) => {
    db.prepare('DELETE FROM indexers WHERE id = ?').run(Number(params.id));
    return { ok: true };
  });

  // ---------- quality profiles ----------
  const profileOut = (r) => ({
    id: r.id, name: r.name, qualities: JSON.parse(r.qualities), cutoff: r.cutoff, upgrades: !!r.upgrades,
    mustContain: r.must_contain, mustNotContain: r.must_not_contain, preferred: r.preferred,
    minSeeders: r.min_seeders, maxMovieGb: r.max_movie_gb, maxEpisodeGb: r.max_episode_gb,
    minMovieGb: r.min_movie_gb, minEpisodeGb: r.min_episode_gb, minScore: r.min_score,
    inUse: db.prepare('SELECT COUNT(*) AS n FROM wanted WHERE profile_id = ?').get(r.id).n,
  });
  function profileFields(body) {
    const qualities = (Array.isArray(body.qualities) ? body.qualities : []).filter((q) => QUALITIES.includes(q)).sort((a, b) => rank(b) - rank(a));
    if (!qualities.length) throw new HttpError(400, 'Tick at least one quality');
    const cutoff = qualities.includes(body.cutoff) ? body.cutoff : qualities[0];
    const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) || Number(v) <= 0 ? null : Number(v));
    return {
      name: String(body.name || 'Profile').trim().slice(0, 60), qualities: JSON.stringify(qualities), cutoff, upgrades: body.upgrades === false ? 0 : 1,
      must_contain: String(body.mustContain || '').slice(0, 1000), must_not_contain: String(body.mustNotContain || '').slice(0, 1000), preferred: String(body.preferred || '').slice(0, 2000),
      min_seeders: Math.max(0, Number(body.minSeeders ?? 1) || 0), max_movie_gb: num(body.maxMovieGb), max_episode_gb: num(body.maxEpisodeGb),
      min_movie_gb: num(body.minMovieGb), min_episode_gb: num(body.minEpisodeGb),
      min_score: body.minScore === '' || body.minScore == null || !Number.isFinite(Number(body.minScore)) ? null : Math.round(Number(body.minScore)),
    };
  }

  route('GET', '/api/profiles', () => ({ qualities: [...QUALITIES].reverse(), profiles: db.prepare('SELECT * FROM quality_profiles ORDER BY id').all().map(profileOut) }));

  route('POST', '/api/profiles', ({ body }) => {
    const f = profileFields(body);
    const id = Number(db.prepare(`INSERT INTO quality_profiles (name, qualities, cutoff, upgrades, must_contain, must_not_contain, preferred, min_seeders, max_movie_gb, max_episode_gb, min_movie_gb, min_episode_gb, min_score)
                                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(f.name, f.qualities, f.cutoff, f.upgrades, f.must_contain, f.must_not_contain, f.preferred, f.min_seeders, f.max_movie_gb, f.max_episode_gb, f.min_movie_gb, f.min_episode_gb, f.min_score).lastInsertRowid);
    return profileOut(db.prepare('SELECT * FROM quality_profiles WHERE id = ?').get(id));
  });

  route('PUT', '/api/profiles/:id', ({ params, body }) => {
    const f = profileFields(body);
    db.prepare(`UPDATE quality_profiles SET name = ?, qualities = ?, cutoff = ?, upgrades = ?, must_contain = ?, must_not_contain = ?, preferred = ?, min_seeders = ?, max_movie_gb = ?, max_episode_gb = ?,
                min_movie_gb = ?, min_episode_gb = ?, min_score = ? WHERE id = ?`)
      .run(f.name, f.qualities, f.cutoff, f.upgrades, f.must_contain, f.must_not_contain, f.preferred, f.min_seeders, f.max_movie_gb, f.max_episode_gb, f.min_movie_gb, f.min_episode_gb, f.min_score, Number(params.id));
    return profileOut(db.prepare('SELECT * FROM quality_profiles WHERE id = ?').get(Number(params.id)));
  });

  route('DELETE', '/api/profiles/:id', ({ params }) => {
    const id = Number(params.id);
    if (db.prepare('SELECT COUNT(*) AS n FROM quality_profiles').get().n <= 1) throw new HttpError(400, 'Keep at least one profile.');
    const used = db.prepare('SELECT COUNT(*) AS n FROM wanted WHERE profile_id = ?').get(id).n;
    if (used) throw new HttpError(400, `${used} title${used === 1 ? ' uses' : 's use'} this profile. Move them to another first.`);
    db.prepare('DELETE FROM quality_profiles WHERE id = ?').run(id);
    return { ok: true };
  });

  // ---------- wanted-list settings ----------
  route('GET', '/api/wanted-settings', () => ({
    membersCanRequest: membersCanRequest(),
    defaultProfile: getSetting(db, 'default_profile', null),
    defaultMoviesLibrary: getSetting(db, 'default_movies_library', null),
    defaultTvLibrary: getSetting(db, 'default_tv_library', null),
    rssMinutes: getSetting(db, 'rss_minutes', 30),
    delay: delaySettings(db),
  }));
  route('PUT', '/api/wanted-settings', ({ body }) => {
    if (typeof body.membersCanRequest === 'boolean') setSetting(db, 'members_can_request', body.membersCanRequest);
    if ('defaultProfile' in body) setSetting(db, 'default_profile', Number(body.defaultProfile) || null);
    if ('defaultMoviesLibrary' in body) setSetting(db, 'default_movies_library', Number(body.defaultMoviesLibrary) || null);
    if ('defaultTvLibrary' in body) setSetting(db, 'default_tv_library', Number(body.defaultTvLibrary) || null);
    if (Number(body.rssMinutes) >= 10) { setSetting(db, 'rss_minutes', Number(body.rssMinutes)); startWanted(ctx); }
    if (body.delay && typeof body.delay === 'object') {
      const mins = (v) => Math.max(0, Math.min(7 * 24 * 60, Math.round(Number(v) || 0)));
      if ('usenet' in body.delay) setSetting(db, 'delay_usenet', mins(body.delay.usenet));
      if ('torrent' in body.delay) setSetting(db, 'delay_torrent', mins(body.delay.torrent));
      if (['usenet', 'torrent', 'either'].includes(body.delay.prefer)) setSetting(db, 'prefer_protocol', body.delay.prefer);
      if (typeof body.delay.bypass === 'boolean') setSetting(db, 'delay_bypass', body.delay.bypass);
    }
    return { ok: true };
  });
}
