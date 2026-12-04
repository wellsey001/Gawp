// Find something to add, the wanted list, picking releases by hand, and the indexer / quality settings.
let h; // { app, api, esc, toast, icon, dialog, getLibraries, getMe }
export function setup(helpers) { h = helpers; }

const isAdmin = () => h.getMe()?.role === 'admin';
const gb = (b) => (!b ? '' : b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`);
const day = (d) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) : '');
const longDay = (d) => (d ? new Date(`${d.slice(0, 10)}T12:00:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : '');
const ageOf = (iso) => {
  if (!iso) return '';
  const d = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 86400_000));
  return d === 0 ? 'today' : d < 60 ? `${d}d` : d < 730 ? `${Math.round(d / 30)}mo` : `${Math.round(d / 365)}y`;
};

const STATUS = {
  missing: ['Missing', 's-review'], upgrade: ['Upgrade wanted', 's-review'], downloading: ['Downloading', 's-downloading'],
  downloaded: ['Got it', 's-imported'], unreleased: ['Not out yet', 's-queued'], unmonitored: ['Not watching', 's-ignored'],
};
const pill = (st) => `<span class="dl-status ${STATUS[st]?.[1] || ''}">${STATUS[st]?.[0] || st}</span>`;
const MONITOR = {
  all: 'Every episode', future: 'New episodes only', latest: 'Just the latest season', first: 'Just the first season', none: 'Nothing (keep it listed)',
};

// ---------- discover / add ----------

export async function discoverPage(params) {
  const { app, api, esc, icon } = h;
  const q = params.get('q') || '';
  app.innerHTML = `<div class="page discover">
    <h1 class="page-title">Find something</h1>
    <form class="discover-search" id="dq">
      <input class="input search big" type="search" name="q" value="${esc(q)}" placeholder="A film or show, like Slow Horses" aria-label="Search for a film or show" autofocus>
      <button class="btn primary" type="submit">Search</button>
    </form>
    <div id="results">${q ? '<div class="loading"><span></span></div>' : `<p class="muted">Search The Movie Database, then ${isAdmin() ? 'add' : 'request'} what you want. Gawp finds it, downloads it and puts it in your library.</p>`}</div>
  </div>`;
  app.querySelector('#dq').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = e.target.q.value.trim();
    location.hash = `#/discover${v ? `?q=${encodeURIComponent(v)}` : ''}`;
  });
  if (!q) return;
  const out = app.querySelector('#results');
  try {
    const results = await api(`/discover/search?q=${encodeURIComponent(q)}`);
    if (!results.length) { out.innerHTML = '<p class="muted">Nothing found. Check the spelling, or try fewer words.</p>'; return; }
    out.innerHTML = `<div class="grid">${results.map((r, i) => `<button class="poster as-button" data-i="${i}">
      <div class="poster-art">${r.poster ? `<img src="${esc(r.poster)}" alt="" loading="lazy">` : `<div class="placeholder">${esc(r.title)}</div>`}
        ${r.itemId ? `<span class="poster-badge done" title="In your library">${icon('check')}</span>` : r.wantedId ? '<span class="poster-badge">Wanted</span>' : ''}</div>
      <div class="poster-name">${esc(r.title)}</div>
      <div class="poster-sub">${r.kind === 'movie' ? 'Film' : 'Show'}${r.year ? `, ${r.year}` : ''}</div></button>`).join('')}</div>`;
    out.querySelectorAll('[data-i]').forEach((b) => b.addEventListener('click', () => addDialog(results[Number(b.dataset.i)])));
  } catch (err) { out.innerHTML = `<p class="errors">${esc(err.message)}</p>`; }
}

