// Gawp web UI — plain modules, hash routing, no build step.
import { openPlayer, clock } from './player.js';
import { setup as setupDownloads, downloadsPage, importPage, stopDownloads, clientsPanel, namingPanel } from './downloads.js';
import { setup as setupAccount, authScreen, accountPanel, usersPanel, signOut } from './account.js';
import { setup as setupActivity, activityPage, stopActivity, playbackPanel } from './activity.js';
import { setup as setupApps, appsPanel } from './apps.js';
import { setup as setupFun, leaderboardPage, achievementsPage, homeBoard, checkUnlocks, leaderboardToggle, trophyIcon } from './fun.js';
import { setup as setupConnect, notificationsPanel, listsPanel, importArrPanel } from './connect.js';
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
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15Z"/><path d="M10 20.5a2 2 0 0 0 4 0"/>',
  import: '<path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
  download: '<path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14"/>',
  play: '<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" fill="currentColor" stroke="none"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  wanted: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5M11 8v6M8 11h6"/>',
  activity: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/>',
  restart: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4.5h4.5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  trophy: trophyIcon,
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5-9 9"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M11 18.5h2"/>',
  people: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.6a3.5 3.5 0 0 1 0 6.8M18.5 14a6.5 6.5 0 0 1 3 6"/>',
  person: '<circle cx="12" cy="8" r="4"/><path d="M4.5 21a7.5 7.5 0 0 1 15 0"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.8-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1-4.4-4.3 6.1-.8z"/>',
  heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z"/>',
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
  const name = item.type === 'episode' ? (item.seriesTitle || item.title) : item.title;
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
  if (item.status && item.type === 'series') bits.push(`<span>${esc(item.status)}</span>`);
  if (rating && item.rating) bits.push(`<span class="rating">${item.rating.toFixed(1)}</span>`);
  return bits.length ? `<div class="facts">${bits.join('')}</div>` : '';
}

const minutesLeft = (secs) => {
  if (secs == null) return '';
  const m = Math.max(1, Math.round(secs / 60));
  return m < 60 ? `${m} min left` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')} left`;
};
const hoursMins = (secs) => {
  const m = Math.round((secs || 0) / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60 ? `${m % 60}m` : ''}`.trim();
};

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
  const here = (test) => (test ? ' aria-current="page"' : '');
  const admin = me?.role === 'admin';
  nav.innerHTML = `<li><a href="#/"${here(route === '/')}>${icon('home')}<span>Home</span></a></li>`
    + libraries.map((l) => `<li><a href="#/library/${l.id}"${here(route === `/library/${l.id}` || route.startsWith(`/library/${l.id}?`))}>${icon(l.type)}<span>${esc(l.name)}</span></a></li>`).join('')
    + `<li><a href="#/wanted"${here(route.startsWith('/wanted') || route.startsWith('/discover'))}>${icon('wanted')}<span>Wanted</span></a></li>`
    + `<li><a href="#/leaderboard"${here(route.startsWith('/leaderboard') || route.startsWith('/achievements'))}>${icon('trophy')}<span>Leaderboard</span></a></li>`
    + `<li class="nav-mobile"><a href="#/search"${here(route.startsWith('/search'))}>${icon('search')}<span>Search</span></a></li>`
    + (admin ? `<li class="nav-admin"><a href="#/activity"${here(route.startsWith('/activity'))}>${icon('activity')}<span>Now playing</span></a></li>` : '')
    + (admin && (dlSummary.clients || dlSummary.active || dlSummary.attention) ? `<li class="nav-admin"><a href="#/downloads"${here(route.startsWith('/downloads') || route.startsWith('/import'))}>${icon('download')}<span>Downloads</span>
        ${dlSummary.attention ? `<span class="count alert" title="Needs you">${dlSummary.attention}</span>` : dlSummary.active ? `<span class="count">${dlSummary.active}</span>` : ''}</a></li>` : '');
  const meEl = document.getElementById('me');
  if (!me) { meEl.innerHTML = ''; return; }
  if (!meEl.querySelector('details')) {
    meEl.innerHTML = `<details><summary aria-label="${esc(me.username)}: account and settings">${esc(me.username.slice(0, 1).toUpperCase())}</summary>
      <div class="me-menu">
        <div class="who"><b>${esc(me.username)}</b>${admin ? 'Admin' : 'Member'}</div>
        <a href="#/settings">${admin ? 'Settings' : 'Your account'}</a>
        ${admin ? '<a href="#/downloads">Downloads</a><a href="#/activity">Now playing</a>' : ''}
        <button type="button" id="sign-out">Sign out</button>
      </div></details>`;
    meEl.querySelector('#sign-out').addEventListener('click', signOut);
    meEl.querySelectorAll('.me-menu a').forEach((a) => a.addEventListener('click', () => meEl.querySelector('details').removeAttribute('open')));
    document.addEventListener('click', (e) => { if (!meEl.contains(e.target)) meEl.querySelector('details')?.removeAttribute('open'); });
  }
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
      if (r === '/' || r.startsWith('/library') || r.startsWith('/settings/libraries') || r === '/settings') router({ quiet: true });
      if (s.lastResult) toast(`Scan finished: ${s.lastResult.added} added, ${s.lastResult.removed} removed`);
    }
    lastRunning = s.running;
    pollTimer = setTimeout(pollScan, s.running ? 1200 : 8000);
  } catch {
    pollTimer = setTimeout(pollScan, 10000);
  }
}

// ---------- shared blocks ----------

const DAY = new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' });
/** The Monday-to-Sunday calendar used on Home and Wanted. */
function weekBlock(days, { big = false, max = 3 } = {}) {
  const ev = (e) => {
    const href = e.state === 'ready' && e.itemId ? `#/item/${e.itemId}` : e.wantedId ? `#/wanted/${e.wantedId}` : e.itemId ? `#/item/${e.itemId}` : null;
    const state = e.state === 'ready' ? 'Ready' : e.state === 'downloading' ? 'Getting it' : e.state === 'skipped' ? 'Not getting' : e.aired ? 'Missing' : 'Wanted';
    const tag = href ? 'a' : 'div';
    const label = `${e.title} ${e.detail}${e.episodeTitle ? `: ${e.episodeTitle}` : ''} (${state.toLowerCase()})`;
    return `<${tag} class="ev ev-${e.state}"${href ? ` href="${href}"` : ''} title="${esc(label)}" aria-label="${esc(label)}">${esc(e.title)}<span>${esc(e.detail)}${big ? `, ${state.toLowerCase()}` : ''}</span></${tag}>`;
  };
  return `<div class="week${big ? ' big' : ''}">${days.map((d) => {
    const dt = new Date(`${d.date}T00:00:00Z`);
    const shown = d.items.slice(0, max);
    return `<div class="day${d.today ? ' today' : ''}"${d.today ? ' aria-current="date"' : ''}>
      <div class="day-name">${DAY.format(dt)}<b>${dt.getUTCDate()}</b></div>
      ${shown.map(ev).join('')}${d.items.length > max ? `<a class="small muted" href="#/wanted" style="text-align:center">+${d.items.length - max} more</a>` : ''}
    </div>`;
  }).join('')}</div>`;
}
const weekKey = `<div class="week-key"><span><i style="background:var(--navy)"></i>Ready to watch</span><span><i style="background:var(--lav)"></i>Downloading</span><span><i style="background:var(--peach)"></i>Wanted</span></div>`;

