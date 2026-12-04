// Downloads page, manual import review, and the download-client / naming settings panels.
let h; // helpers from app.js: { app, api, esc, toast, icon, folderPicker, dialog, getLibraries, go }
export function setup(helpers) { h = helpers; }

const bytes = (b) => {
  if (!b) return '';
  if (b >= 1e9) return `${(b / 1e9).toFixed(b >= 1e10 ? 0 : 1)} GB`;
  if (b >= 1e6) return `${Math.round(b / 1e6)} MB`;
  return `${Math.max(1, Math.round(b / 1e3))} KB`;
};
const speed = (b) => (b ? `${b >= 1e6 ? (b / 1e6).toFixed(1) : Math.round(b / 1e3)} ${b >= 1e6 ? 'MB' : 'KB'}/s` : '');
const eta = (s) => {
  if (!s) return '';
  if (s < 60) return 'under a minute';
  if (s < 3600) return `${Math.round(s / 60)} min left`;
  const hrs = Math.floor(s / 3600);
  return `${hrs}h ${Math.round((s % 3600) / 60)}m left`;
};
const ago = (iso) => {
  if (!iso) return '';
  const t = Date.parse(iso.endsWith('Z') || iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 1440) return `${Math.round(m / 60)} h ago`;
  return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
};

const STATUS = {
  queued: 'Queued', downloading: 'Downloading', paused: 'Paused', stalled: 'Stalled', checking: 'Checking',
  completed: 'Finished', seeding: 'Seeding', failed: 'Failed', removed: 'Removed from client',
};
const IMPORT = {
  waiting: null, pending: 'Waiting to import', importing: 'Importing', imported: 'Imported', partial: 'Partly imported',
  skipped: 'Skipped', review: 'Needs checking', failed: 'Import failed', ignored: 'Ignored',
};

// ---------- downloads page ----------

let refreshTimer = null;
export function stopDownloads() { clearTimeout(refreshTimer); }

