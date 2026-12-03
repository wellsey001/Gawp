import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qualityKey, evaluate, rankReleases, rank, preferredScore } from '../src/quality.js';
import { parseQuality } from '../src/parser.js';

const key = (t) => qualityKey(parseQuality(t), t);
const HD = { name: 'HD', qualities: ['Bluray-1080p', 'WEBDL-1080p', 'WEBRip-1080p', 'HDTV-1080p', 'Bluray-720p', 'WEBDL-720p', 'HDTV-720p'], cutoff: 'WEBDL-1080p', upgrades: true, mustContain: '', mustNotContain: '', preferred: '', minSeeders: 1 };
const matrix = { kind: 'movie', titles: ['The Matrix'], year: 1999, tmdbId: 603 };
const rel = (title, extra = {}) => ({ title, guid: title, protocol: 'torrent', seeders: 50, size: 8e9, ...extra });

test('quality keys', () => {
  assert.equal(key('The.Matrix.1999.1080p.BluRay.x264'), 'Bluray-1080p');
  assert.equal(key('Film.2020.2160p.WEB-DL.DV.HEVC'), 'WEBDL-2160p');
  assert.equal(key('Film.2020.1080p.WEB.H264'), 'WEBDL-1080p');
  assert.equal(key('Film 2020 1080p BluRay REMUX AVC'), 'Remux-1080p');
  assert.equal(key('Film.2020.720p.HDTV.x264'), 'HDTV-720p');
  assert.equal(key('Film.2020.DVDRip.XviD'), 'DVD');
  assert.equal(key('Film.2023.HDCAM.x264'), 'CAM');
  assert.equal(key('Film.2023.1080p.HDTS.x264'), 'CAM');
  assert.equal(key('Film.2020.1080p.x264-GRP'), 'HDTV-1080p');
});

test('right film accepted, wrong ones rejected with reasons', () => {
  assert.equal(evaluate(rel('The.Matrix.1999.1080p.BluRay.x264-GRP'), matrix, HD).accepted, true);
  assert.match(evaluate(rel('The.Matrix.Reloaded.2003.1080p.BluRay'), matrix, HD).reasons[0], /Not The Matrix/);
  assert.match(evaluate(rel('The.Matrix.2021.1080p.WEB-DL'), matrix, HD).reasons[0], /Wrong year/);
  assert.match(evaluate(rel('The.Matrix.1999.2160p.UHD.BluRay'), matrix, HD).reasons.join(), /isn’t in the “HD” profile/);
  assert.match(evaluate(rel('The.Matrix.1999.1080p.BluRay', { seeders: 0 }), matrix, HD).reasons.join(), /No seeders/);
  assert.match(evaluate(rel('The.Matrix.1999.1080p.BluRay', { size: 5e7 }), matrix, HD).reasons.join(), /Suspiciously small/);
});

test('ids beat title matching', () => {
  assert.equal(evaluate(rel('Matrix 1999 1080p WEB-DL', { tmdbId: 603 }), { ...matrix, titles: ['The Matrix'] }, HD).accepted, true);
  assert.match(evaluate(rel('The.Matrix.1999.1080p.WEB-DL', { tmdbId: 999 }), matrix, HD).reasons.join(), /different film/);
});

test('upgrades stop at the cutoff', () => {
  const has720 = { existingRank: rank('WEBDL-720p') };
  assert.equal(evaluate(rel('The.Matrix.1999.1080p.BluRay'), matrix, HD, has720).accepted, true);
  assert.match(evaluate(rel('The.Matrix.1999.720p.HDTV'), matrix, HD, has720).reasons.join(), /Not better/);
  assert.match(evaluate(rel('The.Matrix.1999.1080p.BluRay'), matrix, HD, { existingRank: rank('WEBDL-1080p') }).reasons.join(), /meets the cutoff/);
});

test('episodes and packs', () => {
  const bb = { kind: 'episode', titles: ['Breaking Bad'], season: 2, episodes: [3] };
  assert.equal(evaluate(rel('Breaking.Bad.S02E03.720p.WEB-DL', { size: 1e9 }), bb, HD).accepted, true);
  assert.match(evaluate(rel('Breaking.Bad.S02E04.720p.WEB-DL', { size: 1e9 }), bb, HD).reasons.join(), /Wrong episode/);
  assert.match(evaluate(rel('Breaking.Bad.S02.720p.WEB-DL', { size: 1e10 }), bb, HD).reasons.join(), /Whole-season pack/);
  const pack = { kind: 'season', titles: ['Breaking Bad'], season: 2, episodes: [1, 2, 3, 4] };
  const p = evaluate(rel('Breaking.Bad.S02.720p.WEB-DL', { size: 1e10 }), pack, HD);
  assert.equal(p.accepted, true);
  assert.deepEqual(p.covers, [1, 2, 3, 4]);
  assert.match(evaluate(rel('Better.Call.Saul.S02E03.720p.WEB-DL'), bb, HD).reasons.join(), /Not Breaking Bad/);
});

test('words and preferences', () => {
  const p = { ...HD, mustNotContain: 'x265, HDR', preferred: 'REMUX = 5\nAMZN = 20\nYIFY = -50' };
  assert.match(evaluate(rel('The.Matrix.1999.1080p.BluRay.x265'), matrix, p).reasons.join(), /Contains “x265”/);
  assert.equal(preferredScore('Film.2020.1080p.AMZN.WEB-DL', p.preferred), 20);
  assert.equal(preferredScore('Film.2020.1080p.BluRay.YIFY', p.preferred), -50);
});

test('ranking prefers quality, then preferred words, then seeders', () => {
  const list = [
    evaluate(rel('The.Matrix.1999.720p.BluRay', { seeders: 900 }), matrix, HD),
    evaluate(rel('The.Matrix.1999.1080p.WEB-DL', { seeders: 5 }), matrix, HD),
    evaluate(rel('The.Matrix.1999.1080p.BluRay', { seeders: 40 }), matrix, HD),
    evaluate(rel('The.Matrix.1999.1080p.BluRay.PROPER', { seeders: 10 }), matrix, HD),
    evaluate(rel('The.Matrix.Reloaded.2003.1080p.BluRay', { seeders: 5000 }), matrix, HD),
  ];
  assert.deepEqual(rankReleases(list).map((r) => r.title), [
    'The.Matrix.1999.1080p.BluRay.PROPER', 'The.Matrix.1999.1080p.BluRay', 'The.Matrix.1999.1080p.WEB-DL', 'The.Matrix.1999.720p.BluRay', 'The.Matrix.Reloaded.2003.1080p.BluRay',
  ]);
});