// ---------- pages ----------
async function homePage() {
  if (!libraries.length) {
    app.innerHTML = `<div class="page"><div class="empty">
      <div class="bars" aria-hidden="true"></div>
      <h1>Nothing on yet</h1>
      <p>Point Gawp at the folders where your films and TV live. It'll find everything, match it up and fetch the artwork.</p>
      ${me.role === 'admin' ? '<a class="btn primary" href="#/settings/libraries">Add a library</a>' : '<p class="muted">Ask an admin to add one.</p>'}
    </div></div>`;
    return;
  }
  const home = await api('/home');
  const w = home.widgets;
  const hour = new Date().getHours();
  const hello = hour < 5 ? 'Up late' : hour < 12 ? 'Morning' : hour < 18 ? 'Afternoon' : 'Evening';
  const keyBanner = me.role === 'admin' && settings && !settings.tmdbConfigured
    ? `<div class="banner" style="margin:0 0 16px">Add a key from The Movie Database to get posters and descriptions. It's free. <a href="#/settings/metadata">Add key</a></div>` : '';

  // Up next
  const u = w.upNext;
  let upNext;
  if (u) {
    const isEp = u.type === 'episode';
    const name = isEp ? u.seriesTitle : u.title;
    const line = [isEp ? `Season ${u.seasonNumber}, episode ${u.episodeNumber}. ${u.episodeTitle || u.title}.` : (u.year ? `${u.year}.` : ''), u.secondsLeft ? `${minutesLeft(u.secondsLeft)}.` : ''].filter(Boolean).join(' ');
    upNext = `<section class="w big dark span-7 upnext-w" aria-label="Up next">
      <a class="upnext-art" href="#/play/${u.id}" aria-label="Play ${esc(name)}">${u.still || u.backdrop || u.poster ? `<img src="${esc(u.still || u.backdrop || u.poster)}" alt="">` : ''}</a>
      <div class="upnext-body">
        <span class="kicker">${u.progress ? 'Carry on' : 'Up next'}</span>
        <h2>${esc(name)}</h2>
        <span style="color:#C9CDE6">${esc(line)}</span>
        ${u.overview ? `<p>${esc(u.overview)}</p>` : ''}
        ${u.progress ? `<div class="bar" style="margin-top:6px"><span style="width:${Math.round(u.progress * 100)}%"></span></div>` : ''}
        <div class="acts">
          <a class="btn primary" href="#/play/${u.id}">${icon('play')}${u.progress ? 'Carry on' : 'Play'}</a>
          ${w.also.map((a) => `<a class="btn" href="#/play/${a.id}">${esc(a.type === 'episode' ? a.seriesTitle : a.title)}${a.secondsLeft ? `, ${minutesLeft(a.secondsLeft)}` : ''}</a>`).join('')}
        </div>
      </div>
    </section>`;
  } else {
    upNext = `<section class="w big dark span-7 w-empty" aria-label="Up next">
      <span class="kicker" style="color:#A9B2FF;font-weight:700">Up next</span>
      <h2 style="font-size:30px;font-weight:800;letter-spacing:-0.03em">Nothing on the go</h2>
      <p>Start something and it'll wait for you here, along with the next episode of whatever you're watching.</p>
      ${w.justAdded[0] ? `<div><a class="btn primary" href="#/item/${w.justAdded[0].id}">Try ${esc(w.justAdded[0].title)}</a></div>` : ''}
    </section>`;
  }

  const week = `<section class="w big span-5" aria-label="This week">
    <div class="w-head"><h2>This week</h2><a href="#/wanted">Calendar</a></div>
    ${weekBlock(w.week)}
  </section>`;

  const dl = w.downloads;
  const downloads = dl ? `<section class="w lav span-4" aria-label="Downloading">
    <div class="w-head"><h2>Downloading</h2><a href="#/downloads">${dl.attention ? `${dl.attention} need you` : 'All'}</a></div>
    ${dl.items.length ? `<div class="mini-dl">${dl.items.map((d) => `<div><div class="row"><span>${esc(d.title)}</span><span>${d.eta && d.eta < 8640000 ? hoursMins(d.eta) : d.progress >= 1 ? 'Filing' : d.status === 'queued' ? 'Queued' : `${Math.round(d.progress * 100)}%`}</span></div>
      <div class="bar"><span style="width:${Math.round(d.progress * 100)}%"></span></div></div>`).join('')}
      ${dl.count > dl.items.length ? `<span class="small muted">and ${dl.count - dl.items.length} more</span>` : ''}</div>`
      : '<p class="muted" style="margin:0">Nothing downloading. New episodes and anything you add on Wanted will show up here.</p>'}
  </section>` : '';

  const most = Math.max(1, ...w.watched.days.map((d) => d.seconds));
  const watched = `<section class="w tomato ${dl ? 'span-3' : 'span-4'}" aria-label="Watched this week">
    <span style="font-weight:700">Watched this week</span>
    <div class="watched-num">${hoursMins(w.watched.total)}</div>
    <div class="bars7" aria-hidden="true">${w.watched.days.map((d) => `<span style="height:${Math.max(4, Math.round((d.seconds / most) * 100))}%" title="${esc(d.day)}: ${hoursMins(d.seconds)}"></span>`).join('')}</div>
    <div class="days7" aria-hidden="true">${w.watched.days.map((d) => `<span>${DAY.format(new Date(`${d.day}T00:00:00Z`)).slice(0, 1)}</span>`).join('')}</div>
  </section>`;

  const added = `<section class="w ${dl ? 'span-5' : 'span-8'}" aria-label="Just added">
    <div class="w-head"><h2>Just added</h2>${libraries[0] ? `<a href="#/library/${libraries[0].id}?sort=added">See all</a>` : ''}</div>
    <div class="mini-posters" style="grid-template-columns:repeat(${dl ? 4 : 7}, minmax(0, 1fr))">${w.justAdded.slice(0, dl ? 4 : 7).map((i) => posterCard(i)).join('')}</div>
  </section>`;

  const rows = home.rows.filter((r) => r.title !== 'Carry on watching' || w.also.length + (u ? 1 : 0) < r.items.length);
  app.innerHTML = `<div class="page">
    <div class="page-head"><h1 class="page-title">${hello}, ${esc(me.username)}</h1></div>
    ${keyBanner}
    <div class="widgets">${upNext}${week}${downloads}${watched}${added}<div class="span-12" id="board-row" style="display:contents"></div></div>
    ${rows.map((row) => `<section class="shelf">
      <div class="shelf-head"><h2 class="row-title">${esc(row.title)}</h2>${row.libraryId ? `<a href="#/library/${row.libraryId}">See all</a>` : ''}</div>
      <div class="rail${row.wide ? ' wide' : ''}">${row.items.map((i) => posterCard(i, { wide: row.wide, play: row.play })).join('')}</div>
    </section>`).join('')}
  </div>`;
  homeBoard().then((html) => { const el = app.querySelector('#board-row'); if (el) el.outerHTML = html; }).catch(() => {});
}