export async function downloadsPage() {
  const { app, api, esc, icon } = h;
  const data = await api('/downloads');
  const sick = data.clients.filter((c) => c.health && !c.health.ok);
  const row = (d, kind) => {
    const pct = Math.round((d.progress || 0) * 100);
    const label = d.status === 'failed' ? 'Download failed' : d.importStatus === 'waiting' ? STATUS[d.status] || d.status : IMPORT[d.importStatus];
    const meta = kind === 'active'
      ? [d.status === 'downloading' ? `${pct}%` : null, d.size ? bytes(d.size) : null, speed(d.speed), eta(d.eta)].filter(Boolean)
      : [ago(d.finishedAt || d.updatedAt), d.size ? bytes(d.size) : null].filter(Boolean);
    return `<li class="dl dl-${kind}" data-id="${d.id}">
      <div class="dl-main">
        <div class="dl-title">${esc(d.title)}</div>
        <div class="dl-meta"><span class="dl-status s-${esc(d.importStatus === 'waiting' ? d.status : d.importStatus)}">${esc(label || '')}</span>
          ${meta.map((m) => `<span>${esc(m)}</span>`).join('')}<span class="muted">${esc(d.clientName)}</span></div>
        ${kind === 'active' ? `<div class="dl-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${d.status === 'downloading' || d.status === 'paused' || d.status === 'stalled' ? pct : 100}%"></span></div>` : ''}
        ${d.importMessage && kind !== 'active' ? `<p class="dl-msg">${esc(d.importMessage)}</p>` : ''}
      </div>
      ${kind === 'attention' ? `<div class="dl-actions">
        ${d.status !== 'failed' ? `<a class="btn primary" href="#/import?download=${d.id}">Check and import</a><button class="btn" data-retry="${d.id}">Try again</button>` : ''}
        <button class="btn ghost" data-ignore="${d.id}">Ignore</button>
        <button class="btn ghost danger" data-remove="${d.id}">Remove</button></div>` : ''}
    </li>`;
  };

  const empty = !data.clients.length;
  app.innerHTML = `<div class="page downloads">
    <div class="page-head">
      <h1 class="page-title">Downloads</h1>
      <div class="actions" style="margin:0">
        <button class="btn" id="import-folder">${icon('folder')}Import a folder</button>
        ${empty ? '' : `<button class="btn primary" id="add-dl">${icon('plus')}Add download</button>`}
      </div>
    </div>
    ${empty ? `<div class="panel"><h2>Connect a download client</h2>
      <p>Link qBittorrent or SABnzbd and Gawp will pick up finished downloads, rename them and file them in your libraries. You can still import folders by hand without one.</p>
      <a class="btn primary" href="#/settings/clients">Connect a client</a></div>` : ''}
    ${sick.map((c) => `<div class="banner">${esc(c.name)} isn’t answering: ${esc(c.health.error)} <a href="#/settings/clients">Check settings</a></div>`).join('')}
    ${data.attention.length ? `<section class="dl-section"><h2>Needs you</h2><ul class="dl-list">${data.attention.map((d) => row(d, 'attention')).join('')}</ul></section>` : ''}
    <section class="dl-section"><h2>In progress</h2>
      ${data.active.length ? `<ul class="dl-list">${data.active.map((d) => row(d, 'active')).join('')}</ul>` : `<p class="muted">Nothing downloading${empty ? '' : '. Downloads in Gawp’s categories show up here'}.</p>`}
    </section>
    ${data.done.length ? `<section class="dl-section"><h2>Recently finished</h2><ul class="dl-list">${data.done.map((d) => row(d, 'done')).join('')}</ul></section>` : ''}
    <section class="dl-section" id="history"></section>
  </div>`;

  app.querySelector('#add-dl')?.addEventListener('click', () => addDialog(data.clients));
  app.querySelector('#import-folder').addEventListener('click', async () => {
    const p = await h.folderPicker();
    if (p) location.hash = `#/import?path=${encodeURIComponent(p)}`;
  });
  const act = (sel, fn) => app.querySelectorAll(sel).forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    try { await fn(b); downloadsPage(); } catch (err) { h.toast(err.message, true); b.disabled = false; }
  }));
  act('[data-retry]', async (b) => { await api(`/downloads/${b.dataset.retry}/retry`, { method: 'POST' }); h.toast('Trying again'); });
  act('[data-ignore]', async (b) => { await api(`/downloads/${b.dataset.ignore}/ignore`, { method: 'POST' }); });
  app.querySelectorAll('[data-remove]').forEach((b) => b.addEventListener('click', () => removeDialog(Number(b.dataset.remove), data)));

  // Import log
  api('/import/history?limit=25').then((hist) => {
    const el = app.querySelector('#history');
    if (!el || !hist.length) return;
    const label = { imported: 'Imported', upgraded: 'Upgraded', skipped: 'Skipped', failed: 'Failed' };
    el.innerHTML = `<h2>Import log</h2><ul class="log">${hist.map((x) => `<li>
      <span class="dl-status s-${esc(x.result)}">${label[x.result] || x.result}</span>
      <div><b>${esc(x.title || '')}</b><span class="muted small">${esc(x.message || '')}</span>
      ${x.dest ? `<code>${esc(x.dest)}</code>` : `<code>${esc(x.source)}</code>`}</div>
      <span class="muted small">${ago(x.at)}</span></li>`).join('')}</ul>`;
  }).catch(() => {});

  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { if (location.hash.startsWith('#/downloads')) downloadsPage().catch(() => {}); }, data.active.length ? 3000 : 10000);
}

function addDialog(clients) {
  const { dialog, esc, api } = h;
  dialog.innerHTML = `<form class="dlg" method="dialog">
    <div class="dlg-head"><h2>Add a download</h2><p class="muted small" style="margin:6px 0 0">Paste a magnet link, or a link to a .torrent or .nzb file. Gawp sends it to the right client and imports it when it’s done.</p></div>
    <div class="dlg-body">
      <div class="field"><label for="dl-url">Link</label><textarea class="input" id="dl-url" rows="3" placeholder="magnet:?xt=urn:btih:…" required></textarea></div>
      <div class="form-row" style="margin-top:14px">
        <div class="field"><label>It’s a</label><div class="segmented" role="group"><button type="button" data-k="movie" aria-pressed="true">Film</button><button type="button" data-k="episode" aria-pressed="false">TV show</button></div></div>
        ${clients.length > 1 ? `<div class="field"><label for="dl-client">Send to</label><select class="input" id="dl-client"><option value="">Pick automatically</option>${clients.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></div>` : ''}
      </div>
      <p class="errors" id="dl-err"></p>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" type="button" id="dl-go">Send to client</button></div>
  </form>`;
  dialog.showModal();
  let kind = 'movie';
  dialog.querySelectorAll('[data-k]').forEach((b) => b.addEventListener('click', () => {
    kind = b.dataset.k;
    dialog.querySelectorAll('[data-k]').forEach((x) => x.setAttribute('aria-pressed', x === b));
  }));
  dialog.querySelector('#dl-go').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      const r = await api('/downloads/add', { method: 'POST', body: { url: dialog.querySelector('#dl-url').value, kind, clientId: dialog.querySelector('#dl-client')?.value || null } });
      dialog.close();
      h.toast(`Sent to ${r.client}`);
      downloadsPage();
    } catch (err) { dialog.querySelector('#dl-err').textContent = err.message; e.currentTarget.disabled = false; }
  });
}

