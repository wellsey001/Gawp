// Gawp web UI — plain modules, hash routing, no build step.
import { openPlayer, clock } from './player.js';
import { setup as setupDownloads, downloadsPage, importPage, stopDownloads, clientsPanel, namingPanel } from './downloads.js';
import { setup as setupAccount, authScreen, accountPanel, usersPanel, signOut } from './account.js';
import { setup as setupActivity, activityPage, stopActivity, playbackPanel } from './activity.js';
import { setup as setupApps, appsPanel } from './apps.js';
import { setup as setupWanted, discoverPage, wantedPage, wantedItemPage, indexersPanel, profilesPanel, requestsPanel } from './wanted.js';
const app = document.getElementById('app');
const nav = document.getElementById('nav');
const dialog = document.getElementById('dialog');

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, { method = 'GET', body } = {}) {
  // x-gawp tells the server this came from Gawp's own pages (other sites can't send it).
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'x-gawp': '1', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new CustomEvent('gawp:signedout'));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg, error = false) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.toggle('error', error);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

const runtime = (m) => (!m ? '' : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60 ? `${m % 60}m` : ''}`.trim());
const bytes = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`);
const date = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
const initials = (n) => n.split(/\s+/).map((w) => w[0]).slice(0, 2).join('');
const loading = () => { app.innerHTML = '<div class="loading" aria-label="Loading"><span></span></div>'; };

const ICONS = {
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1Z"/>',
  movies: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  tv: '<rect x="2.5" y="6.5" width="19" height="13" rx="3"/><path d="m8 2.5 4 4 4-4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  download: '<path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14"/>',
  play: '<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" fill="currentColor" stroke="none"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  wanted: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M11 8v6M8 11h6"/>',
  activity: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  restart: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4.5h4.5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
};
const icon = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name]}</svg>`;

function artImg(src, alt, placeholder) {
  return src
    ? `<img src="${esc(src)}" alt="${esc(alt)}" loading="lazy" decoding="async">`
    : `<div class="placeholder" aria-hidden="true">${esc(placeholder ?? alt)}</div>`;
}

function stateBadges(item) {
  let out = '';
  if (item.progress > 0 && !item.played) out += `<span class="progress" style="--w:${Math.max(3, item.progress * 100)}%"></span>`;
  if (item.played) out += `<span class="poster-badge done" title="Watched">${icon('check')}</span>`;
  else if (item.type === 'series' && item.unplayed && item.unplayed !== item.episodeCount) out += `<span class="poster-badge" title="${item.unplayed} to watch">${item.unplayed}</span>`;
  return out;
}

function posterCard(item, { wide = false, play = false } = {}) {
  const img = wide ? (item.still || item.backdrop) : item.poster;
  let sub = item.year || '';
  if (item.type === 'series' && item.episodeCount) sub = `${item.year ? `${item.year}, ` : ''}${item.episodeCount} episode${item.episodeCount === 1 ? '' : 's'}`;
  if (item.type === 'episode') sub = `S${item.seasonNumber}${item.episodeNumber != null ? ` E${item.episodeNumber}` : ''}  ${item.title}`;
  const name = item.type === 'episode' ? item.seriesTitle : item.title;
  const badge = item.matchStatus === 'unmatched' ? '<span class="poster-badge warn" title="No match found. Open it to fix">?</span>' : stateBadges(item);
  const href = play ? `#/play/${item.id}` : `#/item/${item.id}`;
  return `<a class="poster${wide ? ' wide' : ''}${play ? ' playable' : ''}" href="${href}">
    <div class="poster-art">${artImg(img, name)}${badge}</div>
    <div class="poster-name">${esc(name)}</div>
    ${sub ? `<div class="poster-sub">${esc(sub)}</div>` : ''}
  </a>`;
}

function facts(item, { rating = true } = {}) {
  const bits = [];
  if (item.year) bits.push(`<span>${item.year}</span>`);
  if (item.runtime && item.type !== 'series') bits.push(`<span>${runtime(item.runtime)}</span>`);
  if (item.certification) bits.push(`<span class="chip cert">${esc(item.certification)}</span>`);
  if (rating && item.rating) bits.push(`<span class="rating">${item.rating.toFixed(1)}</span>`);
  if (item.status && item.type === 'series') bits.push(`<span>${esc(item.status)}</span>`);
  return bits.length ? `<div class="facts">${bits.join('')}</div>` : '';
}

// ---------- state ----------
let libraries = [];
let settings = null;
let me = null; // the signed-in user

async function loadLibraries() {
  libraries = await api('/libraries');
  renderNav();
}