async function addDialog(r) {
  const { dialog, esc, api } = h;
  if (r.wantedId) { location.hash = `#/wanted/${r.wantedId}`; return; }
  dialog.innerHTML = '<div class="dlg"><div class="loading"><span></span></div></div>';
  dialog.showModal();
  const [d, profiles, allLibs] = await Promise.all([
    api(`/discover/${r.kind === 'movie' ? 'movie' : 'tv'}/${r.tmdbId}`),
    isAdmin() ? api('/profiles') : Promise.resolve(null),
    api('/libraries'),
  ]);
  const libs = allLibs.filter((l) => l.type === (r.kind === 'movie' ? 'movies' : 'tv'));
  const admin = isAdmin();
  dialog.innerHTML = `<form class="dlg wide-dlg" method="dialog">
    <div class="add-hero">${d.poster ? `<img src="${esc(d.poster)}" alt="">` : ''}
      <div><h2>${esc(d.title)}</h2><div class="facts" style="margin-top:6px">${d.year ? `<span>${d.year}</span>` : ''}<span>${r.kind === 'movie' ? 'Film' : `${d.seasons?.length || 0} season${d.seasons?.length === 1 ? '' : 's'}`}</span>${d.status ? `<span>${esc(d.status)}</span>` : ''}</div>
      ${d.genres?.length ? `<div class="genres">${d.genres.map((g) => `<span class="chip">${esc(g)}</span>`).join('')}</div>` : ''}
      <p class="muted small add-overview">${esc(d.overview || '')}</p>
      ${d.itemId ? `<p class="ok small">Already in your library. ${admin ? 'Adding it means Gawp will look for upgrades' : ''}${r.kind === 'series' ? (admin ? ' and new episodes' : 'Requesting it means Gawp fetches new episodes') : ''}.</p>` : ''}</div></div>
    <div class="dlg-body">
      ${admin ? `<div class="form-row">
        <div class="field"><label for="ad-lib">Library</label><select class="input" id="ad-lib">${libs.map((l) => `<option value="${l.id}">${esc(l.name)}</option>`).join('') || '<option value="">Add a library first</option>'}</select></div>
        <div class="field"><label for="ad-prof">Quality</label><select class="input" id="ad-prof">${profiles.profiles.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></div>
      </div>` : ''}
      ${r.kind === 'series' ? `<div class="field" style="margin-top:14px"><label for="ad-mon">Get</label><select class="input" id="ad-mon">${Object.entries(MONITOR).filter(([k]) => admin || k !== 'none').map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></div>` : ''}
      ${admin ? '<label class="check" style="margin-top:14px"><input type="checkbox" id="ad-search" checked> Start looking straight away</label>' : ''}
      <p class="errors" id="ad-err"></p>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" type="button" id="ad-go">${admin ? 'Add to wanted' : 'Request it'}</button></div>
  </form>`;
  dialog.querySelector('#ad-go').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      const w = await api('/wanted', {
        method: 'POST',
        body: {
          kind: r.kind, tmdbId: r.tmdbId,
          libraryId: dialog.querySelector('#ad-lib')?.value, profileId: dialog.querySelector('#ad-prof')?.value,
          monitor: dialog.querySelector('#ad-mon')?.value, search: dialog.querySelector('#ad-search')?.checked ?? true,
        },
      });
      dialog.close();
      const searching = dialog.querySelector('#ad-search')?.checked ?? true;
      h.toast(!admin ? `Requested ${w.title}` : w.status === 'unreleased' ? `Added ${w.title}. It’s not out yet, so Gawp will wait.` : searching ? `Added ${w.title}. Looking for it now.` : `Added ${w.title}`);
      location.hash = `#/wanted/${w.id}`;
    } catch (err) { dialog.querySelector('#ad-err').textContent = err.message; e.target.disabled = false; }
  });
}

// ---------- wanted list ----------

export async function wantedPage(params) {
  const { app, api, esc, icon } = h;
  const filter = params.get('filter') || '';
  const week = params.get('week') || '';
  const [data, cal] = await Promise.all([api(`/wanted${filter ? `?filter=${filter}` : ''}`), api(`/calendar${week ? `?start=${week}` : ''}`)]);
  const shift = (days) => { const d = new Date(`${cal.start}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const range = `${new Date(`${cal.start}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })} to ${new Date(`${shift(6)}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })}`;
  const weekHref = (start) => { const p = new URLSearchParams(params); if (start) p.set('week', start); else p.delete('week'); return `#/wanted${p.toString() ? `?${p}` : ''}`; };
  const row = (w) => {
    const sub = w.kind === 'movie'
      ? [w.year, w.status === 'unreleased' && w.releaseDate ? `Out ${longDay(w.releaseDate)}` : null, w.have ? `Have ${w.have}` : null].filter(Boolean)
      : [w.year, w.summary ? `${w.summary.downloaded} of ${w.summary.aired || w.summary.monitored} episodes` : null, w.nextAirDate ? `Next ${day(w.nextAirDate)}` : null].filter(Boolean);
    return `<li><a class="want" href="#/wanted/${w.id}">
      <div class="want-art">${w.poster ? `<img src="${esc(w.poster)}" alt="" loading="lazy">` : ''}</div>
      <div class="want-body"><div class="want-title"><b>${esc(w.title)}</b>${pill(w.status)}</div>
        <div class="dl-meta">${sub.map((x) => `<span>${esc(String(x))}</span>`).join('')}<span>${esc(w.profile || '')}</span>${w.addedBy ? `<span>Added by ${esc(w.addedBy)}</span>` : ''}</div>
        ${w.kind === 'series' && w.summary?.monitored ? `<div class="dl-bar"><span style="width:${Math.round((w.summary.downloaded / Math.max(1, w.summary.aired || w.summary.monitored)) * 100)}%"></span></div>` : ''}
      </div></a></li>`;
  };
  app.innerHTML = `<div class="page wanted">
    <div class="page-head"><h1 class="page-title">Wanted</h1>
      <div class="actions" style="margin:0">${isAdmin() ? `<button class="btn" id="rss">${icon('refresh')}Check for new releases</button>` : ''}
      ${data.canAdd ? `<a class="btn primary" href="#/discover">${icon('plus')}${isAdmin() ? 'Add' : 'Request'} something</a>` : ''}</div></div>
    <section class="w big" aria-label="Calendar">
      <div class="w-head"><h2>${esc(range)}</h2>
        <div style="display:flex;gap:6px"><a class="btn small" href="${weekHref(shift(-7))}" aria-label="Previous week">‹</a><a class="btn small" href="${weekHref('')}">This week</a><a class="btn small" href="${weekHref(shift(7))}" aria-label="Next week">›</a></div></div>
      ${h.weekBlock(cal.days, { big: true, max: 6 })}${h.weekKey}
    </section>
    <div class="wanted-cols">
      <section class="w big"><div class="w-head"><h2>Still looking for</h2></div>
      <div class="toolbar"><div class="segmented" role="group" aria-label="Show">
      ${[['', 'Everything'], ['missing', 'Missing'], ['downloading', 'Downloading']].map(([k, l]) => `<button data-f="${k}" aria-pressed="${filter === k}">${l}</button>`).join('')}</div></div>
      ${data.items.length ? `<ul class="want-list">${data.items.map(row).join('')}</ul>`
        : `<div class="empty"><div class="bars" aria-hidden="true"></div><h1>${filter ? 'Nothing here' : 'Nothing wanted yet'}</h1><p>${filter ? 'Try “Everything”.' : 'Find a film or show and Gawp will fetch it when it’s available.'}</p>${!filter && data.canAdd ? '<a class="btn primary" href="#/discover">Find something</a>' : ''}</div>`}</section>
      ${data.upcoming.length ? `<aside class="upcoming"><h2>Coming up</h2><ul>${data.upcoming.map((u) => `<li><a href="#/wanted/${u.wantedId}">
        <span class="up-date">${esc(day(u.date))}</span><b>${esc(u.title)}</b><span class="muted small">${esc(u.detail)}</span></a></li>`).join('')}</ul></aside>` : ''}
    </div></div>`;
  app.querySelectorAll('[data-f]').forEach((b) => b.addEventListener('click', () => { const p = new URLSearchParams(params); if (b.dataset.f) p.set('filter', b.dataset.f); else p.delete('filter'); location.hash = `#/wanted${p.toString() ? `?${p}` : ''}`; }));
  app.querySelector('#rss')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try { const r = await api('/wanted/rss', { method: 'POST' }); h.toast(r.grabbed ? `Grabbed ${r.grabbed} new release${r.grabbed === 1 ? '' : 's'}` : 'Nothing new that you want'); wantedPage(params); }
    catch (err) { h.toast(err.message, true); e.target.disabled = false; }
  });
}

