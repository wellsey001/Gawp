import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/db.js';
import { mapQuality, mapProfile, formatToTerm } from '../src/arr.js';
import { normaliseSource } from '../src/lists.js';
import { messageFor } from '../src/notify.js';
import { evaluate, profileFromRow } from '../src/quality.js';
import { parseEpisode } from '../src/parser.js';

test('a fresh database runs every migration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gawp-'));
  const db = openDatabase(dir);
  for (const t of ['pending_releases', 'notifications', 'lists', 'list_exclusions']) assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t), t);
  db.close();
  fs.rmSync(dir, { recursive: true });
});

test('Sonarr and Radarr quality names', () => {
  assert.equal(mapQuality('Bluray-1080p Remux'), 'Remux-1080p');
  assert.equal(mapQuality('Remux-2160p'), 'Remux-2160p');
  assert.equal(mapQuality('WEBDL-1080p'), 'WEBDL-1080p');
  assert.equal(mapQuality('WEBRip-480p'), 'SDTV');
  assert.equal(mapQuality('Bluray-576p'), 'DVD');
  assert.equal(mapQuality('CAM'), null);
});

test('profiles: groups, cutoff and custom formats', () => {
  const q = (id, name) => ({ quality: { id, name }, allowed: true, items: [] });
  const p = mapProfile({ name: 'HD', cutoff: 1001, upgradeAllowed: true,
    items: [{ id: 1001, name: 'WEB', allowed: true, items: [q(3, 'WEBDL-1080p'), q(15, 'WEBRip-1080p')] }, q(7, 'Bluray-1080p')],
    formatItems: [{ format: 1, score: 25 }, { format: 2, score: -10000 }] },
  [{ id: 1, name: 'Repack', specifications: [{ implementation: 'ReleaseTitleSpecification', fields: [{ name: 'value', value: '\\bRepack\\b' }] }] },
    { id: 2, name: 'BR-DISK', specifications: [{ implementation: 'ReleaseTitleSpecification', fields: [{ name: 'value', value: '\\bBDISO\\b' }] }] }]);
  assert.deepEqual(p.qualities, ['Bluray-1080p', 'WEBDL-1080p', 'WEBRip-1080p']);
  assert.equal(p.cutoff, 'WEBRip-1080p');
  assert.equal(p.preferred, '/\\bRepack\\b/i = 25');
  assert.equal(p.mustNot, '/\\bBDISO\\b/i');
  assert.equal(formatToTerm({ specifications: [{ implementation: 'SourceSpecification', fields: [{ name: 'value', value: 7 }] }] }), null);
});

test('imported scoring rules work in Gawp', () => {
  const profile = profileFromRow({ id: 1, name: 'x', qualities: '["WEBDL-1080p"]', cutoff: 'WEBDL-1080p', upgrades: 1, must_contain: '', must_not_contain: '/\\bBDISO\\b/i', preferred: '/\\bRepack\\b/i = 25', min_seeders: 0 });
  const r = evaluate({ title: 'Film.2020.REPACK.1080p.WEB-DL.x264-GRP', size: 4e9, protocol: 'usenet' }, { kind: 'movie', titles: ['Film'], year: 2020 }, profile);
  assert.equal(r.accepted, true);
  assert.equal(r.preferred, 25);
});

test('list addresses', () => {
  assert.equal(normaliseSource('tmdb_list', 'https://www.themoviedb.org/list/8204859-best'), '8204859');
  assert.equal(normaliseSource('trakt_list', 'https://trakt.tv/users/sean/lists/top-films?sort=rank'), 'sean/top-films');
  assert.equal(normaliseSource('imdb_list', 'https://www.imdb.com/list/ls055592025/'), 'ls055592025');
  assert.throws(() => normaliseSource('tmdb_list', 'nonsense'));
});

test('notification wording', () => {
  assert.equal(messageFor('ready', { title: 'Slow Horses', episodes: [[5, 2]] }).title, 'Slow Horses S05E02 is ready to watch');
  assert.match(messageFor('list', { list: 'IMDb Top', count: 10, titles: Array.from({ length: 10 }, (_, i) => `T${i}`) }).body, /and 2 more$/);
});

test('anime and daily names', () => {
  const a = parseEpisode('[SubsPlease] Frieren - 28 (1080p) [ABCD1234].mkv');
  assert.equal(a.absolute, 28);
  assert.equal(parseEpisode('Taskmaster.2026.12.04.1080p.WEB.h264-GRP.mkv').airDate, '2026-12-04');
});
