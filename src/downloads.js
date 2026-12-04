// Watches download clients, keeps the downloads table up to date, and imports finished downloads.
import { makeClient, mapPath, CLIENT_TYPES } from './clients.js';
import { planImport, runImport, emptyRecycleBins } from './importer.js';
import { requestScan } from './scanner.js';
import { getSetting } from './db.js';
import { notify } from './notify.js';

export const clientHealth = new Map(); // id → { ok, error, version, checkedAt }
/** Set by the wanted list: react to failed/imported downloads, and say which TMDB id a grab was for. */
const stuckTold = new Set();
export const hooks = { onFailed: null, onImported: null, tmdbFor: null };
const connectors = new Map();          // id → connector (keeps qBittorrent's login cookie)
let timer = null;
let running = false;
let lastRecycle = 0;
const importQueue = [];
let importing = false;

export function connectorFor(row) {
  const key = `${row.id}:${row.url}:${row.username}:${row.password}:${row.api_key}`;
  const cached = connectors.get(row.id);
  if (cached?.key === key) return cached.client;
  const client = makeClient(row);
  connectors.set(row.id, { key, client });
  return client;
}

export function forgetConnector(id) { connectors.delete(id); clientHealth.delete(id); }

/** Which library and kind a client category belongs to. */
function routeCategory(db, client, category) {
  const pick = (type, id) => (id && db.prepare('SELECT id FROM libraries WHERE id = ? AND type = ?').get(id, type)?.id)
    || db.prepare('SELECT id FROM libraries WHERE type = ? ORDER BY id').get(type)?.id || null;
  if (category && category === client.movie_category) return { kind: 'movie', libraryId: pick('movies', client.movie_library_id) };
  if (category && category === client.tv_category) return { kind: 'episode', libraryId: pick('tv', client.tv_library_id) };
  return { kind: null, libraryId: null };
}