async function libraryPage(id, params) {
  const lib = libraries.find((l) => l.id === Number(id));
  if (!lib) { app.innerHTML = '<div class="page"><h1 class="page-title">Library not found</h1></div>'; return; }
  const films = lib.type === 'movies';
  const sort = params.get('sort') || 'added';
  const genre = params.get('genre') || '';
  const q = params.get('q') || '';
  const unmatched = params.get('unmatched') === '1';
  const show = params.get('show') || (params.get('unplayed') === '1' ? 'unwatched' : 'all');
  const qs = new URLSearchParams({ library: id, sort, limit: 500 });
  if (genre) qs.set('genre', genre);
  if (q) qs.set('q', q);
  if (unmatched) qs.set('unmatched', '1');
  if (show === 'unwatched') qs.set('unplayed', '1');
  if (show === 'inprogress') qs.set('inprogress', '1');
  if (show === 'favourites') qs.set('favourites', '1');
  const [{ items, total }, genres, stats] = await Promise.all([api(`/items?${qs}`), api(`/genres?library=${id}`), api(`/libraries/${id}/stats`)]);
  const link = (changes) => {
    const p = new URLSearchParams(params);
    p.delete('unplayed');
    for (const [k, v] of Object.entries(changes)) { if (v) p.set(k, v); else p.delete(k); }
    return `#/library/${id}${p.toString() ? `?${p}` : ''}`;
  };
  const shows = [['all', 'All', stats.counts.all], ['unwatched', films ? 'Not watched' : 'Not finished', stats.counts.unwatched], ['inprogress', films ? 'Half watched' : 'On the go', stats.counts.inprogress], ['favourites', 'Favourites', stats.counts.favourites]];
  const sorts = [['added', 'Just added'], ['title', 'A to Z'], ['rating', 'Rating'], ['year', 'Year'], ...(films ? [['length', 'Length']] : [])];
  const tb = stats.size / 1e12;
  app.innerHTML = `<div class="page">
    <div class="page-head"><h1 class="page-title">${esc(lib.name)}</h1></div>
    <div class="lib-layout">
      <aside class="lib-side" aria-label="Filters">
        <section class="w"><h2 style="margin-bottom:10px">Show</h2>
          <div class="filter-list">${shows.map(([k, label, n]) => `<a href="${link({ show: k === 'all' ? '' : k })}" aria-current="${show === k}">${label}<span>${n}</span></a>`).join('')}</div>
        </section>
        ${genres.length ? `<section class="w"><h2 style="margin-bottom:10px">Genre</h2>
          <div class="genre-chips">${genres.map((g) => `<a href="${link({ genre: g.genre === genre ? '' : g.genre })}" aria-current="${g.genre === genre}">${esc(g.genre)}</a>`).join('')}</div>
        </section>` : ''}
        <section class="w lav"><h2>This library</h2>
          <div class="stat-num">${tb >= 1 ? `${tb.toFixed(1)} TB` : bytes(stats.size)}</div>
          <span class="small" style="color:#3F4470">${stats.files} file${stats.files === 1 ? '' : 's'}${stats.uhd ? `, ${stats.uhd} in 4K` : ''}.${lib.counts.unmatched && me.role === 'admin' ? ` <a class="link" href="${link({ unmatched: unmatched ? '' : '1' })}">${unmatched ? 'Show everything' : `${lib.counts.unmatched} need matching`}</a>` : ''}</span>
        </section>
      </aside>
      <section class="w big lib-main">
        <div class="toolbar">
          <div class="segmented" role="group" aria-label="Sort">${sorts.map(([k, label]) => `<button data-sort="${k}" aria-pressed="${sort === k}">${label}</button>`).join('')}</div>
          <span class="spacer"></span>
          <input class="input search" type="search" placeholder="Search ${esc(lib.name.toLowerCase())}" value="${esc(q)}" aria-label="Search ${esc(lib.name)}" id="q" style="max-width:240px">
          ${me.role === 'admin' || settings?.membersCanRequest ? `<a class="btn primary" href="#/discover">Add ${films ? 'a film' : 'a show'}</a>` : ''}
        </div>
        <p class="small muted" style="margin:-6px 0 14px">${total} ${films ? 'film' : 'show'}${total === 1 ? '' : 's'}${genre ? ` in ${esc(genre)}` : ''}</p>
        ${items.length ? `<div class="grid">${items.map((i) => posterCard(i)).join('')}</div>`
          : `<div class="empty" style="margin-top:4vh"><h1>${q || genre || show !== 'all' ? 'Nothing here' : 'Empty for now'}</h1><p>${q || genre || show !== 'all' ? 'Try a different search or filter.' : 'Gawp hasn’t found any videos in this library’s folders yet. Check the folders in Settings, then scan again.'}</p></div>`}
      </section>
    </div>
  </div>`;
  let t;
  app.querySelector('#q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { location.hash = link({ q: e.target.value.trim() }); }, 300); });
  app.querySelectorAll('[data-sort]').forEach((b) => b.addEventListener('click', () => { location.hash = link({ sort: b.dataset.sort === 'added' ? '' : b.dataset.sort }); }));
  if (q) { const el = app.querySelector('#q'); el.focus(); el.setSelectionRange(q.length, q.length); }
}

async function searchPage(params) {
  const q = params.get('q') || '';
  const { items } = q ? await api(`/items?${new URLSearchParams({ q, limit: 120, sort: 'title' })}`) : { items: [] };
  app.innerHTML = `<div class="page">
    <div class="page-head"><h1 class="page-title">${q ? `Results for “${esc(q)}”` : 'Search'}</h1></div>
    <section class="w big">
      <div class="toolbar"><input class="input search" type="search" id="sq" placeholder="Search films and TV" value="${esc(q)}" aria-label="Search films and TV" style="max-width:420px"></div>
      ${!q ? '<p class="muted">Type a title.</p>' : items.length ? `<div class="grid">${items.map((i) => posterCard(i)).join('')}</div>`
        : `<p class="muted">Nothing in your library matches. <a class="link" href="#/discover?q=${encodeURIComponent(q)}">Look for it to add</a>.</p>`}
    </section>
  </div>`;
  const el = app.querySelector('#sq');
  let t;
  el.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { location.hash = `#/search${el.value.trim() ? `?q=${encodeURIComponent(el.value.trim())}` : ''}`; }, 350); });
  el.focus();
  el.setSelectionRange(q.length, q.length);
}

function peopleSection(people) {
  if (!people?.length) return '';
  return `<div class="people">${people.map((p) => `<div class="person">
    ${p.profile ? `<img src="${esc(p.profile)}" alt="" loading="lazy">` : `<div class="face" aria-hidden="true">${esc(initials(p.name))}</div>`}
    <b>${esc(p.name)}</b><span>${esc(p.role || p.character || '')}</span></div>`).join('')}</div>`;
}

