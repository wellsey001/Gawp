// Import from Sonarr and Radarr: shows, films, which episodes are wanted, quality profiles (with custom formats),
// delay and release profiles, indexers and download clients. Reads their v3 API; never changes anything there.
import { QUALITIES, rank } from './quality.js';
import { tmdbClient } from './metadata.js';
import { addWanted } from './wanted.js';
import { setSetting, getSetting } from './db.js';

const MASK = /^\*+$/;
const trim = (p) => String(p || '').replace(/\/+$/, '');
const under = (p, root) => trim(p) === trim(root) || trim(p).startsWith(`${trim(root)}/`);

export class Arr {
  constructor(app, { url, apiKey }) {
    this.app = app; // 'sonarr' | 'radarr'
    this.base = String(url || '').trim().replace(/\/+$/, '');
    this.key = String(apiKey || '').trim();
    if (!/^https?:\/\//.test(this.base)) throw new Error(`${this.label} address should start with http://`);
    if (!this.key) throw new Error(`${this.label} needs its API key (Settings → General in ${this.label})`);
  }
  get label() { return this.app === 'sonarr' ? 'Sonarr' : 'Radarr'; }
  async get(path) {
    let res;
    try {
      res = await fetch(`${this.base}/api/v3/${path}`, { headers: { 'X-Api-Key': this.key, accept: 'application/json' }, signal: AbortSignal.timeout(60_000) });
    } catch (err) { throw new Error(`Couldn’t reach ${this.label} at ${this.base} (${err.cause?.code || err.message})`); }
    if (res.status === 401) throw new Error(`${this.label} rejected the API key`);
    if (res.status === 404 && path === 'system/status') throw new Error(`That doesn’t look like ${this.label}. Check the address, including any URL base like /sonarr`);
    if (!res.ok) throw new Error(`${this.label} said ${res.status} for ${path.split('?')[0]}`);
    return res.json();
  }
}

// ---------- Mapping ----------

/** Sonarr/Radarr quality name → Gawp's. null when Gawp has nothing like it (CAM, BR-DISK, Raw-HD…). */
export function mapQuality(name) {
  const n = String(name || '');
  if (/remux/i.test(n)) return /2160/.test(n) ? 'Remux-2160p' : /1080/.test(n) ? 'Remux-1080p' : null;
  const m = n.match(/^(WEBDL|WEBRip|Bluray|HDTV)-(720p|1080p|2160p)$/i);
  if (m) return QUALITIES.find((q) => q.toLowerCase() === `${m[1]}-${m[2]}`.toLowerCase()) || null;
  if (/^(Bluray|DVD)-?(480p|576p)?$|^DVD(-R)?$/i.test(n)) return 'DVD';
  if (/(480p|576p)$/i.test(n) || /^SDTV$/i.test(n)) return 'SDTV';
  return null;
}

/** Flatten a profile's items (groups included) into [{ id, names, allowed }] where id is the quality or group id. */
function profileEntries(p) {
  return (p.items || []).map((it) => (it.items?.length
    ? { id: it.id, group: it.name, allowed: !!it.allowed, names: it.items.map((x) => x.quality?.name) }
    : { id: it.quality?.id, allowed: !!it.allowed, names: [it.quality?.name] }));
}

/** Custom formats Gawp can copy: ones that only look at the release name or release group. */
export function formatToTerm(cf) {
  const specs = cf.specifications || [];
  if (!specs.length) return null;
  const parts = [];
  for (const s of specs) {
    const v = s.fields?.find?.((f) => f.name === 'value')?.value ?? s.fields?.value;
    if (s.negate || !v) return null;
    if (s.implementation === 'ReleaseTitleSpecification') parts.push(String(v));
    else if (s.implementation === 'ReleaseGroupSpecification') parts.push(`(?:^|[-. \\[])(?:${v})(?:$|[\\]. ])`);
    else return null;
  }
  // Specifications with "required" must all match; Gawp terms are single patterns, so only all-optional (any of) works
  if (parts.length > 1 && specs.some((s) => s.required)) return null;
  return parts.length === 1 ? `/${parts[0]}/i` : `/(?:${parts.join(')|(?:')})/i`;
}

/** One Sonarr/Radarr quality profile → Gawp fields, plus notes about anything that didn't survive. */
export function mapProfile(p, formats = []) {
  const entries = profileEntries(p);
  const notes = [];
  const allowed = new Set();
  for (const e of entries.filter((x) => x.allowed)) {
    for (const n of e.names) {
      const q = mapQuality(n);
      if (q) allowed.add(q); else if (!/unknown/i.test(n || '')) notes.push(`${n} has no match in Gawp`);
    }
  }
  const qualities = QUALITIES.filter((q) => allowed.has(q)).reverse(); // best first, like the built-in ones
  const cut = entries.find((e) => e.id === p.cutoff);
  const cutKeys = (cut?.names || []).map(mapQuality).filter(Boolean);
  // Reaching anything in the cutoff group counts, so use the lowest of them
  let cutoff = cutKeys.sort((a, b) => rank(a) - rank(b))[0] || qualities[0] || 'WEBDL-1080p';
  if (!qualities.includes(cutoff)) cutoff = qualities[0] || cutoff;

  const preferred = [];
  const mustNot = [];
  for (const fi of p.formatItems || []) {
    if (!fi.score) continue;
    const cf = formats.find((f) => f.id === fi.format);
    if (!cf) continue;
    const term = formatToTerm(cf);
    if (!term) { notes.push(`Custom format “${cf.name}” looks at more than the release name, so it was left out`); continue; }
    if (fi.score <= -10000) mustNot.push(term); // the TRaSH "never grab" convention
    else preferred.push(`${term} = ${fi.score}`);
  }
  return {
    name: p.name, qualities, cutoff, upgrades: p.upgradeAllowed !== false,
    preferred: preferred.join('\n'), mustNot: mustNot.join('\n'),
    minScore: p.minFormatScore ? p.minFormatScore : null,
    usable: qualities.length > 0, notes: [...new Set(notes)],
  };
}

const field = (x, name) => x.fields?.find((f) => f.name === name)?.value;

function indexerOut(app, ix) {
  const impl = String(ix.implementation || '').toLowerCase();
  if (impl !== 'torznab' && impl !== 'newznab') return { name: ix.name, skip: `${ix.implementation} indexers can’t be copied. Add it through Prowlarr instead` };
  const base = String(field(ix, 'baseUrl') || '').replace(/\/+$/, '');
  const apiPath = String(field(ix, 'apiPath') || '/api');
  const key = field(ix, 'apiKey');
  const cats = (field(ix, 'categories') || []).join(',');
  return {
    name: ix.name, type: impl, url: `${base}${apiPath.startsWith('/') ? '' : '/'}${apiPath}`, priority: ix.priority || 25, enabled: ix.enableRss !== false || ix.enableAutomaticSearch !== false,
    keyMasked: !key || MASK.test(key), apiKey: key && !MASK.test(key) ? key : null,
    movieCats: app === 'radarr' ? cats : null, tvCats: app === 'sonarr' ? cats : null,
    prowlarr: /\/\d+\/?$/.test(base),
  };
}

function clientOut(app, c, mappings) {
  const impl = String(c.implementation || '').toLowerCase();
  const type = impl === 'qbittorrent' ? 'qbittorrent' : impl === 'sabnzbd' ? 'sabnzbd' : null;
  if (!type) return { name: c.name, skip: `Gawp works with qBittorrent and SABnzbd, not ${c.implementation}` };
  const host = field(c, 'host');
  const urlBase = String(field(c, 'urlBase') || '').replace(/^\/?/, '/').replace(/\/$/, '');
  const url = `${field(c, 'useSsl') ? 'https' : 'http'}://${host}:${field(c, 'port')}${urlBase === '/' ? '' : urlBase}`;
  const cat = field(c, app === 'sonarr' ? 'tvCategory' : 'movieCategory') || null;
  return {
    name: c.name, type, url, host, username: field(c, 'username') || null,
    passwordMasked: type === 'qbittorrent' && !!field(c, 'password'), apiKeyMasked: type === 'sabnzbd',
    movieCategory: app === 'radarr' ? cat : null, tvCategory: app === 'sonarr' ? cat : null,
    removeAfterImport: !!c.removeCompletedDownloads,
    pathMaps: mappings.filter((m) => String(m.host).toLowerCase() === String(host).toLowerCase()).map((m) => ({ remote: m.remotePath, local: m.localPath })),
  };
}

/** Merge entries from both apps that point at the same thing. */
function mergeBy(list, keyOf, merge) {
  const out = new Map();
  for (const x of list) {
    const k = keyOf(x);
    out.set(k, out.has(k) ? merge(out.get(k), x) : { ...x });
  }
  return [...out.values()];
}

// ---------- Reading ----------

/** Read everything from one or both apps. Keeps the raw lists for the import step. */
export async function readArr({ sonarr, radarr }) {
  const apps = [];
  if (sonarr?.url) apps.push(new Arr('sonarr', sonarr));
  if (radarr?.url) apps.push(new Arr('radarr', radarr));
  if (!apps.length) throw new Error('Fill in Sonarr, Radarr or both');
  const raw = {};
  for (const a of apps) {
    const status = await a.get('system/status');
    if (!String(status.appName || a.label).toLowerCase().includes(a.app)) throw new Error(`The ${a.label} address is actually ${status.appName}`);
    const [titles, profiles, formats, indexers, clients, roots, mappings, delays, releaseProfiles] = await Promise.all([
      a.get(a.app === 'sonarr' ? 'series' : 'movie'), a.get('qualityprofile'), a.get('customformat').catch(() => []),
      a.get('indexer'), a.get('downloadclient'), a.get('rootfolder'), a.get('remotepathmapping').catch(() => []),
      a.get('delayprofile').catch(() => []), a.app === 'sonarr' ? a.get('releaseprofile').catch(() => []) : [],
    ]);
    raw[a.app] = { version: status.version, titles, profiles, formats, indexers, clients, roots, mappings, delays, releaseProfiles };
  }
  return raw;
}

/** What the import would bring in, for the person to check before going ahead. */
export function summarise(db, raw) {
  const libs = db.prepare('SELECT id, name, type, paths FROM libraries').all().map((l) => ({ ...l, paths: JSON.parse(l.paths) }));
  const apps = Object.entries(raw);
  const profiles = apps.flatMap(([app, r]) => r.profiles.map((p) => ({ app, arrId: p.id, ...mapProfile(p, r.formats),
    used: r.titles.filter((t) => t.qualityProfileId === p.id).length })));
  const indexers = mergeBy(apps.flatMap(([app, r]) => r.indexers.map((ix) => indexerOut(app, ix))).filter((x) => !x.skip),
    (x) => x.url, (a, b) => ({ ...a, movieCats: a.movieCats || b.movieCats, tvCats: a.tvCats || b.tvCats, apiKey: a.apiKey || b.apiKey, keyMasked: a.keyMasked && b.keyMasked }));
  const skippedIndexers = apps.flatMap(([, r]) => r.indexers.map((ix) => indexerOut('', ix))).filter((x) => x.skip);
  const clients = mergeBy(apps.flatMap(([app, r]) => r.clients.map((c) => clientOut(app, c, r.mappings))).filter((x) => !x.skip),
    (x) => `${x.type}:${x.url}`, (a, b) => ({ ...a, movieCategory: a.movieCategory || b.movieCategory, tvCategory: a.tvCategory || b.tvCategory, pathMaps: [...a.pathMaps, ...b.pathMaps.filter((m) => !a.pathMaps.some((x) => x.remote === m.remote))] }));
  const skippedClients = apps.flatMap(([, r]) => r.clients.map((c) => clientOut('', c, []))).filter((x) => x.skip);
  const roots = apps.flatMap(([app, r]) => r.roots.map((f) => {
    const type = app === 'sonarr' ? 'tv' : 'movies';
    const clean = f.path.replace(/\/+$/, '');
    const match = libs.find((l) => l.type === type && l.paths.some((p) => p.replace(/\/+$/, '') === clean))
      || libs.find((l) => l.type === type && l.paths.some((p) => p.replace(/\/+$/, '').split('/').pop().toLowerCase() === clean.split('/').pop().toLowerCase()))
      || libs.find((l) => l.type === type);
    return { app, path: f.path, type, count: r.titles.filter((t) => under(t.path || t.rootFolderPath, clean)).length, libraryId: match?.id || null };
  }));
  const s = raw.sonarr; const rd = raw.radarr;
  const delay = [...(s?.delays || []), ...(rd?.delays || [])].find((d) => !(d.tags || []).length);
  const release = (s?.releaseProfiles || []).filter((p) => p.enabled !== false && !(p.tags || []).length);
  const have = new Set(db.prepare('SELECT kind, tmdb_id FROM wanted').all().map((r) => `${r.kind}:${r.tmdb_id}`));
  return {
    apps: Object.fromEntries(apps.map(([app, r]) => [app, { version: r.version }])),
    series: s ? { total: s.titles.length, monitored: s.titles.filter((t) => t.monitored).length, anime: s.titles.filter((t) => t.seriesType === 'anime').length, daily: s.titles.filter((t) => t.seriesType === 'daily').length,
      already: s.titles.filter((t) => t.tmdbId && have.has(`series:${t.tmdbId}`)).length } : null,
    movies: rd ? { total: rd.titles.length, monitored: rd.titles.filter((t) => t.monitored).length, missing: rd.titles.filter((t) => t.monitored && !t.hasFile).length,
      already: rd.titles.filter((t) => have.has(`movie:${t.tmdbId}`)).length } : null,
    profiles, indexers, skippedIndexers, clients, skippedClients, roots,
    delay: delay ? { usenet: delay.enableUsenet ? delay.usenetDelay || 0 : 0, torrent: delay.enableTorrent ? delay.torrentDelay || 0 : 0,
      prefer: delay.preferredProtocol === 'torrent' ? 'torrent' : delay.preferredProtocol === 'usenet' ? 'usenet' : 'either', bypass: !!delay.bypassIfHighestQuality } : null,
    release: release.length ? { required: release.flatMap((p) => p.required || []), ignored: release.flatMap((p) => p.ignored || []) } : null,
  };
}

// ---------- Importing ----------

export const job = { running: false, phase: null, done: 0, total: 0, log: [], result: null, error: null };
const say = (line) => { job.log.push(line); if (job.log.length > 400) job.log.shift(); };

/**
 * choices: { sonarr, radarr (url/apiKey), profiles: bool, indexers: bool, clients: bool, delay: bool, titles: bool,
 *            roots: { 'app:path': libraryId }, indexerKeys: { url: key }, sharedKey, clientSecrets: { 'type:url': { password, apiKey } } }
 */
export async function runImport(ctx, choices) {
  if (job.running) throw new Error('An import is already running');
  Object.assign(job, { running: true, phase: 'Reading Sonarr and Radarr', done: 0, total: 0, log: [], result: null, error: null });
  const { db } = ctx;
  const counts = { profiles: 0, indexers: 0, clients: 0, series: 0, movies: 0, skipped: 0, failed: 0 };
  try {
    const raw = await readArr(choices);
    const sum = summarise(db, raw);
    const profileIds = new Map(); // 'app:arrId' → Gawp id

    if (choices.profiles !== false) {
      job.phase = 'Quality profiles';
      const extraMust = sum.release?.required?.join('\n') || '';
      const extraNot = sum.release?.ignored?.join('\n') || '';
      for (const p of sum.profiles) {
        if (!p.usable) { say(`Skipped profile “${p.name}”: none of its qualities exist in Gawp`); continue; }
        const app = p.app === 'sonarr' ? 'Sonarr' : 'Radarr';
        const same = db.prepare('SELECT * FROM quality_profiles WHERE name = ? OR name = ?').all(p.name, `${p.name} (${app})`)
          .find((x) => x.qualities === JSON.stringify(p.qualities) && x.cutoff === p.cutoff && x.preferred === p.preferred);
        if (same) { profileIds.set(`${p.app}:${p.arrId}`, same.id); continue; }
        const name = db.prepare('SELECT 1 FROM quality_profiles WHERE name = ?').get(p.name) ? `${p.name} (${app})` : p.name;
        const id = Number(db.prepare(`INSERT INTO quality_profiles (name, qualities, cutoff, upgrades, must_contain, must_not_contain, preferred, min_score)
                                      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(name, JSON.stringify(p.qualities), p.cutoff, p.upgrades ? 1 : 0, p.app === 'sonarr' ? extraMust : '',
            [p.mustNot, p.app === 'sonarr' ? extraNot : ''].filter(Boolean).join('\n'), p.preferred, p.minScore).lastInsertRowid);
        profileIds.set(`${p.app}:${p.arrId}`, id);
        counts.profiles++;
        say(`Added quality profile “${name}”${p.notes.length ? ` (${p.notes.length} thing${p.notes.length === 1 ? '' : 's'} left out)` : ''}`);
      }
    }

    if (choices.delay !== false && sum.delay) {
      setSetting(db, 'delay_usenet', sum.delay.usenet);
      setSetting(db, 'delay_torrent', sum.delay.torrent);
      setSetting(db, 'prefer_protocol', sum.delay.prefer);
      setSetting(db, 'delay_bypass', sum.delay.bypass ? 1 : 0);
      say(`Copied the delay profile (Usenet ${sum.delay.usenet} min, torrents ${sum.delay.torrent} min)`);
    }

    if (choices.indexers !== false) {
      job.phase = 'Indexers';
      for (const ix of sum.indexers) {
        if (db.prepare('SELECT 1 FROM indexers WHERE url = ?').get(ix.url)) { say(`Indexer “${ix.name}” is already in Gawp`); continue; }
        const key = ix.apiKey || choices.indexerKeys?.[ix.url] || (ix.prowlarr ? choices.sharedKey : null) || choices.sharedKey || null;
        db.prepare('INSERT INTO indexers (name, type, url, api_key, movie_cats, tv_cats, priority, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(ix.name, ix.type, ix.url, key, ix.movieCats || '2000', ix.tvCats || '5000', Math.max(1, Math.min(50, ix.priority)), key ? 1 : 0);
        counts.indexers++;
        say(key ? `Added indexer “${ix.name}”` : `Added indexer “${ix.name}”, turned off until you add its API key`);
      }
    }

    if (choices.clients !== false) {
      job.phase = 'Download clients';
      for (const c of sum.clients) {
        if (db.prepare('SELECT 1 FROM download_clients WHERE type = ? AND url = ?').get(c.type, c.url)) { say(`Download client “${c.name}” is already in Gawp`); continue; }
        const secret = choices.clientSecrets?.[`${c.type}:${c.url}`] || {};
        const missing = (c.passwordMasked && !secret.password) || (c.apiKeyMasked && !secret.apiKey);
        db.prepare(`INSERT INTO download_clients (name, type, url, username, password, api_key, movie_category, tv_category, path_maps, remove_after_import, enabled)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(c.name, c.type, c.url, c.username, secret.password || null, secret.apiKey || null, c.movieCategory, c.tvCategory, JSON.stringify(c.pathMaps), c.removeAfterImport ? 1 : 0, missing ? 0 : 1);
        counts.clients++;
        say(missing ? `Added “${c.name}”, turned off until you add its ${c.type === 'sabnzbd' ? 'API key' : 'password'}` : `Added download client “${c.name}”`);
      }
    }

    if (choices.titles !== false) {
      const tmdb = tmdbClient(db);
      if (!tmdb.configured) throw new Error('Add a TMDB key in Settings → Artwork and details first');
      const libFor = (app, t) => {
        const root = sum.roots.filter((r) => r.app === app && under(t.path || t.rootFolderPath, r.path)).sort((a, b) => b.path.length - a.path.length)[0];
        const v = root ? choices.roots?.[`${app}:${root.path}`] ?? root.libraryId : null;
        return v === 'skip' ? 'skip' : Number(v) || null;
      };
      const movies = raw.radarr?.titles || [];
      const series = raw.sonarr?.titles || [];
      job.total = movies.length + series.length;

      job.phase = 'Films';
      for (const m of movies) {
        job.done++;
        const lib = libFor('radarr', m);
        if (lib === 'skip') { counts.skipped++; continue; }
        try {
          const existed = db.prepare("SELECT 1 FROM wanted WHERE kind = 'movie' AND tmdb_id = ?").get(m.tmdbId);
          await addWanted(ctx, { kind: 'movie', tmdbId: m.tmdbId, libraryId: lib, profileId: profileIds.get(`radarr:${m.qualityProfileId}`) || null, monitor: m.monitored ? 'all' : 'none', search: false });
          if (existed) counts.skipped++; else counts.movies++;
        } catch (err) { counts.failed++; say(`Couldn’t add ${m.title}: ${err.message}`); }
      }

      job.phase = 'Shows';
      const sonarr = choices.sonarr?.url ? new Arr('sonarr', choices.sonarr) : null;
      for (const s of series) {
        job.done++;
        const lib = libFor('sonarr', s);
        if (lib === 'skip') { counts.skipped++; continue; }
        try {
          let tmdbId = s.tmdbId || null;
          if (!tmdbId && s.tvdbId) tmdbId = (await tmdb.findByExternal(s.tvdbId, 'tvdb_id'))?.tv_results?.[0]?.id || null;
          if (!tmdbId && s.imdbId) tmdbId = (await tmdb.findByExternal(s.imdbId, 'imdb_id'))?.tv_results?.[0]?.id || null;
          if (!tmdbId) { counts.failed++; say(`Couldn’t find ${s.title} on TMDB`); continue; }
          if (db.prepare("SELECT 1 FROM wanted WHERE kind = 'series' AND tmdb_id = ?").get(tmdbId)) { counts.skipped++; continue; }
          const id = await addWanted(ctx, { kind: 'series', tmdbId, libraryId: lib, profileId: profileIds.get(`sonarr:${s.qualityProfileId}`) || null,
            monitor: 'none', seriesType: s.seriesType, search: false });
          // Copy exactly which episodes Sonarr is after. Sonarr and TMDB usually number the same; anything that differs stays unmonitored.
          const eps = await sonarr.get(`episode?seriesId=${s.id}`).catch(() => []);
          const set = db.prepare('UPDATE wanted_episodes SET monitored = ? WHERE wanted_id = ? AND season = ? AND episode = ?');
          for (const e of eps) set.run(s.monitored && e.monitored ? 1 : 0, id, e.seasonNumber, e.episodeNumber);
          // New episodes: follow Sonarr's "monitor new items"
          db.prepare('UPDATE wanted SET monitor = ? WHERE id = ?').run(s.monitored && s.monitorNewItems !== 'none' ? 'future' : 'none', id);
          counts.series++;
        } catch (err) { counts.failed++; say(`Couldn’t add ${s.title}: ${err.message}`); }
      }
    }
    job.result = counts;
    job.phase = 'Done';
    say(`Finished: ${[[counts.movies, 'film'], [counts.series, 'show'], [counts.profiles, 'quality profile'], [counts.indexers, 'indexer'], [counts.clients, 'download client'], [counts.failed, 'problem']].filter(([n], i) => n || i < 2).map(([n, w]) => `${n} ${w}${n === 1 ? '' : 's'}`).join(', ')}.`);
    setSetting(db, 'arr_imported_at', new Date().toISOString());
  } catch (err) {
    job.error = err.message;
    job.phase = 'Stopped';
    say(`Stopped: ${err.message}`);
  } finally {
    job.running = false;
  }
  return job;
}

export const lastImport = (db) => getSetting(db, 'arr_imported_at', null);