function renderNav() {
  const route = location.hash.slice(1) || '/';
  const current = (href) => (route === href || (href !== '/' && route.startsWith(href + '?')) ? ' aria-current="page"' : '');
  const admin = me?.role === 'admin';
  nav.innerHTML = `<li><a href="#/"${current('/')}>${icon('home')}<span>Home</span></a></li>`
    + libraries.map((l) => `<li><a href="#/library/${l.id}"${current(`/library/${l.id}`)}>${icon(l.type)}<span>${esc(l.name)}</span>
        <span class="count">${l.type === 'movies' ? l.counts.movies : l.counts.series}</span></a></li>`).join('')
    + `<li><a href="#/wanted"${route.startsWith('/wanted') || route.startsWith('/discover') ? ' aria-current="page"' : ''}>${icon('wanted')}<span>Wanted</span></a></li>`
    + (admin ? `<li class="nav-admin"><a href="#/activity"${route.startsWith('/activity') ? ' aria-current="page"' : ''}>${icon('activity')}<span>Now playing</span></a></li>` : '')
    + (admin && (dlSummary.clients || dlSummary.active || dlSummary.attention) ? `<li><a href="#/downloads"${route.startsWith('/downloads') || route.startsWith('/import') ? ' aria-current="page"' : ''}>${icon('download')}<span>Downloads</span>
        ${dlSummary.attention ? `<span class="count alert" title="Needs you">${dlSummary.attention}</span>` : dlSummary.active ? `<span class="count">${dlSummary.active}</span>` : ''}</a></li>` : '');
  document.querySelector('.nav-settings span').textContent = admin ? 'Settings' : 'Account';
  document.getElementById('me').innerHTML = me ? `<span class="me-name">${icon('user')}${esc(me.username)}</span><button class="me-out" id="sign-out">Sign out</button>` : '';
  document.getElementById('sign-out')?.addEventListener('click', signOut);
  document.querySelector('.nav-settings').toggleAttribute('aria-current', route.startsWith('/settings'));
  if (route.startsWith('/settings')) document.querySelector('.nav-settings').setAttribute('aria-current', 'page');
}

// ---------- downloads badge ----------
let dlSummary = { active: 0, attention: 0, clients: 0 };
let dlTimer;
async function pollDownloads() {
  clearTimeout(dlTimer);
  if (me?.role !== 'admin') return;
  try {
    const next = await api('/downloads/summary');
    const changed = JSON.stringify(next) !== JSON.stringify(dlSummary);
    dlSummary = next;
    if (changed) renderNav();
  } catch { /* server restarting */ }
  dlTimer = setTimeout(pollDownloads, 10000);
}

// ---------- scan status (poll) ----------
let lastRunning = false;
let pollTimer;
async function pollScan() {
  clearTimeout(pollTimer);
  try {
    const s = await api('/scan/status');
    const bar = document.getElementById('scanbar');
    bar.hidden = !s.running;
    if (s.running) {
      const pct = s.total ? Math.max(4, Math.round((s.done / s.total) * 100)) : 8;
      document.getElementById('scanbar-fill').style.width = `${pct}%`;
      const phase = { walking: 'Looking for files', probing: 'Reading files', metadata: 'Fetching artwork and details' }[s.phase] || 'Scanning';
      document.getElementById('scanbar-text').textContent = `${phase} in ${s.libraryName}${s.total ? ` (${s.done} of ${s.total})` : ''}`;
    }
    if (lastRunning && !s.running) {
      await loadLibraries();
      const r = location.hash.slice(1) || '/';
      if (r === '/' || r.startsWith('/library') || r.startsWith('/settings')) router({ quiet: true });
      if (s.lastResult) toast(`Scan finished: ${s.lastResult.added} added, ${s.lastResult.removed} removed`);
    }
    lastRunning = s.running;
    pollTimer = setTimeout(pollScan, s.running ? 1200 : 8000);
  } catch {
    pollTimer = setTimeout(pollScan, 10000);
  }
}

// ---------- pages ----------
async function homePage() {
  if (!libraries.length) {
    app.innerHTML = `<div class="page"><div class="empty">
      <div class="bars" aria-hidden="true"></div>
      <h1>Nothing on yet</h1>
      <p>Point Gawp at the folders where your films and TV live. It'll find everything, match it up and fetch the artwork.</p>
      ${me.role === 'admin' ? '<a class="btn primary" href="#/settings">Add a library</a>' : '<p class="muted">Ask an admin to add one.</p>'}
    </div></div>`;
    return;
  }
  const home = await api('/home');
  const f = home.featured;
  let hero = '';
  if (f.length) {
    hero = `<section class="hero" id="hero" aria-roledescription="carousel"></section>`;
  }
  const keyBanner = me.role === 'admin' && settings && !settings.tmdbConfigured
    ? `<div class="panel" style="margin:0 0 10px"><h2>Add a TMDB key to get artwork</h2><p>Your files are in, but without a key from The Movie Database there are no posters or descriptions. It's free and takes a minute.</p><a class="btn primary" href="#/settings">Add key</a></div>` : '';
  app.innerHTML = `${hero}<div class="page" style="padding-top:${f.length ? 8 : 28}px">${keyBanner}
    ${home.rows.map((row) => `<section class="shelf">
      <div class="shelf-head"><h2 class="row-title">${esc(row.title)}</h2>${row.libraryId ? `<a href="#/library/${row.libraryId}">See all</a>` : ''}</div>
      <div class="rail${row.wide ? ' wide' : ''}">${row.items.map((i) => posterCard(i, { wide: row.wide, play: row.play })).join('')}</div>
    </section>`).join('')}
  </div>`;
  if (f.length) startHero(f);
}