const langName = (code) => { try { return code ? new Intl.DisplayNames(['en-GB'], { type: 'language' }).of(code) : 'Unknown'; } catch { return code; } };
const channels = (n) => ({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' }[n] || `${n} channels`);

function filesSection(files) {
  if (!files?.length) return '';
  return `<div class="files">${files.map((f) => {
    const v = f.video;
    return `<div class="file">
      <div class="file-name">${esc(f.name)}</div>
      <div class="file-path">${esc(f.path)}</div>
      <div class="facts" style="margin-top:10px">
        ${f.resolution ? `<span>${esc(f.resolution)}</span>` : ''}${v?.hdr ? `<span>${esc(v.hdr)}</span>` : ''}${f.quality?.source ? `<span>${esc(f.quality.source)}</span>` : ''}
        <span>${bytes(f.size)}</span>${f.duration ? `<span>${runtime(Math.round(f.duration / 60)) || `${f.duration}s`}</span>` : ''}${f.bitrate ? `<span>${(f.bitrate / 1e6).toFixed(1)} Mbps</span>` : ''}
      </div>
      ${f.probeError ? `<ul class="errors"><li>Couldn't read this file: ${esc(f.probeError)}</li></ul>` : `<div class="file-streams">
        ${v ? `<div><h4>Video</h4><ul><li>${esc(v.codec?.toUpperCase())} ${v.width}×${v.height}${v.fps ? `, ${v.fps} fps` : ''}${v.bitDepth ? `, ${v.bitDepth}-bit` : ''}</li></ul></div>` : ''}
        ${f.audio.length ? `<div><h4>Audio</h4><ul>${f.audio.map((a) => `<li>${esc(langName(a.language))}, ${esc((a.codec || '').toUpperCase())} ${channels(a.channels)}${a.title ? ` (${esc(a.title)})` : ''}</li>`).join('')}</ul></div>` : ''}
        ${f.subtitles.length ? `<div><h4>Subtitles</h4><ul>${f.subtitles.map((s) => `<li>${esc(langName(s.language))}${s.forced ? ', forced' : ''}${s.title ? ` (${esc(s.title)})` : ''}</li>`).join('')}</ul></div>` : ''}
      </div>`}
    </div>`;
  }).join('')}</div>`;
}

const fileLabel = (f) => [f.resolution, f.video?.hdr, bytes(f.size)].filter(Boolean).join(', ');
const audioLabel = (a) => `${langName(a.language)}, ${a.title && !/^(stereo|surround|5\.1|7\.1)$/i.test(a.title) ? a.title : `${(a.codec || '').toUpperCase()} ${channels(a.channels)}`}`;
const subLabel = (s) => `${langName(s.language)}${s.forced ? ', forced only' : ''}${s.sdh ? ', for the hard of hearing' : ''}${s.kind === 'image' ? ' (drawn on)' : ''}`;

/** Spread a row of blocks across the 12 columns. */
const spans = (n) => ({ 1: ['span-12'], 2: ['span-7', 'span-5'], 3: ['span-5', 'span-4', 'span-3'] }[n] || []);

/** "Part of the Star Wars Collection": what we have, what's coming, and a button to get the rest. */
async function collectionWidget(item) {
  const c = await api(`/collections/for/${item.ids.tmdb}`);
  const slot = app.querySelector('#collection-slot');
  if (!c || !slot || c.parts.length < 2) return;
  const admin = me.role === 'admin';
  const missing = c.parts.filter((p) => !p.have && !p.wanted);
  slot.outerHTML = `<section class="w span-12 coll-w" aria-label="${esc(c.name)}">
    <div class="coll-head"><h2>${esc(c.name)}</h2>
      ${admin && (missing.length || !c.following) ? `<button class="btn primary small" id="coll-get">${missing.length ? `Get the other ${missing.length}` : 'Follow for new films'}</button>` : ''}
      ${c.following ? '<span class="muted small">New films in it are added automatically</span>' : ''}</div>
    <ol class="coll-row">${c.parts.map((p) => `<li class="${p.tmdbId === item.ids.tmdb ? 'this' : ''}">
      <img src="${p.poster ? `/images/tmdb/w185${p.poster}` : ''}" alt="" loading="lazy">
      <b>${esc(p.title)}</b><span class="muted small">${p.year}${p.tmdbId === item.ids.tmdb ? ', this one' : p.have ? ', in your library' : p.wanted ? (p.released ? ', wanted' : ', coming') : !p.released ? ', not out yet' : ''}</span></li>`).join('')}</ol>
  </section>`;
  app.querySelector('#coll-get')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      const r = await api('/lists', { method: 'POST', body: { type: 'tmdb_collection', source: String(c.id), name: c.name, libraryId: item.libraryId } });
      toast(r.result?.added ? `Added ${r.result.added} to Wanted` : 'Following the collection');
      collectionWidget(item).catch(() => {});
    } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
  });
}

