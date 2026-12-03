// Hardware-accelerated conversion: detecting what works, and building FFmpeg command lines.
//
// Accelerators:
//   cpu    — libx264 (always works, slowest)
//   nvenc  — NVIDIA: decode with NVDEC (cuda), scale/tone-map on the GPU, encode with NVENC
//   vaapi  — Intel and AMD: decode, scale and tone-map (Intel) with VA-API, encode with VA-API
// We don't trust what's compiled in: detection runs a short real encode on each.
import fs from 'node:fs';
import { execFile } from 'node:child_process';

export const FFMPEG = process.env.GAWP_FFMPEG || (fs.existsSync('/usr/lib/jellyfin-ffmpeg/ffmpeg') ? '/usr/lib/jellyfin-ffmpeg/ffmpeg' : 'ffmpeg');
export const FFPROBE = process.env.GAWP_FFPROBE || (fs.existsSync('/usr/lib/jellyfin-ffmpeg/ffprobe') ? '/usr/lib/jellyfin-ffmpeg/ffprobe' : 'ffprobe');

export const ACCEL_LABELS = { cpu: 'CPU', nvenc: 'NVIDIA graphics (NVENC)', vaapi: 'Intel/AMD graphics (VA-API)' };

// Codecs the GPUs can usually decode. Anything else is decoded on the CPU and uploaded.
const NVDEC = new Set(['h264', 'hevc', 'vp9', 'av1', 'mpeg2video', 'vc1', 'mpeg4']);
const VAAPI_DEC = new Set(['h264', 'hevc', 'vp9', 'av1', 'mpeg2video', 'vc1']);

function run(args, timeout = 20_000) {
  return new Promise((resolve) => {
    execFile(FFMPEG, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout), err: String(stderr || err?.message || '') });
    });
  });
}

