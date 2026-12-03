import { test } from 'node:test';
import assert from 'node:assert/strict';
import { render, sanitize, episodeValues, qualityValues, qualityScore, DEFAULT_NAMING } from '../src/naming.js';
import { mapPath } from '../src/clients.js';

test('movie folder and file', () => {
  const v = { Title: 'The Matrix', Year: 1999, TmdbId: 603, ...qualityValues({ resolution: '1080p', source: 'BluRay' }) };
  assert.equal(render(DEFAULT_NAMING.movieFolder, v), 'The Matrix (1999) [tmdbid-603]');
  assert.equal(render(DEFAULT_NAMING.movieFile, v), 'The Matrix (1999) - Bluray-1080p');
});

test('empty tokens take their brackets and dashes with them', () => {
  assert.equal(render(DEFAULT_NAMING.movieFolder, { Title: 'Home Video' }), 'Home Video');
  assert.equal(render(DEFAULT_NAMING.movieFile, { Title: 'Home Video', Year: 2001 }), 'Home Video (2001)');
  const ep = episodeValues({ series: 'Sherlock', season: 2, episodes: [3], titles: [], quality: {} });
  assert.equal(render(DEFAULT_NAMING.episodeFile, ep), 'Sherlock - S02E03');
});

test('episode naming with padding', () => {
  const ep = episodeValues({ series: 'Breaking Bad', year: 2008, season: 1, episodes: [2], titles: ["Cat's in the Bag..."], quality: { resolution: '720p', source: 'WEB-DL' } });
  assert.equal(render(DEFAULT_NAMING.seasonFolder, ep), 'Season 01');
  assert.equal(sanitize(render(DEFAULT_NAMING.episodeFile, ep)), "Breaking Bad - S01E02 - Cat's in the Bag... [WEBDL-720p]");
});

test('multi-episode files', () => {
  const ep = episodeValues({ series: 'The Office', season: 3, episodes: [1, 2], titles: ['Gay Witch Hunt', 'The Convention'], quality: {} });
  assert.equal(render(DEFAULT_NAMING.episodeFile, ep), 'The Office - S03E01-E02 - Gay Witch Hunt + The Convention');
  const two = episodeValues({ series: 'Show', season: 1, episodes: [5, 6], titles: ['Finale (Part 1)', 'Finale (Part 2)'], quality: {} });
  assert.equal(render(DEFAULT_NAMING.episodeFile, two), 'Show - S01E05-E06 - Finale');
});

test('sanitize removes characters Windows shares choke on', () => {
  assert.equal(sanitize('Star Wars: Episode IV'), 'Star Wars - Episode IV');
  assert.equal(sanitize('What If...?'), 'What If'); // Windows can't have trailing dots
  assert.equal(sanitize('AC/DC: Live <at> "River Plate"'), 'ACDC - Live at River Plate');
  assert.equal(sanitize('  .hidden. '), 'hidden');
});

test('quality score: resolution beats source, probe beats filename', () => {
  assert.ok(qualityScore({ resolution: '1080p', source: 'WEB-DL' }) > qualityScore({ resolution: '720p', source: 'BluRay' }));
  assert.ok(qualityScore({ resolution: '1080p', source: 'BluRay' }) > qualityScore({ resolution: '1080p', source: 'WEB-DL' }));
  assert.ok(qualityScore({ resolution: '1080p', source: 'BluRay', proper: true }) > qualityScore({ resolution: '1080p', source: 'BluRay' }));
  // filename says 1080p but the picture is really 720p
  assert.equal(qualityScore({ resolution: '1080p' }, { video: { width: 1280, height: 720 } }), qualityScore({ resolution: '720p' }));
});

test('remote path mapping', () => {
  const maps = [{ remote: '/downloads', local: '/data/downloads' }, { remote: '/downloads/complete/tv', local: '/tv-dl' }];
  assert.equal(mapPath('/downloads/complete/Movie.2020', maps), '/data/downloads/complete/Movie.2020');
  assert.equal(mapPath('/downloads/complete/tv/Show.S01', maps), '/tv-dl/Show.S01');
  assert.equal(mapPath('/downloadsX/file', maps), '/downloadsX/file');
  assert.equal(mapPath('D:\\Downloads\\Film', [{ remote: 'D:\\Downloads', local: '/mnt/dl' }]), '/mnt/dl/Film');
});