async function itemPage(id, params) {
  const item = await api(`/items/${id}`);
  if (item.type === 'season') { location.replace(`#/item/${item.seriesId}?season=${item.seasonNumber}`); return; }
  if (item.type === 'series') return seriesPage(item, params);

  const isEp = item.type === 'episode';
  const crumbs = isEp
    ? `<a class="crumbs" href="#/item/${item.series.id}?season=${item.seasonNumber}">‹ ${esc(item.series.title)}, ${item.seasonNumber === 0 ? 'specials' : `season ${item.seasonNumber}`}</a>`
    : `<a class="crumbs" href="#/library/${item.libraryId}">‹ ${esc(libraries.find((l) => l.id === item.libraryId)?.name || 'Library')}</a>`;
  const title = isEp ? `${item.episodeNumber != null ? `${item.episodeNumber}. ` : ''}${item.title}` : item.title;
  const unmatched = item.matchStatus === 'unmatched';
  const canIdentify = me.role === 'admin' && item.type === 'movie';
  const pct = item.position && item.duration ? item.position / item.duration : 0;
  const file = item.files?.[0];

  const head = `<section class="w big dark span-8">
    <div class="detail-head">
      <div class="poster-art${isEp ? ' wide' : ''}">${artImg(isEp ? item.still : item.poster, item.title)}</div>
      <div class="detail-info">
        <h1>${esc(title)}</h1>
        ${item.originalTitle ? `<div class="orig">${esc(item.originalTitle)}</div>` : ''}
        ${facts({ ...item, year: isEp ? null : item.year })}
        ${isEp && item.airDate ? `<div class="resume-line">Aired ${date(item.airDate)}</div>` : ''}
        ${unmatched ? '<p class="chip warn" style="padding:8px 12px;margin:0">Gawp couldn’t match this automatically. Use “Fix match” to pick the right film.</p>' : ''}
        ${item.tagline ? `<p class="tagline">${esc(item.tagline)}</p>` : ''}
        ${item.overview ? `<p class="overview">${esc(item.overview)}</p>` : ''}
        ${pct ? `<div class="bar" style="margin-top:4px"><span style="width:${Math.round(pct * 100)}%"></span></div><span class="resume-line">You stopped at ${clock(item.position)}. ${minutesLeft(item.duration - item.position)}.</span>` : ''}
        <div class="actions">
          ${playButtons(item)}
          <button class="btn icon-btn" id="fav" aria-pressed="${!!item.favourite}" aria-label="${item.favourite ? 'Remove from favourites' : 'Add to favourites'}" title="Favourite">${icon('heart')}</button>
          ${canIdentify ? `<button class="btn" id="identify">${icon('search')}Fix match</button>` : ''}
          ${me.role === 'admin' ? `<button class="btn" id="refresh">${icon('refresh')}Refresh details</button>` : ''}
        </div>
      </div>
    </div>
  </section>`;

  const subs = file?.subtitles.filter((s) => s.kind !== 'unknown') || [];
  const watchWith = file ? `<section class="w big span-4" aria-label="Watch with">
    <h2 style="margin-bottom:14px">Watch with</h2>
    <div class="pick-list">
      ${item.files.length > 1 ? `<div class="field"><label for="ww-file">Version</label><select class="input" id="ww-file">${item.files.map((f) => `<option value="${f.id}">${esc(fileLabel(f))}</option>`).join('')}</select></div>` : `<div class="kv"><span>Version</span><b>${esc(fileLabel(file))}</b></div>`}
      <div class="field"><label for="ww-audio">Sound</label><select class="input" id="ww-audio"></select></div>
      <div class="field"><label for="ww-sub">Subtitles</label><select class="input" id="ww-sub"></select></div>
    </div>
    <p class="small muted" style="margin:12px 0 0">Your choice is remembered for next time.</p>
  </section>` : `<section class="w big span-4"><h2>No file yet</h2><p class="muted">${item.wanted ? 'Gawp is looking for it.' : 'There’s nothing to play.'}</p></section>`;

  const row2 = [];
  if (item.people?.length) row2.push((span) => `<section class="w ${span}" aria-label="${isEp ? 'Guest stars' : 'Cast'}"><h2 style="margin-bottom:12px">${isEp ? 'Guest stars' : 'Cast and crew'}</h2>${peopleSection(item.people)}</section>`);
  if (file) {
    row2.push((span) => `<section class="w lav ${span}" aria-label="The file"><h2 style="margin-bottom:8px">The file</h2>
      <div class="kv"><span>Quality</span><b>${esc([file.resolution, file.video?.hdr, (file.video?.codec || '').toUpperCase()].filter(Boolean).join(', ') || 'Unknown')}</b></div>
      <div class="kv"><span>Size</span><b>${bytes(file.size)}</b></div>
      ${item.addedAt ? `<div class="kv"><span>Added</span><b>${date(`${item.addedAt.replace(' ', 'T')}Z`)}</b></div>` : ''}
      ${item.wanted?.profile ? `<div class="kv"><span>Wanted at</span><b>${esc(item.wanted.profile)}</b></div>` : ''}
      ${item.wanted && me.role === 'admin' ? `<a class="link small" href="#/wanted/${item.wanted.id}">${item.wanted.status === 'upgrade' ? 'Looking for a better copy' : 'Search for a better copy'}</a>` : ''}
    </section>`);
  }
  if (item.household) row2.push((span) => `<section class="w tomato ${span}" aria-label="In this house"><h2 style="margin-bottom:8px">In this house</h2>
    <div class="house">${item.household.map((h) => `<div><b>${esc(h.name)}</b><span>${esc(h.state)}</span></div>`).join('')}</div></section>`);
  const sp = spans(row2.length);

  app.innerHTML = `<div class="page">
    ${crumbs}
    <div class="widgets">
      ${head}${watchWith}
      ${row2.map((f, i) => f(sp[i])).join('')}
      <div id="collection-slot" class="span-12" hidden></div>
      ${item.files?.length ? `<section class="w span-12"><details><summary style="cursor:pointer;font-weight:800;font-size:16px">Technical details</summary><div style="margin-top:12px">${filesSection(item.files)}</div></details></section>` : ''}
    </div>
  </div>`;
  if (item.type === 'movie' && item.ids?.tmdb) collectionWidget(item).catch(() => {});

  // Version / sound / subtitles: fill the lists for the chosen file, and carry the choices to the player
  if (file) {
    const fileSel = app.querySelector('#ww-file');
    const audioSel = app.querySelector('#ww-audio');
    const subSel = app.querySelector('#ww-sub');
    const prefAudio = localStorage.getItem('gawp.audioLang') ? JSON.parse(localStorage.getItem('gawp.audioLang')) : null;
    const prefSub = localStorage.getItem('gawp.subLang') ? JSON.parse(localStorage.getItem('gawp.subLang')) : null;
    const fill = () => {
      const f = item.files.find((x) => String(x.id) === (fileSel?.value || String(file.id))) || file;
      const pick = (prefAudio && f.audio.find((a) => (a.language || '').startsWith(prefAudio.slice(0, 2)))) || f.audio.find((a) => a.default) || f.audio[0];
      audioSel.innerHTML = f.audio.length ? f.audio.map((a) => `<option value="${a.index}" ${a === pick ? 'selected' : ''}>${esc(audioLabel(a))}</option>`).join('') : '<option value="">None</option>';
      const fs = f.subtitles.filter((s) => s.kind !== 'unknown');
      const sPick = prefSub ? fs.find((s) => (s.language || '').startsWith(prefSub) && !s.forced) : null;
      subSel.innerHTML = `<option value="off">Off</option>${fs.map((s) => `<option value="${esc(s.key)}" ${s === sPick ? 'selected' : ''}>${esc(subLabel(s))}</option>`).join('')}`;
      subSel.disabled = !fs.length;
    };
    fill();
    fileSel?.addEventListener('change', fill);
    const withChoices = (href) => {
      const [p, qs] = href.split('?');
      const ps = new URLSearchParams(qs || '');
      if (fileSel) ps.set('file', fileSel.value);
      if (audioSel.value) ps.set('audio', audioSel.value);
      ps.set('sub', subSel.value);
      return `${p}?${ps}`;
    };
    app.querySelectorAll('a[href^="#/play/"]').forEach((a) => a.addEventListener('click', (e) => { e.preventDefault(); location.hash = withChoices(a.getAttribute('href')); }));
  }
  bindItemButtons(item, id);
}

function bindItemButtons(item, id) {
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
  app.querySelector('#fav')?.addEventListener('click', async (e) => {
    const b = e.currentTarget;
    const on = b.getAttribute('aria-pressed') !== 'true';
    try {
      await api(`/items/${id}/favourite`, { method: 'POST', body: { favourite: on } });
      b.setAttribute('aria-pressed', on);
      b.setAttribute('aria-label', on ? 'Remove from favourites' : 'Add to favourites');
      toast(on ? 'Added to favourites' : 'Removed from favourites');
    } catch (err) { toast(err.message, true); }
  });
}

