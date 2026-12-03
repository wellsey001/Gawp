// Playback: direct file streaming, on-the-fly remux/transcode with FFmpeg, subtitles to WebVTT.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';

import { FFMPEG, FFPROBE, buildArgs } from './hwaccel.js';
const MAX_TRANSCODES = Number(process.env.GAWP_MAX_TRANSCODES || 3);

export const TEXT_SUB_CODECS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text', 'microdvd', 'subviewer', 'jacosub', 'sami', 'realtext', 'stl']);
export const IMAGE_SUB_CODECS = new Set(['hdmv_pgs_subtitle', 'pgssub', 'dvd_subtitle', 'dvdsub', 'dvb_subtitle', 'dvbsub', 'xsub']);
const SIDECAR_EXT = new Set(['.srt', '.vtt', '.ass', '.ssa']);

const CONTENT_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.ogv': 'video/ogg' };

/** Running FFmpeg processes, so we can cap them and show them later in an activity page. */
export const sessions = new Map();
let nextSession = 1;

// ---------- direct play ----------

/** Serve the file as-is with HTTP range support, so the browser can seek natively. */
export function directStream(req, res, filePath) {
  let st;
  try { st = fs.statSync(filePath); } catch { res.writeHead(404); return res.end(); }
  const total = st.size;
  const type = CONTENT_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  let start = 0;
  let end = total - 1;
  let status = 200;
  if (m && (m[1] || m[2])) {
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), total - 1); }
    else start = Math.max(0, total - Number(m[2]));
    if (start >= total || start > end) {
      res.writeHead(416, { 'content-range': `bytes */${total}` });
      return res.end();
    }
    status = 206;
    headers['content-range'] = `bytes ${start}-${end}/${total}`;
  }
  headers['content-length'] = end - start + 1;
  res.writeHead(status, headers);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 256 * 1024 });
  stream.on('error', () => res.destroy());
  req.on('close', () => stream.destroy());
  stream.pipe(res);
}

// ---------- seeking ----------

/**
 * Find the last video keyframe at or before `t`. Stream-copy can only start on a keyframe,
 * so we start there and tell the player the real start time — that keeps the clock and subtitles exact.
 */
export function findKeyframe(filePath, t) {
  if (!(t > 0)) return Promise.resolve(0);
  const probe = (windowSecs) => new Promise((resolve) => {
    execFile(FFPROBE, [
      '-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey',
      '-show_entries', 'frame=pts_time,pkt_dts_time,best_effort_timestamp_time',
      '-read_intervals', `${Math.max(0, t - windowSecs)}%${t + 0.05}`,
      '-of', 'csv=p=0', filePath,
    ], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      const times = stdout.split('\n')
        .map((l) => l.split(',').map(Number).find((n) => Number.isFinite(n)))
        .filter((n) => Number.isFinite(n) && n <= t + 0.05);
      resolve(times.length ? Math.max(...times) : null);
    });
  });
  return probe(12).then((k) => (k !== null ? k : probe(60))).then((k) => (k !== null ? k : t));
}

// ---------- remux / transcode ----------

/**
 * Stream fragmented MP4 from FFmpeg.
 *   mode 'remux'     — copy video (cheap: no re-encoding), audio copied or converted to AAC
 *   mode 'transcode' — re-encode video to H.264 (for codecs the browser can't play, or to burn in picture subtitles)
 */
/**
 * Stream fragmented MP4 from FFmpeg.
 *   mode 'remux'     — copy video (cheap: no re-encoding), audio copied or converted to AAC
 *   mode 'transcode' — re-encode video to H.264 on the GPU or CPU (codecs the browser can't play,
 *                      a lower quality, HDR to SDR, or picture subtitles to draw on)
 * If a hardware conversion fails before sending anything, it quietly retries on the CPU.
 */