let heroTimer;
function startHero(items) {
  let idx = 0;
  const el = document.getElementById('hero');
  const show = (i) => {
    idx = (i + items.length) % items.length;
    const it = items[idx];
    el.innerHTML = `<div class="hero-bg">${it.backdrop ? `<img src="${esc(it.backdrop)}" alt="">` : ''}</div>
      <div class="hero-body">
        ${it.logo ? `<img class="logo-img" src="${esc(it.logo)}" alt="${esc(it.title)}">` : `<h1>${esc(it.title)}</h1>`}
        <div style="margin-top:14px">${facts(it)}</div>
        <p>${esc(it.overview)}</p>
        <a class="btn primary" href="#/item/${it.id}">View details</a>
        ${items.length > 1 ? `<div class="hero-dots">${items.map((x, n) => `<button aria-label="Show ${esc(x.title)}" ${n === idx ? 'aria-current="true"' : ''} data-i="${n}"></button>`).join('')}</div>` : ''}
      </div>`;
    el.querySelectorAll('.hero-dots button').forEach((b) => b.addEventListener('click', () => { show(Number(b.dataset.i)); restart(); }));
  };
  const restart = () => {
    clearInterval(heroTimer);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) heroTimer = setInterval(() => document.getElementById('hero') ? show(idx + 1) : clearInterval(heroTimer), 9000);
  };
  show(0);
  restart();
}

