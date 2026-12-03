// "Now playing" for admins, and the Playback settings panel (hardware conversion).
let h;
export function setup(helpers) { h = helpers; }

const clock = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const hh = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return hh ? `${hh}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : `${m}:${String(s % 60).padStart(2, '0')}`;
};
const mbps = (k) => (k ? `${k >= 10000 ? Math.round(k / 1000) : (k / 1000).toFixed(1).replace(/\.0$/, '')} Mbps` : '');
const ACCEL_SHORT = { cpu: 'the CPU', nvenc: 'NVIDIA graphics', vaapi: 'Intel/AMD graphics' };

let timer = null;
export function stopActivity() { clearTimeout(timer); }

export async function activityPage() {
  const { app, api, esc } = h;
  const data = await api('/activity');
  const describe = (p) => {
    const c = p.conversion;
    if (p.mode === 'direct') return { text: 'Playing the file as it is', cls: 's-imported' };
    if (c?.mode === 'remux' || p.mode === 'remux') return { text: 'Repackaging, no quality loss', cls: 's-imported' };
    if (c) {
      const speed = c.speed ? `${c.speed.toFixed(1)}× real time` : 'starting';
      return {
        text: `Converting on ${ACCEL_SHORT[c.accel] || c.accel}: ${c.height ? `${c.height >= 2000 ? '4K' : `${c.height}p`}` : ''}${c.bitrate ? `, ${mbps(c.bitrate)}` : ''}, ${speed}`,
        cls: c.speed && c.speed < 1.05 && !p.paused ? 's-failed' : 's-downloading',
        warn: c.speed && c.speed < 1.05 && !p.paused ? 'Converting slower than it plays, so expect buffering. A lower quality or a graphics card would help.' : null,
        hdr: c.tonemapped,
      };
    }
    return { text: p.reason || 'Converting', cls: 's-downloading' };
  };
  app.innerHTML = `<div class="page activity">
    <h1 class="page-title">Now playing</h1>
    <p class="muted">Conversion is using <b>${esc(ACCEL_SHORT[data.using] || data.using)}</b>. <a class="link" href="#/settings?section=playback">Playback settings</a></p>
    ${data.lastFallback ? `<div class="banner">The last ${esc(ACCEL_SHORT[data.lastFallback.accel])} conversion failed, so Gawp used the CPU instead: ${esc(data.lastFallback.why)}</div>` : ''}
    ${data.playing.length ? `<ul class="now-list">${data.playing.map((p) => {
      const d = describe(p);
      const pct = p.duration ? Math.min(100, (p.position / p.duration) * 100) : 0;
      return `<li class="now">
        <div class="now-art">${p.art ? `<img src="${esc(p.art)}" alt="">` : ''}${p.paused ? '<span class="now-paused">Paused</span>' : ''}</div>
        <div class="now-body">
          <div class="now-who"><b>${esc(p.user || 'Someone')}</b><span class="muted small">${esc(p.device || '')}</span></div>
          <a class="now-title" href="#/item/${p.itemId}">${esc(p.title)}</a>
          <div class="dl-bar"><span style="width:${pct}%"></span></div>
          <div class="dl-meta"><span>${clock(p.position)} of ${clock(p.duration)}</span><span>${esc(p.quality || '')}</span></div>
          <div class="dl-meta"><span class="dl-status ${d.cls}">${esc(d.text)}</span>${d.hdr ? '<span class="chip">HDR to SDR</span>' : ''}</div>
          ${d.warn ? `<p class="dl-msg warn">${esc(d.warn)}</p>` : ''}
        </div>
        ${p.conversion ? `<button class="btn ghost danger small" data-stop="${esc(p.playId)}">Stop</button>` : ''}
      </li>`;
    }).join('')}</ul>` : `<div class="empty"><div class="bars" aria-hidden="true"></div><h1>Nobody’s watching</h1><p>When someone plays something, you’ll see it here, along with how it’s being played.</p></div>`}
    ${data.orphans.length ? `<section class="dl-section"><h2>Still converting</h2><ul class="dl-list">${data.orphans.map((o) => `<li class="dl"><div class="dl-main"><div class="dl-title">${esc(o.file)}</div>
      <div class="dl-meta"><span>${esc(o.mode)} on ${esc(ACCEL_SHORT[o.accel] || o.accel)}</span>${o.speed ? `<span>${o.speed.toFixed(1)}×</span>` : ''}</div></div>
      <button class="btn ghost danger small" data-stop="${o.id}">Stop</button></li>`).join('')}</ul></section>` : ''}
  </div>`;
  app.querySelectorAll('[data-stop]').forEach((b) => b.addEventListener('click', async () => {
    await api(`/activity/${encodeURIComponent(b.dataset.stop)}/stop`, { method: 'POST' });
    h.toast('Stopped');
    activityPage();
  }));
  clearTimeout(timer);
  timer = setTimeout(() => { if (location.hash.startsWith('#/activity')) activityPage().catch(() => {}); }, 3000);
}

export async function playbackPanel(el, { force = false } = {}) {
  const { api, esc } = h;
  const s = force ? await api('/playback/detect', { method: 'POST' }) : await api('/playback/settings');
  const d = s.detection;
  const row = (name, ok, detail, extra = '') => `<div class="hw-row"><span class="hw-dot ${ok ? 'on' : ''}" aria-hidden="true"></span>
    <div><b>${name}</b><span class="small ${ok ? 'ok' : 'muted'}">${ok ? 'Working' : 'Not available'}${detail ? `: ${esc(detail)}` : ''}</span>${extra}</div></div>`;
  const tmWhere = d.filters.tonemap_cuda && s.using === 'nvenc' ? 'on the NVIDIA card' : d.filters.tonemap_vaapi && s.using === 'vaapi' ? 'on the Intel graphics' : d.filters.zscale ? 'on the CPU' : null;
  el.innerHTML = `<h2>Playback</h2>
    <p>When a browser can’t play a file as it is, Gawp converts it. A graphics card does this many times faster than the CPU and barely uses any power.</p>
    <div class="hw">
      ${row('NVIDIA (NVENC)', d.nvenc.ok, d.nvenc.ok ? '' : d.nvenc.error)}
      ${row('Intel or AMD (VA-API)', d.vaapi.ok, d.vaapi.ok ? [d.vaapiDevice, d.vaapi.driver, d.vaapi.lowPower ? 'low-power mode' : ''].filter(Boolean).join(', ') : d.vaapi.error)}
      ${row('CPU', true, 'always there, slowest')}
      ${row('HDR to SDR', !!tmWhere, tmWhere ? `tone-mapping ${tmWhere}` : 'needs the zscale filter')}
    </div>
    <p class="muted small">FFmpeg: ${esc(d.version)}${d.jellyfin ? '' : '. For the most hardware support, use the Docker image, which ships jellyfin-ffmpeg.'}</p>
    ${s.lastFallback ? `<p class="warn small">Last ${esc(s.lastFallback.accel)} conversion failed and fell back to the CPU: ${esc(s.lastFallback.why)}</p>` : ''}
    <div class="form-row" style="margin-top:16px">
      <div class="field"><label for="pb-accel">Convert using</label><select class="input" id="pb-accel">
        ${[['auto', `The best that works (now: ${s.usingLabel})`], ['nvenc', 'NVIDIA'], ['vaapi', 'Intel or AMD'], ['cpu', 'CPU only']].map(([v, l]) => `<option value="${v}" ${v === s.hwAccel ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>
      <div class="field"><label for="pb-dev">Intel/AMD device</label><input class="input mono" id="pb-dev" value="${esc(s.vaapiDevice || '')}" placeholder="${esc(d.devices.dri[0] || '/dev/dri/renderD128')}">
        <span class="muted small">Only needed with more than one graphics chip</span></div>
    </div>
    <div class="form-row three" style="margin-top:14px">
      <div class="field"><label for="pb-max">Convert at most</label><select class="input" id="pb-max">${[1, 2, 3, 4, 6, 8, 12].map((n) => `<option value="${n}" ${n === s.maxTranscodes ? 'selected' : ''}>${n} at once</option>`).join('')}</select></div>
      <div class="field"><label for="pb-preset">CPU speed vs quality</label><select class="input" id="pb-preset">${[['ultrafast', 'Fastest (weak CPU)'], ['superfast', 'Very fast'], ['veryfast', 'Fast (recommended)'], ['faster', 'Balanced'], ['fast', 'Better quality'], ['medium', 'Best quality (strong CPU)']].map(([v, l]) => `<option value="${v}" ${v === s.x264Preset ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>&nbsp;</label><label class="check"><input type="checkbox" id="pb-tm" ${s.tonemap ? 'checked' : ''}> Fix HDR colours when converting</label></div>
    </div>
    <details class="hw-help"><summary>Giving Gawp your graphics card on Unraid</summary>
      <p><b>Intel or AMD:</b> edit the Gawp container, switch to Advanced View, and add <code>--device=/dev/dri</code> to Extra Parameters.</p>
      <p><b>NVIDIA:</b> install the Nvidia-Driver plugin from Community Apps and reboot. Then edit the container and add <code>--runtime=nvidia</code> to Extra Parameters, plus two variables: <code>NVIDIA_VISIBLE_DEVICES</code> = your GPU’s UUID (shown in the plugin) and <code>NVIDIA_DRIVER_CAPABILITIES</code> = <code>all</code>.</p>
      <p>Then come back here and press Check again.</p></details>
    <div class="form-actions"><button class="btn primary" id="pb-save">Save</button><button class="btn" id="pb-detect">Check again</button></div>`;
  el.querySelector('#pb-detect').addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = 'Testing…';
    await playbackPanel(el, { force: true });
    h.toast('Checked');
  });
  el.querySelector('#pb-save').addEventListener('click', async () => {
    try {
      await api('/playback/settings', {
        method: 'PUT',
        body: {
          hwAccel: el.querySelector('#pb-accel').value, vaapiDevice: el.querySelector('#pb-dev').value,
          maxTranscodes: Number(el.querySelector('#pb-max').value), x264Preset: el.querySelector('#pb-preset').value, tonemap: el.querySelector('#pb-tm').checked,
        },
      });
      h.toast('Saved');
      playbackPanel(el);
    } catch (err) { h.toast(err.message, true); }
  });
}
