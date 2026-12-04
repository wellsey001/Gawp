// Settings → Notifications, Lists, and Import from Sonarr and Radarr
let h; // { app, api, esc, toast, icon, dialog, getLibraries, getMe }
export function setup(helpers) { h = helpers; }

const ago = (iso) => {
  if (!iso) return 'never';
  const m = Math.round((Date.now() - Date.parse(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
const confirmClick = (b) => { if (b.dataset.confirm === '1') return true; b.dataset.confirm = '1'; b.textContent = 'Click again to remove'; return false; };

// ---------- Notifications ----------

export async function notificationsPanel(el) {
  const { esc, api } = h;
  const data = await api('/notifications');
  const typeName = (k) => data.types.find((t) => t.key === k)?.name || k;
  el.innerHTML = `<h2>Notifications</h2>
    <p>Get a message on your phone or in a chat when something happens. Each service can pick which things it hears about.</p>
    <div class="lib-list">${data.services.map((n) => `<div class="lib">
      <div><b>${esc(n.name)}</b> <span class="muted small">${esc(typeName(n.type))}${n.enabled ? '' : ', turned off'}</span>
        <div class="small muted">${n.events.length ? n.events.map((e) => esc(data.events.find((x) => x.key === e)?.label || e)).join(', ') : 'Nothing picked yet'}</div>
        ${n.lastError ? `<div class="small bad">Last failed ${esc(n.lastError)}</div>` : ''}</div>
      <div class="btns"><button class="btn" data-edit="${n.id}">Edit</button><button class="btn danger ghost" data-del="${n.id}">Remove</button></div></div>`).join('') || '<p class="muted" style="margin:0">None yet.</p>'}</div>
    <div class="form-actions">${data.types.map((t) => `<button class="btn" data-new="${t.key}">Add ${esc(t.name)}</button>`).join('')}</div>`;
  const again = () => notificationsPanel(el);
  el.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => notifyDialog({ type: b.dataset.new, config: {}, events: ['ready', 'failed', 'requested'], enabled: true }, data, again)));
  el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => notifyDialog(data.services.find((n) => n.id === Number(b.dataset.edit)), data, again)));
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirmClick(b)) return;
    await api(`/notifications/${b.dataset.del}`, { method: 'DELETE' });
    again();
  }));
}

function notifyDialog(n, data, done) {
  const { dialog, esc, api } = h;
  const type = data.types.find((t) => t.key === n.type);
  dialog.innerHTML = `<form class="dlg wide-dlg" method="dialog">
    <div class="dlg-head"><h2>${n.id ? `Edit ${esc(n.name)}` : `Add ${esc(type.name)}`}</h2></div>
    <div class="dlg-body">
      <div class="field"><label for="n-name">Name</label><input class="input" id="n-name" value="${esc(n.name || type.name)}"></div>
      ${type.fields.map((f) => `<div class="field" style="margin-top:14px"><label for="n-${f.key}">${esc(f.label)}</label>
        <input class="input${f.secret ? '' : ' mono'}" id="n-${f.key}" autocomplete="off" spellcheck="false" value="${esc(n.config[f.key] || '')}"
          placeholder="${n.hasSecret?.[f.key] ? 'Saved. Leave blank to keep it' : esc(f.placeholder || '')}"></div>`).join('')}
      <h3 class="dlg-sub">Tell me when</h3>
      <div class="check-grid">${data.events.map((e) => `<label class="check"><input type="checkbox" data-ev="${e.key}" ${n.events.includes(e.key) ? 'checked' : ''}> ${esc(e.label)}</label>`).join('')}</div>
      ${n.id ? `<label class="check" style="margin-top:14px"><input type="checkbox" id="n-on" ${n.enabled ? 'checked' : ''}> Send notifications here</label>` : ''}
      <div class="test-result" id="n-test"></div>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn" type="button" id="n-try">Send a test</button><button class="btn primary" type="button" id="n-save">Save</button></div>
  </form>`;
  dialog.showModal();
  const values = () => ({
    id: n.id, type: n.type, name: dialog.querySelector('#n-name').value,
    config: Object.fromEntries(type.fields.map((f) => [f.key, dialog.querySelector(`#n-${f.key}`).value])),
    events: [...dialog.querySelectorAll('[data-ev]:checked')].map((c) => c.dataset.ev),
    enabled: dialog.querySelector('#n-on')?.checked ?? true,
  });
  const out = dialog.querySelector('#n-test');
  dialog.querySelector('#n-try').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    out.innerHTML = '<span class="muted">Sending…</span>';
    try {
      const r = await api('/notifications/test', { method: 'POST', body: values() });
      out.innerHTML = r.ok ? '<p class="ok">Sent. Check it arrived.</p>' : `<p class="bad">${esc(r.error)}</p>`;
    } catch (err) { out.innerHTML = `<p class="bad">${esc(err.message)}</p>`; }
    b.disabled = false;
  });
  dialog.querySelector('#n-save').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try {
      await api(n.id ? `/notifications/${n.id}` : '/notifications', { method: n.id ? 'PUT' : 'POST', body: values() });
      dialog.close();
      h.toast('Saved');
      done();
    } catch (err) { out.innerHTML = `<p class="bad">${esc(err.message)}</p>`; b.disabled = false; }
  });
}