async function libraryPage(id, params) {
  const lib = libraries.find((l) => l.id === Number(id));
  if (!lib) { app.innerHTML = '<div class="page"><h1 class="page-title">Library not found</h1></div>'; return; }
  const sort = params.get('sort') || 'title';
  const genre = params.get('genre') || '';
  const q = params.get('q') || '';
  const unmatched = params.get('unmatched') === '1';
  const unplayed = params.get('unplayed') === '1';
  const qs = new URLSearchParams({ library: id, sort, limit: 500 });
  if (genre) qs.set('genre', genre);
  if (q) qs.set('q', q);
  if (unmatched) qs.set('unmatched', '1');
  if (unplayed) qs.set('unplayed', '1');
  const [{ items, total }, genres] = await Promise.all([api(`/items?${qs}`), api(`/genres?library=${id}`)]);
  const nounOne = lib.type === 'movies' ? 'film' : 'show';
  const setParam = (k, v) => {
    const p = new URLSearchParams(params);
    if (v) p.set(k, v); else p.delete(k);
    location.hash = `#/library/${id}${p.toString() ? `?${p}` : ''}`;
  };
  app.innerHTML = `<div class="page">
    <h1 class="page-title">${esc(lib.name)}</h1>
    <div class="toolbar">
      <input class="input search" type="search" placeholder="Search ${esc(lib.name.toLowerCase())}" value="${esc(q)}" aria-label="Search" id="q">
      <div class="segmented" role="group" aria-label="Sort">
        ${[['title', 'A to Z'], ['added', 'Recently added'], ['year', 'Year'], ['rating', 'Rating']].map(([k, label]) => `<button data-sort="${k}" aria-pressed="${sort === k}">${label}</button>`).join('')}
      </div>
      ${genres.length ? `<select class="input" id="genre" style="width:auto" aria-label="Genre"><option value="">All genres</option>${genres.map((g) => `<option ${g.genre === genre ? 'selected' : ''}>${esc(g.genre)}</option>`).join('')}</select>` : ''}
      <button class="btn ghost small" id="unplayed" aria-pressed="${unplayed}">${unplayed ? 'Showing unwatched' : 'Unwatched only'}</button>
      <span class="spacer"></span>
      ${lib.counts.unmatched && me.role === 'admin' ? `<button class="btn ghost small" id="unmatched" aria-pressed="${unmatched}">${unmatched ? 'Show everything' : `${lib.counts.unmatched} need matching`}</button>` : ''}
      <span class="muted small">${total} ${nounOne}${total === 1 ? '' : 's'}</span>
    </div>
    ${items.length ? `<div class="grid">${items.map((i) => posterCard(i)).join('')}</div>`
      : `<div class="empty"><h1>${q || genre ? 'No matches' : 'Empty for now'}</h1><p>${q || genre ? 'Try a different search or genre.' : 'Gawp hasn’t found any videos in this library’s folders yet. Check the folders in Settings, then scan again.'}</p></div>`}
  </div>`;
  let t;
  app.querySelector('#q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => setParam('q', e.target.value.trim()), 300); });
  app.querySelectorAll('[data-sort]').forEach((b) => b.addEventListener('click', () => setParam('sort', b.dataset.sort === 'title' ? '' : b.dataset.sort)));
  app.querySelector('#genre')?.addEventListener('change', (e) => setParam('genre', e.target.value));
  app.querySelector('#unmatched')?.addEventListener('click', () => setParam('unmatched', unmatched ? '' : '1'));
  app.querySelector('#unplayed').addEventListener('click', () => setParam('unplayed', unplayed ? '' : '1'));
  if (q) { const el = app.querySelector('#q'); el.focus(); el.setSelectionRange(q.length, q.length); }
}

function peopleSection(people, heading = 'Cast and crew') {
  if (!people?.length) return '';
  return `<section class="section"><h2>${heading}</h2><div class="people">${people.map((p) => `<div class="person">
    ${p.profile ? `<img src="${esc(p.profile)}" alt="" loading="lazy">` : `<div class="face" aria-hidden="true">${esc(initials(p.name))}</div>`}
    <b>${esc(p.name)}</b><span>${esc(p.role || p.character || '')}</span></div>`).join('')}</div></section>`;
}

function filesSection(files) {
  if (!files?.length) return '';
  const langName = (code) => { try { return code ? new Intl.DisplayNames(['en-GB'], { type: 'language' }).of(code) : 'Unknown'; } catch { return code; } };
  const channels = (n) => ({ 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' }[n] || `${n} ch`);
  return `<section class="section"><h2>${files.length > 1 ? 'Files' : 'File'}</h2><div class="files">${files.map((f) => {
    const v = f.video;
    return `<div class="file">
      <div class="file-name">${esc(f.name)}</div>
      <div class="file-path">${esc(f.path)}</div>
      <div class="facts" style="margin-top:10px">
        ${f.resolution ? `<span class="chip">${esc(f.resolution)}</span>` : ''}
        ${v?.hdr ? `<span class="chip">${esc(v.hdr)}</span>` : ''}
        ${f.quality?.source ? `<span class="chip">${esc(f.quality.source)}</span>` : ''}
        <span>${bytes(f.size)}</span>
        ${f.duration ? `<span>${runtime(Math.round(f.duration / 60)) || `${f.duration}s`}</span>` : ''}
        ${f.bitrate ? `<span>${(f.bitrate / 1e6).toFixed(1)} Mbps</span>` : ''}
      </div>
      ${f.probeError ? `<ul class="errors"><li>Couldn't read this file: ${esc(f.probeError)}</li></ul>` : `<div class="file-streams">
        ${v ? `<div><h4>Video</h4><ul><li>${esc(v.codec?.toUpperCase())} ${v.width}×${v.height}${v.fps ? `, ${v.fps} fps` : ''}${v.bitDepth ? `, ${v.bitDepth}-bit` : ''}</li></ul></div>` : ''}
        ${f.audio.length ? `<div><h4>Audio</h4><ul>${f.audio.map((a) => `<li>${esc(langName(a.language))}, ${esc((a.codec || '').toUpperCase())} ${channels(a.channels)}${a.title ? ` (${esc(a.title)})` : ''}</li>`).join('')}</ul></div>` : ''}
        ${f.subtitles.length ? `<div><h4>Subtitles</h4><ul>${f.subtitles.map((s) => `<li>${esc(langName(s.language))}${s.forced ? ', forced' : ''}${s.title ? ` (${esc(s.title)})` : ''}</li>`).join('')}</ul></div>` : ''}
      </div>`}
    </div>`;
  }).join('')}</div></section>`;
}

async function itemPage(id, params) {
  const item = await api(`/items/${id}`);
  if (item.type === 'season') { location.replace(`#/item/${item.seriesId}?season=${item.seasonNumber}`); return; }

  const isEp = item.type === 'episode';
  const crumbs = isEp
    ? `<a class="crumbs" href="#/item/${item.series.id}?season=${item.seasonNumber}">${esc(item.series.title)}, ${item.seasonNumber === 0 ? 'Specials' : `season ${item.seasonNumber}`}</a>`
    : `<a class="crumbs" href="#/library/${item.libraryId}">${esc(libraries.find((l) => l.id === item.libraryId)?.name || 'Library')}</a>`;
  const title = isEp ? `${item.episodeNumber != null ? `${item.episodeNumber}. ` : ''}${item.title}` : item.title;
  const unmatched = item.matchStatus === 'unmatched';
  const canIdentify = me.role === 'admin' && (item.type === 'movie' || item.type === 'series');

  app.innerHTML = `<section class="detail-hero">
      <div class="hero-bg">${item.backdrop ? `<img src="${esc(item.backdrop)}" alt="">` : ''}</div>
      <div class="detail-top">
        <div class="poster${isEp ? ' wide' : ''}"><div class="poster-art">${artImg(isEp ? item.still : item.poster, item.title)}</div></div>
        <div class="detail-info">
          ${crumbs}
          <h1>${esc(title)}</h1>
          ${item.originalTitle ? `<div class="muted" style="margin-top:6px">${esc(item.originalTitle)}</div>` : ''}
          <div style="margin-top:12px">${facts({ ...item, year: isEp ? null : item.year })}${isEp && item.airDate ? `<div class="facts" style="margin-top:6px"><span>Aired ${date(item.airDate)}</span></div>` : ''}</div>
          ${item.genres?.length ? `<div class="genres">${item.genres.map((g) => `<span class="chip">${esc(g)}</span>`).join('')}</div>` : ''}
        </div>
      </div>
    </section>
    <section class="section" style="margin-top:6px">
      ${unmatched ? `<p class="chip warn" style="padding:8px 12px">Gawp couldn't match this automatically. Use “Fix match” to pick the right title.</p>` : ''}
      ${item.tagline ? `<p class="tagline">${esc(item.tagline)}</p>` : ''}
      ${item.overview ? `<p class="overview">${esc(item.overview)}</p>` : ''}
      <div class="actions">
        ${playButtons(item)}
        ${canIdentify ? `<button class="btn${unmatched ? ' primary' : ''}" id="identify">${icon('search')}Fix match</button>` : ''}
        ${me.role === 'admin' ? `<button class="btn" id="refresh">${icon('refresh')}Refresh details</button>` : ''}
        ${item.studios?.length ? `<span class="muted small" style="align-self:center">${esc(item.studios.join(', '))}</span>` : ''}
      </div>
    </section>
    ${item.type === 'series' ? '<section class="section" id="seasons"></section>' : ''}
    ${peopleSection(item.people, isEp ? 'Guest stars' : 'Cast and crew')}
    ${filesSection(item.files)}
    <div style="height:40px"></div>`;

  app.querySelector('#refresh')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try { await api(`/items/${id}/refresh`, { method: 'POST' }); toast('Details refreshed'); router({ quiet: true }); }
    catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
  });
  app.querySelector('#identify')?.addEventListener('click', () => identifyDialog(item));
  app.querySelector('#played')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try { await api(`/items/${id}/played`, { method: 'POST', body: { played: !item.played } }); router({ quiet: true }); }
    catch (err) { toast(err.message, true); }
  });

  if (item.type === 'series') {
    const seasons = item.seasons;
    const el = app.querySelector('#seasons');
    if (!seasons.length) return;
    const wanted = params.get('season');
    const pick = seasons.find((s) => String(s.seasonNumber) === wanted) || seasons.find((s) => s.seasonNumber !== 0) || seasons[0];
    const season = await api(`/items/${pick.id}`);
    el.innerHTML = `<h2>Episodes</h2>
      ${seasons.length > 1 ? `<nav class="season-tabs" aria-label="Seasons">${seasons.map((s) => `<a href="#/item/${item.id}?season=${s.seasonNumber}" ${s.id === pick.id ? 'aria-current="page"' : ''}>${esc(s.seasonNumber === 0 ? 'Specials' : `Season ${s.seasonNumber}`)}</a>`).join('')}</nav>` : ''}
      ${season.overview ? `<p class="muted" style="max-width:68ch;margin:0 0 14px">${esc(season.overview)}</p>` : ''}
      <div class="episodes">${season.episodes.map((e) => `<div class="episode">
        <a class="poster-art ep-play" href="#/play/${e.id}" aria-label="Play ${esc(e.title)}">${artImg(e.still, e.title, `Episode ${e.episodeNumber ?? ''}`)}${stateBadges(e)}<span class="play-hint">${icon('play')}</span></a>
        <a href="#/item/${e.id}">
          <h3><span class="num">${e.episodeNumber ?? ''}</span>${esc(e.title)}</h3>
          <div class="facts">${e.airDate ? `<span>${date(e.airDate)}</span>` : ''}${e.runtime ? `<span>${runtime(e.runtime)}</span>` : ''}${e.files[0]?.resolution ? `<span class="chip">${esc(e.files[0].resolution)}</span>` : ''}</div>
          ${e.overview ? `<p>${esc(e.overview)}</p>` : ''}
        </a>
      </div>`).join('')}</div>`;
  }
}

function playButtons(item) {
  const watched = `<button class="btn" id="played" aria-pressed="${!!item.played}">${icon('check')}${item.played ? 'Watched' : 'Mark as watched'}</button>`;
  if (item.type === 'series') {
    const n = item.nextUp;
    if (!n) return watched;
    const label = n.progress ? 'Resume' : 'Play';
    return `<a class="btn primary" href="#/play/${n.id}">${icon('play')}${label} S${n.seasonNumber} E${n.episodeNumber}</a>${watched}`;
  }
  if (!item.files?.length) return '';
  if (item.position > 0) {
    return `<a class="btn primary" href="#/play/${item.id}">${icon('play')}Resume from ${clock(item.position)}</a>
      <a class="btn" href="#/play/${item.id}?t=0">${icon('restart')}From the start</a>${watched}`;
  }
  return `<a class="btn primary" href="#/play/${item.id}">${icon('play')}Play</a>${watched}`;
}

function identifyDialog(item) {
  dialog.innerHTML = `<form class="dlg" method="dialog">
    <div class="dlg-head"><h2>Fix match for “${esc(item.title)}”</h2><p class="muted small" style="margin:6px 0 0">Search The Movie Database and pick the right ${item.type === 'movie' ? 'film' : 'show'}.</p></div>
    <div class="dlg-body">
      <div class="form-row" style="grid-template-columns:1fr 110px;margin-bottom:16px">
        <input class="input" name="q" placeholder="Title" aria-label="Title">
        <input class="input" name="year" placeholder="Year" inputmode="numeric" aria-label="Year">
      </div>
      <div id="matches"><div class="loading"><span></span></div></div>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" type="button" id="do-search">Search</button></div>
  </form>`;
  dialog.showModal();
  const form = dialog.querySelector('form');
  const out = dialog.querySelector('#matches');
  const search = async (q, y) => {
    out.innerHTML = '<div class="loading"><span></span></div>';
    try {
      const qs = new URLSearchParams();
      if (q) qs.set('q', q);
      if (y) qs.set('year', y);
      const r = await api(`/items/${item.id}/identify?${qs}`);
      form.q.value = r.query || '';
      form.year.value = r.year || '';
      out.innerHTML = r.results.length
        ? `<div class="matches">${r.results.map((m) => `<button type="button" data-id="${m.tmdbId}">
            <div class="poster-art">${artImg(m.poster, m.title)}</div>
            <div class="poster-name">${esc(m.title)}</div><div class="poster-sub" style="margin-top:0">${m.year || ''}</div></button>`).join('')}</div>`
        : '<p class="muted">Nothing found. Try a shorter title or remove the year.</p>';
      out.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', async () => {
        out.innerHTML = '<div class="loading"><span></span></div>';
        try {
          await api(`/items/${item.id}/identify`, { method: 'POST', body: { tmdbId: Number(b.dataset.id) } });
          dialog.close();
          toast('Match fixed');
          await loadLibraries();
          router({ quiet: true });
        } catch (err) { out.innerHTML = `<p class="errors">${esc(err.message)}</p>`; }
      }));
    } catch (err) { out.innerHTML = `<ul class="errors"><li>${esc(err.message)}</li></ul>`; }
  };
  dialog.querySelector('#do-search').addEventListener('click', () => search(form.q.value.trim(), form.year.value.trim()));
  form.q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); search(form.q.value.trim(), form.year.value.trim()); } });
  search();
}

function folderPicker(start) {
  return new Promise((resolve) => {
    if (dialog.open) dialog.close();
    dialog.innerHTML = `<div class="dlg">
      <div class="dlg-head"><h2>Choose a folder</h2></div>
      <div class="dlg-body"><p class="folder-path" id="fp"></p><ul class="folders" id="fl"></ul></div>
      <div class="dlg-foot"><button class="btn" id="fc">Cancel</button><button class="btn primary" id="fu">Use this folder</button></div>
    </div>`;
    dialog.showModal();
    let current = null;
    const open = async (p) => {
      try {
        const r = await api(`/browse${p ? `?path=${encodeURIComponent(p)}` : ''}`);
        current = r.path;
        dialog.querySelector('#fp').textContent = r.path;
        dialog.querySelector('#fl').innerHTML = (r.parent ? `<li><button data-p="${esc(r.parent)}">${icon('up')}Up a level</button></li>` : '')
          + r.dirs.map((d) => `<li><button data-p="${esc(d.path)}">${icon('folder')}${esc(d.name)}</button></li>`).join('')
          + (!r.dirs.length ? '<li class="muted small" style="padding:8px 10px">No folders inside this one.</li>' : '');
        dialog.querySelectorAll('[data-p]').forEach((b) => b.addEventListener('click', () => open(b.dataset.p)));
      } catch (err) { toast(err.message, true); }
    };
    dialog.querySelector('#fc').onclick = () => { dialog.close(); resolve(null); };
    dialog.querySelector('#fu').onclick = () => { dialog.close(); resolve(current); };
    dialog.addEventListener('cancel', () => resolve(null), { once: true });
    open(start);
  });
}

async function settingsPage() {
  if (me.role !== 'admin') {
    app.innerHTML = '<div class="page settings"><h1 class="page-title">Your account</h1><section class="panel" id="account-panel"></section><section class="panel" id="apps-panel"></section></div>';
    accountPanel(app.querySelector('#account-panel'), me);
    appsPanel(app.querySelector('#apps-panel'), me).catch((err) => { app.querySelector('#apps-panel').textContent = err.message; });
    return;
  }
  const [s, status] = await Promise.all([api('/settings'), api('/scan/status')]);
  settings = s;
  const languages = [['en-GB', 'English (UK)'], ['en-US', 'English (US)'], ['fr-FR', 'French'], ['de-DE', 'German'], ['es-ES', 'Spanish'], ['it-IT', 'Italian'], ['nl-NL', 'Dutch'], ['pt-PT', 'Portuguese'], ['pl-PL', 'Polish'], ['sv-SE', 'Swedish'], ['ja-JP', 'Japanese'], ['ko-KR', 'Korean']];
  const draft = { name: '', type: 'movies', paths: [] };

  app.innerHTML = `<div class="page settings">
    <h1 class="page-title">Settings</h1>

    <section class="panel">
      <h2>Libraries</h2>
      <p>Each library is one or more folders of the same kind. Gawp checks them every ${s.scanIntervalHours || 'few'} hours for new files.</p>
      <div class="lib-list">${libraries.map((l) => `<div class="lib">
        <div><b>${esc(l.name)}</b> <span class="muted small">${l.type === 'movies' ? `${l.counts.movies} films` : `${l.counts.series} shows, ${l.counts.episodes} episodes`}${l.counts.unmatched ? `, ${l.counts.unmatched} unmatched` : ''}</span>
          <div class="paths">${l.paths.map(esc).join('<br>')}</div>
          ${l.lastScan ? `<div class="muted small">Last scanned ${date(l.lastScan + 'Z')}</div>` : ''}</div>
        <div class="btns">
          <button class="btn" data-scan="${l.id}">Scan</button>
          <button class="btn" data-refresh="${l.id}" title="Fetch artwork and details again for everything">Refresh all details</button>
          <button class="btn danger ghost" data-delete="${l.id}">Remove</button>
        </div></div>`).join('') || '<p class="muted" style="margin:0">No libraries yet. Add one below.</p>'}</div>
      ${status.errors.length ? `<ul class="errors">${status.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
    </section>

    <section class="panel">
      <h2>Add a library</h2>
      <p>On Unraid, pick the folders you mapped into the container, for example /media/movies.</p>
      <div class="form-row">
        <div class="field"><label for="ln">Name</label><input class="input" id="ln" placeholder="Films"></div>
        <div class="field"><label>Contains</label><div class="segmented" role="group" aria-label="Library type">
          <button type="button" data-type="movies" aria-pressed="true">Films</button><button type="button" data-type="tv" aria-pressed="false">TV shows</button></div></div>
      </div>
      <div class="field" style="margin-top:16px"><label for="lp">Folders</label>
        <div style="display:flex;gap:10px"><input class="input" id="lp" placeholder="/media/movies"><button class="btn" type="button" id="browse">${icon('folder')}Browse</button><button class="btn" type="button" id="addpath">Add</button></div>
        <div class="chosen" id="chosen"></div>
      </div>
      <div class="form-actions"><button class="btn primary" id="create">Add library and scan</button></div>
    </section>

    <section class="panel" id="clients-panel"></section>
    <section class="panel" id="indexers-panel"></section>
    <section class="panel" id="profiles-panel"></section>
    <section class="panel" id="requests-panel"></section>
    <section class="panel" id="naming-panel"></section>
    <section class="panel" id="playback-panel"></section>
    <section class="panel" id="apps-panel"></section>

    <section class="panel">
      <h2>Artwork and details</h2>
      <p>Gawp gets posters, descriptions and cast from The Movie Database. Create a free account, then copy the API key or the “API Read Access Token” from <a class="link" href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener">your TMDB API settings</a>.</p>
      <div class="field"><label for="key">TMDB API key</label><input class="input" id="key" autocomplete="off" placeholder="${s.tmdbConfigured ? `Saved (ends ${esc(s.tmdbKeyHint)})${s.tmdbFromEnv ? ' from TMDB_API_KEY' : ''}` : 'Paste your key'}"></div>
      <div class="form-row" style="margin-top:16px">
        <div class="field"><label for="lang">Language</label><select class="input" id="lang">${languages.map(([c, n]) => `<option value="${c}" ${c === s.language ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
        <div class="field"><label for="region">Age ratings from</label><select class="input" id="region">${[['GB', 'United Kingdom (BBFC)'], ['US', 'United States (MPA)'], ['IE', 'Ireland'], ['AU', 'Australia'], ['CA', 'Canada'], ['DE', 'Germany'], ['FR', 'France'], ['NL', 'Netherlands']].map(([c, n]) => `<option value="${c}" ${c === s.region ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      </div>
      <div class="form-row" style="margin-top:16px">
        <div class="field"><label for="interval">Check for new files every</label><select class="input" id="interval">${[[1, 'Hour'], [3, '3 hours'], [6, '6 hours'], [12, '12 hours'], [24, 'Day'], [0, 'Never (scan by hand)']].map(([v, n]) => `<option value="${v}" ${v === s.scanIntervalHours ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      </div>
      <div class="form-actions"><button class="btn primary" id="save">Save settings</button><span class="muted small">Gawp ${esc(s.version)}</span></div>
    </section>
    <section class="panel" id="users-panel"></section>
    <section class="panel" id="account-panel"></section>
  </div>`;

  const params = new URLSearchParams(location.hash.split('?')[1] || '');
  clientsPanel(app.querySelector('#clients-panel')).then(() => {
    if (params.get('section') === 'clients') app.querySelector('#clients-panel').scrollIntoView({ block: 'start' });
  }).catch((err) => { app.querySelector('#clients-panel').textContent = err.message; });
  namingPanel(app.querySelector('#naming-panel')).catch(() => {});
  indexersPanel(app.querySelector('#indexers-panel')).then(() => {
    if (params.get('section') === 'indexers') app.querySelector('#indexers-panel').scrollIntoView({ block: 'start' });
  }).catch(() => {});
  profilesPanel(app.querySelector('#profiles-panel')).catch(() => {});
  requestsPanel(app.querySelector('#requests-panel')).catch(() => {});
  playbackPanel(app.querySelector('#playback-panel')).then(() => {
    if (params.get('section') === 'playback') app.querySelector('#playback-panel').scrollIntoView({ block: 'start' });
  }).catch(() => {});
  usersPanel(app.querySelector('#users-panel'), me).catch(() => {});
  appsPanel(app.querySelector('#apps-panel'), me).then(() => {
    if (params.get('section') === 'apps') app.querySelector('#apps-panel').scrollIntoView({ block: 'start' });
  }).catch((err) => { app.querySelector('#apps-panel').textContent = err.message; });
  accountPanel(app.querySelector('#account-panel'), me);

  const chosen = app.querySelector('#chosen');
  const drawChosen = () => {
    chosen.innerHTML = draft.paths.map((p, i) => `<span class="chip">${esc(p)}<button aria-label="Remove ${esc(p)}" data-i="${i}">×</button></span>`).join('');
    chosen.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { draft.paths.splice(Number(b.dataset.i), 1); drawChosen(); }));
  };
  const addPath = (p) => { if (p && !draft.paths.includes(p)) draft.paths.push(p); drawChosen(); };
  app.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => {
    draft.type = b.dataset.type;
    app.querySelectorAll('[data-type]').forEach((x) => x.setAttribute('aria-pressed', x === b));
  }));
  app.querySelector('#browse').addEventListener('click', async () => addPath(await folderPicker(app.querySelector('#lp').value.trim() || undefined)));
  app.querySelector('#addpath').addEventListener('click', () => { addPath(app.querySelector('#lp').value.trim()); app.querySelector('#lp').value = ''; });
  app.querySelector('#create').addEventListener('click', async (e) => {
    const typed = app.querySelector('#lp').value.trim();
    if (typed) addPath(typed);
    draft.name = app.querySelector('#ln').value.trim() || (draft.type === 'movies' ? 'Films' : 'TV');
    e.currentTarget.disabled = true;
    try {
      await api('/libraries', { method: 'POST', body: draft });
      toast(`Added ${draft.name}. Scanning now.`);
      await loadLibraries();
      pollScan();
      settingsPage();
    } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
  });
  app.querySelectorAll('[data-scan]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/libraries/${b.dataset.scan}/scan`, { method: 'POST', body: {} }); toast('Scan started'); pollScan();
  }));
  app.querySelectorAll('[data-refresh]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/libraries/${b.dataset.refresh}/scan`, { method: 'POST', body: { refreshMetadata: true } }); toast('Refreshing all details'); pollScan();
  }));
  app.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', async () => {
    const lib = libraries.find((l) => l.id === Number(b.dataset.delete));
    if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Click again to remove'; return; }
    await api(`/libraries/${lib.id}`, { method: 'DELETE' });
    toast(`Removed ${lib.name}. Your files weren't touched.`);
    await loadLibraries();
    settingsPage();
  }));
  app.querySelector('#save').addEventListener('click', async (e) => {
    const body = {
      language: app.querySelector('#lang').value,
      region: app.querySelector('#region').value,
      scanIntervalHours: Number(app.querySelector('#interval').value),
    };
    const key = app.querySelector('#key').value.trim();
    if (key) body.tmdbApiKey = key;
    e.currentTarget.disabled = true;
    try {
      await api('/settings', { method: 'PUT', body });
      toast(key ? 'Saved. Key works.' : 'Settings saved');
      if (key && libraries.length) { await api('/scan', { method: 'POST', body: {} }); pollScan(); }
      settingsPage();
    } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
  });
}