// ---------- one wanted title ----------

export async function wantedItemPage(id, params) {
  const { app, api, esc, icon } = h;
  const w = await api(`/wanted/${id}`);
  const admin = isAdmin();
  const [profiles, libs] = admin ? await Promise.all([api('/profiles').then((x) => x.profiles), api('/libraries')]) : [[], []];
  const seasons = w.kind === 'series' ? [...new Set(w.episodes.map((e) => e.season))].sort((a, b) => (a === 0) - (b === 0) || a - b) : [];
  const current = Number(params.get('season') ?? seasons.find((s) => s > 0 && w.episodes.some((e) => e.season === s && e.monitored)) ?? seasons[0]);

  const episodeRows = () => w.episodes.filter((e) => e.season === current).map((e) => `<li class="ep-row ${e.monitored ? '' : 'off'}">
    ${admin ? `<input type="checkbox" class="ep-mon" data-ep="${e.id}" ${e.monitored ? 'checked' : ''} aria-label="Get episode ${e.episode}">` : ''}
    <span class="num">${e.episode}</span>
    <div class="ep-text"><b>${esc(e.title || `Episode ${e.episode}`)}</b><span class="muted small">${e.airDate ? (e.airDate > new Date().toISOString().slice(0, 10) ? `Airs ${day(e.airDate)}` : longDay(e.airDate)) : 'No air date yet'}</span></div>
    <span class="ep-have muted small">${e.have || ''}</span>${pill(e.status)}
    ${admin ? `<button class="btn ghost small" data-find-ep="${e.episode}" aria-label="Find releases for episode ${e.episode}">${icon('search')}</button>` : ''}
  </li>`).join('');

  app.innerHTML = `<div class="page"><a class="crumbs" href="#/wanted">‹ Wanted</a><div class="widgets">
    <section class="w big dark span-12">
      <div class="detail-head">
        <div class="poster-art" style="flex-basis:160px">${w.poster ? `<img src="${esc(w.poster)}" alt="">` : `<div class="placeholder">${esc(w.title)}</div>`}</div>
        <div class="detail-info">
          <h1>${esc(w.title)}</h1>
          <div class="facts">${w.year ? `<span>${w.year}</span>` : ''}${pill(w.status)}${w.have ? `<span>Have ${esc(w.have)}</span>` : ''}
            ${w.kind === 'movie' && w.releaseDate ? `<span>${w.status === 'unreleased' ? 'Out at home' : 'Released'} ${longDay(w.releaseDate)}</span>` : ''}
            ${w.summary ? `<span>${w.summary.downloaded > (w.summary.aired || w.summary.monitored) ? `${w.summary.downloaded} episodes` : `${w.summary.downloaded} of ${w.summary.aired || w.summary.monitored} episodes`}</span>` : ''}${w.seriesStatus ? `<span>${esc(w.seriesStatus)}</span>` : ''}</div>
      ${w.overview ? `<p class="overview">${esc(w.overview)}</p>` : ''}
      <div class="actions">
        ${admin ? `<button class="btn primary" id="auto">${icon('search')}Search now</button>${w.kind === 'movie' ? `<button class="btn" id="find">Pick a release</button>` : ''}` : ''}
        ${w.itemId ? `<a class="btn" href="#/item/${w.itemId}">${icon('play')}Open in library</a>` : ''}
        ${admin ? `<button class="btn ghost" id="refresh">${icon('refresh')}Refresh</button><button class="btn ghost danger" id="remove">Stop wanting</button>` : ''}
      </div>
      ${w.addedBy ? `<p class="resume-line" style="margin:0">Added by ${esc(w.addedBy)}${w.searchedAt ? `. Last searched ${esc(new Date(`${w.searchedAt.replace(' ', 'T')}Z`).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}` : ''}.</p>` : ''}
        </div>
      </div>
    </section>
    ${admin ? `<section class="w span-12"><div class="form-row three">
      <div class="field"><label for="w-prof">Quality</label><select class="input" id="w-prof">${profiles.map((p) => `<option value="${p.id}" ${p.id === w.profileId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
      <div class="field"><label for="w-mon">${w.kind === 'movie' ? 'Watching for it' : 'Get'}</label><select class="input" id="w-mon">${(w.kind === 'movie' ? [['all', 'Yes'], ['none', 'No, just keep it listed']] : Object.entries(MONITOR)).map(([k, v]) => `<option value="${k}" ${k === w.monitor ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      <div class="field"><label for="w-lib">Library</label><select class="input" id="w-lib">${libs.filter((l) => l.type === (w.kind === 'movie' ? 'movies' : 'tv')).map((l) => `<option value="${l.id}" ${l.id === w.libraryId ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select></div>
    </div>
    ${w.kind === 'series' ? `<div class="form-row three" style="margin-top:14px">
      <div class="field"><label for="w-type">Episodes are named</label><select class="input" id="w-type">${[['standard', 'By season and episode (S01E02)'], ['daily', 'By date (daily shows)'], ['anime', 'Counting from 1 (anime)']].map(([k, l]) => `<option value="${k}" ${k === w.seriesType ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>` : ''}
    ${w.pending?.length ? `<div class="banner" style="margin-top:14px">${w.pending.map((p) => `Waiting until ${new Date(p.until).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} in case something better than <b>${esc(p.title)}</b> turns up.`).join('<br>')}</div>` : ''}
    </section>` : ''}
    ${w.kind === 'series' ? `<section class="w big span-12"><h2 style="margin-bottom:12px">Episodes</h2>
      ${seasons.length > 1 ? `<nav class="season-tabs">${seasons.map((s) => `<a href="#/wanted/${w.id}?season=${s}" ${s === current ? 'aria-current="page"' : ''}>${s === 0 ? 'Specials' : `Season ${s}`}</a>`).join('')}</nav>` : ''}
      ${admin ? `<div class="season-actions"><button class="btn small" id="find-season">${icon('search')}Find a season pack</button>
        <button class="btn ghost small" id="mon-all">Get all of season ${current}</button><button class="btn ghost small" id="mon-none">Skip season ${current}</button></div>` : ''}
      <ul class="ep-list">${episodeRows()}</ul></section>` : ''}
    ${w.grabs.length || w.blocklist.length ? `<section class="w span-12"><h2 style="margin-bottom:8px">History</h2><ul class="log">
      ${w.grabs.map((g) => `<li><span class="dl-status ${g.status === 'imported' ? 's-imported' : g.status === 'failed' ? 's-failed' : 's-downloading'}">${g.status === 'imported' ? 'Imported' : g.status === 'failed' ? 'Failed' : 'Grabbed'}</span>
        <div><b>${esc(g.title)}</b><span class="muted small">${[g.quality, gb(g.size), g.indexer, g.message].filter(Boolean).map(esc).join(', ')}</span></div>
        <span class="muted small">${esc(ageOf(`${g.at.replace(' ', 'T')}Z`))}</span></li>`).join('')}
      ${w.blocklist.map((b) => `<li><span class="dl-status s-failed">Blocked</span><div><b>${esc(b.title)}</b><span class="muted small">${esc(b.reason || '')}</span></div>
        ${admin ? `<button class="btn ghost small" data-unblock="${b.id}">Unblock</button>` : ''}</li>`).join('')}
    </ul></section>` : ''}
    </div></div>`;

  if (!admin) return;
  const reload = () => wantedItemPage(id, params);
  const put = async (body) => { try { await api(`/wanted/${w.id}`, { method: 'PUT', body }); h.toast('Saved'); reload(); } catch (err) { h.toast(err.message, true); } };
  app.querySelector('#w-prof').addEventListener('change', (e) => put({ profileId: Number(e.target.value) }));
  app.querySelector('#w-lib').addEventListener('change', (e) => put({ libraryId: Number(e.target.value) }));
  app.querySelector('#w-mon').addEventListener('change', (e) => put({ monitor: e.target.value, applyToEpisodes: true }));
  app.querySelector('#w-type')?.addEventListener('change', (e) => put({ seriesType: e.target.value }));
  app.querySelector('#auto').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.lastChild.textContent = 'Searching…';
    try {
      const r = await api(`/wanted/${w.id}/search`, { method: 'POST', body: {} });
      h.toast(r.grabbed ? `Grabbed ${r.grabbed} release${r.grabbed === 1 ? '' : 's'}` : r.note === 'unreleased' ? 'It’s not out yet. Gawp will look when it is.' : r.note === 'downloaded' ? 'You already have it at the quality you want.' : 'Nothing good enough yet. Gawp will keep looking.');
      reload();
    } catch (err) { h.toast(err.message, true); reload(); }
  });
  app.querySelector('#find')?.addEventListener('click', () => releasesDialog(w, {}, reload));
  app.querySelector('#find-season')?.addEventListener('click', () => releasesDialog(w, { season: current }, reload));
  app.querySelectorAll('[data-find-ep]').forEach((b) => b.addEventListener('click', () => releasesDialog(w, { season: current, episode: Number(b.dataset.findEp) }, reload)));
  app.querySelector('#refresh').addEventListener('click', async () => { await api(`/wanted/${w.id}/refresh`, { method: 'POST' }).catch((e) => h.toast(e.message, true)); reload(); });
  app.querySelector('#remove').addEventListener('click', async (e) => {
    if (e.currentTarget.dataset.confirm !== '1') { e.currentTarget.dataset.confirm = '1'; e.currentTarget.textContent = 'Click again. Files stay put'; return; }
    await api(`/wanted/${w.id}`, { method: 'DELETE' });
    location.hash = '#/wanted';
  });
  const setEps = async (ids, monitored) => { await api(`/wanted/${w.id}/episodes`, { method: 'PUT', body: { ids, monitored } }); reload(); };
  app.querySelectorAll('.ep-mon').forEach((c) => c.addEventListener('change', () => setEps([Number(c.dataset.ep)], c.checked)));
  app.querySelector('#mon-all')?.addEventListener('click', () => setEps(w.episodes.filter((e) => e.season === current).map((e) => e.id), true));
  app.querySelector('#mon-none')?.addEventListener('click', () => setEps(w.episodes.filter((e) => e.season === current).map((e) => e.id), false));
  app.querySelectorAll('[data-unblock]').forEach((b) => b.addEventListener('click', async () => { await api(`/blocklist/${b.dataset.unblock}`, { method: 'DELETE' }); reload(); }));
}

async function releasesDialog(w, { season = null, episode = null }, done) {
  const { dialog, esc, api } = h;
  const what = w.kind === 'movie' ? w.title : episode != null ? `${w.title} S${season} E${episode}` : `${w.title} season ${season} packs`;
  dialog.innerHTML = `<div class="dlg releases-dlg"><div class="dlg-head"><h2>Releases for ${esc(what)}</h2>
    <p class="muted small" style="margin:6px 0 0">Asking your indexers…</p></div><div class="dlg-body"><div class="loading"><span></span></div></div>
    <div class="dlg-foot"><button class="btn" id="rel-close">Close</button></div></div>`;
  dialog.showModal();
  dialog.querySelector('#rel-close').onclick = () => dialog.close();
  const qs = new URLSearchParams();
  if (season != null) qs.set('season', season);
  if (episode != null) qs.set('episode', episode);
  let r;
  try { r = await api(`/wanted/${w.id}/releases?${qs}`); } catch (err) {
    dialog.querySelector('.dlg-body').innerHTML = `<p class="errors">${esc(err.message)}</p>`;
    return;
  }
  const ok = r.releases.filter((x) => x.accepted).length;
  dialog.querySelector('.dlg-head p').textContent = `${r.releases.length} found, ${ok} would do. Best first.`;
  dialog.querySelector('.dlg-body').innerHTML = `${r.errors.map((e) => `<p class="warn small">${esc(e)}</p>`).join('')}
    ${r.releases.length ? `<ul class="releases">${r.releases.map((x) => `<li class="${x.accepted ? '' : 'rejected'}">
      <div class="rel-main"><b class="rel-title">${esc(x.title)}</b>
        <div class="dl-meta">${x.quality ? `<span class="chip">${esc(x.quality)}</span>` : ''}<span>${gb(x.size)}</span>
          ${x.protocol === 'torrent' ? `<span>${x.seeders ?? '?'} seeders</span>` : '<span>Usenet</span>'}<span>${ageOf(x.age)}</span><span>${esc(x.indexer || '')}</span>
          ${(x.formats || []).map((f) => `<span class="chip">${esc(f)}</span>`).join('')}${x.group ? `<span>${esc(x.group)}</span>` : ''}
          ${x.preferred ? `<span>Score ${x.preferred > 0 ? '+' : ''}${x.preferred}</span>` : ''}${x.covers?.length > 1 ? `<span>${x.covers.length} episodes</span>` : ''}</div>
        ${x.reasons.length ? `<p class="rel-why">${x.reasons.map(esc).join('. ')}.</p>` : ''}</div>
      <button class="btn ${x.accepted ? 'primary' : 'ghost'} small" data-grab="${x.id}">${x.accepted ? 'Grab' : 'Grab anyway'}</button></li>`).join('')}</ul>`
      : '<p class="muted">No releases found. Indexers can be slow to list new things, so try again later.</p>'}`;
  dialog.querySelectorAll('[data-grab]').forEach((b) => b.addEventListener('click', async () => {
    const x = r.releases[Number(b.dataset.grab)];
    if (!x.accepted && b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Sure? Click again'; return; }
    b.disabled = true;
    b.textContent = 'Sending…';
    try {
      const g = await api(`/wanted/${w.id}/grab`, { method: 'POST', body: { token: r.token, releaseId: x.id } });
      dialog.close();
      h.toast(`Sent to ${g.client}`);
      done();
    } catch (err) { h.toast(err.message, true); b.disabled = false; b.textContent = 'Grab'; }
  }));
}

// ---------- settings: indexers ----------

export async function indexersPanel(el) {
  const { esc, api } = h;
  const list = await api('/indexers');
  el.innerHTML = `<h2>Indexers</h2>
    <p>Where Gawp looks for releases. The easiest way is <a class="link" href="https://prowlarr.com" target="_blank" rel="noopener">Prowlarr</a>: add your sites there, then paste each one’s Torznab or Newznab feed address here. Jackett works too.</p>
    <div class="lib-list">${list.map((x) => `<div class="lib">
      <div><b>${esc(x.name)}</b> <span class="muted small">${x.type === 'torznab' ? 'Torrents' : 'Usenet'}${x.enabled ? '' : ', turned off'}</span>
        <div class="paths">${esc(x.url)}</div>
        ${x.caps ? `<div class="small muted">Searches by ${esc([...new Set(Object.values(x.caps.modes || {}).filter((m) => m.available).flatMap((m) => m.params))].join(', ') || 'name')}</div>` : '<div class="small bad">Couldn’t read what it supports. Try editing and testing it.</div>'}</div>
      <div class="btns"><button class="btn" data-edit="${x.id}">Edit</button><button class="btn danger ghost" data-del="${x.id}">Remove</button></div></div>`).join('') || '<p class="muted" style="margin:0">None yet.</p>'}</div>
    <div class="form-actions"><button class="btn" data-new="torznab">Add a torrent indexer</button><button class="btn" data-new="newznab">Add a Usenet indexer</button></div>`;
  el.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => indexerDialog({ type: b.dataset.new }, () => indexersPanel(el))));
  el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => indexerDialog(list.find((x) => x.id === Number(b.dataset.edit)), () => indexersPanel(el))));
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Click again to remove'; return; }
    await api(`/indexers/${b.dataset.del}`, { method: 'DELETE' });
    indexersPanel(el);
  }));
}