// ---------- Lists ----------

const MONITOR = { all: 'Every episode', future: 'New episodes only', latest: 'Just the latest season', first: 'Just the first season', none: 'Nothing (keep it listed)' };

export async function listsPanel(el) {
  const { esc, api } = h;
  const [data, { profiles }, libs] = await Promise.all([api('/lists'), api('/profiles'), api('/libraries')]);
  const typeName = (k) => data.types.find((t) => t.key === k)?.name || k;
  el.innerHTML = `<h2>Lists</h2>
    <p>Follow a list and anything added to it lands in Wanted. Gawp checks every 6 hours. Remove something that came from a list and it won’t be added back.</p>
    <div class="lib-list">${data.lists.map((l) => `<div class="lib">
      <div><b>${esc(l.name)}</b> <span class="muted small">${esc(typeName(l.type))}${l.enabled ? '' : ', paused'}</span>
        <div class="small muted">${l.count} in Wanted. Checked ${l.lastSync ? ago(l.lastSync) : 'never'}${l.lastResult ? `: ${esc(l.lastResult)}` : ''}</div></div>
      <div class="btns"><button class="btn" data-sync="${l.id}">Check now</button><button class="btn" data-edit="${l.id}">Edit</button><button class="btn danger ghost" data-del="${l.id}">Remove</button></div></div>`).join('') || '<p class="muted" style="margin:0">None yet.</p>'}</div>
    <div class="form-actions">${data.types.map((t) => `<button class="btn" data-new="${t.key}">Add a ${esc(t.name.replace(/^Film/, "film"))}</button>`).join('')}</div>
    <h3>Trakt</h3>
    <p class="small muted" style="margin:0 0 12px">Trakt lists need a free client ID. Make an app at <a class="link" href="https://trakt.tv/oauth/applications/new" target="_blank" rel="noopener">trakt.tv/oauth/applications</a> (any redirect address will do) and paste its Client ID.</p>
    <div class="form-row"><div class="field"><label for="l-trakt">Trakt client ID</label><input class="input mono" id="l-trakt" autocomplete="off" placeholder="${data.traktClientId ? 'Saved. Leave blank to keep it' : ''}"></div>
      <div class="field"><label>&nbsp;</label><div><button class="btn" id="l-trakt-save">Save</button></div></div></div>
    ${data.exclusions.length ? `<h3>Won’t be added again</h3>
      <ul class="plain-list">${data.exclusions.map((x) => `<li><span>${esc(x.title || `TMDB ${x.tmdbId}`)} <span class="muted small">${x.kind === 'movie' ? 'film' : 'show'}</span></span>
        <button class="btn ghost small" data-unex="${x.kind}/${x.tmdbId}">Allow again</button></li>`).join('')}</ul>` : ''}`;
  const again = () => listsPanel(el);
  const ctx = { data, profiles, libs };
  el.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => listDialog({ type: b.dataset.new, monitor: 'all', search: true, enabled: true }, ctx, again)));
  el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => listDialog(data.lists.find((l) => l.id === Number(b.dataset.edit)), ctx, again)));
  el.querySelectorAll('[data-sync]').forEach((b) => b.addEventListener('click', async () => {
    b.disabled = true;
    b.textContent = 'Checking…';
    try {
      const r = await api(`/lists/${b.dataset.sync}/sync`, { method: 'POST' });
      h.toast(r.added ? `Added ${r.added}: ${r.titles.slice(0, 3).join(', ')}${r.added > 3 ? '…' : ''}` : 'Nothing new');
    } catch (err) { h.toast(err.message, true); }
    again();
  }));
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirmClick(b)) return;
    await api(`/lists/${b.dataset.del}`, { method: 'DELETE' });
    h.toast('Removed. What it added stays in Wanted');
    again();
  }));
  el.querySelectorAll('[data-unex]').forEach((b) => b.addEventListener('click', async () => { await api(`/lists/exclusions/${b.dataset.unex}`, { method: 'DELETE' }); again(); }));
  el.querySelector('#l-trakt-save').addEventListener('click', async () => {
    await api('/lists/settings', { method: 'PUT', body: { traktClientId: el.querySelector('#l-trakt').value } });
    h.toast('Saved');
    again();
  });
}