// ---------- router ----------
let pageCleanup = null;

async function router({ quiet = false } = {}) {
  clearInterval(heroTimer);
  if (pageCleanup) { const c = pageCleanup; pageCleanup = null; c(); }
  stopDownloads();
  stopActivity();
  const hash = location.hash.slice(1) || '/';
  const [pathPart, queryPart] = hash.split('?');
  const params = new URLSearchParams(queryPart || '');
  renderNav();
  if (!quiet) { loading(); window.scrollTo(0, 0); }
  try {
    let m;
    if (pathPart === '/') await homePage();
    else if ((m = pathPart.match(/^\/library\/(\d+)$/))) await libraryPage(m[1], params);
    else if ((m = pathPart.match(/^\/item\/(\d+)$/))) await itemPage(m[1], params);
    else if (pathPart === '/settings') await settingsPage();
    else if (pathPart === '/downloads') await downloadsPage();
    else if (pathPart === '/discover') await discoverPage(params);
    else if (pathPart === '/activity') await activityPage();
    else if (pathPart === '/wanted') await wantedPage(params);
    else if ((m = pathPart.match(/^\/wanted\/(\d+)$/))) await wantedItemPage(m[1], params);
    else if (pathPart === '/import') await importPage(params);
    else if ((m = pathPart.match(/^\/play\/(\d+)$/))) {
      document.body.classList.add('playing');
      pageCleanup = await openPlayer(app, m[1], params);
      const done = pageCleanup;
      pageCleanup = () => { document.body.classList.remove('playing'); done(); };
    }
    else app.innerHTML = '<div class="page"><h1 class="page-title">Page not found</h1><p><a class="btn" href="#/">Go home</a></p></div>';
  } catch (err) {
    document.body.classList.remove('playing');
    app.innerHTML = `<div class="page"><div class="empty"><h1>Couldn't load this page</h1><p>${esc(err.message)}</p><button class="btn" onclick="location.reload()">Try again</button></div></div>`;
  }
}

window.addEventListener('hashchange', () => router());
window.addEventListener('gawp:signedout', () => { if (me) location.reload(); });
(async () => {
  const helpers = { app, api, esc, toast, icon, folderPicker, dialog, getLibraries: () => libraries, getMe: () => me };
  setupAccount(helpers);
  setupDownloads(helpers);
  setupWanted(helpers);
  setupActivity(helpers);
  setupApps(helpers);
  let state;
  try { state = await api('/auth/state'); } catch { state = { setupNeeded: false, user: null }; }
  me = state.user || await authScreen(state);
  try { settings = await api('/settings'); await loadLibraries(); } catch { /* shown by router */ }
  router();
  pollScan();
  pollDownloads();
})();