function indexerDialog(x, done) {
  const { dialog, esc, api } = h;
  const torrent = x.type === 'torznab';
  dialog.innerHTML = `<form class="dlg wide-dlg" method="dialog">
    <div class="dlg-head"><h2>${x.id ? `Edit ${esc(x.name)}` : `Add a ${torrent ? 'torrent' : 'Usenet'} indexer`}</h2></div>
    <div class="dlg-body">
      <div class="form-row">
        <div class="field"><label for="i-name">Name</label><input class="input" id="i-name" value="${esc(x.name || '')}" placeholder="${torrent ? 'Prowlarr: 1337x' : 'NZBgeek'}"></div>
        <div class="field"><label for="i-key">API key</label><input class="input" id="i-key" autocomplete="off" placeholder="${x.apiKeyHint ? `Saved (ends ${esc(x.apiKeyHint)}). Leave blank to keep it` : 'From Prowlarr, Jackett or the site'}"></div>
      </div>
      <div class="field" style="margin-top:14px"><label for="i-url">${torrent ? 'Torznab' : 'Newznab'} address</label><input class="input mono" id="i-url" value="${esc(x.url || '')}" placeholder="${torrent ? 'http://192.168.1.10:9696/1/api' : 'https://api.nzbgeek.info'}" spellcheck="false">
        <span class="muted small">In Prowlarr, open the indexer and copy its ${torrent ? 'Torznab' : 'Newznab'} feed.</span></div>
      <div class="form-row three" style="margin-top:14px">
        <div class="field"><label for="i-mc">Film categories</label><input class="input" id="i-mc" value="${esc(x.movieCats || '2000')}"></div>
        <div class="field"><label for="i-tc">TV categories</label><input class="input" id="i-tc" value="${esc(x.tvCats || '5000')}"></div>
        <div class="field"><label for="i-pri">Priority (1 is first)</label><input class="input" id="i-pri" type="number" min="1" max="50" value="${x.priority || 25}"></div>
      </div>
      ${x.id ? `<label class="check" style="margin-top:14px"><input type="checkbox" id="i-on" ${x.enabled ? 'checked' : ''}> Use this indexer</label>` : ''}
      <div class="test-result" id="i-test"></div>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn" type="button" id="i-try">Test</button><button class="btn primary" type="button" id="i-save">Save</button></div>
  </form>`;
  dialog.showModal();
  const v = (id) => dialog.querySelector(id)?.value ?? '';
  const values = () => ({ id: x.id, type: x.type, name: v('#i-name'), url: v('#i-url'), apiKey: v('#i-key'), movieCats: v('#i-mc'), tvCats: v('#i-tc'), priority: Number(v('#i-pri')), enabled: dialog.querySelector('#i-on')?.checked ?? true });
  const out = dialog.querySelector('#i-test');
  dialog.querySelector('#i-try').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    out.innerHTML = '<span class="muted">Asking it what it can do…</span>';
    try {
      const r = await api('/indexers/test', { method: 'POST', body: values() });
      out.innerHTML = r.ok
        ? `<p class="ok">Connected${r.title ? ` to ${esc(r.title)}` : ''}. Searches by: ${esc(r.modes.join('; ') || 'name only')}.</p>${r.categories.length ? `<p class="muted small">Categories: ${r.categories.slice(0, 12).map((c) => `${c.id} ${esc(c.name)}`).join(', ')}</p>` : ''}`
        : `<p class="bad">${esc(r.error)}</p>`;
    } catch (err) { out.innerHTML = `<p class="bad">${esc(err.message)}</p>`; }
    e.target.disabled = false;
  });
  dialog.querySelector('#i-save').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      await api(x.id ? `/indexers/${x.id}` : '/indexers', { method: x.id ? 'PUT' : 'POST', body: values() });
      dialog.close();
      h.toast('Saved');
      done();
    } catch (err) { out.innerHTML = `<p class="bad">${esc(err.message)}</p>`; e.target.disabled = false; }
  });
}