async function syncClient(ctx, client) {
  const { db } = ctx;
  const cats = [client.movie_category, client.tv_category].filter(Boolean);
  if (!cats.length) { clientHealth.set(client.id, { ok: false, error: 'No categories set, so Gawp can’t tell its downloads apart.', checkedAt: Date.now() }); return; }
  let items;
  try {
    items = await connectorFor(client).list(cats);
    clientHealth.set(client.id, { ok: true, error: null, checkedAt: Date.now() });
  } catch (err) {
    clientHealth.set(client.id, { ok: false, error: err.message, checkedAt: Date.now() });
    return;
  }
  const maps = JSON.parse(client.path_maps || '[]');
  const seen = new Set();
  for (const it of items) {
    seen.add(it.id);
    const { kind, libraryId } = routeCategory(db, client, it.category);
    const prev = db.prepare('SELECT * FROM downloads WHERE client_id = ? AND remote_id = ?').get(client.id, it.id);
    const local = it.remotePath ? mapPath(it.remotePath, maps) : null;
    if (!prev) {
      db.prepare(`INSERT INTO downloads (client_id, remote_id, title, category, kind, library_id, status, progress, size, speed, eta, remote_path, local_path, error, is_torrent, import_status, finished_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(client.id, it.id, it.name, it.category, kind, libraryId, it.status, it.progress, it.size, it.speed, it.eta, it.remotePath, local, it.error,
          it.torrent ? 1 : 0, it.finished ? 'pending' : it.status === 'failed' ? 'failed' : 'waiting', it.finished ? new Date().toISOString() : null);
      if (it.status === 'failed') db.prepare("UPDATE downloads SET import_message = ?, import_attempts = 3 WHERE client_id = ? AND remote_id = ?").run(`The download failed: ${it.error}`, client.id, it.id);
      // Grabbed for the wanted list but already failed by the time we first saw it
      if (it.status === 'failed') { const row = db.prepare('SELECT * FROM downloads WHERE client_id = ? AND remote_id = ?').get(client.id, it.id); if (row?.grab_id) hooks.onFailed?.(ctx, { ...row, error: it.error }); }
    } else {
      const becameFinished = it.finished && prev.import_status === 'waiting';
      const becameFailed = it.status === 'failed' && prev.import_status === 'waiting';
      if (becameFailed && prev.grab_id) hooks.onFailed?.(ctx, { ...prev, error: it.error });
      db.prepare(`UPDATE downloads SET title = ?, category = ?, kind = COALESCE(kind, ?), library_id = COALESCE(library_id, ?), status = ?, progress = ?, size = ?, speed = ?, eta = ?,
                  remote_path = ?, local_path = ?, error = ?, import_status = ?, finished_at = COALESCE(finished_at, ?), updated_at = datetime('now') WHERE id = ?`)
        .run(it.name, it.category, kind, libraryId, it.status, it.progress, it.size, it.speed, it.eta, it.remotePath, local, it.error,
          becameFinished ? 'pending' : becameFailed ? 'failed' : prev.import_status, it.finished ? new Date().toISOString() : null, prev.id);
      if (becameFailed) db.prepare('UPDATE downloads SET import_message = ?, import_attempts = 3 WHERE id = ?').run(`The download failed: ${it.error}`, prev.id);
    }
  }
  // Seeding rules: once imported, remove torrents that have seeded enough
  if (client.seed_ratio || client.seed_minutes) {
    for (const it of items) {
      if (!it.torrent || !it.finished) continue;
      const d = db.prepare("SELECT * FROM downloads WHERE client_id = ? AND remote_id = ? AND import_status = 'imported' AND status != 'removed'").get(client.id, it.id);
      if (!d) continue;
      const byRatio = client.seed_ratio && it.ratio != null && it.ratio >= client.seed_ratio;
      const byTime = client.seed_minutes && it.seedingSeconds != null && it.seedingSeconds >= client.seed_minutes * 60;
      if (!byRatio && !byTime) continue;
      try {
        await connectorFor(client).remove(it.id, true);
        db.prepare("UPDATE downloads SET status = 'removed', updated_at = datetime('now') WHERE id = ?").run(d.id);
        ctx.log(`Finished seeding "${it.name}" (${byRatio ? `ratio ${it.ratio.toFixed(2)}` : `${Math.round(it.seedingSeconds / 3600)} hours`}); removed it from ${client.name}`);
      } catch (e) { ctx.log(`Couldn't remove "${it.name}" after seeding: ${e.message}`); }
    }
  }
  // Stuck downloads: tell someone (once) if a grabbed one stalls for half an hour
  for (const it of items) {
    if (it.status !== 'stalled' || it.finished) continue;
    const d = db.prepare(`SELECT d.*, w.title AS wtitle, w.kind AS wkind, g.wanted_id, g.episode_keys FROM downloads d LEFT JOIN grabs g ON g.id = d.grab_id LEFT JOIN wanted w ON w.id = g.wanted_id
                          WHERE d.client_id = ? AND d.remote_id = ?`).get(client.id, it.id);
    if (!d || stuckTold.has(d.id) || (Date.now() - Date.parse(`${(d.added_at || '').replace(' ', 'T')}Z`)) < 30 * 60_000) continue;
    stuckTold.add(d.id);
    notify(ctx, 'stuck', { title: d.wtitle || it.name, kind: d.wkind, release: it.name, reason: `${Math.round((it.progress || 0) * 100)}% done, no peers`, episodes: d.episode_keys ? JSON.parse(d.episode_keys) : null, wantedId: d.wanted_id });
  }
  // Gone from the client: removed by hand, or cleared after we imported it.
  for (const d of db.prepare("SELECT id, remote_id, import_status FROM downloads WHERE client_id = ? AND status != 'removed'").all(client.id)) {
    if (!seen.has(d.remote_id)) db.prepare("UPDATE downloads SET status = 'removed', speed = 0, eta = NULL, updated_at = datetime('now') WHERE id = ?").run(d.id);
  }
}

export async function tick(ctx) {
  if (running) return;
  running = true;
  const { db } = ctx;
  try {
    for (const c of db.prepare('SELECT * FROM download_clients WHERE enabled = 1').all()) await syncClient(ctx, c);
    // Failed imports get two more tries, ten minutes apart (TMDB hiccups, a share that wasn't mounted…)
    db.prepare(`UPDATE downloads SET import_status = 'pending' WHERE import_status = 'failed' AND import_attempts < 3
                AND status IN ('completed', 'seeding') AND updated_at < datetime('now', '-10 minutes')`).run();
    for (const d of db.prepare("SELECT id FROM downloads WHERE import_status = 'pending'").all()) queueImport(ctx, d.id);
    if (Date.now() - lastRecycle > 3600_000) {
      lastRecycle = Date.now();
      await emptyRecycleBins(db, getSetting(db, 'recycle_days', 7)).catch((e) => ctx.log(`Recycle bin cleanup failed: ${e.message}`));
    }
  } finally {
    running = false;
  }
}

export function startMonitor(ctx) {
  clearInterval(timer);
  const secs = Math.max(5, Number(process.env.GAWP_DOWNLOAD_POLL || 15));
  timer = setInterval(() => tick(ctx).catch((e) => ctx.log(`Download check failed: ${e.stack || e}`)), secs * 1000);
  setTimeout(() => tick(ctx).catch(() => {}), 1500);
}

export function queueImport(ctx, downloadId) {
  if (importQueue.includes(downloadId)) return;
  importQueue.push(downloadId);
  if (!importing) drainImports(ctx);
}

async function drainImports(ctx) {
  importing = true;
  while (importQueue.length) {
    const id = importQueue.shift();
    try { await importDownload(ctx, id); } catch (err) {
      ctx.log(`Import of download ${id} crashed: ${err.stack || err}`);
      ctx.db.prepare("UPDATE downloads SET import_status = 'failed', import_message = ? WHERE id = ?").run(String(err.message || err), id);
    }
  }
  importing = false;
}

/** Which transfer to use: hardlink torrents (they keep seeding), move usenet downloads. */
export function chooseAction(client, isTorrent) {
  if (client.import_action && client.import_action !== 'auto') return client.import_action;
  return isTorrent ? 'hardlink' : 'move';
}

async function importDownload(ctx, id) {
  const { db, log } = ctx;
  const d = db.prepare('SELECT * FROM downloads WHERE id = ?').get(id);
  if (!d || !['pending', 'failed'].includes(d.import_status)) return;
  const client = db.prepare('SELECT * FROM download_clients WHERE id = ?').get(d.client_id);
  const set = (status, message) => db.prepare("UPDATE downloads SET import_status = ?, import_message = ?, updated_at = datetime('now') WHERE id = ?").run(status, message, id);
  db.prepare("UPDATE downloads SET import_status = 'importing', import_attempts = import_attempts + 1 WHERE id = ?").run(id);
  if (!d.local_path) return set('failed', 'The download client didn’t say where the files are.');

  // Grabbed from the wanted list? Then we know exactly what it is.
  const tmdbId = hooks.tmdbFor?.(ctx, d) || null;
  const plan = await planImport(ctx, d.local_path, { libraryId: d.library_id, hintName: d.title, kind: d.kind, tmdbId });
  const done = (ok, msg) => hooks.onImported?.(ctx, d, ok, msg);
  if (plan.error) return set('failed', plan.error);
  if (plan.tmdbError) return set('failed', `Couldn't look it up on TMDB: ${plan.tmdbError}. Gawp will try again in 10 minutes.`);
  const unsure = plan.candidates.filter((c) => c.decision !== 'skip' && !c.matched);
  const undecided = plan.candidates.filter((c) => c.decision === 'skip' && /work out|look it up/i.test(c.reason || ''));
  if (unsure.length || undecided.length) {
    const tmdbOn = !!getSetting(db, 'tmdb_api_key', process.env.TMDB_API_KEY || '');
    if (tmdbOn || undecided.length) return set('review', unsure.length ? 'Couldn’t identify it for sure. Check it and import by hand.' : undecided[0].reason);
  }
  const toImport = plan.candidates.filter((c) => c.decision === 'import' || c.decision === 'upgrade');
  if (!toImport.length) { done(false, plan.candidates[0]?.reason); return set('skipped', plan.candidates[0]?.reason || 'Nothing to import'); }

  const { results, libraries } = await runImport(ctx, plan.candidates, { action: chooseAction(client, !!d.is_torrent), downloadId: id });
  const ok = results.filter((r) => r.result === 'imported' || r.result === 'upgraded');
  const failed = results.filter((r) => r.result === 'failed');
  for (const lib of libraries) requestScan(ctx, lib);
  if (!ok.length) { done(false, failed[0]?.message); return set('failed', failed[0]?.message || 'Nothing was imported'); }
  done(true, `${ok.length} file${ok.length === 1 ? '' : 's'} imported`);
  set(failed.length ? 'partial' : 'imported', `${ok.length} file${ok.length === 1 ? '' : 's'} imported${failed.length ? `, ${failed.length} failed: ${failed[0].message}` : ''}`);
  log(`Imported "${d.title}" (${ok.length} files)`);
  if (client?.remove_after_import && !failed.length) {
    await connectorFor(client).remove(d.remote_id, false).catch((e) => log(`Couldn't remove "${d.title}" from ${client.name}: ${e.message}`));
  }
}

/** Send a link to the right client. */
export async function addDownload(ctx, { url, kind, clientId }) {
  const { db } = ctx;
  const isNzb = /\.nzb(\?|$)/i.test(url) || /[?&]t=get|\/getnzb\//i.test(url);
  const isTorrent = /^magnet:/i.test(url) || /\.torrent(\?|$)/i.test(url);
  const clients = db.prepare('SELECT * FROM download_clients WHERE enabled = 1 ORDER BY id').all();
  const client = (clientId && clients.find((c) => c.id === clientId))
    || clients.find((c) => (isNzb ? CLIENT_TYPES[c.type].kind === 'usenet' : isTorrent ? CLIENT_TYPES[c.type].kind === 'torrent' : false))
    || clients[0];
  if (!client) throw new Error('Add a download client in Settings first.');
  const category = kind === 'episode' ? client.tv_category : client.movie_category;
  await connectorFor(client).add({ url, category });
  setTimeout(() => tick(ctx).catch(() => {}), 2000);
  return { client: client.name, category };
}