function removeDialog(id, data) {
  const { dialog, esc, api } = h;
  const d = [...data.attention, ...data.active, ...data.done].find((x) => x.id === id);
  dialog.innerHTML = `<form class="dlg" method="dialog">
    <div class="dlg-head"><h2>Remove “${esc(d.title)}”?</h2></div>
    <div class="dlg-body"><p class="muted" style="margin:0 0 12px">This removes it from ${esc(d.clientName)} and from this list. Anything already imported stays in your library.</p>
      <label class="check"><input type="checkbox" id="rm-files"> Also delete the downloaded files</label></div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" type="button" id="rm-go">Remove</button></div>
  </form>`;
  dialog.showModal();
  dialog.querySelector('#rm-go').addEventListener('click', async () => {
    try {
      await api(`/downloads/${id}/remove`, { method: 'POST', body: { deleteFiles: dialog.querySelector('#rm-files').checked } });
      dialog.close();
      downloadsPage();
    } catch (err) { h.toast(err.message, true); }
  });
}

// ---------- manual import ----------

export async function importPage(params) {
  const { app, api, esc, icon } = h;
  const body = params.get('download') ? { downloadId: Number(params.get('download')) } : { path: params.get('path') };
  if (params.get('kind')) body.kind = params.get('kind');
  app.innerHTML = `<div class="page"><h1 class="page-title">Import</h1><p class="muted">Looking through the files and matching them up…</p><div class="loading"><span></span></div></div>`;
  const plan = await api('/import/plan', { method: 'POST', body });
  const libraries = h.getLibraries();
  const state = { cands: plan.candidates, action: plan.suggestedAction || 'copy', kind: plan.kind };
  const picked = new Set(state.cands.filter((c) => c.decision !== 'skip').map((c) => c.id));

  const libsOf = (kind) => libraries.filter((l) => l.type === (kind === 'episode' ? 'tv' : 'movies'));
  const rel = (c) => {
    const lib = libraries.find((l) => l.id === c.libraryId);
    const root = lib?.paths.find((p) => c.dest?.startsWith(p));
    return root ? c.dest.slice(root.length).replace(/^\//, '') : c.dest;
  };
  const badge = (c) => {
    if (c.decision === 'upgrade') return '<span class="dl-status s-upgraded">Upgrade</span>';
    if (c.decision === 'skip') return '<span class="dl-status s-skipped">Skip</span>';
    return '<span class="dl-status s-imported">New</span>';
  };

  function render() {
    const count = state.cands.filter((c) => picked.has(c.id)).length;
    app.innerHTML = `<div class="page import">
      <div class="page-head"><div><h1 class="page-title">Import</h1><p class="muted small src-path">${esc(plan.source)}</p></div></div>
      ${plan.error ? `<div class="panel"><h2>Nothing to import</h2><p>${esc(plan.error)}</p><a class="btn" href="#/downloads">Back to downloads</a></div>` : `
      <div class="toolbar">
        <div class="segmented" role="group" aria-label="These files are">
          <button data-kind="movie" aria-pressed="${state.kind === 'movie'}">Films</button>
          <button data-kind="episode" aria-pressed="${state.kind === 'episode'}">TV episodes</button>
        </div>
        <label class="inline-field">How
          <select class="input" id="action">
            <option value="hardlink" ${state.action === 'hardlink' ? 'selected' : ''}>Hardlink (keeps seeding, no extra space)</option>
            <option value="copy" ${state.action === 'copy' ? 'selected' : ''}>Copy</option>
            <option value="move" ${state.action === 'move' ? 'selected' : ''}>Move</option>
          </select></label>
        <span class="spacer"></span>
        <span class="muted small">${state.cands.length} file${state.cands.length === 1 ? '' : 's'}</span>
      </div>
      ${plan.tmdbError ? `<div class="banner">TMDB lookups failed (${esc(plan.tmdbError)}), so names come from the file names.</div>` : ''}
      <ul class="cands">${state.cands.map((c) => `<li class="cand${picked.has(c.id) ? ' on' : ''}" data-id="${c.id}">
        <label class="cand-pick"><input type="checkbox" ${picked.has(c.id) ? 'checked' : ''} aria-label="Import ${esc(c.name)}"></label>
        <div class="cand-art">${c.poster ? `<img src="${esc(c.poster)}" alt="">` : ''}</div>
        <div class="cand-body">
          <div class="cand-match">${badge(c)}<b>${esc(c.title || 'Unknown')}</b>${c.year ? ` <span class="muted">${c.year}</span>` : ''}
            ${c.kind === 'episode' && c.episodes ? `<span class="chip">S${c.season} E${c.episodes.join('–')}</span>` : ''}
            ${c.quality && (c.quality.resolution || c.quality.source) ? `<span class="chip">${esc([c.quality.source, c.quality.resolution].filter(Boolean).join(' '))}</span>` : ''}</div>
          ${c.kind === 'episode' && c.episodeTitles?.some(Boolean) ? `<div class="small">${esc(c.episodeTitles.filter(Boolean).join(' + '))}</div>` : ''}
          <div class="cand-file small"><span class="muted">From</span> <code>${esc(c.name)}</code> <span class="muted">${bytes(c.size)}</span></div>
          ${c.dest ? `<div class="cand-file small"><span class="muted">To</span> <code>${esc(rel(c))}</code></div>` : ''}
          ${c.reason || c.warning ? `<p class="cand-note${c.decision === 'skip' ? ' warn' : ''}">${esc(c.reason || c.warning)}</p>` : ''}
          ${c.subtitles?.length ? `<div class="muted small">${c.subtitles.length} subtitle file${c.subtitles.length === 1 ? '' : 's'} will come along</div>` : ''}
        </div>
        <div class="cand-actions">
          <button class="btn" data-match="${c.id}">${icon('search')}${c.matched ? 'Change' : 'Find'} match</button>
          ${c.kind === 'episode' ? `<button class="btn ghost" data-ep="${c.id}">Episode</button>` : ''}
          ${libsOf(c.kind).length > 1 ? `<select class="input" data-lib="${c.id}" aria-label="Library">${libsOf(c.kind).map((l) => `<option value="${l.id}" ${l.id === c.libraryId ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>` : ''}
        </div>
      </li>`).join('')}</ul>
      <div class="import-bar">
        <span>${count ? `${count} file${count === 1 ? '' : 's'} selected` : 'Pick the files to import'}</span>
        <a class="btn ghost" href="#/downloads">Cancel</a>
        <button class="btn primary" id="go" ${count ? '' : 'disabled'}>Import ${count || ''} ${count === 1 ? 'file' : 'files'}</button>
      </div>`}
    </div>`;
    if (plan.error) return;

    app.querySelectorAll('.cand-pick input').forEach((cb) => cb.addEventListener('change', () => {
      const id = Number(cb.closest('.cand').dataset.id);
      if (cb.checked) picked.add(id); else picked.delete(id);
      render();
    }));
    app.querySelector('#action').addEventListener('change', (e) => { state.action = e.target.value; });
    app.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => {
      if (b.dataset.kind === state.kind) return;
      const p = new URLSearchParams(params);
      p.set('kind', b.dataset.kind);
      location.hash = `#/import?${p}`;
    }));
    app.querySelectorAll('[data-match]').forEach((b) => b.addEventListener('click', () => matchDialog(state.cands.find((c) => c.id === Number(b.dataset.match)), update)));
    app.querySelectorAll('[data-ep]').forEach((b) => b.addEventListener('click', () => episodeDialog(state.cands.find((c) => c.id === Number(b.dataset.ep)), update)));
    app.querySelectorAll('[data-lib]').forEach((s) => s.addEventListener('change', async () => {
      const c = state.cands.find((x) => x.id === Number(s.dataset.lib));
      update(c, { libraryId: Number(s.value) });
    }));
    app.querySelector('#go').addEventListener('click', run);
  }

  async function update(c, changes) {
    try {
      const next = await api('/import/replan', { method: 'POST', body: { candidate: c, ...changes } });
      state.cands = state.cands.map((x) => (x.id === c.id ? next : x));
      picked.add(c.id);
      render();
    } catch (err) { h.toast(err.message, true); }
  }

  async function run(e) {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = 'Importing…';
    try {
      const r = await api('/import/run', { method: 'POST', body: { candidates: state.cands.filter((c) => picked.has(c.id)), action: state.action, downloadId: plan.downloadId } });
      const ok = r.results.filter((x) => x.result === 'imported' || x.result === 'upgraded');
      const bad = r.results.filter((x) => x.result === 'failed');
      h.toast(bad.length ? `${ok.length} imported, ${bad.length} failed: ${bad[0].message}` : `Imported ${ok.length} file${ok.length === 1 ? '' : 's'}. Scanning now.`, !!bad.length);
      if (!bad.length) location.hash = '#/downloads';
      else { e.target.disabled = false; e.target.textContent = 'Import'; }
    } catch (err) { h.toast(err.message, true); e.target.disabled = false; }
  }

  render();
}

