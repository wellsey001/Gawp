import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMovie, parseEpisode, parseQuality, isExtra, extractIds, splitTitleYear } from '../src/parser.js';

const M = '/media/movies';
const T = '/media/tv';

test('movie: clean folder + file', () => {
  const r = parseMovie(`${M}/The Matrix (1999)/The Matrix (1999).mkv`, M);
  assert.equal(r.title, 'The Matrix');
  assert.equal(r.year, 1999);
});

test('movie: scene release name in root', () => {
  const r = parseMovie(`${M}/The.Dark.Knight.2008.1080p.BluRay.x264-GROUP.mkv`, M);
  assert.equal(r.title, 'The Dark Knight');
  assert.equal(r.year, 2008);
  assert.equal(r.quality.resolution, '1080p');
  assert.equal(r.quality.source, 'BluRay');
  assert.equal(r.quality.codec, 'H.264');
  assert.equal(r.quality.group, 'GROUP');
});

test('movie: title that is a year', () => {
  assert.deepEqual(splitTitleYear('1917 (2019)'), { title: '1917', year: 2019 });
  assert.deepEqual(splitTitleYear('2001 A Space Odyssey (1968)'), { title: '2001 A Space Odyssey', year: 1968 });
  assert.deepEqual(splitTitleYear('Blade.Runner.2049.2017.2160p.UHD.BluRay'), { title: 'Blade Runner 2049', year: 2017 });
});

test('movie: bracketed year wins over scene-looking words', () => {
  assert.deepEqual(splitTitleYear('Mkv Remux (2021)'), { title: 'Mkv Remux', year: 2021 });
  assert.deepEqual(splitTitleYear('HEVC Ten Bit (2022) 2160p'), { title: 'HEVC Ten Bit', year: 2022 });
  assert.deepEqual(splitTitleYear('Dune Part Two (2024) [tmdbid-693134]'), { title: 'Dune Part Two', year: 2024 });
});

test('movie: no year', () => {
  const r = parseMovie(`${M}/Some Home Video.mp4`, M);
  assert.equal(r.title, 'Some Home Video');
  assert.equal(r.year, null);
});

test('movie: folder wins over messy file name', () => {
  const r = parseMovie(`${M}/Inception (2010)/inc-1080p.mkv`, M);
  assert.equal(r.title, 'Inception');
  assert.equal(r.year, 2010);
});

test('movie: id tags', () => {
  const r = parseMovie(`${M}/Alien (1979) [tmdbid-348]/Alien (1979) {imdb-tt0078748}.mkv`, M);
  assert.equal(r.title, 'Alien');
  assert.deepEqual(r.ids, { tmdb: 348, imdb: 'tt0078748' });
});

test('movie: initialisms kept', () => {
  const r = parseMovie(`${M}/S.W.A.T. (2003)/S.W.A.T. (2003).mkv`, M);
  assert.equal(r.title, 'S.W.A.T.');
});

test('movie: part numbers', () => {
  assert.equal(parseMovie(`${M}/Kill Bill (2003)/Kill Bill (2003) - part2.mkv`, M).part, 2);
});

test('episode: standard Sonarr layout', () => {
  const r = parseEpisode(`${T}/Breaking Bad (2008)/Season 01/Breaking Bad - S01E02 - Cat's in the Bag.mkv`, T);
  assert.equal(r.seriesTitle, 'Breaking Bad');
  assert.equal(r.seriesYear, 2008);
  assert.equal(r.season, 1);
  assert.deepEqual(r.episodes, [2]);
  assert.equal(r.episodeTitle, "Cat's in the Bag");
});

test('episode: scene name, multi-episode', () => {
  const r = parseEpisode(`${T}/The Office (US)/Season 3/The.Office.US.S03E01E02.720p.WEB-DL.mkv`, T);
  assert.equal(r.seriesTitle, 'The Office (US)');
  assert.equal(r.season, 3);
  assert.deepEqual(r.episodes, [1, 2]);
  assert.equal(r.quality.source, 'WEB-DL');
});

test('episode: range', () => {
  assert.deepEqual(parseEpisode(`${T}/Show/Show S02E05-E07.mkv`, T).episodes, [5, 6, 7]);
});

test('episode: 1x02 format', () => {
  const r = parseEpisode(`${T}/Firefly/Firefly 1x02 The Train Job.avi`, T);
  assert.equal(r.season, 1);
  assert.deepEqual(r.episodes, [2]);
  assert.equal(r.episodeTitle, 'The Train Job');
});

test('episode: number only inside season folder', () => {
  const r = parseEpisode(`${T}/Sherlock/Season 2/03 - The Reichenbach Fall.mkv`, T);
  assert.equal(r.seriesTitle, 'Sherlock');
  assert.equal(r.season, 2);
  assert.deepEqual(r.episodes, [3]);
  assert.equal(r.episodeTitle, 'The Reichenbach Fall');
});

test('episode: specials folder', () => {
  const r = parseEpisode(`${T}/Doctor Who (2005)/Specials/Doctor Who - S00E01 - The Christmas Invasion.mkv`, T);
  assert.equal(r.season, 0);
  assert.equal(r.seriesTitle, 'Doctor Who');
});

test('episode: file directly in library root', () => {
  const r = parseEpisode(`${T}/Taskmaster.S10E01.1080p.HDTV.x264.mkv`, T);
  assert.equal(r.seriesTitle, 'Taskmaster');
  assert.equal(r.season, 10);
  assert.deepEqual(r.episodes, [1]);
});

test('episode: daily show by date', () => {
  const r = parseEpisode(`${T}/The Daily Show/The Daily Show 2024-03-15.mkv`, T);
  assert.equal(r.airDate, '2024-03-15');
  assert.equal(r.seriesTitle, 'The Daily Show');
});

test('episode: 1080p is not an episode number', () => {
  const r = parseEpisode(`${T}/Show/Season 1/Show S01E04 1080p.mkv`, T);
  assert.deepEqual(r.episodes, [4]);
  assert.equal(r.episodeTitle, null);
});

test('extras and samples are skipped', () => {
  assert.equal(isExtra(`${M}/Alien (1979)/Featurettes/Making of.mkv`, M), true);
  assert.equal(isExtra(`${M}/Alien (1979)/alien-sample.mkv`, M), true);
  assert.equal(isExtra(`${M}/Alien (1979)/Alien (1979).mkv`, M), false);
});

test('quality parsing', () => {
  assert.deepEqual(parseQuality('Movie.2020.2160p.WEB-DL.DV.HEVC-FLUX'), {
    resolution: '2160p', source: 'WEB-DL', codec: 'HEVC', hdr: 'Dolby Vision', group: 'FLUX',
  });
  assert.equal(parseQuality('Movie 2020 Remux 1080p').source, 'Remux');
  assert.equal(parseQuality('blade_runner_2049_720p').resolution, '720p');
});

test('id extraction', () => {
  assert.deepEqual(extractIds('Show (2020) [tvdbid-12345]'), { tvdb: 12345 });
});
