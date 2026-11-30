// ffprobe wrapper. The summary it returns is what the player will use later
// to decide between direct play, remux and transcode.
import { execFile } from 'node:child_process';

const FFPROBE = process.env.TELLY_FFPROBE || 'ffprobe';

export function probeFile(filePath, timeoutMs = 60_000) {
  return new Promise((resolve) => {
    execFile(
      FFPROBE,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve({ error: String(err.message || err).slice(0, 300) });
        try {
          resolve(summarise(JSON.parse(stdout)));
        } catch (e) {
          resolve({ error: 'Could not read ffprobe output' });
        }
      },
    );
  });
}

function summarise(data) {
  const fmt = data.format || {};
  const streams = data.streams || [];
  const lang = (s) => s.tags?.language && s.tags.language !== 'und' ? s.tags.language : null;
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const out = {
    container: fmt.format_name || null,
    duration: fmt.duration ? Math.round(Number(fmt.duration)) : null,
    bitrate: fmt.bit_rate ? Number(fmt.bit_rate) : null,
    video: null,
    audio: [],
    subtitles: [],
  };
  if (v) {
    const transfer = v.color_transfer || '';
    let hdr = null;
    if (transfer === 'smpte2084') hdr = 'HDR10';
    if (transfer === 'arib-std-b67') hdr = 'HLG';
    if ((v.side_data_list || []).some((d) => /dovi|dolby/i.test(d.side_data_type || ''))) hdr = 'Dolby Vision';
    out.video = {
      codec: v.codec_name,
      profile: v.profile || null,
      width: v.width,
      height: v.height,
      bitDepth: v.bits_per_raw_sample ? Number(v.bits_per_raw_sample) : (/10/.test(v.pix_fmt || '') ? 10 : 8),
      pixFmt: v.pix_fmt || null,
      fps: fps(v.avg_frame_rate || v.r_frame_rate),
      hdr,
    };
  }
  for (const s of streams) {
    if (s.codec_type === 'audio') {
      out.audio.push({
        index: s.index, codec: s.codec_name, profile: s.profile || null, channels: s.channels,
        layout: s.channel_layout || null, language: lang(s), title: s.tags?.title || null,
        default: !!s.disposition?.default,
      });
    } else if (s.codec_type === 'subtitle') {
      out.subtitles.push({
        index: s.index, codec: s.codec_name, language: lang(s), title: s.tags?.title || null,
        forced: !!s.disposition?.forced, default: !!s.disposition?.default,
      });
    }
  }
  return out;
}

function fps(rate) {
  if (!rate || rate === '0/0') return null;
  const [n, d] = rate.split('/').map(Number);
  return d ? Math.round((n / d) * 1000) / 1000 : n;
}

/** "1080p" style label from a probe summary. */
export function resolutionLabel(probe) {
  const w = probe?.video?.width;
  const h = probe?.video?.height;
  if (!w || !h) return null;
  if (w >= 3200 || h >= 2000) return '4K';
  if (w >= 1800 || h >= 1000) return '1080p';
  if (w >= 1200 || h >= 700) return '720p';
  if (h >= 540) return '576p';
  return 'SD';
}