const lastLines = (s, n = 2) => s.trim().split('\n').filter((l) => !/^\s*(Input|Output|Stream|Duration|Metadata|encoder|frame=|\[out#)/.test(l)).slice(-n).join(' ').slice(0, 300);

let cache = null;

/** What's available on this machine. Cached; pass force to re-check. */
export async function detect({ force = false, vaapiDevice = null } = {}) {
  if (cache && !force && (!vaapiDevice || cache.vaapiDevice === vaapiDevice)) return cache;
  const version = (await run(['-hide_banner', '-version'])).out.split('\n')[0] || 'unknown';
  const encoders = (await run(['-hide_banner', '-encoders'])).out;
  const filters = (await run(['-hide_banner', '-filters'])).out;
  const has = (list, name) => new RegExp(`\\s${name}\\s`).test(list);
  const dri = fs.existsSync('/dev/dri') ? fs.readdirSync('/dev/dri').filter((n) => n.startsWith('renderD')).map((n) => `/dev/dri/${n}`) : [];
  const device = vaapiDevice && fs.existsSync(vaapiDevice) ? vaapiDevice : dri[0] || null;
  const nvidiaDev = fs.existsSync('/dev/nvidia0') || fs.existsSync('/dev/nvidiactl');

  const result = {
    version,
    jellyfin: /jellyfin/i.test(version),
    vaapiDevice: device,
    devices: { dri, nvidia: nvidiaDev },
    filters: {
      zscale: has(filters, 'zscale'), tonemap: has(filters, 'tonemap'),
      tonemap_cuda: has(filters, 'tonemap_cuda'), tonemap_vaapi: has(filters, 'tonemap_vaapi'), scale_cuda: has(filters, 'scale_cuda'), scale_vaapi: has(filters, 'scale_vaapi'),
    },
    nvenc: { compiled: has(encoders, 'h264_nvenc'), ok: false, error: null },
    vaapi: { compiled: has(encoders, 'h264_vaapi'), ok: false, lowPower: false, error: null, driver: null },
    checkedAt: new Date().toISOString(),
  };
  const sample = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=1'];

  if (result.nvenc.compiled) {
    const r = await run([...sample, '-c:v', 'h264_nvenc', '-preset', 'p4', '-f', 'null', '-']);
    result.nvenc.ok = r.ok;
    if (!r.ok) result.nvenc.error = nvidiaDev ? lastLines(r.err) : 'No NVIDIA card passed into the container';
  } else result.nvenc.error = 'This FFmpeg was built without NVENC';

  // The usual Unraid snag: the device is there but the container user can't open it.
  if (device) {
    try { fs.accessSync(device, fs.constants.R_OK | fs.constants.W_OK); } catch {
      const gid = (() => { try { return fs.statSync(device).gid; } catch { return null; } })();
      result.vaapi.error = `Gawp can't open ${device}. Add --group-add=${gid ?? '<group id>'} to the container's Extra Parameters`;
      result.vaapi.permission = true;
    }
  }
  if (result.vaapi.compiled && device && !result.vaapi.permission) {
    const base = ['-hide_banner', '-loglevel', 'error', '-init_hw_device', `vaapi=va:${device}`, '-filter_hw_device', 'va',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=1', '-vf', 'format=nv12,hwupload'];
    let r = await run([...base, '-c:v', 'h264_vaapi', '-f', 'null', '-']);
    if (!r.ok) {
      // Newer Intel chips only encode in "low power" mode.
      const lp = await run([...base, '-c:v', 'h264_vaapi', '-low_power', '1', '-f', 'null', '-']);
      if (lp.ok) { r = lp; result.vaapi.lowPower = true; }
    }
    result.vaapi.ok = r.ok;
    if (!r.ok) result.vaapi.error = lastLines(r.err);
    const info = await run(['-hide_banner', '-v', 'verbose', '-init_hw_device', `vaapi=va:${device}`, '-f', 'lavfi', '-i', 'nullsrc=d=0.1', '-f', 'null', '-'], 10_000);
    result.vaapi.driver = (info.err.match(/VAAPI driver: (.+)/) || info.err.match(/Initialised VAAPI connection: version [\d.]+.*\n?.*?driver: (.+)/) || [])[1]?.trim() || null;
  } else if (!result.vaapi.permission) result.vaapi.error = !result.vaapi.compiled ? 'This FFmpeg was built without VA-API' : 'No /dev/dri passed into the container';

  result.best = result.nvenc.ok ? 'nvenc' : result.vaapi.ok ? 'vaapi' : 'cpu';
  cache = result;
  return result;
}

export function cachedDetection() { return cache; }

/** Which accelerator to use, given the setting ('auto' picks the best working one). */
export function chooseAccel(setting, det) {
  if (setting === 'cpu' || !det) return 'cpu';
  if (setting === 'nvenc' || setting === 'vaapi') return det[setting]?.ok ? setting : 'cpu';
  return det.best || 'cpu';
}

/** Sensible bitrate (kbps) for an output height when the person hasn't picked one. */
export function defaultBitrate(height) {
  return height >= 2000 ? 40000 : height >= 1000 ? 12000 : height >= 700 ? 5000 : 2000;
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
// Applied after scaling down, so 4K → 1080p tone-maps a quarter of the pixels (about twice as fast).
const SW_TONEMAP = 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv';

/**
 * Build FFmpeg arguments for one stream.
 * o: { filePath, probe, mode ('remux'|'transcode'), start, audioIndex, audioCopy, burnIndex,
 *      maxHeight, bitrate (kbps, optional), accel, tonemap (bool), det (detection), x264Preset }
 * Returns { args, accel, tonemapped, height }.
 */
export function buildArgs(o) {
  const video = o.probe?.video || {};
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-progress', 'pipe:3', '-stats_period', '2'];
  const isHdr = !!video.hdr;
  let accel = o.mode === 'transcode' ? o.accel || 'cpu' : 'none';
  const srcH = video.height || 1080;
  const height = even(Math.min(o.maxHeight || 1080, srcH));
  const kbps = Math.min(Math.max(500, o.bitrate || defaultBitrate(height)), 120000);
  const srcKbps = o.probe?.bitrate ? Math.round(o.probe.bitrate / 1000) : null;
  const target = srcKbps ? Math.min(kbps, Math.max(1500, srcKbps)) : kbps; // never aim above the source
  const f = o.det?.filters || {};
  let tonemapped = false;

  const input = [];
  if (o.start > 0) input.push('-ss', o.start.toFixed(3));
  input.push('-i', o.filePath);

  // ----- video -----
  let vargs = [];
  if (o.mode !== 'transcode') {
    vargs = ['-map', '0:v:0', '-c:v', 'copy'];
    if (video.codec === 'hevc') vargs.push('-tag:v', 'hvc1');
    args.push(...input);
  } else {
    const wantTonemap = isHdr && o.tonemap !== false;
    const burn = o.burnIndex != null;
    const rate = ['-b:v', `${Math.round(target * 0.8)}k`, '-maxrate', `${target}k`, '-bufsize', `${target * 2}k`];
    const gop = ['-g', '48', '-keyint_min', '48'];

    if (accel === 'nvenc') {
      const gpuDecode = NVDEC.has(video.codec);
      const gpuTonemap = wantTonemap && f.tonemap_cuda;
      if (gpuDecode && !burn && (!wantTonemap || gpuTonemap) && f.scale_cuda) {
        // Everything stays on the GPU.
        args.push('-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda', ...input);
        const chain = [`scale_cuda=w=-2:h=${height}${gpuTonemap ? '' : ':format=nv12'}`];
        if (gpuTonemap) { chain.push('tonemap_cuda=tonemap=bt2390:transfer=bt709:matrix=bt709:primaries=bt709:range=tv:peak=100:desat=0:format=nv12'); tonemapped = true; }
        vargs = ['-map', '0:v:0', '-vf', chain.join(',')];
      } else {
        // Decode on the GPU where possible, do the fiddly bits on the CPU, encode on the GPU.
        if (gpuDecode) args.push('-hwaccel', 'cuda');
        args.push(...input);
        const sw = [];
        if (wantTonemap && f.zscale) { sw.push(SW_TONEMAP); tonemapped = true; }
        if (burn) {
          vargs = ['-filter_complex', `[0:v:0][0:${o.burnIndex}]scale2ref[base][sub];[base][sub]overlay=eof_action=pass,scale=-2:${height}${sw.length ? `,${sw.join(',')}` : ''},format=nv12[v]`, '-map', '[v]'];
        } else {
          vargs = ['-map', '0:v:0', '-vf', [`scale=-2:${height}`, ...sw, 'format=nv12'].join(',')];
        }
      }
      vargs.push('-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', '23', ...rate, '-profile:v', 'high', '-bf', '0', ...gop, '-forced-idr', '1');
    } else if (accel === 'vaapi') {
      const dev = o.det?.vaapiDevice || '/dev/dri/renderD128';
      const gpuDecode = VAAPI_DEC.has(video.codec);
      const gpuTonemap = wantTonemap && f.tonemap_vaapi && video.hdr !== 'Dolby Vision';
      args.push('-init_hw_device', `vaapi=va:${dev}`, '-filter_hw_device', 'va');
      if (gpuDecode && !burn && (!wantTonemap || gpuTonemap)) {
        args.push('-hwaccel', 'vaapi', '-hwaccel_device', 'va', '-hwaccel_output_format', 'vaapi', ...input);
        const chain = [`scale_vaapi=w=-2:h=${height}${gpuTonemap ? '' : ':format=nv12'}`];
        if (gpuTonemap) { chain.push('tonemap_vaapi=format=nv12:t=bt709:m=bt709:p=bt709'); tonemapped = true; }
        vargs = ['-map', '0:v:0', '-vf', chain.join(',')];
      } else {
        if (gpuDecode) args.push('-hwaccel', 'vaapi', '-hwaccel_device', 'va');
        args.push(...input);
        const sw = [];
        if (wantTonemap && f.zscale) { sw.push(SW_TONEMAP); tonemapped = true; }
        if (burn) {
          vargs = ['-filter_complex', `[0:v:0][0:${o.burnIndex}]scale2ref[base][sub];[base][sub]overlay=eof_action=pass,scale=-2:${height}${sw.length ? `,${sw.join(',')}` : ''},format=nv12,hwupload[v]`, '-map', '[v]'];
        } else {
          vargs = ['-map', '0:v:0', '-vf', [`scale=-2:${height}`, ...sw, 'format=nv12', 'hwupload'].join(',')];
        }
      }
      vargs.push('-c:v', 'h264_vaapi', ...(o.det?.vaapi?.lowPower ? ['-low_power', '1'] : []), '-rc_mode', 'VBR', ...rate, '-profile:v', 'high', ...gop);
    } else {
      accel = 'cpu';
      args.push(...input);
      const sw = [];
      if (wantTonemap && f.zscale) { sw.push(SW_TONEMAP); tonemapped = true; }
      if (burn) {
        vargs = ['-filter_complex', `[0:v:0][0:${o.burnIndex}]scale2ref[base][sub];[base][sub]overlay=eof_action=pass,scale=-2:${height}${sw.length ? `,${sw.join(',')}` : ''},format=yuv420p[v]`, '-map', '[v]'];
      } else {
        vargs = ['-map', '0:v:0', '-vf', [`scale=-2:${height}`, ...sw, 'format=yuv420p'].join(',')];
      }
      vargs.push('-c:v', 'libx264', '-preset', o.x264Preset || 'veryfast', '-crf', '22', '-maxrate', `${target}k`, '-bufsize', `${target * 2}k`, '-profile:v', 'high', ...gop, '-sc_threshold', '0');
    }
  }
  args.push(...vargs);

  // ----- audio -----
  if (o.audioIndex != null) args.push('-map', `0:${o.audioIndex}`);
  else args.push('-map', '0:a:0?');
  if (o.audioCopy) args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '192k', '-ac', '2');

  args.push('-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '2000000', 'pipe:1');
  return { args, accel, tonemapped, height: o.mode === 'transcode' ? height : srcH, bitrate: o.mode === 'transcode' ? target : null };
}
