// Gawp player. Picks the cheapest way to play a file in this browser:
//   direct    — the file as-is (seeking handled by the browser)
//   remux     — FFmpeg repackages into MP4 without re-encoding the picture (MKV etc.)
//   transcode — FFmpeg converts the picture to H.264 (codecs the browser can't play, picture subtitles)
// For FFmpeg streams the video element's clock starts at 0, so real time = offset + currentTime.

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

const store = {
  get(k, d) { try { const v = localStorage.getItem(`gawp.${k}`); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`gawp.${k}`, JSON.stringify(v)); } catch { /* private mode */ } },
};

const P = {
  play: '<path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/><rect x="14" y="5" width="4" height="14" rx="1.2" fill="currentColor" stroke="none"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  rew: '<path d="M4 12a8 8 0 1 0 2.4-5.7"/><path d="M4 4v4.5h4.5"/><text x="12" y="15.5" font-size="7.5" text-anchor="middle" fill="currentColor" stroke="none" font-weight="700" font-family="sans-serif">10</text>',
  ffw: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20 4v4.5h-4.5"/><text x="12" y="15.5" font-size="7.5" text-anchor="middle" fill="currentColor" stroke="none" font-weight="700" font-family="sans-serif">10</text>',
  vol: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
  mute: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor"/><path d="m16 9.5 5 5m0-5-5 5"/>',
  cc: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M10.5 10.2a2.3 2.3 0 1 0 0 3.6M17 10.2a2.3 2.3 0 1 0 0 3.6"/>',
  full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  unfull: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  next: '<path d="M6 5.5v13l10-6.5z" fill="currentColor"/><path d="M18.5 5v14"/>',
};
const icon = (n) => `<svg viewBox="0 0 24 24" aria-hidden="true">${P[n]}</svg>`;

