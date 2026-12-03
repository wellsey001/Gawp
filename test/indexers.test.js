import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { parseResults, parseCaps, magnetHash, torrentHash, decode } from '../src/indexers.js';

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
<item><title>The.Matrix.1999.1080p.BluRay.x264-GRP</title><guid>https://idx/details/1</guid>
<link>https://idx/dl/1?apikey=x&amp;file=The.Matrix</link><comments>https://idx/details/1</comments>
<pubDate>Mon, 01 Dec 2025 10:00:00 +0000</pubDate><size>8500000000</size>
<enclosure url="https://idx/dl/1?apikey=x&amp;file=The.Matrix" length="8500000000" type="application/x-bittorrent"/>
<torznab:attr name="category" value="2000"/><torznab:attr name="category" value="2040"/>
<torznab:attr name="seeders" value="120"/><torznab:attr name="peers" value="130"/>
<torznab:attr name="imdbid" value="0133093"/><torznab:attr name="infohash" value="ABCDEF0123456789ABCDEF0123456789ABCDEF01"/>
</item>
<item><title><![CDATA[Breaking Bad S02E03 Bit by a Dead Bee 720p WEB-DL]]></title><guid isPermaLink="false">abc</guid>
<link>magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a&amp;dn=x</link>
<torznab:attr name="seeders" value="3"/><torznab:attr name="size" value="1200000000"/></item>
</channel></rss>`;

test('parses torznab results', () => {
  const r = parseResults(RSS, 'torrent');
  assert.equal(r.length, 2);
  assert.equal(r[0].title, 'The.Matrix.1999.1080p.BluRay.x264-GRP');
  assert.equal(r[0].downloadUrl, 'https://idx/dl/1?apikey=x&file=The.Matrix');
  assert.equal(r[0].seeders, 120);
  assert.equal(r[0].size, 8500000000);
  assert.equal(r[0].imdbId, 'tt0133093');
  assert.equal(r[0].infoHash, 'abcdef0123456789abcdef0123456789abcdef01');
  assert.deepEqual(r[0].categories, [2000, 2040]);
  assert.equal(r[1].title, 'Breaking Bad S02E03 Bit by a Dead Bee 720p WEB-DL');
  assert.ok(r[1].magnet.startsWith('magnet:'));
  assert.equal(r[1].size, 1200000000);
});

test('indexer errors become exceptions', () => {
  assert.throws(() => parseResults('<?xml version="1.0"?><error code="100" description="Incorrect user credentials"/>', 'usenet'), /Incorrect user credentials/);
});

test('parses caps', () => {
  const c = parseCaps(`<caps><server title="Prowlarr"/><searching><search available="yes" supportedParams="q"/>
    <tv-search available="yes" supportedParams="q,season,ep,tvdbid"/><movie-search available="no" supportedParams="q"/></searching>
    <categories><category id="2000" name="Movies"><subcat id="2040" name="Movies/HD"/></category><category id="5000" name="TV"/></categories></caps>`);
  assert.equal(c.title, 'Prowlarr');
  assert.deepEqual(c.modes['tv-search'].params, ['q', 'season', 'ep', 'tvdbid']);
  assert.equal(c.modes['movie-search'].available, false);
  assert.deepEqual(c.categories.map((x) => x.id), [2000, 5000]);
});

test('magnet hashes (hex and base32)', () => {
  assert.equal(magnetHash('magnet:?xt=urn:btih:C12FE1C06BBA254A9DC9F519B335AA7C1367A88A&dn=x'), 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a');
  assert.equal(magnetHash('magnet:?xt=urn:btih:YEX6DQDLXISUVHOJ6UM3GNNKPQJWPKEK'), 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a');
});

test('torrent info-hash is the SHA-1 of the raw info dict', () => {
  const info = 'd6:lengthi12345e4:name8:film.mkv12:piece lengthi262144e6:pieces20:AAAAAAAAAAAAAAAAAAAAe';
  const file = Buffer.from(`d8:announce17:http://t/announce4:info${info}e`);
  assert.equal(torrentHash(file), crypto.createHash('sha1').update(info).digest('hex'));
});

test('entity decoding', () => {
  assert.equal(decode('Tom &amp; Jerry &#39;s &#x41;'), "Tom & Jerry 's A");
});