export function ffmpegStream(req, res, opts) {
  const { filePath, mode, log = console.log } = opts;
  const limit = Number(opts.maxTranscodes || MAX_TRANSCODES);
  const transcodes = [...sessions.values()].filter((s) => s.mode === 'transcode').length;
  if (mode === 'transcode' && transcodes >= limit) {
    res.writeHead(503, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: `Already converting ${transcodes} videos. Stop one and try again.` }));
  }
  let closed = false;
  let current = null;
  const stop = () => { closed = true; if (current && current.exitCode === null) current.kill('SIGKILL'); };
  req.on('close', stop);
  res.on('close', stop);

  const attempt = (accel) => {
    const built = buildArgs({ ...opts, accel });
    const proc = spawn(FFMPEG, built.args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    current = proc;
    const id = nextSession++;
    const session = {
      id, mode, accel: built.accel, tonemapped: built.tonemapped, height: built.height, bitrate: built.bitrate,
      file: path.basename(filePath), start: opts.start || 0, startedAt: Date.now(), proc,
      playId: opts.playId || null, userId: opts.userId || null, fps: null, speed: null, outTime: 0,
    };
    sessions.set(id, session);
    let stderr = '';
    let sent = false;
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    // -progress gives key=value lines every couple of seconds: how fast we're converting.
    let buf = '';
    proc.stdio[3].on('data', (d) => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) {
        const [k, v] = l.split('=');
        if (k === 'fps') session.fps = Number(v) || null;
        else if (k === 'speed') session.speed = parseFloat(v) || null;
        else if (k === 'out_time_us') session.outTime = Number(v) / 1e6 || session.outTime;
      }
    });
    proc.stdout.on('data', (chunk) => {
      if (!sent) {
        sent = true;
        res.writeHead(200, { 'content-type': 'video/mp4', 'cache-control': 'no-store', 'x-gawp-mode': mode, 'x-gawp-accel': built.accel });
      }
      if (!res.write(chunk)) { proc.stdout.pause(); res.once('drain', () => proc.stdout.resume()); }
    });
    proc.on('error', (err) => { log(`ffmpeg failed to start: ${err.message}`); });
    proc.on('close', (code, signal) => {
      sessions.delete(id);
      if (closed) return res.end();
      if (code && !signal) {
        const why = stderr.trim().split('\n').slice(-3).join(' | ');
        if (!sent && built.accel !== 'cpu' && built.accel !== 'none') {
          log(`${built.accel} conversion failed for ${path.basename(filePath)}, trying the CPU: ${why}`);
          opts.onFallback?.(built.accel, why);
          return attempt('cpu');
        }
        log(`ffmpeg (${mode}/${built.accel}) exited ${code} for ${path.basename(filePath)}: ${why}`);
        if (!sent) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'Conversion failed. The server log says why.' })); }
      }
      res.end();
    });
  };
  attempt(mode === 'transcode' ? opts.accel || 'cpu' : 'none');
}

// ---------- subtitles ----------

export const LANG_WORDS = { english: 'en', eng: 'en', en: 'en', french: 'fr', fre: 'fr', fra: 'fr', german: 'de', ger: 'de', deu: 'de', spanish: 'es', spa: 'es', italian: 'it', ita: 'it', dutch: 'nl', dut: 'nl', nld: 'nl', portuguese: 'pt', por: 'pt', polish: 'pl', pol: 'pl', swedish: 'sv', swe: 'sv', japanese: 'ja', jpn: 'ja', korean: 'ko', kor: 'ko', chinese: 'zh', chi: 'zh', zho: 'zh', russian: 'ru', rus: 'ru', arabic: 'ar', ara: 'ar', danish: 'da', dan: 'da', norwegian: 'no', nor: 'no', finnish: 'fi', fin: 'fi', welsh: 'cy', wel: 'cy', cym: 'cy', irish: 'ga', gle: 'ga' };