// ---------- settings: quality profiles ----------

export async function profilesPanel(el) {
  const { esc, api } = h;
  const { profiles, qualities } = await api('/profiles');
  el.innerHTML = `<h2>Quality</h2>
    <p>Each wanted title uses one of these. Gawp only grabs the qualities ticked, and keeps upgrading until it reaches the “good enough” quality.</p>
    <div class="lib-list">${profiles.map((p) => `<div class="lib">
      <div><b>${esc(p.name)}</b> <span class="muted small">${p.inUse ? `used by ${p.inUse}` : 'not used yet'}</span>
        <div class="paths">${esc(p.qualities.join(', '))}</div>
        <div class="small muted">Good enough at ${esc(p.cutoff)}${p.upgrades ? '' : ', no upgrades'}${p.mustNotContain ? `. Never: ${esc(p.mustNotContain)}` : ''}</div></div>
      <div class="btns"><button class="btn" data-edit="${p.id}">Edit</button>${p.inUse ? '' : `<button class="btn danger ghost" data-del="${p.id}">Remove</button>`}</div></div>`).join('')}</div>
    <div class="form-actions"><button class="btn" id="p-new">Add a profile</button></div>`;
  const reload = () => profilesPanel(el);
  el.querySelector('#p-new').addEventListener('click', () => profileDialog({ name: '', qualities: ['WEBDL-1080p', 'Bluray-1080p'], cutoff: 'WEBDL-1080p', upgrades: true, minSeeders: 1 }, qualities, reload));
  el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => profileDialog(profiles.find((p) => p.id === Number(b.dataset.edit)), qualities, reload)));
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Click again to remove'; return; }
    try { await api(`/profiles/${b.dataset.del}`, { method: 'DELETE' }); reload(); } catch (err) { h.toast(err.message, true); }
  }));
}