function matchDialog(c, done) {
  const { dialog, esc, api } = h;
  const tv = c.kind === 'episode';
  dialog.innerHTML = `<form class="dlg" method="dialog">
    <div class="dlg-head"><h2>Which ${tv ? 'show' : 'film'} is this?</h2><p class="muted small" style="margin:6px 0 0"><code>${esc(c.name)}</code></p></div>
    <div class="dlg-body">
      <div class="form-row" style="grid-template-columns:1fr 110px;margin-bottom:16px">
        <input class="input" name="q" value="${esc(c.title || '')}" placeholder="Title" aria-label="Title">
        <input class="input" name="year" value="${tv ? '' : esc(c.year || '')}" placeholder="Year" inputmode="numeric" aria-label="Year">
      </div>
      <div id="matches"></div>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" type="button" id="do-search">Search</button></div>
  </form>`;
  dialog.showModal();
  const form = dialog.querySelector('form');
  const out = dialog.querySelector('#matches');
  const search = async () => {
    out.innerHTML = '<div class="loading"><span></span></div>';
    try {
      const qs = new URLSearchParams({ kind: tv ? 'tv' : 'movie', q: form.q.value.trim() });
      if (form.year.value.trim()) qs.set('year', form.year.value.trim());
      const r = await api(`/tmdb/search?${qs}`);
      out.innerHTML = r.length ? `<div class="matches">${r.map((m) => `<button type="button" data-id="${m.tmdbId}">
          <div class="poster-art">${m.poster ? `<img src="${esc(m.poster)}" alt="">` : `<div class="placeholder">${esc(m.title)}</div>`}</div>
          <div class="poster-name">${esc(m.title)}</div><div class="poster-sub" style="margin-top:0">${m.year || ''}</div></button>`).join('')}</div>`
        : '<p class="muted">Nothing found. Try a shorter title or take the year out.</p>';
      out.querySelectorAll('[data-id]').forEach((b) => b.addEventListener('click', () => { dialog.close(); done(c, { tmdbId: Number(b.dataset.id) }); }));
    } catch (err) { out.innerHTML = `<p class="errors">${esc(err.message)}</p>`; }
  };
  dialog.querySelector('#do-search').addEventListener('click', search);
  form.q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } });
  search();
}