function listDialog(l, { data, profiles, libs }, done) {
  const { dialog, esc, api } = h;
  const type = data.types.find((t) => t.key === l.type);
  const libSel = (id, kind, val) => `<select class="input" id="${id}"><option value="">The usual one</option>${libs.filter((x) => x.type === kind).map((x) => `<option value="${x.id}" ${x.id === val ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`;
  const collection = l.type === 'tmdb_collection';
  dialog.innerHTML = `<form class="dlg wide-dlg" method="dialog">
    <div class="dlg-head"><h2>${l.id ? `Edit ${esc(l.name)}` : `Add a ${esc(type.name)}`}</h2></div>
    <div class="dlg-body">
      ${collection && !l.id ? `<div class="field"><label for="l-find">Find a collection</label><input class="input" id="l-find" placeholder="The Lord of the Rings" autocomplete="off"></div>
        <ul class="pick-list" id="l-found"></ul><input type="hidden" id="l-src" value="">`
        : `<div class="field"><label for="l-src">${collection ? 'Collection' : 'Which list'}</label><input class="input mono" id="l-src" value="${esc(l.source || '')}" spellcheck="false" ${l.id && collection ? 'readonly' : ''}>
        <span class="muted small">${esc(type.hint)}</span></div>`}
      <div class="field" style="margin-top:14px"><label for="l-name">Name</label><input class="input" id="l-name" value="${esc(l.name || '')}" placeholder="${esc(type.name)}"></div>
      <div class="form-row three" style="margin-top:14px">
        <div class="field"><label for="l-prof">Quality</label><select class="input" id="l-prof"><option value="">The default</option>${profiles.map((p) => `<option value="${p.id}" ${p.id === l.profileId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
        <div class="field"><label for="l-ml">Films go into</label>${libSel('l-ml', 'movies', l.libraryId)}</div>
        <div class="field"><label for="l-tl">Shows go into</label>${libSel('l-tl', 'tv', l.tvLibraryId)}</div>
      </div>
      ${collection ? '' : `<div class="form-row" style="margin-top:14px"><div class="field"><label for="l-mon">For shows, get</label><select class="input" id="l-mon">${Object.entries(MONITOR).map(([k, v]) => `<option value="${k}" ${k === l.monitor ? 'selected' : ''}>${v}</option>`).join('')}</select></div></div>`}
      <label class="check" style="margin-top:14px"><input type="checkbox" id="l-search" ${l.search ? 'checked' : ''}> Start looking for new additions straight away</label>
      ${l.id ? `<label class="check" style="margin-top:10px"><input type="checkbox" id="l-on" ${l.enabled ? 'checked' : ''}> Keep checking this list</label>` : ''}
      <div class="test-result" id="l-out"></div>
    </div>
    <div class="dlg-foot"><button class="btn" value="cancel">Cancel</button><button class="btn primary" type="button" id="l-save">${l.id ? 'Save' : 'Add and check it now'}</button></div>
  </form>`;
  dialog.showModal();
  const v = (id) => dialog.querySelector(id)?.value ?? '';
  const out = dialog.querySelector('#l-out');
  const find = dialog.querySelector('#l-find');
  if (find) {
    let t;
    find.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        const found = find.value.trim() ? await api(`/collections/search?q=${encodeURIComponent(find.value.trim())}`).catch(() => []) : [];
        dialog.querySelector('#l-found').innerHTML = found.map((c) => `<li><button type="button" class="pick" data-id="${c.id}" data-name="${esc(c.name)}">${esc(c.name)}</button></li>`).join('') || (find.value.trim() ? '<li class="muted small">No collections with that name</li>' : '');
        dialog.querySelectorAll('.pick').forEach((b) => b.addEventListener('click', () => {
          dialog.querySelector('#l-src').value = b.dataset.id;
          dialog.querySelector('#l-name').value = b.dataset.name;
          dialog.querySelectorAll('.pick').forEach((x) => x.classList.toggle('on', x === b));
        }));
      }, 300);
    });
    setTimeout(() => find.focus(), 50);
  }
  dialog.querySelector('#l-save').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    out.innerHTML = l.id ? '' : '<span class="muted">Reading the list…</span>';
    try {
      const body = { type: l.type, source: v('#l-src'), name: v('#l-name'), profileId: v('#l-prof'), libraryId: v('#l-ml'), tvLibraryId: v('#l-tl'),
        monitor: v('#l-mon') || 'all', search: dialog.querySelector('#l-search').checked, enabled: dialog.querySelector('#l-on')?.checked ?? true };
      if (l.id) {
        await api(`/lists/${l.id}`, { method: 'PUT', body });
        h.toast('Saved');
      } else {
        const r = await api('/lists', { method: 'POST', body });
        if (r.result?.error) h.toast(`Added, but reading it failed: ${r.result.error}`, true);
        else h.toast(r.result.added ? `Added ${r.result.added} to Wanted` : 'Added. Everything on it was already in Wanted');
      }
      dialog.close();
      done();
    } catch (err) { out.innerHTML = `<p class="bad">${esc(err.message)}</p>`; b.disabled = false; }
  });
}