function profileDialog(p, qualities, done) {
  const { dialog, esc, api } = h;
  const groups = [['2160p (4K)', (q) => q.includes('2160p')], ['1080p', (q) => q.includes('1080p')], ['720p', (q) => q.includes('720p')], ['Standard definition', (q) => /^(DVD|SDTV)$/.test(q)]];
  dialog.innerHTML = `<form class="dlg wide-dlg" method="dialog">
    <div class="dlg-head"><h2>${p.id ? `Edit ${esc(p.name)}` : 'New quality profile'}</h2></div>
    <div class="dlg-body">
      <div class="field"><label for="q-name">Name</label><input class="input" id="q-name" value="${esc(p.name)}" placeholder="Like “HD, no x265”"></div>
      <h3 class="dlg-sub">Qualities to grab</h3>
      <div class="q-grid">${groups.map(([label, test]) => `<fieldset><legend>${label}</legend>${qualities.filter(test).map((q) => `<label class="check"><input type="checkbox" data-q="${q}" ${p.qualities.includes(q) ? 'checked' : ''}> ${q.replace('-', ' ').replace('WEBDL', 'WEB-DL')}</label>`).join('')}</fieldset>`).join('')}</div>
      <div class="form-row" style="margin-top:14px">
        <div class="field"><label for="q-cut">Good enough at</label><select class="input" id="q-cut"></select></div>
        <div class="field"><label>&nbsp;</label><label class="check"><input type="checkbox" id="q-up" ${p.upgrades ? 'checked' : ''}> Upgrade until it’s good enough</label></div>
      </div>
      <h3 class="dlg-sub">Release rules</h3>
      <p class="small muted">Use plain words, formats (<code>HDR</code>, <code>Dolby Vision</code>, <code>HDR10+</code>, <code>x265</code>, <code>AV1</code>, <code>Atmos</code>, <code>TrueHD</code>, <code>DTS-HD</code>, <code>10bit</code>, <code>IMAX</code>), release groups (<code>group: FLUX</code>) or <code>/regular expressions/</code>.</p>
      <div class="form-row">
        <div class="field"><label for="q-not">Never grab if the name has</label><input class="input" id="q-not" value="${esc(p.mustNotContain || '')}" placeholder="x265, HDR10, Hindi"></div>
        <div class="field"><label for="q-must">Only grab if the name has one of</label><input class="input" id="q-must" value="${esc(p.mustContain || '')}" placeholder="Leave empty for anything"></div>
      </div>
      <div class="form-row" style="margin-top:12px">
        <div class="field"><label for="q-pref">Scores (one per line). Higher wins within the same quality.</label><textarea class="input" id="q-pref" rows="5" placeholder="Dolby Vision = 30&#10;HDR = 20&#10;group: FLUX = 15&#10;AMZN = 10&#10;YIFY = -100">${esc(p.preferred || '')}</textarea></div>
        <div class="field"><label for="q-minscore">Lowest score to grab</label><input class="input" id="q-minscore" type="number" value="${p.minScore ?? ''}" placeholder="Anything">
          <span class="small muted">Releases that score lower are skipped, so a -100 rule works like “never”.</span></div>
      </div>
      <h3 class="dlg-sub">Limits</h3>
      <div class="form-row three">
        <div class="field"><label for="q-seed">Minimum seeders</label><input class="input" id="q-seed" type="number" min="0" value="${p.minSeeders ?? 1}"></div>
        <div class="field"><label for="q-mingb">Smallest film (GB)</label><input class="input" id="q-mingb" type="number" min="0" step="0.5" value="${p.minMovieGb ?? ''}" placeholder="No limit"></div>
        <div class="field"><label for="q-mgb">Biggest film (GB)</label><input class="input" id="q-mgb" type="number" min="0" step="0.5" value="${p.maxMovieGb ?? ''}" placeholder="No limit"></div>
      </div>
      <div class="form-row three" style="margin-top:12px">
        <div></div>
        <div class="field"><label for="q-minegb">Smallest episode (GB)</label><input class="input" id="q-minegb" type="number" min="0" step="0.1" value="${p.minEpisodeGb ?? ''}" placeholder="No limit"></div>
        <div class="field"><label for="q-egb">Biggest episode (GB)</label><input class="input" id="q-egb" type="number" min="0" step="0.5" value="${p.maxEpisodeGb ?? ''}" placeholder="No limit"></div>
      </div>
      <p class="errors" id="q-err"></p>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" type="button" id="q-save">Save</button></div>
  </form>`;
  dialog.showModal();
  const ticked = () => [...dialog.querySelectorAll('[data-q]')].filter((c) => c.checked).map((c) => c.dataset.q);
  const cut = dialog.querySelector('#q-cut');
  const fillCut = () => {
    const t = ticked();
    const keep = t.includes(cut.value) ? cut.value : t.includes(p.cutoff) ? p.cutoff : t[t.length - 1];
    cut.innerHTML = qualities.filter((q) => t.includes(q)).map((q) => `<option ${q === keep ? 'selected' : ''}>${q}</option>`).join('');
  };
  fillCut();
  dialog.querySelectorAll('[data-q]').forEach((c) => c.addEventListener('change', fillCut));
  dialog.querySelector('#q-save').addEventListener('click', async () => {
    const v = (id) => dialog.querySelector(id).value;
    try {
      await api(p.id ? `/profiles/${p.id}` : '/profiles', {
        method: p.id ? 'PUT' : 'POST',
        body: { name: v('#q-name'), qualities: ticked(), cutoff: v('#q-cut'), upgrades: dialog.querySelector('#q-up').checked, mustNotContain: v('#q-not'), mustContain: v('#q-must'), preferred: v('#q-pref'), minSeeders: Number(v('#q-seed')), maxMovieGb: v('#q-mgb'), maxEpisodeGb: v('#q-egb'), minMovieGb: v('#q-mingb'), minEpisodeGb: v('#q-minegb'), minScore: v('#q-minscore') },
      });
      dialog.close();
      h.toast('Saved');
      done();
    } catch (err) { dialog.querySelector('#q-err').textContent = err.message; }
  });
}

