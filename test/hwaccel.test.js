import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildArgs, chooseAccel, defaultBitrate } from '../src/hwaccel.js';

const det = {
  vaapiDevice: '/dev/dri/renderD128',
  filters: { zscale: true, tonemap: true, tonemap_cuda: true, tonemap_vaapi: true, scale_cuda: true, scale_vaapi: true },
  nvenc: { ok: true }, vaapi: { ok: true, lowPower: false }, best: 'nvenc',
};
const hevcHdr = { bitrate: 60_000_000, video: { codec: 'hevc', width: 3840, height: 2160, bitDepth: 10, hdr: 'HDR10' }, audio: [] };
const h264 = { bitrate: 8_000_000, video: { codec: 'h264', width: 1920, height: 1080, bitDepth: 8 }, audio: [] };
const mpeg2 = { video: { codec: 'mpeg2video', width: 720, height: 576 }, audio: [] };
const base = { filePath: '/m/f.mkv', mode: 'transcode', start: 0, audioIndex: null, audioCopy: false, burnIndex: null, maxHeight: 1080, det };
const s = (r) => r.args.join(' ');

test('remux copies the picture', () => {
  const r = buildArgs({ ...base, probe: hevcHdr, mode: 'remux', accel: 'nvenc' });
  assert.match(s(r), /-c:v copy -tag:v hvc1/);
  assert.equal(r.accel, 'none');
});

test('NVIDIA: everything on the GPU, with GPU tone-mapping', () => {
  const r = buildArgs({ ...base, probe: hevcHdr, accel: 'nvenc' });
  assert.match(s(r), /-hwaccel cuda -hwaccel_output_format cuda -i/);
  assert.match(s(r), /scale_cuda=w=-2:h=1080,tonemap_cuda=/);
  assert.match(s(r), /-c:v h264_nvenc/);
  assert.equal(r.tonemapped, true);
});

test('NVIDIA without tonemap_cuda falls back to CPU tone-mapping but still encodes on the GPU', () => {
  const r = buildArgs({ ...base, probe: hevcHdr, accel: 'nvenc', det: { ...det, filters: { ...det.filters, tonemap_cuda: false } } });
  assert.doesNotMatch(s(r), /hwaccel_output_format/);
  assert.match(s(r), /zscale=t=linear.*tonemap=tonemap=hable/);
  assert.match(s(r), /-c:v h264_nvenc/);
});

test('Intel/AMD: VA-API scale and tone-map, low power when needed', () => {
  const r = buildArgs({ ...base, probe: hevcHdr, accel: 'vaapi', det: { ...det, vaapi: { ok: true, lowPower: true } } });
  assert.match(s(r), /-init_hw_device vaapi=va:\/dev\/dri\/renderD128 -filter_hw_device va -hwaccel vaapi -hwaccel_device va -hwaccel_output_format vaapi/);
  assert.match(s(r), /scale_vaapi=w=-2:h=1080,tonemap_vaapi=format=nv12/);
  assert.match(s(r), /-c:v h264_vaapi -low_power 1/);
});

test('codec the GPU can’t decode: decode on the CPU, upload, encode on the GPU', () => {
  const r = buildArgs({ ...base, probe: { ...mpeg2, video: { ...mpeg2.video, codec: 'msmpeg4v3' } }, accel: 'vaapi' });
  assert.doesNotMatch(s(r), /-hwaccel vaapi/);
  assert.match(s(r), /format=nv12,hwupload/);
});

test('picture subtitles are drawn on, whichever accelerator', () => {
  for (const accel of ['cpu', 'nvenc', 'vaapi']) {
    const r = buildArgs({ ...base, probe: h264, accel, burnIndex: 4 });
    assert.match(s(r), /\[0:v:0\]\[0:4\]scale2ref\[base\]\[sub\];\[base\]\[sub\]overlay/, accel);
    assert.match(s(r), /-map \[v\]/, accel);
  }
});

test('CPU: libx264, tone-mapping, never upscales, bitrate capped at the source', () => {
  const r = buildArgs({ ...base, probe: hevcHdr, accel: 'cpu', maxHeight: 720, x264Preset: 'faster' });
  assert.match(s(r), /zscale=t=linear/);
  assert.match(s(r), /scale=-2:720,zscale=t=linear.*format=yuv420p/);
  assert.match(s(r), /-c:v libx264 -preset faster/);
  const small = buildArgs({ ...base, probe: { bitrate: 2_000_000, video: { codec: 'h264', width: 1280, height: 720 } }, accel: 'cpu', maxHeight: 2160, bitrate: 40000 });
  assert.equal(small.height, 720);
  assert.equal(small.bitrate, 2000);
});

test('tone-mapping can be turned off', () => {
  const r = buildArgs({ ...base, probe: hevcHdr, accel: 'cpu', tonemap: false });
  assert.doesNotMatch(s(r), /zscale/);
  assert.equal(r.tonemapped, false);
});

test('choosing an accelerator', () => {
  assert.equal(chooseAccel('auto', det), 'nvenc');
  assert.equal(chooseAccel('vaapi', det), 'vaapi');
  assert.equal(chooseAccel('vaapi', { ...det, vaapi: { ok: false } }), 'cpu');
  assert.equal(chooseAccel('cpu', det), 'cpu');
  assert.equal(defaultBitrate(2160), 40000);
  assert.equal(defaultBitrate(720), 5000);
});
