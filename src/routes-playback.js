// Playback settings (hardware acceleration), and what everyone is watching right now.
import { getSetting, setSetting } from './db.js';
import { detect, cachedDetection, chooseAccel, ACCEL_LABELS } from './hwaccel.js';
import { sessions } from './playback.js';
import { currentUser } from './auth.js';

/** playId → what the player last told us. Forgotten after 45 seconds without a report. */
const nowPlaying = new Map();
let lastFallback = null;

export function playbackOptions(db) {
  const det = cachedDetection();
  return {
    det,
    accel: chooseAccel(getSetting(db, 'hw_accel', process.env.GAWP_HW_ACCEL || 'auto'), det),
    tonemap: getSetting(db, 'tonemap', true),
    x264Preset: getSetting(db, 'x264_preset', process.env.GAWP_X264_PRESET || 'veryfast'),
    maxTranscodes: getSetting(db, 'max_transcodes', Number(process.env.GAWP_MAX_TRANSCODES || 3)),
    onFallback: (accel, why) => { lastFallback = { accel, why, at: new Date().toISOString() }; },
  };
}

export function reportPlaying(db, item, body) {
  const id = String(body.playId || '').slice(0, 64);
  if (!id) return;
  const u = currentUser();
  const series = item.series_id ? db.prepare('SELECT title FROM items WHERE id = ?').get(item.series_id)?.title : null;
  nowPlaying.set(id, {
    playId: id, userId: u?.id, user: u?.username, itemId: item.id, type: item.type,
    title: series ? `${series}: ${item.title}` : item.title, episode: item.type === 'episode' ? `S${item.season_number} E${item.episode_number}` : null,
    position: Number(body.position) || 0, duration: Number(body.duration) || null, paused: !!body.paused,
    mode: ['direct', 'remux', 'transcode'].includes(body.mode) ? body.mode : null, reason: String(body.reason || '').slice(0, 200),
    quality: String(body.quality || '').slice(0, 40), device: String(body.device || '').slice(0, 80), updatedAt: Date.now(),
  });
  if (body.ended) nowPlaying.delete(id);
}

export function registerPlaybackRoutes({ route, db, ctx, HttpError }) {
  const settingsOut = async (force = false) => {
    const det = await detect({ force, vaapiDevice: getSetting(db, 'vaapi_device', null) });
    const o = playbackOptions(db);
    return {
      hwAccel: getSetting(db, 'hw_accel', process.env.GAWP_HW_ACCEL || 'auto'),
      using: o.accel, usingLabel: ACCEL_LABELS[o.accel],
      tonemap: o.tonemap, x264Preset: o.x264Preset, maxTranscodes: o.maxTranscodes, vaapiDevice: getSetting(db, 'vaapi_device', null),
      detection: det, lastFallback,
    };
  };

  route('GET', '/api/playback/settings', () => settingsOut());
  route('POST', '/api/playback/detect', () => settingsOut(true));
  route('PUT', '/api/playback/settings', async ({ body }) => {
    if (['auto', 'cpu', 'nvenc', 'vaapi'].includes(body.hwAccel)) setSetting(db, 'hw_accel', body.hwAccel);
    if (typeof body.tonemap === 'boolean') setSetting(db, 'tonemap', body.tonemap);
    if (['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium'].includes(body.x264Preset)) setSetting(db, 'x264_preset', body.x264Preset);
    if (Number.isInteger(body.maxTranscodes) && body.maxTranscodes >= 1 && body.maxTranscodes <= 20) setSetting(db, 'max_transcodes', body.maxTranscodes);
    if (typeof body.vaapiDevice === 'string') {
      const v = body.vaapiDevice.trim();
      if (v && !/^\/dev\/dri\/renderD\d+$/.test(v)) throw new HttpError(400, 'That should look like /dev/dri/renderD128');
      setSetting(db, 'vaapi_device', v || null);
      return settingsOut(true);
    }
    return settingsOut();
  });

  route('GET', '/api/activity', () => {
    for (const [k, v] of nowPlaying) if (Date.now() - v.updatedAt > 45_000) nowPlaying.delete(k);
    const conv = [...sessions.values()];
    return {
      playing: [...nowPlaying.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((p) => {
        const s = conv.find((x) => x.playId === p.playId);
        const item = db.prepare('SELECT still, poster, backdrop, id, series_id FROM items WHERE id = ?').get(p.itemId);
        const art = item?.still ? `/images/${item.id}/still` : item?.series_id ? `/images/${item.series_id}/backdrop` : item?.backdrop ? `/images/${item.id}/backdrop` : null;
        return {
          ...p, art,
          conversion: s ? { mode: s.mode, accel: s.accel, accelLabel: ACCEL_LABELS[s.accel] || null, speed: s.speed, fps: s.fps, height: s.height, bitrate: s.bitrate, tonemapped: s.tonemapped } : null,
        };
      }),
      // FFmpeg running for something nobody's reported on (e.g. a just-closed tab)
      orphans: conv.filter((s) => !s.playId || !nowPlaying.has(s.playId)).map((s) => ({ id: s.id, file: s.file, mode: s.mode, accel: s.accel, speed: s.speed })),
      using: playbackOptions(db).accel,
      lastFallback,
    };
  });

  route('POST', '/api/activity/:playId/stop', ({ params }) => {
    let n = 0;
    for (const s of sessions.values()) if (s.playId === params.playId || String(s.id) === params.playId) { s.proc.kill('SIGKILL'); n++; }
    nowPlaying.delete(params.playId);
    return { stopped: n };
  });
}