function episodeDialog(c, done) {
  const { dialog, esc } = h;
  dialog.innerHTML = `<form class="dlg" method="dialog">
    <div class="dlg-head"><h2>Which episode?</h2><p class="muted small" style="margin:6px 0 0"><code>${esc(c.name)}</code></p></div>
    <div class="dlg-body"><div class="form-row">
      <div class="field"><label for="ep-s">Season</label><input class="input" id="ep-s" inputmode="numeric" value="${c.season ?? ''}"></div>
      <div class="field"><label for="ep-e">Episode (or 1-2 for a double)</label><input class="input" id="ep-e" value="${esc((c.episodes || []).join('-'))}"></div>
    </div><p class="errors" id="ep-err"></p></div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" type="button" id="ep-go">Use this</button></div>
  </form>`;
  dialog.showModal();
  dialog.querySelector('#ep-go').addEventListener('click', () => {
    const season = Number(dialog.querySelector('#ep-s').value);
    const m = dialog.querySelector('#ep-e').value.trim().match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!Number.isInteger(season) || !m) { dialog.querySelector('#ep-err').textContent = 'Enter a season number and an episode like 4, or 4-5.'; return; }
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    const episodes = [];
    for (let e = a; e <= Math.max(a, b) && episodes.length < 10; e++) episodes.push(e);
    dialog.close();
    done(c, { season, episodes });
  });
}