// ---------- Import from Sonarr and Radarr ----------

let importDraft = { sonarr: { url: '', apiKey: '' }, radarr: { url: '', apiKey: '' } };

export async function importArrPanel(el) {
  const { esc, api } = h;
  const status = await api('/import-arr/status');
  if (status.running || (status.phase && status.log.length)) return importProgress(el, status);
  el.innerHTML = `<h2>Import from Sonarr and Radarr</h2>
    <p>Copy your shows, films and settings across, so Gawp can take over from them. Gawp only reads from Sonarr and Radarr; nothing there is changed.
      ${status.lastImport ? `<br><span class="muted small">Last import ${ago(status.lastImport)}. Running it again only adds what’s new.</span>` : ''}</p>
    <div class="form-row">
      <div class="field"><label for="a-su">Sonarr address</label><input class="input mono" id="a-su" value="${esc(importDraft.sonarr.url)}" placeholder="http://192.168.1.10:8989" spellcheck="false"></div>
      <div class="field"><label for="a-sk">Sonarr API key</label><input class="input mono" id="a-sk" value="${esc(importDraft.sonarr.apiKey)}" autocomplete="off" spellcheck="false" placeholder="Settings → General in Sonarr"></div>
    </div>
    <div class="form-row" style="margin-top:14px">
      <div class="field"><label for="a-ru">Radarr address</label><input class="input mono" id="a-ru" value="${esc(importDraft.radarr.url)}" placeholder="http://192.168.1.10:7878" spellcheck="false"></div>
      <div class="field"><label for="a-rk">Radarr API key</label><input class="input mono" id="a-rk" value="${esc(importDraft.radarr.apiKey)}" autocomplete="off" spellcheck="false" placeholder="Settings → General in Radarr"></div>
    </div>
    <p class="small muted" style="margin:10px 0 0">Leave either one blank to skip it. If Gawp runs in Docker, use addresses Gawp’s container can reach.</p>
    <div class="form-actions"><button class="btn primary" id="a-look">Look at what’s there</button></div>
    <div id="a-plan"></div>`;
  const read = () => {
    importDraft = { sonarr: { url: el.querySelector('#a-su').value.trim(), apiKey: el.querySelector('#a-sk').value.trim() }, radarr: { url: el.querySelector('#a-ru').value.trim(), apiKey: el.querySelector('#a-rk').value.trim() } };
    return importDraft;
  };
  el.querySelector('#a-look').addEventListener('click', async (e) => {
    const b = e.currentTarget;
    const plan = el.querySelector('#a-plan');
    b.disabled = true;
    plan.innerHTML = '<p class="muted">Reading Sonarr and Radarr…</p>';
    try {
      const sum = await api('/import-arr/preview', { method: 'POST', body: read() });
      importPlan(el, plan, sum);
    } catch (err) { plan.innerHTML = `<p class="bad">${esc(err.message)}</p>`; }
    b.disabled = false;
  });
}