async function seriesPage(item, params) {
  const seasons = item.seasons;
  const wanted = params.get('season');
  const pick = seasons.find((s) => String(s.seasonNumber) === wanted) || seasons.find((s) => s.id === item.nextUp?.parentId) || seasons.find((s) => s.seasonNumber !== 0) || seasons[0];
  const season = pick ? await api(`/items/${pick.id}`) : null;
  const canIdentify = me.role === 'admin';
  const years = item.year ? `${item.year}${item.status && /ended|cancel/i.test(item.status) ? '' : ' to now'}` : '';

  const head = `<section class="w big dark span-12">
    <div class="detail-head">
      <div class="poster-art" style="flex-basis:150px">${artImg(item.poster, item.title)}</div>
      <div class="detail-info">
        <h1>${esc(item.title)}</h1>
        ${facts({ ...item, year: null })}
        <span class="resume-line">${esc([years, item.genres?.slice(0, 3).join(', '), item.wanted?.nextAirDate ? `Next episode ${date(item.wanted.nextAirDate)}` : ''].filter(Boolean).join('. '))}</span>
        ${item.overview ? `<p class="overview">${esc(item.overview)}</p>` : ''}
        <div class="actions">
          ${playButtons(item)}
          <button class="btn icon-btn" id="fav" aria-pressed="${!!item.favourite}" aria-label="${item.favourite ? 'Remove from favourites' : 'Add to favourites'}" title="Favourite">${icon('heart')}</button>
          ${canIdentify ? `<button class="btn" id="identify">${icon('search')}Fix match</button><button class="btn" id="refresh">${icon('refresh')}Refresh details</button>` : ''}
        </div>
      </div>
    </div>
  </section>`;

  let episodes = '<p class="muted">No episodes yet.</p>';
  let seasonInfo = '';
  if (season) {
    const left = (e) => (e.position && e.progress ? minutesLeft(e.position / e.progress - e.position) : '');
    const pill = (e) => (e.played ? '<span class="pill">Watched</span>' : e.progress ? `<span class="pill half">${left(e)}</span>` : e.files?.length ? '<span class="pill ready">Ready</span>' : '<span class="pill soon">No file</span>');
    const have = season.episodes.map((e) => ({ n: e.episodeNumber ?? 0, html: `<div class="episode">
        <a class="poster-art ep-play" href="#/play/${e.id}" aria-label="Play ${esc(e.title)}">${artImg(e.still, e.title, `Episode ${e.episodeNumber ?? ''}`)}${stateBadges(e).replace(/<span class="poster-badge done"[\s\S]*?<\/span>/, '')}<span class="play-hint">${icon('play')}</span></a>
        <a href="#/item/${e.id}">
          <h3><span class="num">${e.episodeNumber ?? ''}.</span>${esc(e.title)}</h3>
          <div class="ep-meta">${[e.runtime ? runtime(e.runtime) : '', e.airDate ? date(e.airDate) : '', e.files?.[0]?.resolution].filter(Boolean).map(esc).join('. ')}</div>
          ${e.overview ? `<p>${esc(e.overview)}</p>` : ''}
        </a>
        ${pill(e)}
      </div>` }));
    const missing = (season.missing || []).map((e) => ({ n: e.episodeNumber, html: `<div class="episode missing">
        <div class="poster-art" aria-hidden="true"></div>
        <div><h3><span class="num">${e.episodeNumber}.</span>${esc(e.title || `Episode ${e.episodeNumber}`)}</h3>
          <div class="ep-meta">${e.airDate ? `${e.status === 'unreleased' ? 'Airs' : 'Aired'} ${date(e.airDate)}` : 'Date not known yet'}</div></div>
        <span class="pill ${e.status === 'downloading' ? 'downloading' : e.status === 'unreleased' ? 'soon' : e.status === 'unmonitored' ? '' : 'wanted'}">${{ downloading: 'Downloading', unreleased: e.airDate ? `Out ${new Date(`${e.airDate}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}` : 'Not out yet', missing: 'Wanted', unmonitored: 'Not getting' }[e.status] || 'Wanted'}</span>
      </div>` }));
    episodes = `${seasons.length > 1 ? `<nav class="season-tabs" aria-label="Seasons">${seasons.map((s) => `<a href="#/item/${item.id}?season=${s.seasonNumber}" ${s.id === pick.id ? 'aria-current="page"' : ''}>${esc(s.seasonNumber === 0 ? 'Specials' : `Season ${s.seasonNumber}`)}</a>`).join('')}</nav>` : ''}
      ${season.overview ? `<p class="muted" style="max-width:68ch;margin:0 0 10px">${esc(season.overview)}</p>` : ''}
      <div class="episodes">${[...have, ...missing].sort((a, b) => a.n - b.n).map((x) => x.html).join('')}</div>`;
    const total = season.episodes.length + (season.missing || []).length;
    const watchedN = season.episodes.filter((e) => e.played).length;
    const toCome = (season.missing || []).filter((e) => e.status === 'unreleased').length;
    seasonInfo = `<section class="w tomato" aria-label="This season">
      <span style="font-weight:700">${esc(pick.seasonNumber === 0 ? 'Specials' : `Season ${pick.seasonNumber}`)}</span>
      <div class="big-num">${watchedN} of ${total}</div>
      <span class="small">watched.${season.episodes.length - watchedN ? ` ${season.episodes.length - watchedN} more ${season.episodes.length - watchedN === 1 ? 'is' : 'are'} here` : ''}${toCome ? `, ${toCome} still to air` : ''}.</span>
      <div style="margin-top:12px"><button class="btn dark small" id="season-played">${watchedN === season.episodes.length && watchedN ? 'Mark season unwatched' : 'Mark season watched'}</button></div>
    </section>`;
  }

  const newEps = item.wanted
    ? `<section class="w" aria-label="New episodes"><h2 style="margin-bottom:8px">New episodes</h2>
        <div class="kv"><span>Getting them</span><b>${item.wanted.monitor === 'none' ? 'No' : item.wanted.monitor === 'all' ? 'Yes, all' : 'Yes, new ones'}</b></div>
        ${item.wanted.profile ? `<div class="kv"><span>Quality</span><b>${esc(item.wanted.profile)}</b></div>` : ''}
        ${item.wanted.nextAirDate ? `<div class="kv"><span>Next</span><b>${date(item.wanted.nextAirDate)}</b></div>` : ''}
        <a class="link small" href="#/wanted/${item.wanted.id}">Change</a></section>`
    : (me.role === 'admin' || settings?.membersCanRequest) && item.ids?.tmdb ? `<section class="w" aria-label="New episodes"><h2 style="margin-bottom:8px">New episodes</h2>
        <p class="small muted" style="margin:0 0 10px">Gawp isn’t fetching new episodes of this show.</p><a class="btn small" href="#/discover?q=${encodeURIComponent(item.title)}">Get new episodes</a></section>` : '';
  const house = item.household ? `<section class="w lav" aria-label="In this house"><h2 style="margin-bottom:8px">In this house</h2>
    <div class="house">${item.household.map((h) => `<div><b>${esc(h.name)}</b><span>${esc(h.state)}</span></div>`).join('')}</div></section>` : '';

  app.innerHTML = `<div class="page">
    <a class="crumbs" href="#/library/${item.libraryId}">‹ ${esc(libraries.find((l) => l.id === item.libraryId)?.name || 'TV')}</a>
    <div class="widgets">
      ${head}
      <section class="w big span-8" aria-label="Episodes">${episodes}</section>
      <div class="span-4" style="display:flex;flex-direction:column;gap:16px">${seasonInfo}${newEps}${house}
        ${item.people?.length ? `<section class="w" aria-label="Cast"><h2 style="margin-bottom:12px">Cast</h2>${peopleSection(item.people.slice(0, 12))}</section>` : ''}</div>
    </div>
  </div>`;
  bindItemButtons(item, item.id);
  app.querySelector('#season-played')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    const all = season.episodes.every((x) => x.played);
    try { await api(`/items/${pick.id}/played`, { method: 'POST', body: { played: !all } }); router({ quiet: true }); }
    catch (err) { toast(err.message, true); }
  });
}

function playButtons(item) {
  const watched = `<button class="btn" id="played" aria-pressed="${!!item.played}">${icon('check')}${item.played ? 'Watched' : 'Mark as watched'}</button>`;
  if (item.type === 'series') {
    const n = item.nextUp;
    if (!n) return watched;
    const label = n.progress ? 'Carry on' : 'Play';
    return `<a class="btn primary" href="#/play/${n.id}">${icon('play')}${label} S${n.seasonNumber} E${n.episodeNumber}</a>${watched}`;
  }
  if (!item.files?.length) return '';
  if (item.position > 0) {
    return `<a class="btn primary" href="#/play/${item.id}">${icon('play')}Carry on</a>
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

const SETTINGS = [
  { group: 'Library', items: [['libraries', 'Libraries', 'folder', true], ['metadata', 'Artwork and details', 'image', true]] },
  { group: 'Getting things', items: [['clients', 'Download clients', 'download', true], ['indexers', 'Indexers', 'search', true], ['quality', 'Quality', 'star', true], ['requests', 'Requests and searching', 'wanted', true], ['lists', 'Lists', 'list', true], ['naming', 'Naming and importing', 'file', true], ['import-arr', 'Import from Sonarr and Radarr', 'import', true]] },
  { group: 'Keeping in touch', items: [['notifications', 'Notifications', 'bell', true]] },
  { group: 'Watching', items: [['playback', 'Playback', 'play', true], ['apps', 'Phone and TV apps', 'phone', false]] },
  { group: 'People', items: [['people', 'People', 'people', true], ['account', 'Your account', 'person', false]] },
];

async function settingsPage(section, params) {
  const admin = me.role === 'admin';
  const allowed = SETTINGS.flatMap((g) => g.items).filter(([, , , adminOnly]) => admin || !adminOnly).map(([k]) => k);
  const legacy = params?.get('section');
  if (legacy) { location.replace(`#/settings/${{ clients: 'clients', indexers: 'indexers', playback: 'playback', apps: 'apps' }[legacy] || 'libraries'}`); return; }
  if (!section || !allowed.includes(section)) section = admin ? 'libraries' : 'account';
  const s = admin ? await api('/settings') : null;
  if (s) settings = s;

  const navHtml = SETTINGS.map((g) => {
    const items = g.items.filter(([, , , adminOnly]) => admin || !adminOnly);
    if (!items.length) return '';
    return `<div class="sn-group"><span class="sn-head">${esc(g.group)}</span>${items.map(([k, label, ic]) => `<a href="#/settings/${k}"${k === section ? ' aria-current="page"' : ''}>${icon(ic)}<span>${esc(label)}</span></a>`).join('')}</div>`;
  }).join('');
  const title = SETTINGS.flatMap((g) => g.items).find(([k]) => k === section)[1];
  app.innerHTML = `<div class="page">
    <h1 class="page-title">${admin ? 'Settings' : 'Your account'}</h1>
    <div class="settings-layout">
      <nav class="settings-nav" aria-label="Settings sections">${navHtml}${s ? `<span class="sn-version">Gawp ${esc(s.version)}</span>` : ''}</nav>
      <div class="settings-body" id="sbody" aria-label="${esc(title)}"></div>
    </div>
  </div>`;
  const body = app.querySelector('#sbody');
  if (window.matchMedia('(max-width: 900px)').matches) app.querySelector('.settings-nav [aria-current]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
  const panel = (id) => { const el = document.createElement('section'); el.className = 'panel'; if (id) el.id = id; body.appendChild(el); return el; };
  const fail = (el) => (err) => { el.innerHTML = `<h2>${esc(title)}</h2><p class="bad">${esc(err.message)}</p>`; };

  switch (section) {
    case 'libraries': return librariesSection(body, s);
    case 'metadata': return metadataSection(body, s);
    case 'clients': { const el = panel(); return clientsPanel(el).catch(fail(el)); }
    case 'indexers': { const el = panel(); return indexersPanel(el).catch(fail(el)); }
    case 'quality': { const el = panel(); return profilesPanel(el).catch(fail(el)); }
    case 'requests': { const el = panel(); return requestsPanel(el).catch(fail(el)); }
    case 'naming': { const el = panel(); return namingPanel(el).catch(fail(el)); }
    case 'lists': { const el = panel(); return listsPanel(el).catch(fail(el)); }
    case 'import-arr': { const el = panel(); return importArrPanel(el).catch(fail(el)); }
    case 'notifications': { const el = panel(); return notificationsPanel(el).catch(fail(el)); }
    case 'playback': { const el = panel(); return playbackPanel(el).catch(fail(el)); }
    case 'apps': { const el = panel(); return appsPanel(el, me).catch(fail(el)); }
    case 'people': { const el = panel(); return usersPanel(el, me).catch(fail(el)); }
    case 'account': {
      accountPanel(panel(), me);
      const lb = panel();
      return leaderboardToggle(lb).catch(fail(lb));
    }
    default: return undefined;
  }
}

async function librariesSection(body, s) {
  const status = await api('/scan/status');
  const draft = { name: '', type: 'movies', paths: [] };
  body.innerHTML = `<section class="panel">
      <h2>Libraries</h2>
      <p>Each library is one or more folders of the same kind.</p>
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
      <div class="form-row" style="margin-top:18px;align-items:end">
        <div class="field"><label for="interval">Check for new files every</label><select class="input" id="interval">${[[1, 'Hour'], [3, '3 hours'], [6, '6 hours'], [12, '12 hours'], [24, 'Day'], [0, 'Never (scan by hand)']].map(([v, n]) => `<option value="${v}" ${v === s.scanIntervalHours ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
        <div><button class="btn" id="scan-all">Scan everything now</button></div>
      </div>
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
        <div style="display:flex;gap:10px;flex-wrap:wrap"><input class="input" id="lp" placeholder="/media/movies" style="flex:1 1 220px"><button class="btn" type="button" id="browse">${icon('folder')}Browse</button><button class="btn" type="button" id="addpath">Add</button></div>
        <div class="chosen" id="chosen"></div>
      </div>
      <div class="form-actions"><button class="btn primary" id="create">Add library and scan</button></div>
    </section>`;

  const chosen = body.querySelector('#chosen');
  const drawChosen = () => {
    chosen.innerHTML = draft.paths.map((p, i) => `<span class="chip">${esc(p)}<button aria-label="Remove ${esc(p)}" data-i="${i}">×</button></span>`).join('');
    chosen.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { draft.paths.splice(Number(b.dataset.i), 1); drawChosen(); }));
  };
  const addPath = (p) => { if (p && !draft.paths.includes(p)) draft.paths.push(p); drawChosen(); };
  body.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => {
    draft.type = b.dataset.type;
    body.querySelectorAll('[data-type]').forEach((x) => x.setAttribute('aria-pressed', x === b));
  }));
  body.querySelector('#browse').addEventListener('click', async () => addPath(await folderPicker(body.querySelector('#lp').value.trim() || undefined)));
  body.querySelector('#addpath').addEventListener('click', () => { addPath(body.querySelector('#lp').value.trim()); body.querySelector('#lp').value = ''; });
  body.querySelector('#create').addEventListener('click', async (e) => {
    const typed = body.querySelector('#lp').value.trim();
    if (typed) addPath(typed);
    draft.name = body.querySelector('#ln').value.trim() || (draft.type === 'movies' ? 'Films' : 'TV');
    e.currentTarget.disabled = true;
    try {
      await api('/libraries', { method: 'POST', body: draft });
      toast(`Added ${draft.name}. Scanning now.`);
      await loadLibraries();
      pollScan();
      router({ quiet: true });
    } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
  });
  body.querySelectorAll('[data-scan]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/libraries/${b.dataset.scan}/scan`, { method: 'POST', body: {} }); toast('Scan started'); pollScan();
  }));
  body.querySelector('#scan-all').addEventListener('click', async () => { await api('/scan', { method: 'POST', body: {} }); toast('Scanning every library'); pollScan(); });
  body.querySelectorAll('[data-refresh]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/libraries/${b.dataset.refresh}/scan`, { method: 'POST', body: { refreshMetadata: true } }); toast('Refreshing all details'); pollScan();
  }));
  body.querySelectorAll('[data-delete]').forEach((b) => b.addEventListener('click', async () => {
    const lib = libraries.find((l) => l.id === Number(b.dataset.delete));
    if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Click again to remove'; return; }
    await api(`/libraries/${lib.id}`, { method: 'DELETE' });
    toast(`Removed ${lib.name}. Your files weren't touched.`);
    await loadLibraries();
    router({ quiet: true });
  }));
  body.querySelector('#interval').addEventListener('change', async (e) => {
    try { await api('/settings', { method: 'PUT', body: { scanIntervalHours: Number(e.target.value) } }); toast('Saved'); }
    catch (err) { toast(err.message, true); }
  });
}

function metadataSection(body, s) {
  const languages = [['en-GB', 'English (UK)'], ['en-US', 'English (US)'], ['fr-FR', 'French'], ['de-DE', 'German'], ['es-ES', 'Spanish'], ['it-IT', 'Italian'], ['nl-NL', 'Dutch'], ['pt-PT', 'Portuguese'], ['pl-PL', 'Polish'], ['sv-SE', 'Swedish'], ['ja-JP', 'Japanese'], ['ko-KR', 'Korean']];
  body.innerHTML = `<section class="panel">
      <h2>Artwork and details</h2>
      <p>Gawp gets posters, descriptions and cast from The Movie Database. Create a free account, then copy the API key or the “API Read Access Token” from <a class="link" href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener">your TMDB API settings</a>.</p>
      <div class="field"><label for="key">TMDB API key</label><input class="input" id="key" autocomplete="off" placeholder="${s.tmdbConfigured ? `Saved (ends ${esc(s.tmdbKeyHint)})${s.tmdbFromEnv ? ' from TMDB_API_KEY' : ''}` : 'Paste your key'}"></div>
      <div class="form-row" style="margin-top:16px">
        <div class="field"><label for="lang">Language</label><select class="input" id="lang">${languages.map(([c, n]) => `<option value="${c}" ${c === s.language ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
        <div class="field"><label for="region">Age ratings from</label><select class="input" id="region">${[['GB', 'United Kingdom (BBFC)'], ['US', 'United States (MPA)'], ['IE', 'Ireland'], ['AU', 'Australia'], ['CA', 'Canada'], ['DE', 'Germany'], ['FR', 'France'], ['NL', 'Netherlands']].map(([c, n]) => `<option value="${c}" ${c === s.region ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
      </div>
      <div class="form-actions"><button class="btn primary" id="save">Save</button></div>
    </section>`;
  body.querySelector('#save').addEventListener('click', async (e) => {
    const req = { language: body.querySelector('#lang').value, region: body.querySelector('#region').value };
    const key = body.querySelector('#key').value.trim();
    if (key) req.tmdbApiKey = key;
    e.currentTarget.disabled = true;
    try {
      await api('/settings', { method: 'PUT', body: req });
      toast(key ? 'Saved. Key works.' : 'Saved');
      if (key && libraries.length) { await api('/scan', { method: 'POST', body: {} }); pollScan(); }
      router({ quiet: true });
    } catch (err) { toast(err.message, true); e.currentTarget.disabled = false; }
  });
}

// ---------- router ----------
let pageCleanup = null;

async function router({ quiet = false } = {}) {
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
    else if (pathPart === '/search') await searchPage(params);
    else if (pathPart === '/leaderboard') await leaderboardPage(params);
    else if (pathPart === '/achievements') await achievementsPage(params);
    else if ((m = pathPart.match(/^\/settings(?:\/([a-z-]+))?$/))) await settingsPage(m[1], params);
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
    if (!pathPart.startsWith('/play/')) checkUnlocks();
  } catch (err) {
    document.body.classList.remove('playing');
    app.innerHTML = `<div class="page"><div class="empty"><h1>Couldn't load this page</h1><p>${esc(err.message)}</p><button class="btn" onclick="location.reload()">Try again</button></div></div>`;
  }
}

window.addEventListener('hashchange', () => router());
window.addEventListener('gawp:signedout', () => { if (me) location.reload(); });
(async () => {
  const helpers = { app, api, esc, toast, icon, folderPicker, dialog, getLibraries: () => libraries, getMe: () => me, weekBlock, weekKey };
  const topQ = document.getElementById('top-q');
  document.getElementById('top-search').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = topQ.value.trim();
    location.hash = q ? `#/search?q=${encodeURIComponent(q)}` : '#/search';
    topQ.blur();
  });
  setupAccount(helpers);
  setupDownloads(helpers);
  setupWanted(helpers);
  setupConnect(helpers);
  setupActivity(helpers);
  setupApps(helpers);
  setupFun(helpers);
  setInterval(checkUnlocks, 90_000);
  let state;
  try { state = await api('/auth/state'); } catch { state = { setupNeeded: false, user: null }; }
  me = state.user || await authScreen(state);
  try { settings = await api('/settings'); await loadLibraries(); } catch { /* shown by router */ }
  router();
  pollScan();
  pollDownloads();
})();