// ---------- settings panels ----------

export async function clientsPanel(el) {
  const { api, esc } = h;
  const { clients, types } = await api('/clients');
  el.innerHTML = `<h2>Download clients</h2>
    <p>Gawp watches these for downloads in its own categories, then renames and files them when they finish.</p>
    <div class="lib-list">${clients.map((c) => `<div class="lib">
      <div><b>${esc(c.name)}</b> <span class="muted small">${esc(c.typeLabel)}, ${esc(c.url)}</span>
        <div class="paths">Films go in “${esc(c.movieCategory || 'none')}”, TV in “${esc(c.tvCategory || 'none')}”</div>
        ${c.health ? `<div class="small ${c.health.ok ? 'ok' : 'bad'}">${c.health.ok ? 'Connected' : esc(c.health.error)}</div>` : ''}</div>
      <div class="btns"><button class="btn" data-edit="${c.id}">Edit</button><button class="btn danger ghost" data-del="${c.id}">Remove</button></div>
    </div>`).join('') || '<p class="muted" style="margin:0">None yet.</p>'}</div>
    <div class="form-actions">${types.map((t) => `<button class="btn" data-new="${t.id}">Add ${esc(t.label)}</button>`).join('')}</div>`;
  el.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => clientDialog(types.find((t) => t.id === b.dataset.new), null, () => clientsPanel(el))));
  el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
    const c = clients.find((x) => x.id === Number(b.dataset.edit));
    clientDialog(types.find((t) => t.id === c.type), c, () => clientsPanel(el));
  }));
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Click again to remove'; return; }
    await api(`/clients/${b.dataset.del}`, { method: 'DELETE' });
    clientsPanel(el);
  }));
}