function importPlan(el, plan, sum) {
  const { esc, api, getLibraries } = h;
  const libs = getLibraries();
  const n = (x, one, many) => `${x} ${x === 1 ? one : many}`;
  const libOpts = (type, val) => `<option value="skip">Don’t import these</option>${libs.filter((l) => l.type === type).map((l) => `<option value="${l.id}" ${l.id === val ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}`;
  const masked = sum.indexers.filter((x) => x.keyMasked);
  plan.innerHTML = `<div class="import-plan">
    <h3>What’s there</h3>
    <ul class="plain-list">
      ${sum.series ? `<li><span><b>${n(sum.series.total, 'show', 'shows')}</b> in Sonarr ${esc(sum.apps.sonarr.version)}, ${sum.series.monitored} monitored${sum.series.anime ? `, ${sum.series.anime} anime` : ''}${sum.series.daily ? `, ${sum.series.daily} daily` : ''}${sum.series.already ? `. ${sum.series.already} already in Gawp` : ''}</span></li>` : ''}
      ${sum.movies ? `<li><span><b>${n(sum.movies.total, 'film', 'films')}</b> in Radarr ${esc(sum.apps.radarr.version)}, ${sum.movies.monitored} monitored, ${sum.movies.missing} still missing${sum.movies.already ? `. ${sum.movies.already} already in Gawp` : ''}</span></li>` : ''}
    </ul>

    <label class="check imp-head"><input type="checkbox" data-part="titles" checked> <b>Shows and films</b></label>
    <p class="small muted">Which episodes Sonarr is after is copied exactly. Nothing is searched for straight away; Gawp’s usual checks pick up what’s missing.</p>
    <div class="imp-roots">${sum.roots.map((r) => `<div class="field"><label>${r.type === 'tv' ? 'Shows' : 'Films'} in <span class="mono">${esc(r.path)}</span> (${r.count}) go into</label>
      <select class="input" data-root="${esc(`${r.app}:${r.path}`)}">${libOpts(r.type, r.libraryId)}</select></div>`).join('')}</div>
    ${sum.roots.some((r) => !r.libraryId) ? '<p class="small bad">Some folders have no matching library. Add one in Settings → Libraries first, pointing at the same folder.</p>' : ''}

    <label class="check imp-head"><input type="checkbox" data-part="profiles" checked> <b>${n(sum.profiles.length, 'quality profile', 'quality profiles')}</b></label>
    <ul class="plain-list">${sum.profiles.map((p) => `<li><span>${esc(p.name)} <span class="muted small">from ${p.app === 'sonarr' ? 'Sonarr' : 'Radarr'}, used by ${p.used}. ${esc(p.qualities.join(', ') || 'nothing usable')}${p.preferred ? `. ${p.preferred.split('\n').length} scoring rules` : ''}</span>
      ${p.notes.length ? `<br><span class="small muted">Left out: ${esc(p.notes.join('; '))}</span>` : ''}</span></li>`).join('')}</ul>
    ${sum.release ? `<p class="small muted">Sonarr’s release profile words (${esc([...sum.release.required.map((w) => `+${w}`), ...sum.release.ignored.map((w) => `−${w}`)].join(', '))}) are added to its profiles.</p>` : ''}
    ${sum.delay ? `<label class="check imp-head"><input type="checkbox" data-part="delay" checked> <b>Delay profile</b> <span class="muted small">Usenet ${sum.delay.usenet} min, torrents ${sum.delay.torrent} min, prefer ${esc(sum.delay.prefer)}</span></label>` : ''}

    <label class="check imp-head"><input type="checkbox" data-part="indexers" ${sum.indexers.length ? 'checked' : 'disabled'}> <b>${n(sum.indexers.length, 'indexer', 'indexers')}</b></label>
    <ul class="plain-list">${sum.indexers.map((x) => `<li><span>${esc(x.name)} <span class="muted small mono">${esc(x.url)}</span></span></li>`).join('')}
      ${sum.skippedIndexers.map((x) => `<li><span class="muted">${esc(x.name)}: ${esc(x.skip)}</span></li>`).join('')}</ul>
    ${masked.length ? `<p class="small muted">Sonarr and Radarr hide API keys. ${masked.some((x) => x.prowlarr) ? 'Indexers synced from Prowlarr all use Prowlarr’s API key (Settings → General in Prowlarr).' : ''}</p>
      <div class="form-row"><div class="field"><label for="a-shared">${masked.some((x) => x.prowlarr) ? 'Prowlarr API key' : 'API key for all of them'}</label><input class="input mono" id="a-shared" autocomplete="off"></div></div>
      ${masked.filter((x) => !x.prowlarr).map((x) => `<div class="field" style="margin-top:10px"><label>API key for ${esc(x.name)} <span class="muted">(if different)</span></label><input class="input mono" data-ixkey="${esc(x.url)}" autocomplete="off"></div>`).join('')}` : ''}

    <label class="check imp-head"><input type="checkbox" data-part="clients" ${sum.clients.length ? 'checked' : 'disabled'}> <b>${n(sum.clients.length, 'download client', 'download clients')}</b></label>
    <ul class="plain-list">${sum.clients.map((c) => `<li><span>${esc(c.name)} <span class="muted small mono">${esc(c.url)}</span>
      <span class="muted small">${[c.movieCategory && `films: ${c.movieCategory}`, c.tvCategory && `TV: ${c.tvCategory}`, c.pathMaps.length && `${n(c.pathMaps.length, 'path mapping', 'path mappings')}`].filter(Boolean).map(esc).join(', ')}</span></span></li>`).join('')}
      ${sum.skippedClients.map((x) => `<li><span class="muted">${esc(x.name)}: ${esc(x.skip)}</span></li>`).join('')}</ul>
    ${sum.clients.filter((c) => c.passwordMasked || c.apiKeyMasked).map((c) => `<div class="field" style="margin-top:10px"><label>${c.type === 'sabnzbd' ? 'API key' : 'Password'} for ${esc(c.name)}</label>
      <input class="input mono" type="${c.type === 'sabnzbd' ? 'text' : 'password'}" data-secret="${esc(`${c.type}:${c.url}`)}" data-kind="${c.type === 'sabnzbd' ? 'apiKey' : 'password'}" autocomplete="off" placeholder="Leave blank to add it later"></div>`).join('')}
    ${sum.clients.some((c) => c.pathMaps.length) ? '<p class="small muted">Path mappings are copied as they are. If Gawp sees your downloads at a different path to Sonarr and Radarr, fix them afterwards in Download clients.</p>' : ''}

    <div class="banner">Once it’s done, turn off monitoring (or searching) in Sonarr and Radarr, or both apps will grab the same things.</div>
    <div class="form-actions"><button class="btn primary" id="a-go">Import</button></div>
  </div>`;
  plan.querySelector('#a-go').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    const on = (k) => plan.querySelector(`[data-part="${k}"]`)?.checked ?? false;
    const body = {
      ...importDraft, titles: on('titles'), profiles: on('profiles'), delay: on('delay'), indexers: on('indexers'), clients: on('clients'),
      roots: Object.fromEntries([...plan.querySelectorAll('[data-root]')].map((s) => [s.dataset.root, s.value])),
      sharedKey: plan.querySelector('#a-shared')?.value.trim() || null,
      indexerKeys: Object.fromEntries([...plan.querySelectorAll('[data-ixkey]')].filter((i) => i.value.trim()).map((i) => [i.dataset.ixkey, i.value.trim()])),
      clientSecrets: [...plan.querySelectorAll('[data-secret]')].reduce((acc, i) => { if (i.value.trim()) (acc[i.dataset.secret] ||= {})[i.dataset.kind] = i.value.trim(); return acc; }, {}),
    };
    try {
      await api('/import-arr/run', { method: 'POST', body });
      importArrPanel(el);
    } catch (err) { h.toast(err.message, true); e.currentTarget.disabled = false; }
  });
}

async function importProgress(el, status) {
  const { esc, api } = h;
  const pct = status.total ? Math.round((status.done / status.total) * 100) : 0;
  el.innerHTML = `<h2>Import from Sonarr and Radarr</h2>
    <p><b>${esc(status.phase || '')}</b>${status.running && status.total ? ` <span class="muted">${status.done} of ${status.total}</span>` : ''}</p>
    ${status.running ? `<div class="bar"><span style="width:${pct}%"></span></div>` : ''}
    ${status.error ? `<p class="bad">${esc(status.error)}</p>` : ''}
    ${status.result ? `<p>${status.result.movies} film${status.result.movies === 1 ? '' : 's'} and ${status.result.series} show${status.result.series === 1 ? '' : 's'} added${status.result.skipped ? `, ${status.result.skipped} already here or skipped` : ''}. <a class="link" href="#/wanted">Open Wanted</a></p>` : ''}
    <ul class="log import-log">${status.log.slice().reverse().map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
    ${status.running ? '' : '<div class="form-actions"><button class="btn" id="a-again">Start another import</button></div>'}`;
  if (status.running) {
    setTimeout(async () => {
      if (!el.isConnected) return;
      importProgress(el, await api('/import-arr/status')).catch(() => {});
    }, 1500);
  } else {
    el.querySelector('#a-again').addEventListener('click', async () => { await api('/import-arr/status?clear=1').catch(() => {}); importArrPanel(el, true); });
  }
}