export function clock(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

// ---------- what can this browser play? ----------

const probeEl = document.createElement('video');
function supports(mime) {
  try { if (window.MediaSource?.isTypeSupported(mime)) return true; } catch { /* ignore */ }
  return probeEl.canPlayType(mime) === 'probably';
}

function videoCodecString(v) {
  if (!v) return null;
  const p = (v.profile || '').toLowerCase();
  switch (v.codec) {
    case 'h264':
      if (p.includes('10') || p.includes('4:2:2') || p.includes('4:4:4') || v.bitDepth > 8) return null; // Hi10P etc. — browsers can't
      if (p.includes('baseline')) return 'avc1.42E01E';
      if (p.includes('main')) return 'avc1.4D401F';
      return 'avc1.640028';
    case 'hevc': return v.bitDepth > 8 || p.includes('10') ? 'hvc1.2.4.L150.B0' : 'hvc1.1.6.L150.B0';
    case 'av1': return `av01.0.08M.${v.bitDepth > 8 ? '10' : '08'}`;
    case 'vp9': return v.bitDepth > 8 ? 'vp09.02.40.10' : 'vp09.00.40.08';
    case 'vp8': return 'vp8';
    default: return null; // mpeg2, mpeg4/xvid, vc1, wmv…
  }
}

const AUDIO_CODECS = { aac: 'mp4a.40.2', mp3: 'mp4a.69', opus: 'opus', flac: 'flac', ac3: 'ac-3', eac3: 'ec-3', vorbis: 'vorbis' };

function audioOk(a) {
  const c = a && AUDIO_CODECS[a.codec];
  if (!c) return false;
  return supports(`audio/mp4; codecs="${c}"`) || (['opus', 'vorbis'].includes(a.codec) && supports(`audio/webm; codecs="${c}"`));
}

function videoOk(v) {
  const c = videoCodecString(v);
  if (!c) return false;
  return supports(`video/mp4; codecs="${c}"`) || (['vp8', 'vp9', 'av1'].includes(v.codec) && supports(`video/webm; codecs="${c}"`));
}

const NAMES = { h264: 'H.264', hevc: 'HEVC', av1: 'AV1', vp9: 'VP9', mpeg2video: 'MPEG-2', mpeg4: 'MPEG-4', vc1: 'VC-1', ac3: 'Dolby Digital', eac3: 'Dolby Digital Plus', dts: 'DTS', truehd: 'TrueHD', aac: 'AAC', flac: 'FLAC', opus: 'Opus', mp3: 'MP3' };
const nice = (c) => NAMES[c] || (c || '').toUpperCase();

/** Decide how to play a file. Returns { mode, audioCopy, reason }. */
/** Quality choices. "Original" plays the file as it is whenever the browser can. */
export const QUALITY_PRESETS = [
  { key: 'original', label: 'Original' },
  { key: '2160-40', label: '4K', height: 2160, bitrate: 40000 },
  { key: '1080-20', label: '1080p', height: 1080, bitrate: 20000 },
  { key: '1080-10', label: '1080p', height: 1080, bitrate: 10000 },
  { key: '720-4', label: '720p', height: 720, bitrate: 4000 },
  { key: '480-1.5', label: '480p', height: 480, bitrate: 1500 },
];
export const mbps = (kbps) => `${kbps >= 10000 ? Math.round(kbps / 1000) : (kbps / 1000).toFixed(1).replace(/\.0$/, '')} Mbps`;

export function plan(file, { audioIndex, burnIndex, forceAtLeast, quality } = {}) {
  const v = file.video;
  const firstAudio = file.audio[0];
  const audio = file.audio.find((a) => a.index === audioIndex) || firstAudio;
  const vOk = videoOk(v);
  const aOk = !audio || audioOk(audio);
  const container = ['mp4', 'm4v', 'mov'].includes(file.ext) ? 'mp4' : file.ext === 'webm' ? 'webm' : null;
  const order = ['direct', 'remux', 'transcode'];
  const atLeast = (m) => (forceAtLeast && order.indexOf(forceAtLeast) > order.indexOf(m) ? forceAtLeast : m);

  if (burnIndex != null) return { mode: 'transcode', audioCopy: aOk, reason: 'Drawing picture subtitles onto the video' };
  // A lower quality than the file means converting (only worth it if it really is lower).
  const srcKbps = file.bitrate ? file.bitrate / 1000 : Infinity;
  if (quality?.height && v && (quality.height < (v.height || 0) - 8 || quality.bitrate < srcKbps * 0.9)) {
    return { mode: 'transcode', audioCopy: aOk, reason: `Converting to ${quality.label} at ${mbps(quality.bitrate)}` };
  }
  if (!v) return { mode: atLeast('remux'), audioCopy: aOk, reason: 'Audio only' };
  if (!vOk) return { mode: 'transcode', audioCopy: aOk, reason: `Converting: this browser can't play ${nice(v.codec)}${v.bitDepth > 8 ? ' 10-bit' : ''} video` };
  const usingFirstAudio = !audio || audio === firstAudio;
  if (container && aOk && usingFirstAudio && atLeast('direct') === 'direct') return { mode: 'direct', audioCopy: true, reason: 'Playing the file as it is' };
  const why = !container ? `${(file.ext || 'this').toUpperCase()} files need repackaging` : !aOk ? `converting ${nice(audio.codec)} audio` : 'switching audio track';
  return { mode: atLeast('remux'), audioCopy: aOk, reason: `Repackaging, no quality loss (${why})` };
}

// ---------- streaming through Media Source Extensions ----------
// A plain <video src> can't seek inside a live FFmpeg stream. Feeding it through MSE makes everything
// downloaded so far seekable, and lets us pause the download when we're far enough ahead — which
// back-pressures FFmpeg so it doesn't convert the whole film up front.

const AHEAD_SECS = 90;   // stop pulling once this much is buffered ahead
const BEHIND_SECS = 60;  // keep this much behind the playhead for quick rewinds

class StreamLoader {
  constructor(video, url, mime, remaining) {
    this.video = video;
    this.url = url;
    this.mime = mime;
    this.remaining = remaining;
    this.ctrl = new AbortController();
    this.ms = new MediaSource();
    this.objectUrl = URL.createObjectURL(this.ms);
    video.src = this.objectUrl;
    this.ms.addEventListener('sourceopen', () => this.run().catch((err) => {
      if (!this.ctrl.signal.aborted) this.onError?.(err);
    }), { once: true });
  }

  static supported(mime) { return !!window.MediaSource && MediaSource.isTypeSupported(mime); }

  aheadSecs() {
    const v = this.video;
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= v.currentTime + 0.5 && v.buffered.end(i) >= v.currentTime) return v.buffered.end(i) - v.currentTime;
    }
    return 0;
  }

  async waitIdle() {
    if (this.sb.updating) await new Promise((r) => this.sb.addEventListener('updateend', r, { once: true }));
  }

  async append(chunk) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.waitIdle();
      try {
        this.sb.appendBuffer(chunk);
        await this.waitIdle();
        return;
      } catch (err) {
        if (err.name !== 'QuotaExceededError') throw err;
        await this.trim(10); // browser buffer full: drop more of what's behind us and retry
      }
    }
  }

  async trim(keep = BEHIND_SECS) {
    const b = this.sb.buffered;
    const cut = this.video.currentTime - keep;
    if (b.length && cut > b.start(0) + 1) {
      await this.waitIdle();
      this.sb.remove(b.start(0), cut);
      await this.waitIdle();
    }
  }

  async run() {
    this.sb = this.ms.addSourceBuffer(this.mime);
    if (this.remaining > 0) this.ms.duration = this.remaining;
    const res = await fetch(this.url, { signal: this.ctrl.signal });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Stream failed (${res.status})`);
    const reader = res.body.getReader();
    let pending = [];
    let pendingBytes = 0;
    const flush = async () => {
      if (!pendingBytes) return;
      const buf = new Uint8Array(pendingBytes);
      let o = 0;
      for (const c of pending) { buf.set(c, o); o += c.length; }
      pending = [];
      pendingBytes = 0;
      await this.append(buf);
    };
    for (;;) {
      while (this.aheadSecs() > AHEAD_SECS && !this.ctrl.signal.aborted) await new Promise((r) => setTimeout(r, 500));
      const { done, value } = await reader.read();
      if (this.ctrl.signal.aborted) return;
      if (done) break;
      pending.push(value);
      pendingBytes += value.length;
      if (pendingBytes > 512 * 1024 || this.video.readyState < 3) await flush();
      if (Math.random() < 0.05) await this.trim();
    }
    await flush();
    await this.waitIdle();
    if (this.ms.readyState === 'open') this.ms.endOfStream();
  }

  abort() {
    this.ctrl.abort();
    URL.revokeObjectURL(this.objectUrl);
  }
}

/** The codecs FFmpeg's output will carry, for MediaSource. */
function outputMime(file, planned, audioIndex) {
  const v = planned.mode === 'transcode' ? 'avc1.640028' : videoCodecString(file.video);
  const a = file.audio.find((x) => x.index === audioIndex) || file.audio[0];
  const ac = !a ? null : planned.audioCopy ? AUDIO_CODECS[a.codec] : 'mp4a.40.2';
  return `video/mp4; codecs="${[v, ac].filter(Boolean).join(', ')}"`;
}

// ---------- subtitles ----------

function parseVtt(text) {
  const ts = (s) => {
    const parts = s.trim().split(':').map(Number);
    return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
  };
  const fmt = (t) => esc(t)
    .replace(/&lt;(\/?)(i|b|u)&gt;/gi, '<$1$2>')
    .replace(/&lt;\/?[a-z][^&]*?&gt;/gi, '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/\n/g, '<br>');
  const cues = [];
  for (const block of text.replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = block.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, rest] = lines[i].split('-->');
    const body = lines.slice(i + 1).join('\n').trim();
    if (!body) continue;
    cues.push({ start: ts(a), end: ts(rest.trim().split(/\s+/)[0]), html: fmt(body) });
  }
  return cues.sort((x, y) => x.start - y.start);
}

const langName = (code) => {
  if (!code) return null;
  try { return new Intl.DisplayNames(['en-GB'], { type: 'language' }).of(code); } catch { return code; }
};

function trackLabel(t, kind) {
  const bits = [langName(t.language) || (kind === 'audio' ? `Track ${t.index}` : 'Unknown')];
  if (kind === 'audio') {
    bits.push(`${nice(t.codec)} ${({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' })[t.channels] || `${t.channels}ch`}`);
  } else {
    if (t.forced) bits.push('forced');
    if (t.sdh) bits.push('SDH');
    if (t.external) bits.push('file');
    if (t.kind === 'image') bits.push('picture');
  }
  const extra = t.title && !/^(sdh|forced)$/i.test(t.title) ? `, ${t.title}` : '';
  return `${bits[0]}${bits.length > 1 ? ` (${bits.slice(1).join(', ')})` : ''}${extra}`;
}

// ---------- the player ----------

export async function openPlayer(root, itemId, params) {
  const item = await api(`/items/${itemId}`);
  if (!item.files?.length) throw new Error('No file to play');
  const file = item.files.find((f) => String(f.id) === params.get('file')) || item.files[0];
  const series = item.series || null;
  const total = file.duration || (item.runtime ? item.runtime * 60 : 0);
  const startAt = params.has('t') ? Number(params.get('t')) : (item.position || 0);

  // preferences
  const prefAudioLang = store.get('audioLang', null);
  const prefSubLang = store.get('subLang', null); // null = off
  // A choice made on the film's page (?audio=2&sub=i3 or sub=off) wins over remembered preferences.
  const askedAudio = params.has('audio') ? file.audio.find((a) => String(a.index) === params.get('audio')) : null;
  const audioPick = askedAudio || (prefAudioLang && file.audio.find((a) => a.language && a.language.startsWith(prefAudioLang.slice(0, 2)))) || file.audio.find((a) => a.default) || file.audio[0];
  const subs = file.subtitles.filter((s) => s.kind !== 'unknown');
  const audioLang = audioPick?.language?.slice(0, 2);
  let subPick = null;
  if (params.has('sub')) subPick = subs.find((s) => s.key === params.get('sub')) || null;
  else {
    if (prefSubLang) subPick = subs.find((s) => (s.language || '').startsWith(prefSubLang) && s.kind === 'text' && !s.forced) || subs.find((s) => (s.language || '').startsWith(prefSubLang) && s.kind === 'text');
    if (!subPick) subPick = subs.find((s) => s.forced && s.kind === 'text' && (!audioLang || (s.language || '').startsWith(audioLang))) || null;
  }

  const settings = await api('/settings').catch(() => ({}));
  const playId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  const srcHeight = file.video?.height || 0;
  // Only offer qualities at or below the file's own resolution.
  const presets = QUALITY_PRESETS.filter((q) => !q.height || (q.height === 2160 ? srcHeight > 2000 : q.height <= Math.max(srcHeight, 480)));
  const state = {
    quality: presets.find((q) => q.key === store.get('quality', 'original')) || presets[0],
    audioIndex: audioPick ? audioPick.index : null,
    sub: subPick,
    cues: [],
    offset: 0,
    plan: null,
    seeking: false,
    nextShown: false,
    nextTimer: null,
    lastReport: 0,
    destroyed: false,
  };

  const title = item.type === 'episode' ? item.title : item.title;
  const subtitle = item.type === 'episode'
    ? `${series?.title || ''}, ${item.seasonNumber === 0 ? 'Special' : `S${item.seasonNumber} E${item.episodeNumber}`}`
    : [item.year, item.runtime ? `${Math.floor(item.runtime / 60)}h ${item.runtime % 60}m` : ''].filter(Boolean).join('  ');

  root.innerHTML = `<div class="player" id="player" data-idle="false">
    <video playsinline preload="auto"></video>
    <div class="player-subs" aria-live="off"></div>
    <div class="player-spinner" hidden><span></span></div>
    <div class="player-error" hidden></div>
    <div class="player-top">
      <button class="pbtn" data-act="exit" aria-label="Back">${icon('back')}</button>
      <div class="player-title"><b>${esc(title)}</b><span>${esc(subtitle)}</span></div>
    </div>
    <button class="player-bigplay" data-act="toggle" aria-label="Play" hidden>${icon('play')}</button>
    <div class="player-bottom">
      <div class="seek">
        <div class="seek-tip" hidden></div>
        <input type="range" class="seek-bar" min="0" max="${Math.max(1, Math.round(total))}" step="1" value="0" aria-label="Seek">
      </div>
      <div class="player-controls">
        <button class="pbtn big" data-act="toggle" aria-label="Play">${icon('play')}</button>
        <button class="pbtn" data-act="rew" aria-label="Back 10 seconds">${icon('rew')}</button>
        <button class="pbtn" data-act="ffw" aria-label="Forward 10 seconds">${icon('ffw')}</button>
        <div class="volume">
          <button class="pbtn" data-act="mute" aria-label="Mute">${icon('vol')}</button>
          <input type="range" class="vol-bar" min="0" max="1" step="0.05" aria-label="Volume">
        </div>
        <span class="player-time"><span class="t-now">0:00</span> / <span class="t-total">${clock(total)}</span></span>
        <span class="spacer"></span>
        ${item.nextEpisodeId ? `<button class="pbtn" data-act="next" aria-label="Next episode">${icon('next')}</button>` : ''}
        <button class="pbtn" data-act="tracks" aria-label="Audio and subtitles" aria-expanded="false">${icon('cc')}</button>
        <button class="pbtn" data-act="full" aria-label="Full screen">${icon('full')}</button>
      </div>
    </div>
    <div class="tracks" hidden></div>
    <div class="upnext" hidden></div>
  </div>`;

  const el = root.querySelector('#player');
  const video = el.querySelector('video');
  const subsEl = el.querySelector('.player-subs');
  const seek = el.querySelector('.seek-bar');
  const tip = el.querySelector('.seek-tip');
  const spinner = el.querySelector('.player-spinner');
  const errorEl = el.querySelector('.player-error');
  const tracksEl = el.querySelector('.tracks');
  const upnext = el.querySelector('.upnext');
  const volBar = el.querySelector('.vol-bar');

  video.volume = store.get('volume', 1);
  video.muted = store.get('muted', false);
  volBar.value = video.volume;

  const now = () => state.offset + (video.currentTime || 0);
  const duration = () => total || (state.plan?.mode === 'direct' && Number.isFinite(video.duration) ? video.duration : 0);

  // ----- loading a source -----
  let loader = null;

  async function load(at, { forceAtLeast } = {}) {
    loader?.abort();
    loader = null;
    const burnIndex = state.sub?.kind === 'image' && !state.sub.external ? state.sub.index : null;
    state.plan = plan(file, { audioIndex: state.audioIndex, burnIndex, forceAtLeast, quality: state.quality.height ? state.quality : null });
    errorEl.hidden = true;
    spinner.hidden = false;
    const wasPaused = state.started && video.paused;
    at = Math.max(0, Math.min(at, Math.max(0, duration() - 2)));
    if (state.plan.mode === 'direct') {
      state.offset = 0;
      video.src = `/media/${file.id}/direct?play=${playId}`;
      video.addEventListener('loadedmetadata', () => { if (at) video.currentTime = at; }, { once: true });
    } else {
      let start = at;
      if (state.plan.mode === 'remux' && at > 0) {
        try { start = (await api(`/files/${file.id}/seek?t=${at.toFixed(2)}`)).start; } catch { start = at; }
      }
      if (state.destroyed) return;
      state.offset = start;
      const qs = new URLSearchParams({ mode: state.plan.mode, start: start.toFixed(3) });
      if (state.audioIndex != null) qs.set('audio', state.audioIndex);
      if (state.plan.audioCopy) qs.set('acopy', '1');
      if (burnIndex != null) qs.set('burn', burnIndex);
      qs.set('play', playId);
      if (state.plan.mode === 'transcode') {
        // With a graphics card converting, keep 4K as 4K; on the CPU, 1080p is the sensible ceiling.
        const ceiling = settings.transcodeAccel && settings.transcodeAccel !== 'cpu' ? 2160 : 1080;
        qs.set('height', state.quality.height || ceiling);
        if (state.quality.bitrate) qs.set('bitrate', state.quality.bitrate);
      }
      const url = `/media/${file.id}/stream?${qs}`;
      const mime = outputMime(file, state.plan, state.audioIndex);
      if (StreamLoader.supported(mime)) {
        loader = new StreamLoader(video, url, mime, duration() ? duration() - start : 0);
        loader.onError = (err) => {
          if (state.plan.mode === 'remux') { load(now(), { forceAtLeast: 'transcode' }); return; }
          spinner.hidden = true;
          errorEl.textContent = err.message;
          errorEl.hidden = false;
        };
        // Stream-copy starts on the keyframe before `at`; jump forward to the exact spot once data arrives.
        if (at - start > 0.3) video.addEventListener('loadedmetadata', () => { video.currentTime = at - start; }, { once: true });
      } else {
        // No MSE (e.g. older iPhones): plain streaming, starting at the keyframe.
        video.src = url;
      }
    }
    if (!wasPaused) video.play().catch(() => showBigPlay(true));
    state.started = true;
    renderTracks();
    report(true); // so "Now playing" shows it straight away, even while it's still buffering
  }

  function seekTo(t) {
    t = Math.max(0, Math.min(t, duration() || t));
    state.nextShown = false;
    hideUpNext();
    if (state.plan.mode === 'direct') { video.currentTime = t; return; }
    const local = t - state.offset;
    // Inside what's already been streamed? Seek locally, no need to restart FFmpeg.
    for (let i = 0; i < video.buffered.length; i++) {
      if (local >= video.buffered.start(i) && local <= video.buffered.end(i) - 0.5) { video.currentTime = local; return; }
    }
    load(t);
  }

  // ----- subtitles -----
  async function setSub(track) {
    const hadBurn = state.sub?.kind === 'image';
    state.sub = track;
    state.cues = [];
    subsEl.innerHTML = '';
    store.set('subLang', track && !track.forced ? (track.language || '').slice(0, 2) || null : null);
    if (track?.kind === 'image' || hadBurn) { load(now()); return; }
    renderTracks();
    if (!track) return;
    try {
      const res = await fetch(`/media/${file.id}/subs/${track.key}.vtt`);
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Subtitles failed to load');
      if (state.sub === track) state.cues = parseVtt(await res.text());
    } catch (err) { flash(err.message); }
  }

  let lastSubHtml = '';
  function drawSubs() {
    const t = now();
    const html = state.cues.filter((c) => c.start <= t && c.end > t).map((c) => `<span>${c.html}</span>`).join('<br>');
    if (html !== lastSubHtml) { subsEl.innerHTML = html; lastSubHtml = html; }
  }

  // ----- tracks menu -----
  function renderTracks() {
    const audioItems = file.audio.map((a) => `<button role="menuitemradio" aria-checked="${a.index === state.audioIndex}" data-audio="${a.index}">${esc(trackLabel(a, 'audio'))}</button>`).join('');
    const subItems = [`<button role="menuitemradio" aria-checked="${!state.sub}" data-sub="">Off</button>`]
      .concat(subs.map((s) => `<button role="menuitemradio" aria-checked="${state.sub?.key === s.key}" data-sub="${s.key}">${esc(trackLabel(s, 'sub'))}</button>`)).join('');
    const qualityItems = presets.length > 1 ? presets.map((q) => `<button role="menuitemradio" aria-checked="${q.key === state.quality.key}" data-quality="${q.key}">${q.height ? `${q.label}, ${mbps(q.bitrate)}` : `Original${srcHeight ? ` (${srcHeight >= 2000 ? '4K' : `${srcHeight}p`}${file.video?.hdr ? ' HDR' : ''}${file.bitrate ? `, ${mbps(file.bitrate / 1000)}` : ''})` : ''}`}</button>`).join('') : '';
    tracksEl.innerHTML = `<div class="tracks-cols">
      ${qualityItems ? `<div><h3>Quality</h3>${qualityItems}</div>` : ''}
      ${file.audio.length > 1 ? `<div><h3>Audio</h3>${audioItems}</div>` : ''}
      <div><h3>Subtitles</h3>${subItems}</div></div>
      <p class="tracks-mode">${esc(state.plan?.reason || '')}</p>`;
    tracksEl.querySelectorAll('[data-audio]').forEach((b) => b.addEventListener('click', () => {
      state.audioIndex = Number(b.dataset.audio);
      const a = file.audio.find((x) => x.index === state.audioIndex);
      if (a?.language) store.set('audioLang', a.language);
      toggleTracks(false);
      load(now());
    }));
    tracksEl.querySelectorAll('[data-quality]').forEach((b) => b.addEventListener('click', () => {
      state.quality = presets.find((q) => q.key === b.dataset.quality) || presets[0];
      store.set('quality', state.quality.key);
      toggleTracks(false);
      load(now());
    }));
    tracksEl.querySelectorAll('[data-sub]').forEach((b) => b.addEventListener('click', () => {
      toggleTracks(false);
      setSub(subs.find((s) => s.key === b.dataset.sub) || null);
    }));
  }
  function toggleTracks(open = tracksEl.hidden) {
    tracksEl.hidden = !open;
    el.querySelector('[data-act="tracks"]').setAttribute('aria-expanded', open);
    if (open) wake(true);
  }

  // ----- controls visibility -----
  let idleTimer;
  function wake(stay = false) {
    el.dataset.idle = 'false';
    clearTimeout(idleTimer);
    if (!stay && !video.paused) idleTimer = setTimeout(() => { if (tracksEl.hidden && !video.paused) el.dataset.idle = 'true'; }, 3000);
  }
  function showBigPlay(show) { el.querySelector('.player-bigplay').hidden = !show; }
  let flashTimer;
  function flash(msg) {
    errorEl.textContent = msg;
    errorEl.hidden = false;
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { errorEl.hidden = true; }, 4000);
  }

  function updatePlayIcons() {
    const playing = !video.paused;
    el.querySelectorAll('[data-act="toggle"]').forEach((b) => {
      b.innerHTML = icon(playing ? 'pause' : 'play');
      b.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    });
    el.querySelector('.player-bigplay').innerHTML = icon('play');
    showBigPlay(!playing && state.started && spinner.hidden);
  }

  function updateTime() {
    const t = now();
    const d = duration();
    if (!state.seeking) {
      seek.value = Math.round(t);
      el.querySelector('.t-now').textContent = clock(t);
    }
    if (d && Number(seek.max) !== Math.round(d)) { seek.max = Math.round(d); el.querySelector('.t-total').textContent = clock(d); }
    let buffered = t;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 1) buffered = Math.max(buffered, state.offset + video.buffered.end(i));
    }
    seek.style.setProperty('--p', `${d ? (Number(seek.value) / d) * 100 : 0}%`);
    seek.style.setProperty('--b', `${d ? Math.min(100, (buffered / d) * 100) : 0}%`);
    if (item.nextEpisodeId && d && d - t < 25 && d - t > 1 && !state.nextShown) showUpNext(false);
  }

  // ----- progress -----
  function report(force = false) {
    const t = now();
    const d = duration();
    if (!d || !state.started) return;
    if (!force && Date.now() - state.lastReport < 10_000) return;
    state.lastReport = Date.now();
    const ua = navigator.userAgent;
    const device = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
    const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
    const body = JSON.stringify({
      position: t, duration: d, playId, paused: video.paused, ended: !!state.destroyed,
      mode: state.plan?.mode, reason: state.plan?.reason, quality: state.quality.height ? `${state.quality.label} ${mbps(state.quality.bitrate)}` : 'Original',
      device: [browser, device].filter(Boolean).join(' on '),
    });
    // keepalive lets this finish even as the page closes
    fetch(`/api/items/${item.id}/progress`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gawp': '1' }, body, keepalive: true }).catch(() => {});
  }

  // ----- up next -----
  let nextItem = null;
  async function showUpNext(fromEnd) {
    state.nextShown = true;
    try { nextItem = nextItem || await api(`/items/${item.nextEpisodeId}`); } catch { return; }
    let n = 10;
    upnext.innerHTML = `<div class="upnext-art">${nextItem.still ? `<img src="${esc(nextItem.still)}" alt="">` : ''}</div>
      <div class="upnext-body"><span class="muted small">Up next</span>
      <b>S${nextItem.seasonNumber} E${nextItem.episodeNumber}  ${esc(nextItem.title)}</b>
      <div class="upnext-btns"><button class="btn primary" data-act="next">Play${fromEnd ? ` in <span class="count">${n}</span>` : ' now'}</button><button class="btn ghost" data-act="dismiss">Hide</button></div></div>`;
    upnext.hidden = false;
    if (fromEnd) {
      clearInterval(state.nextTimer);
      state.nextTimer = setInterval(() => {
        n -= 1;
        const c = upnext.querySelector('.count');
        if (c) c.textContent = n;
        if (n <= 0) { clearInterval(state.nextTimer); goNext(); }
      }, 1000);
    }
  }
  function hideUpNext() { clearInterval(state.nextTimer); upnext.hidden = true; }
  function goNext() { report(true); location.replace(`#/play/${item.nextEpisodeId}?t=0`); }

  // ----- actions -----
  function act(name) {
    switch (name) {
      case 'toggle': if (video.paused) video.play().catch(() => {}); else video.pause(); break;
      case 'rew': seekTo(now() - 10); break;
      case 'ffw': seekTo(now() + 10); break;
      case 'mute': video.muted = !video.muted; break;
      case 'tracks': toggleTracks(); break;
      case 'full': toggleFullscreen(); break;
      case 'next': goNext(); break;
      case 'dismiss': hideUpNext(); break;
      case 'exit': exit(); break;
      default:
    }
  }
  function exit() {
    report(true);
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if (history.length > 1 && !params.has('fromNext')) history.back();
    else location.hash = `#/item/${item.id}`;
  }
  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else {
        await el.requestFullscreen();
        if (matchMedia('(pointer: coarse)').matches) screen.orientation?.lock?.('landscape').catch(() => {});
      }
    } catch { /* iOS Safari: fall back to the video's own fullscreen */ video.webkitEnterFullscreen?.(); }
  }

  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (b) { e.stopPropagation(); act(b.dataset.act); return; }
    if (!tracksEl.hidden && !e.target.closest('.tracks')) { toggleTracks(false); return; }
    if (e.target === video || e.target === subsEl || e.target === el) {
      if (matchMedia('(pointer: coarse)').matches) { el.dataset.idle = el.dataset.idle === 'true' ? 'false' : 'true'; if (el.dataset.idle === 'false') wake(); }
      else act('toggle');
    }
  });
  // Double-tap the left/right of the screen to skip on phones; double-click for fullscreen on desktop.
  let lastTap = 0;
  el.addEventListener('pointerup', (e) => {
    if (e.target !== video && e.target !== subsEl) return;
    const t = Date.now();
    if (t - lastTap < 300) {
      if (e.pointerType === 'touch') { const left = e.clientX < el.clientWidth / 2; seekTo(now() + (left ? -10 : 10)); flash(left ? '−10 seconds' : '+10 seconds'); }
      else toggleFullscreen();
      lastTap = 0;
    } else lastTap = t;
  });
  el.addEventListener('pointermove', () => wake());

  seek.addEventListener('input', () => {
    state.seeking = true;
    el.querySelector('.t-now').textContent = clock(Number(seek.value));
    seek.style.setProperty('--p', `${(Number(seek.value) / (duration() || 1)) * 100}%`);
  });
  seek.addEventListener('change', () => { state.seeking = false; seekTo(Number(seek.value)); });
  seek.addEventListener('pointermove', (e) => {
    const r = seek.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    tip.textContent = clock(x * duration());
    tip.style.left = `${x * 100}%`;
    tip.hidden = false;
  });
  seek.addEventListener('pointerleave', () => { tip.hidden = true; });
  volBar.addEventListener('input', () => { video.volume = Number(volBar.value); video.muted = video.volume === 0; });

  const onKey = (e) => {
    if (e.target.closest?.('input:not([type=range])')) return;
    const k = e.key;
    if (k === ' ' || k === 'k') act('toggle');
    else if (k === 'ArrowLeft' || k === 'j') seekTo(now() - (k === 'j' ? 10 : 5));
    else if (k === 'ArrowRight' || k === 'l') seekTo(now() + (k === 'l' ? 10 : 5));
    else if (k === 'ArrowUp') { video.volume = Math.min(1, video.volume + 0.1); video.muted = false; }
    else if (k === 'ArrowDown') video.volume = Math.max(0, video.volume - 0.1);
    else if (k === 'f') toggleFullscreen();
    else if (k === 'm') act('mute');
    else if (k === 'c') { const t = state.sub ? null : subs.find((s) => s.kind === 'text' && !s.forced) || null; setSub(t); flash(t ? `Subtitles: ${trackLabel(t, 'sub')}` : 'Subtitles off'); }
    else if (k === 'Escape' && !document.fullscreenElement) { if (!tracksEl.hidden) toggleTracks(false); else exit(); }
    else if (k === 'N' && item.nextEpisodeId) goNext();
    else return;
    e.preventDefault();
    wake();
  };
  document.addEventListener('keydown', onKey);
  const onFs = () => {
    const b = el.querySelector('[data-act="full"]');
    b.innerHTML = icon(document.fullscreenElement ? 'unfull' : 'full');
    b.setAttribute('aria-label', document.fullscreenElement ? 'Exit full screen' : 'Full screen');
  };
  document.addEventListener('fullscreenchange', onFs);
  const onHide = () => report(true);
  // Keep the activity page up to date even while paused.
  const beat = setInterval(() => report(true), 20_000);
  window.addEventListener('pagehide', onHide);

  // ----- video events -----
  video.addEventListener('play', () => { updatePlayIcons(); wake(); });
  video.addEventListener('pause', () => { updatePlayIcons(); wake(true); report(true); });
  video.addEventListener('waiting', () => { spinner.hidden = false; showBigPlay(false); });
  video.addEventListener('playing', () => { spinner.hidden = true; updatePlayIcons(); });
  video.addEventListener('canplay', () => { spinner.hidden = true; updatePlayIcons(); });
  video.addEventListener('timeupdate', () => { updateTime(); report(); });
  video.addEventListener('progress', updateTime);
  video.addEventListener('volumechange', () => {
    el.querySelector('[data-act="mute"]').innerHTML = icon(video.muted || video.volume === 0 ? 'mute' : 'vol');
    volBar.value = video.muted ? 0 : video.volume;
    store.set('volume', video.volume);
    store.set('muted', video.muted);
  });
  video.addEventListener('ended', () => {
    report(true);
    if (item.nextEpisodeId) showUpNext(true);
    else updatePlayIcons();
  });
  video.addEventListener('error', () => {
    if (state.destroyed || !video.getAttribute('src') || (loader && video.src !== loader.objectUrl)) return;
    const at = now();
    // Fall back one step: direct → repackage → convert.
    if (state.plan.mode === 'direct') { load(at, { forceAtLeast: 'remux' }); return; }
    if (state.plan.mode === 'remux') { load(at, { forceAtLeast: 'transcode' }); return; }
    spinner.hidden = true;
    errorEl.textContent = 'This video wouldn’t play, even after converting it. The server log may say why.';
    errorEl.hidden = false;
  });

  let raf;
  const loop = () => { drawSubs(); raf = requestAnimationFrame(loop); };
  loop();

  // Lock screen / headphone controls
  if ('mediaSession' in navigator) {
    const art = item.still || item.poster || series?.poster;
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist: item.type === 'episode' ? series?.title || '' : item.year ? String(item.year) : '',
      album: 'Gawp',
      artwork: art ? [{ src: new URL(art, location.href).href, sizes: '500x750' }] : [],
    });
    const ms = navigator.mediaSession;
    ms.setActionHandler('play', () => video.play());
    ms.setActionHandler('pause', () => video.pause());
    ms.setActionHandler('seekbackward', () => seekTo(now() - 10));
    ms.setActionHandler('seekforward', () => seekTo(now() + 10));
    try { ms.setActionHandler('seekto', (d) => seekTo(d.seekTime)); } catch { /* older browsers */ }
    if (item.nextEpisodeId) ms.setActionHandler('nexttrack', goNext);
  }

  await load(startAt > 0 && total && startAt < total - 10 ? startAt : 0);
  if (state.sub) setSub(state.sub);

  // Called by the router when leaving the page.
  return function destroy() {
    state.destroyed = true;
    report(true);
    clearInterval(beat);
    cancelAnimationFrame(raf);
    clearInterval(state.nextTimer);
    clearTimeout(idleTimer);
    loader?.abort();
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('fullscreenchange', onFs);
    window.removeEventListener('pagehide', onHide);
    video.pause();
    video.removeAttribute('src');
    video.load(); // closes the connection, which stops FFmpeg on the server
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = null;
  };
}
