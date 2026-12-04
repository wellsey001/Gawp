// Settings → Lists
import { LIST_TYPES, normaliseSource, syncList } from './lists.js';
import { getSetting, setSetting } from './db.js';
import { tmdbClient } from './metadata.js';

export function registerListRoutes({ route, db, ctx, HttpError }) {
  const out = (l) => ({
    id: l.id, name: l.name, type: l.type, source: l.source, libraryId: l.library_id, tvLibraryId: l.tv_library_id, profileId: l.profile_id,
    monitor: l.monitor, search: !!l.search, enabled: !!l.enabled, lastSync: l.last_sync, lastResult: l.last_result,
    count: db.prepare('SELECT COUNT(*) AS n FROM wanted WHERE list_id = ?').get(l.id).n,
  });
  const fields = (body, existing) => {
    const type = existing?.type || body.type;
    if (!LIST_TYPES[type]) throw new HttpError(400, 'Pick a kind of list');
    let source;
    try { source = body.source !== undefined ? normaliseSource(type, body.source) : existing.source; } catch (err) { throw new HttpError(400, err.message); }
    const lib = (id, t) => (id && db.prepare('SELECT id FROM libraries WHERE id = ? AND type = ?').get(Number(id), t)?.id) || null;
    return {
      name: String(body.name || existing?.name || LIST_TYPES[type].name).trim().slice(0, 80), type, source,
      library_id: lib(body.libraryId, 'movies'), tv_library_id: lib(body.tvLibraryId, 'tv'),
      profile_id: (body.profileId && db.prepare('SELECT id FROM quality_profiles WHERE id = ?').get(Number(body.profileId))?.id) || null,
      monitor: ['all', 'future', 'latest', 'first', 'none'].includes(body.monitor) ? body.monitor : 'all',
      search: body.search === false ? 0 : 1, enabled: body.enabled === false ? 0 : 1,
    };
  };

  route('GET', '/api/lists', () => ({
    lists: db.prepare('SELECT * FROM lists ORDER BY name COLLATE NOCASE').all().map(out),
    types: Object.entries(LIST_TYPES).map(([key, t]) => ({ key, ...t })),
    traktClientId: getSetting(db, 'trakt_client_id', '') ? 'saved' : '',
    exclusions: db.prepare('SELECT kind, tmdb_id AS tmdbId, title, created_at AS at FROM list_exclusions ORDER BY created_at DESC LIMIT 200').all(),
  }));
  route('PUT', '/api/lists/settings', ({ body }) => {
    if (typeof body.traktClientId === 'string') setSetting(db, 'trakt_client_id', body.traktClientId.trim());
    return { ok: true };
  });
  route('POST', '/api/lists', async ({ body }) => {
    const f = fields(body);
    if (db.prepare('SELECT 1 FROM lists WHERE type = ? AND source = ?').get(f.type, f.source)) throw new HttpError(400, 'That list is already here');
    const id = Number(db.prepare(`INSERT INTO lists (name, type, source, library_id, tv_library_id, profile_id, monitor, search, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(f.name, f.type, f.source, f.library_id, f.tv_library_id, f.profile_id, f.monitor, f.search, f.enabled).lastInsertRowid);
    // First sync straight away, so a broken list shows up now rather than in six hours
    const result = await syncList(ctx, id).catch((err) => ({ error: err.message }));
    return { list: out(db.prepare('SELECT * FROM lists WHERE id = ?').get(id)), result };
  });
  route('PUT', '/api/lists/:id', ({ params, body }) => {
    const l = db.prepare('SELECT * FROM lists WHERE id = ?').get(Number(params.id));
    if (!l) throw new HttpError(404, 'Not found');
    const f = fields(body, l);
    db.prepare('UPDATE lists SET name = ?, source = ?, library_id = ?, tv_library_id = ?, profile_id = ?, monitor = ?, search = ?, enabled = ? WHERE id = ?')
      .run(f.name, f.source, f.library_id, f.tv_library_id, f.profile_id, f.monitor, f.search, f.enabled, l.id);
    return out(db.prepare('SELECT * FROM lists WHERE id = ?').get(l.id));
  });
  route('DELETE', '/api/lists/:id', ({ params }) => {
    // What came from the list stays in Wanted; it just stops being linked
    db.prepare('UPDATE wanted SET list_id = NULL WHERE list_id = ?').run(Number(params.id));
    db.prepare('DELETE FROM lists WHERE id = ?').run(Number(params.id));
    return { ok: true };
  });
  route('POST', '/api/lists/:id/sync', async ({ params }) => {
    try { return await syncList(ctx, Number(params.id)); } catch (err) { throw new HttpError(400, err.message); }
  });
  route('DELETE', '/api/lists/exclusions/:kind/:tmdbId', ({ params }) => {
    db.prepare('DELETE FROM list_exclusions WHERE kind = ? AND tmdb_id = ?').run(params.kind, Number(params.tmdbId));
    return { ok: true };
  });
  route('GET', '/api/collections/search', async ({ query }) => {
    const q = String(query.get('q') || '').trim();
    if (!q) return [];
    const r = await tmdbClient(db).get('/search/collection', { query: q });
    return (r?.results || []).slice(0, 10).map((c) => ({ id: c.id, name: c.name, poster: c.poster_path || null }));
  });
  // The film page: which collection is this in, and what of it do we have?
  route('GET', '/api/collections/for/:tmdbId', async ({ params }) => {
    const tmdb = tmdbClient(db);
    if (!tmdb.configured) return null;
    const m = await tmdb.get(`/movie/${Number(params.tmdbId)}`);
    if (!m?.belongs_to_collection) return null;
    const c = await tmdb.get(`/collection/${m.belongs_to_collection.id}`);
    if (!c) return null;
    const today = new Date().toISOString().slice(0, 10);
    const parts = (c.parts || []).filter((p) => p.release_date).sort((a, b) => a.release_date.localeCompare(b.release_date)).map((p) => ({
      tmdbId: p.id, title: p.title, year: Number(p.release_date.slice(0, 4)), released: p.release_date <= today, poster: p.poster_path || null,
      have: !!db.prepare("SELECT 1 FROM items WHERE type = 'movie' AND tmdb_id = ?").get(p.id),
      wanted: !!db.prepare("SELECT 1 FROM wanted WHERE kind = 'movie' AND tmdb_id = ?").get(p.id),
    }));
    return { id: c.id, name: c.name, parts, following: !!db.prepare("SELECT 1 FROM lists WHERE type = 'tmdb_collection' AND source = ?").get(String(c.id)) };
  });
}
