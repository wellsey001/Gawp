// API routes for download clients, the downloads queue, and manual import.
import fs from 'node:fs';
import path from 'node:path';
import { CLIENT_TYPES, makeClient } from './clients.js';
import { clientHealth, connectorFor, forgetConnector, tick, queueImport, addDownload, chooseAction } from './downloads.js';
import { planImport, runImport, replan, namingSettings } from './importer.js';
import { DEFAULT_NAMING, TOKENS, render, sanitize, episodeValues, qualityValues } from './naming.js';
import { tmdbClient } from './metadata.js';
import { requestScan } from './scanner.js';
import { getSetting, setSetting } from './db.js';
import { isVideoFile } from './parser.js';

export function registerDownloadRoutes({ route, db, ctx, HttpError }) {
  // ---------- clients ----------
  const clientOut = (c) => ({
    id: c.id, name: c.name, type: c.type, typeLabel: CLIENT_TYPES[c.type]?.label || c.type, url: c.url,
    username: c.username || '', hasPassword: !!c.password, apiKeyHint: c.api_key ? `…${c.api_key.slice(-4)}` : null,
    movieCategory: c.movie_category || '', tvCategory: c.tv_category || '',
    movieLibraryId: c.movie_library_id, tvLibraryId: c.tv_library_id,
    pathMaps: JSON.parse(c.path_maps || '[]'), importAction: c.import_action, removeAfterImport: !!c.remove_after_import, seedRatio: c.seed_ratio, seedHours: c.seed_minutes != null ? c.seed_minutes / 60 : null,
    enabled: !!c.enabled, health: clientHealth.get(c.id) || null,
  });

  /** Validate a client form. Blank secrets mean "keep the saved one". */
  function clientFields(body, existing = null) {
    const type = existing?.type || body.type;
    if (!CLIENT_TYPES[type]) throw new HttpError(400, 'Pick qBittorrent or SABnzbd');
    let url = String(body.url || '').trim();
    if (!/^https?:\/\//i.test(url)) url = `http://${url}`;
    try { new URL(url); } catch { throw new HttpError(400, 'That address doesn’t look right. Try http://192.168.1.10:8080'); }
    const maps = (Array.isArray(body.pathMaps) ? body.pathMaps : [])
      .map((m) => ({ remote: String(m.remote || '').trim(), local: String(m.local || '').trim() }))
      .filter((m) => m.remote && m.local);
    const libOf = (id, t) => (id && db.prepare('SELECT id FROM libraries WHERE id = ? AND type = ?').get(Number(id), t) ? Number(id) : null);
    return {
      name: String(body.name || CLIENT_TYPES[type].label).trim(),
      type,
      url: url.replace(/\/+$/, ''),
      username: body.username ?? existing?.username ?? null,
      password: body.password ? body.password : existing?.password ?? null,
      api_key: body.apiKey ? body.apiKey.trim() : existing?.api_key ?? null,
      movie_category: String(body.movieCategory ?? existing?.movie_category ?? 'gawp-films').trim() || null,
      tv_category: String(body.tvCategory ?? existing?.tv_category ?? 'gawp-tv').trim() || null,
      movie_library_id: libOf(body.movieLibraryId, 'movies'),
      tv_library_id: libOf(body.tvLibraryId, 'tv'),
      path_maps: JSON.stringify(maps),
      import_action: ['auto', 'hardlink', 'copy', 'move'].includes(body.importAction) ? body.importAction : 'auto',
      remove_after_import: body.removeAfterImport ? 1 : 0,
      seed_ratio: Number(body.seedRatio) > 0 ? Math.min(100, Number(body.seedRatio)) : null,
      seed_minutes: Number(body.seedHours) > 0 ? Math.round(Math.min(24 * 365, Number(body.seedHours)) * 60) : null,
      enabled: body.enabled === false ? 0 : 1,
    };
  }

  route('GET', '/api/clients', () => ({
    types: Object.entries(CLIENT_TYPES).map(([id, t]) => ({ id, label: t.label, kind: t.kind, defaultUrl: t.defaultUrl })),
    clients: db.prepare('SELECT * FROM download_clients ORDER BY id').all().map(clientOut),
  }));

  route('POST', '/api/clients/test', async ({ body }) => {
    const existing = body.id ? db.prepare('SELECT * FROM download_clients WHERE id = ?').get(Number(body.id)) : null;
    const f = clientFields(body, existing);
    try {
      const r = await makeClient(f).test();
      // Point out category and path problems up front.
      const notes = [];
      if (r.categories && f.type === 'sabnzbd') {
        for (const cat of [f.movie_category, f.tv_category].filter(Boolean)) if (!r.categories.includes(cat)) notes.push(`SABnzbd has no "${cat}" category yet. Add it under Config → Categories.`);
      }
      for (const m of JSON.parse(f.path_maps)) if (!fs.existsSync(m.local)) notes.push(`Gawp can't see ${m.local}. Map that folder into the Gawp container.`);
      return { ok: true, version: r.version, notes };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  route('POST', '/api/clients', ({ body }) => {
    const f = clientFields(body);
    const id = Number(db.prepare(`INSERT INTO download_clients (name, type, url, username, password, api_key, movie_category, tv_category, movie_library_id, tv_library_id, path_maps, import_action, remove_after_import, seed_ratio, seed_minutes, enabled)
                                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(f.name, f.type, f.url, f.username, f.password, f.api_key, f.movie_category, f.tv_category, f.movie_library_id, f.tv_library_id, f.path_maps, f.import_action, f.remove_after_import, f.seed_ratio, f.seed_minutes, f.enabled).lastInsertRowid);
    tick(ctx).catch(() => {});
    return clientOut(db.prepare('SELECT * FROM download_clients WHERE id = ?').get(id));
  });

  route('PUT', '/api/clients/:id', ({ params, body }) => {
    const existing = db.prepare('SELECT * FROM download_clients WHERE id = ?').get(Number(params.id));
    if (!existing) throw new HttpError(404, 'Not found');
    const f = clientFields(body, existing);
    db.prepare(`UPDATE download_clients SET name = ?, url = ?, username = ?, password = ?, api_key = ?, movie_category = ?, tv_category = ?, movie_library_id = ?, tv_library_id = ?,
                path_maps = ?, import_action = ?, remove_after_import = ?, seed_ratio = ?, seed_minutes = ?, enabled = ? WHERE id = ?`)
      .run(f.name, f.url, f.username, f.password, f.api_key, f.movie_category, f.tv_category, f.movie_library_id, f.tv_library_id, f.path_maps, f.import_action, f.remove_after_import, f.seed_ratio, f.seed_minutes, f.enabled, existing.id);
    forgetConnector(existing.id);
    tick(ctx).catch(() => {});
    return clientOut(db.prepare('SELECT * FROM download_clients WHERE id = ?').get(existing.id));
  });

  route('DELETE', '/api/clients/:id', ({ params }) => {
    db.prepare('DELETE FROM download_clients WHERE id = ?').run(Number(params.id));
    forgetConnector(Number(params.id));
    return { ok: true };
  });

  // ---------- downloads ----------
  const dlOut = (d) => ({
    id: d.id, clientId: d.client_id, clientName: d.client_name, title: d.title, kind: d.kind, libraryId: d.library_id,
    status: d.status, progress: d.progress, size: d.size, speed: d.speed, eta: d.eta, localPath: d.local_path, remotePath: d.remote_path,
    error: d.error, importStatus: d.import_status, importMessage: d.import_message, addedAt: d.added_at, updatedAt: d.updated_at, finishedAt: d.finished_at,
  });

  route('GET', '/api/downloads', () => {
    const rows = db.prepare(`SELECT d.*, c.name AS client_name FROM downloads d JOIN download_clients c ON c.id = d.client_id
                             ORDER BY CASE WHEN d.import_status IN ('waiting','pending','importing') AND d.status != 'removed' THEN 0 ELSE 1 END,
                             COALESCE(d.finished_at, d.added_at) DESC LIMIT 200`).all();
    const active = rows.filter((d) => ['waiting', 'pending', 'importing'].includes(d.import_status) && d.status !== 'removed');
    const attention = rows.filter((d) => ['review', 'failed', 'partial'].includes(d.import_status) && d.status !== 'removed');
    const done = rows.filter((d) => !active.includes(d) && !attention.includes(d)).slice(0, 50);
    return {
      active: active.map(dlOut),
      attention: attention.map(dlOut),
      done: done.map(dlOut),
      clients: db.prepare('SELECT id, name, type FROM download_clients WHERE enabled = 1').all().map((c) => ({ ...c, health: clientHealth.get(c.id) || null })),
    };
  });

  route('GET', '/api/downloads/summary', () => {
    const r = db.prepare(`SELECT
        SUM(import_status IN ('waiting','pending','importing') AND status != 'removed') AS active,
        SUM(import_status IN ('review','failed','partial') AND status != 'removed') AS attention
      FROM downloads`).get();
    const unhealthy = [...clientHealth.values()].filter((h) => !h.ok).length;
    return { active: r.active || 0, attention: (r.attention || 0) + unhealthy, clients: db.prepare('SELECT COUNT(*) AS n FROM download_clients').get().n };
  });

  route('POST', '/api/downloads/add', async ({ body }) => {
    const url = String(body.url || '').trim();
    if (!/^(magnet:\?|https?:\/\/)/i.test(url)) throw new HttpError(400, 'Paste a magnet link, or a link to a .torrent or .nzb file.');
    try { return await addDownload(ctx, { url, kind: body.kind === 'episode' ? 'episode' : 'movie', clientId: body.clientId ? Number(body.clientId) : null }); }
    catch (err) { throw new HttpError(400, err.message); }
  });

  route('POST', '/api/downloads/refresh', async () => { await tick(ctx); return { ok: true }; });

  const getDownload = (id) => {
    const d = db.prepare('SELECT * FROM downloads WHERE id = ?').get(Number(id));
    if (!d) throw new HttpError(404, 'Not found');
    return d;
  };

  route('POST', '/api/downloads/:id/retry', ({ params }) => {
    const d = getDownload(params.id);
    db.prepare("UPDATE downloads SET import_status = 'pending', import_message = NULL, import_attempts = 0 WHERE id = ?").run(d.id);
    queueImport(ctx, d.id);
    return { ok: true };
  });

  route('POST', '/api/downloads/:id/ignore', ({ params }) => {
    const d = getDownload(params.id);
    db.prepare("UPDATE downloads SET import_status = 'ignored', import_message = 'Ignored' WHERE id = ?").run(d.id);
    return { ok: true };
  });

  route('POST', '/api/downloads/:id/remove', async ({ params, body }) => {
    const d = getDownload(params.id);
    const client = db.prepare('SELECT * FROM download_clients WHERE id = ?').get(d.client_id);
    if (client && d.status !== 'removed') {
      try { await connectorFor(client).remove(d.remote_id, !!body.deleteFiles); } catch (err) { throw new HttpError(502, err.message); }
    }
    db.prepare('DELETE FROM downloads WHERE id = ?').run(d.id);
    return { ok: true };
  });

  // ---------- manual import ----------
  route('POST', '/api/import/plan', async ({ body }) => {
    let source = String(body.path || '').trim();
    let hint = null;
    let downloadId = null;
    let kind = body.kind === 'episode' || body.kind === 'movie' ? body.kind : null;
    let libraryId = body.libraryId ? Number(body.libraryId) : null;
    if (body.downloadId) {
      const d = getDownload(body.downloadId);
      source = d.local_path;
      hint = d.title;
      downloadId = d.id;
      kind = kind || d.kind;
      libraryId = libraryId || d.library_id;
    }
    if (!source) throw new HttpError(400, 'Choose a folder or file');
    const plan = await planImport(ctx, path.resolve(source), { libraryId, hintName: hint, kind });
    const client = downloadId ? db.prepare('SELECT c.* FROM download_clients c JOIN downloads d ON d.client_id = c.id WHERE d.id = ?').get(downloadId) : null;
    const d = downloadId ? db.prepare('SELECT is_torrent FROM downloads WHERE id = ?').get(downloadId) : null;
    return {
      ...plan,
      source,
      downloadId,
      suggestedAction: client ? chooseAction(client, !!d?.is_torrent) : 'copy',
      candidates: plan.candidates.map((c) => ({ ...c, poster: c.poster ? `/images/tmdb/w185${c.poster}` : null, posterPath: c.poster })),
    };
  });

  route('POST', '/api/import/replan', async ({ body }) => {
    const c = body.candidate;
    if (!c?.source || !fs.existsSync(c.source)) throw new HttpError(400, 'That file has gone');
    const changes = {};
    if (body.tmdbId !== undefined) changes.tmdbId = body.tmdbId ? Number(body.tmdbId) : null;
    if (body.libraryId) changes.libraryId = Number(body.libraryId);
    if (Number.isInteger(body.season)) changes.season = body.season;
    if (Array.isArray(body.episodes) && body.episodes.every(Number.isInteger) && body.episodes.length) changes.episodes = body.episodes;
    const next = await replan(ctx, { ...c, poster: c.posterPath }, changes);
    return { ...next, poster: next.poster ? `/images/tmdb/w185${next.poster}` : null, posterPath: next.poster };
  });

  route('POST', '/api/import/run', async ({ body }) => {
    const list = Array.isArray(body.candidates) ? body.candidates : [];
    if (!list.length) throw new HttpError(400, 'Nothing selected');
    for (const c of list) {
      if (!c.source || !fs.existsSync(c.source) || !isVideoFile(c.source)) throw new HttpError(400, `Can't import ${c.source || 'that file'}`);
      if (!c.dest) throw new HttpError(400, `No destination for ${path.basename(c.source)}`);
      c.force = true; // the person reviewed it
      if (c.decision === 'skip') c.decision = (c.existing || []).length ? 'import' : 'import';
    }
    const action = ['hardlink', 'copy', 'move'].includes(body.action) ? body.action : 'copy';
    const downloadId = body.downloadId ? Number(body.downloadId) : null;
    const { results, libraries } = await runImport(ctx, list, { action, downloadId });
    for (const lib of libraries) requestScan(ctx, lib);
    const ok = results.filter((r) => r.result === 'imported' || r.result === 'upgraded').length;
    if (downloadId) {
      db.prepare("UPDATE downloads SET import_status = ?, import_message = ? WHERE id = ?")
        .run(ok ? 'imported' : 'failed', ok ? `${ok} file${ok === 1 ? '' : 's'} imported by hand` : results[0]?.message, downloadId);
    }
    return { results };
  });

  route('GET', '/api/import/history', ({ query }) => {
    const limit = Math.min(500, Number(query.get('limit')) || 100);
    return db.prepare('SELECT * FROM import_history ORDER BY id DESC LIMIT ?').all(limit).map((h) => ({
      id: h.id, title: h.title, kind: h.kind, source: h.source_path, dest: h.dest_path, action: h.action, result: h.result, message: h.message, at: h.created_at,
    }));
  });

  route('GET', '/api/tmdb/search', async ({ query }) => {
    const tmdb = tmdbClient(db);
    const q = query.get('q') || '';
    const y = query.get('year') ? Number(query.get('year')) : undefined;
    try {
      const r = query.get('kind') === 'tv' ? await tmdb.searchTv(q, y) : await tmdb.searchMovie(q, y);
      return (r?.results || []).slice(0, 12).map((x) => ({
        tmdbId: x.id, title: x.title || x.name, year: Number((x.release_date || x.first_air_date || '').slice(0, 4)) || null,
        overview: x.overview, poster: x.poster_path ? `/images/tmdb/w185${x.poster_path}` : null,
      }));
    } catch (err) { throw new HttpError(502, err.message); }
  });

  // ---------- naming ----------
  route('GET', '/api/naming', () => {
    const naming = namingSettings(db);
    return { naming, defaults: DEFAULT_NAMING, tokens: TOKENS, examples: namingExamples(naming), recycleDays: getSetting(db, 'recycle_days', 7) };
  });

  route('PUT', '/api/naming', ({ body }) => {
    const next = {};
    for (const k of Object.keys(DEFAULT_NAMING)) {
      const v = String(body.naming?.[k] ?? '').trim();
      if (!v) continue;
      if (/[\\/]/.test(v)) throw new HttpError(400, 'Templates can’t contain / or \\. Each one names a single folder or file.');
      next[k] = v;
    }
    setSetting(db, 'naming', next);
    if (Number.isFinite(body.recycleDays) && body.recycleDays >= 0 && body.recycleDays <= 365) setSetting(db, 'recycle_days', body.recycleDays);
    const naming = namingSettings(db);
    return { naming, examples: namingExamples(naming) };
  });

  route('POST', '/api/naming/preview', ({ body }) => ({ examples: namingExamples({ ...DEFAULT_NAMING, ...(body.naming || {}) }) }));
}

function namingExamples(n) {
  const mv = { Title: 'Star Wars: Episode IV – A New Hope', Year: 1977, TmdbId: 11, ...qualityValues({ resolution: '2160p', source: 'Remux' }) };
  const ep = episodeValues({ series: 'Doctor Who', year: 2005, season: 1, episodes: [1], titles: ['Rose'], quality: { resolution: '1080p', source: 'BluRay' }, tmdbId: 57243 });
  const multi = episodeValues({ series: 'Doctor Who', year: 2005, season: 1, episodes: [4, 5], titles: ['Aliens of London (1)', 'World War Three (2)'], quality: { resolution: '1080p', source: 'WEB-DL' }, tmdbId: 57243 });
  const s = (t, v) => sanitize(render(t, v));
  return {
    movie: `${s(n.movieFolder, mv)}/${s(n.movieFile, mv)}.mkv`,
    episode: `${s(n.seriesFolder, ep)}/${s(n.seasonFolder, ep)}/${s(n.episodeFile, ep)}.mkv`,
    multiEpisode: `${s(n.seriesFolder, multi)}/${s(n.seasonFolder, multi)}/${s(n.episodeFile, multi)}.mkv`,
  };
}