function clientDialog(type, c, done) {
  const { dialog, esc, api, icon } = h;
  const qbit = type.id === 'qbittorrent';
  const libs = h.getLibraries();
  const libSelect = (id, kind, val) => {
    const opts = libs.filter((l) => l.type === kind);
    return `<select class="input" id="${id}"><option value="">${opts.length ? `First ${kind === 'tv' ? 'TV' : 'films'} library` : 'No library yet'}</option>${opts.map((l) => `<option value="${l.id}" ${l.id === val ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>`;
  };
  const maps = c?.pathMaps?.length ? c.pathMaps : [{ remote: '', local: '' }];
  dialog.innerHTML = `<form class="dlg wide-dlg" method="dialog">
    <div class="dlg-head"><h2>${c ? `Edit ${esc(c.name)}` : `Add ${esc(type.label)}`}</h2></div>
    <div class="dlg-body">
      <div class="form-row">
        <div class="field"><label for="c-name">Name</label><input class="input" id="c-name" value="${esc(c?.name || type.label)}"></div>
        <div class="field"><label for="c-url">Address</label><input class="input" id="c-url" value="${esc(c?.url || '')}" placeholder="${esc(type.defaultUrl)}"></div>
      </div>
      ${qbit ? `<div class="form-row" style="margin-top:14px">
        <div class="field"><label for="c-user">Username</label><input class="input" id="c-user" autocomplete="off" value="${esc(c?.username || '')}"></div>
        <div class="field"><label for="c-pass">Password</label><input class="input" id="c-pass" type="password" autocomplete="new-password" placeholder="${c?.hasPassword ? 'Saved. Leave blank to keep it' : ''}"></div>
      </div>` : `<div class="field" style="margin-top:14px"><label for="c-key">API key</label><input class="input" id="c-key" autocomplete="off" placeholder="${c?.apiKeyHint ? `Saved (ends ${esc(c.apiKeyHint)}). Leave blank to keep it` : 'Config → General → Security in SABnzbd'}"></div>`}

      <h3 class="dlg-sub">Categories</h3>
      <p class="muted small">Gawp only touches downloads in these categories${qbit ? ' and creates them in qBittorrent if they’re missing' : '. Add them in SABnzbd under Config → Categories'}.</p>
      <div class="form-row">
        <div class="field"><label for="c-mcat">Films category</label><input class="input" id="c-mcat" value="${esc(c?.movieCategory ?? 'gawp-films')}"></div>
        <div class="field"><label for="c-tcat">TV category</label><input class="input" id="c-tcat" value="${esc(c?.tvCategory ?? 'gawp-tv')}"></div>
      </div>
      <div class="form-row" style="margin-top:12px">
        <div class="field"><label for="c-mlib">Films go into</label>${libSelect('c-mlib', 'movies', c?.movieLibraryId)}</div>
        <div class="field"><label for="c-tlib">TV goes into</label>${libSelect('c-tlib', 'tv', c?.tvLibraryId)}</div>
      </div>

      <h3 class="dlg-sub">Folders</h3>
      <p class="muted small">If ${esc(type.label)} runs in its own container, it sees its downloads folder under a different path from Gawp. Tell Gawp how they line up, for example <code>/downloads</code> in ${esc(type.label)} is <code>/data/downloads</code> here.</p>
      <div id="maps">${maps.map((m) => mapRow(m)).join('')}</div>
      <button class="btn ghost small" type="button" id="add-map">${icon('plus')}Add another</button>

      <h3 class="dlg-sub">After it finishes</h3>
      <div class="form-row">
        <div class="field"><label for="c-act">Get files into the library by</label><select class="input" id="c-act">
          ${[['auto', qbit ? 'Hardlinking (recommended for torrents)' : 'Moving (recommended for Usenet)'], ['hardlink', 'Hardlinking, falling back to copying'], ['copy', 'Copying'], ['move', 'Moving']]
            .map(([v, l]) => `<option value="${v}" ${(c?.importAction || 'auto') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>&nbsp;</label><label class="check"><input type="checkbox" id="c-rm" ${c?.removeAfterImport ?? !qbit ? 'checked' : ''}> ${qbit ? 'Remove the torrent as soon as it’s imported (stops seeding)' : 'Clear it from SABnzbd’s history once imported'}</label></div>
      </div>
      ${qbit ? `<h3 class="dlg-sub">Seeding</h3>
      <p class="small">Once a torrent is imported, keep seeding until either of these is reached, then remove it and its download files. Your library copy isn’t touched.</p>
      <div class="form-row">
        <div class="field"><label for="c-ratio">Seed until ratio</label><input class="input" id="c-ratio" type="number" min="0" step="0.1" value="${c?.seedRatio ?? ''}" placeholder="No limit"></div>
        <div class="field"><label for="c-hours">Or for this many hours</label><input class="input" id="c-hours" type="number" min="0" step="1" value="${c?.seedHours ?? ''}" placeholder="No limit"></div>
      </div>` : ''}
      <div class="test-result" id="c-test"></div>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn" type="button" id="c-try">Test</button><button class="btn primary" type="button" id="c-save">Save</button></div>
  </form>`;
  dialog.showModal();

  function mapRow(m) {
    return `<div class="map-row"><input class="input" data-remote placeholder="${esc(type.label)} sees /downloads" value="${esc(m.remote)}" aria-label="Path in ${esc(type.label)}">
      <span class="muted">is</span>
      <input class="input" data-local placeholder="Gawp sees /data/downloads" value="${esc(m.local)}" aria-label="Path in Gawp">
      <button class="btn ghost" type="button" data-pick aria-label="Browse">${icon('folder')}</button></div>`;
  }
  const bindRows = () => dialog.querySelectorAll('[data-pick]').forEach((b, row) => { b.onclick = async () => {
    const input = b.parentElement.querySelector('[data-local]');
    // The folder picker uses the same <dialog>, so stash this form and bring it back afterwards.
    const saved = values();
    const p = await h.folderPicker(input.value || undefined);
    const pathMaps = saved.pathMaps.map((m, i) => (i === row && p ? { ...m, local: p } : m));
    clientDialog(type, { ...(c || {}), ...saved, hasPassword: c?.hasPassword, apiKeyHint: c?.apiKeyHint, pathMaps }, done);
  }; });
  bindRows();
  dialog.querySelector('#add-map').addEventListener('click', () => {
    dialog.querySelector('#maps').insertAdjacentHTML('beforeend', mapRow({ remote: '', local: '' }));
    bindRows();
  });

  function values() {
    const v = (id) => dialog.querySelector(id)?.value ?? '';
    return {
      id: c?.id, type: type.id, name: v('#c-name'), url: v('#c-url') || type.defaultUrl,
      username: v('#c-user'), password: v('#c-pass'), apiKey: v('#c-key'),
      movieCategory: v('#c-mcat'), tvCategory: v('#c-tcat'),
      movieLibraryId: Number(v('#c-mlib')) || null, tvLibraryId: Number(v('#c-tlib')) || null,
      pathMaps: [...dialog.querySelectorAll('.map-row')].map((r) => ({ remote: r.querySelector('[data-remote]').value.trim(), local: r.querySelector('[data-local]').value.trim() })),
      importAction: v('#c-act'), removeAfterImport: dialog.querySelector('#c-rm').checked, seedRatio: v('#c-ratio'), seedHours: v('#c-hours'),
    };
  }
  const out = dialog.querySelector('#c-test');
  dialog.querySelector('#c-try').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    out.innerHTML = '<span class="muted">Connecting…</span>';
    try {
      const r = await api('/clients/test', { method: 'POST', body: values() });
      out.innerHTML = r.ok
        ? `<p class="ok">Connected to ${esc(type.label)} ${esc(r.version || '')}</p>${(r.notes || []).map((n) => `<p class="warn">${esc(n)}</p>`).join('')}`
        : `<p class="bad">${esc(r.error)}</p>`;
    } catch (err) { out.innerHTML = `<p class="bad">${esc(err.message)}</p>`; }
    e.target.disabled = false;
  });
  dialog.querySelector('#c-save').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    try {
      await api(c?.id ? `/clients/${c.id}` : '/clients', { method: c?.id ? 'PUT' : 'POST', body: values() });
      dialog.close();
      h.toast('Saved');
      done();
    } catch (err) { out.innerHTML = `<p class="bad">${esc(err.message)}</p>`; e.target.disabled = false; }
  });
}