// ---------- settings: requests ----------

const delaySel = (id, val) => {
  const opts = [[0, 'Don’t wait'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours'], [480, '8 hours'], [720, '12 hours'], [1440, '1 day']];
  if (!opts.some(([m]) => m === val)) opts.push([val, `${val} minutes`]);
  return `<select class="input" id="${id}">${opts.map(([m, l]) => `<option value="${m}" ${m === val ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
};

export async function requestsPanel(el) {
  const { esc, api } = h;
  const [s, { profiles }, libs] = await Promise.all([api('/wanted-settings'), api('/profiles'), api('/libraries')]);
  const libSel = (id, type, val) => `<select class="input" id="${id}"><option value="">The first one</option>${libs.filter((l) => l.type === type).map((l) => `<option value="${l.id}" ${l.id === val ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>`;
  el.innerHTML = `<h2>Requests and searching</h2>
    <p>What happens when someone adds or requests a title, and how often Gawp checks your indexers for new releases.</p>
    <label class="check"><input type="checkbox" id="r-members" ${s.membersCanRequest ? 'checked' : ''}> Members can request films and shows (they’re fetched straight away)</label>
    <div class="form-row three" style="margin-top:14px">
      <div class="field"><label for="r-prof">Default quality</label><select class="input" id="r-prof"><option value="">The first one</option>${profiles.map((p) => `<option value="${p.id}" ${p.id === s.defaultProfile ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
      <div class="field"><label for="r-ml">Films go into</label>${libSel('r-ml', 'movies', s.defaultMoviesLibrary)}</div>
      <div class="field"><label for="r-tl">Shows go into</label>${libSel('r-tl', 'tv', s.defaultTvLibrary)}</div>
    </div>
    <div class="form-row" style="margin-top:14px"><div class="field"><label for="r-rss">Check indexers for new releases every</label><select class="input" id="r-rss">${[[15, '15 minutes'], [30, '30 minutes'], [60, 'Hour'], [120, '2 hours']].map(([m, l]) => `<option value="${m}" ${m === s.rssMinutes ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
    <h3>Waiting for a better release</h3>
    <p class="small muted" style="margin:0 0 12px">New releases often get replaced by better ones within hours. Gawp can hold on to what it finds for a while before grabbing it. Searching by hand never waits.</p>
    <div class="form-row three">
      <div class="field"><label for="r-du">Wait for Usenet releases</label>${delaySel('r-du', s.delay.usenet)}</div>
      <div class="field"><label for="r-dt">Wait for torrents</label>${delaySel('r-dt', s.delay.torrent)}</div>
      <div class="field"><label for="r-pp">When both have the same quality, prefer</label><select class="input" id="r-pp">${[['either', 'Either'], ['usenet', 'Usenet'], ['torrent', 'Torrents']].map(([k, l]) => `<option value="${k}" ${k === s.delay.prefer ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>
    <label class="check" style="margin-top:12px"><input type="checkbox" id="r-bypass" ${s.delay.bypass ? 'checked' : ''}> Don’t wait if it’s already “good enough” quality</label>
    <div class="form-actions"><button class="btn primary" id="r-save">Save</button></div>`;
  el.querySelector('#r-save').addEventListener('click', async () => {
    const v = (id) => el.querySelector(id).value;
    try {
      await api('/wanted-settings', { method: 'PUT', body: { membersCanRequest: el.querySelector('#r-members').checked, defaultProfile: v('#r-prof'), defaultMoviesLibrary: v('#r-ml'), defaultTvLibrary: v('#r-tl'), rssMinutes: Number(v('#r-rss')),
        delay: { usenet: Number(v('#r-du')), torrent: Number(v('#r-dt')), prefer: v('#r-pp'), bypass: el.querySelector('#r-bypass').checked } } });
      h.toast('Saved');
    } catch (err) { h.toast(err.message, true); }
  });
}