/** .srt / .vtt / .ass files next to the video: "Movie (2010).en.forced.srt" */
export function sidecarSubtitles(videoPath) {
  const dir = path.dirname(videoPath);
  const base = path.basename(videoPath, path.extname(videoPath));
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return []; }
  return entries
    .filter((n) => SIDECAR_EXT.has(path.extname(n).toLowerCase()) && n.toLowerCase().startsWith(base.toLowerCase()))
    .sort()
    .map((name, i) => {
      const middle = name.slice(base.length, -path.extname(name).length).toLowerCase();
      const tokens = middle.split(/[._\s-]+/).filter(Boolean);
      const lang = tokens.map((t) => LANG_WORDS[t] || (/^[a-z]{2}$/.test(t) ? t : null)).find(Boolean) || null;
      return {
        key: `x${i}`,
        external: true,
        path: path.join(dir, name),
        codec: path.extname(name).slice(1).toLowerCase(),
        language: lang,
        forced: tokens.includes('forced'),
        sdh: tokens.includes('sdh') || tokens.includes('cc') || tokens.includes('hi'),
        title: null,
        kind: 'text',
      };
    });
}

/** All subtitle tracks for a file: embedded ones from the probe plus sidecar files. */
export function subtitleTracks(file, probe) {
  const embedded = (probe?.subtitles || []).map((s) => ({
    key: `i${s.index}`,
    index: s.index,
    codec: s.codec,
    language: s.language,
    title: s.title,
    forced: s.forced,
    default: s.default,
    sdh: /sdh|hearing/i.test(s.title || ''),
    kind: TEXT_SUB_CODECS.has(s.codec) ? 'text' : IMAGE_SUB_CODECS.has(s.codec) ? 'image' : 'unknown',
  }));
  return [...sidecarSubtitles(file.path).map(({ path: _p, ...rest }) => rest), ...embedded];
}

const vttInflight = new Map();

function runFfmpeg(args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(FFMPEG, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ err, stderr }));
  });
}

const SUB_FORMATS = { vtt: 'webvtt', srt: 'srt', ass: 'ass', ssa: 'ass' };

/** Convert a subtitle track to WebVTT (cached on disk — embedded tracks need a full read of the file). */
export function subtitleVtt(file, key, cacheDir) { return subtitleFile(file, key, cacheDir, 'vtt'); }

/** Convert a subtitle track to vtt, srt or ass (for Jellyfin apps), cached on disk. */
export async function subtitleFile(file, key, cacheDir, ext = 'vtt') {
  if (!SUB_FORMATS[ext]) throw Object.assign(new Error('Unsupported subtitle format'), { status: 400 });
  const dest = path.join(cacheDir, 'subs', `${file.id}-${key}-${file.mtime}.${ext}`);
  if (fs.existsSync(dest)) return dest;
  if (vttInflight.has(dest)) return vttInflight.get(dest);
  const job = (async () => {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    let input;
    let map;
    if (key.startsWith('x')) {
      const side = sidecarSubtitles(file.path).find((s) => s.key === key);
      if (!side) throw Object.assign(new Error('Subtitle not found'), { status: 404 });
      input = side.path;
      map = '0:0';
    } else {
      input = file.path;
      map = `0:${Number(key.slice(1))}`;
    }
    let r = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-i', input, '-map', map, '-f', SUB_FORMATS[ext], tmp], 10 * 60_000);
    if (r.err && key.startsWith('x')) {
      // Old .srt files are often Windows-1252 rather than UTF-8
      r = await runFfmpeg(['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-sub_charenc', 'CP1252', '-i', input, '-map', map, '-f', SUB_FORMATS[ext], tmp], 60_000);
    }
    if (r.err) {
      await fsp.rm(tmp, { force: true });
      throw Object.assign(new Error(`Couldn't read those subtitles: ${String(r.stderr || r.err.message).trim().split('\n').pop()}`), { status: 422 });
    }
    await fsp.rename(tmp, dest);
    return dest;
  })().finally(() => vttInflight.delete(dest));
  vttInflight.set(dest, job);
  return job;
}