export async function namingPanel(el) {
  const { api, esc } = h;
  const data = await api('/naming');
  const fields = [
    ['movieFolder', 'Film folder'], ['movieFile', 'Film file'],
    ['seriesFolder', 'Show folder'], ['seasonFolder', 'Season folder'], ['episodeFile', 'Episode file'],
  ];
  el.innerHTML = `<h2>Renaming</h2>
    <p>How imported files are named. The defaults suit Gawp and Jellyfin. The TMDB id in folder names makes matching exact.</p>
    <div class="naming">${fields.map(([k, label]) => `<div class="field"><label for="n-${k}">${label}</label><input class="input mono" id="n-${k}" data-k="${k}" value="${esc(data.naming[k])}" spellcheck="false"></div>`).join('')}</div>
    <p class="muted small">Words you can use: ${[...new Set([...data.tokens.movie, ...data.tokens.episode])].map((t) => `<code>{${t}}</code>`).join(' ')}. Add <code>:00</code> to pad numbers, like <code>{Season:00}</code>. Anything empty drops out with its brackets.</p>
    <div class="examples" id="n-ex"></div>
    <div class="form-row" style="margin-top:16px">
      <div class="field"><label for="n-recycle">Keep replaced files in the recycle bin for</label><select class="input" id="n-recycle">${[[0, 'Delete them straight away'], [1, '1 day'], [7, '7 days'], [14, '14 days'], [30, '30 days']].map(([v, l]) => `<option value="${v}" ${v === data.recycleDays ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
    </div>
    <div class="form-actions"><button class="btn primary" id="n-save">Save renaming</button><button class="btn ghost" id="n-reset">Back to defaults</button></div>`;
  const ex = el.querySelector('#n-ex');
  const show = (e) => { ex.innerHTML = `<div><span class="muted small">Film</span><code>${esc(e.movie)}</code></div><div><span class="muted small">Episode</span><code>${esc(e.episode)}</code></div><div><span class="muted small">Double episode</span><code>${esc(e.multiEpisode)}</code></div>`; };
  show(data.examples);
  const current = () => Object.fromEntries([...el.querySelectorAll('[data-k]')].map((i) => [i.dataset.k, i.value]));
  let t;
  el.querySelectorAll('[data-k]').forEach((i) => i.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(async () => show((await api('/naming/preview', { method: 'POST', body: { naming: current() } })).examples), 250);
  }));
  el.querySelector('#n-save').addEventListener('click', async () => {
    try {
      await api('/naming', { method: 'PUT', body: { naming: current(), recycleDays: Number(el.querySelector('#n-recycle').value) } });
      h.toast('Renaming saved');
    } catch (err) { h.toast(err.message, true); }
  });
  el.querySelector('#n-reset').addEventListener('click', async () => {
    for (const i of el.querySelectorAll('[data-k]')) i.value = data.defaults[i.dataset.k];
    show((await api('/naming/preview', { method: 'POST', body: { naming: current() } })).examples);
  });
}
