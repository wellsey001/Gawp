// Fake Torznab indexer (like a Prowlarr feed) for offline testing.  node test/mock-indexer.js  → :19117, key "idxkey"
// Releases are made up from the query, with a realistic spread: good, wrong quality, wrong title, cam, no seeders.
import http from 'node:http';

const PORT = Number(process.env.MOCK_INDEXER_PORT || 19117);
const releases = new Map(); // id → release
let next = 1;

const dots = (s) => s.replace(/[:'’!?,]/g, '').replace(/&/g, 'and').trim().split(/\s+/).join('.');

function benc(v) {
  if (typeof v === 'number') return `i${v}e`;
  if (typeof v === 'string') return `${Buffer.byteLength(v)}:${v}`;
  if (Array.isArray(v)) return `l${v.map(benc).join('')}e`;
  return `d${Object.keys(v).sort().map((k) => benc(k) + benc(v[k])).join('')}e`;
}

function add(title, { seeders = 50, size = 4e9, redirect = false, ageDays = 1 } = {}) {
  const id = next++;
  releases.set(id, { id, title, seeders, size, redirect, pub: new Date(Date.now() - ageDays * 86400_000).toUTCString() });
  return releases.get(id);
}

function forMovie(q) {
  const m = q.match(/^(.*?)\s+((?:19|20)\d{2})$/);
  const name = dots(m ? m[1] : q);
  const year = m ? m[2] : '2020';
  return [
    add(`${name}.${year}.2160p.UHD.BluRay.x265-TERMiNAL`, { seeders: 80, size: 2.4e10 }),
    add(`${name}.${year}.1080p.BluRay.x264-GRP`, { seeders: 120, size: 1.1e10 }),
    add(`${name}.${year}.1080p.WEB-DL.DDP5.1.H.264-FLUX`, { seeders: 64, size: 6e9, redirect: true }),
    add(`${name}.${year}.720p.HDTV.x264-LOL`, { seeders: 300, size: 2e9 }),
    add(`${name}.${year}.HDCAM.x264-NOGRP`, { seeders: 900, size: 1.4e9 }),
    add(`${name}.2.${Number(year) + 3}.1080p.BluRay.x264-GRP`, { seeders: 500, size: 1e10 }),
    add(`${name}.${year}.1080p.BluRay.x264-DEAD`, { seeders: 0, size: 1e10 }),
  ];
}

function forTv(q, season, ep) {
  const name = dots(q);
  const S = `S${String(season).padStart(2, '0')}`;
  if (ep == null) {
    return [
      add(`${name}.${S}.1080p.BluRay.x264-PACK`, { seeders: 40, size: 3e10 }),
      add(`${name}.${S}E01.1080p.WEB-DL.x264-GRP`, { seeders: 30, size: 2e9 }),
    ];
  }
  const E = `E${String(ep).padStart(2, '0')}`;
  return [
    add(`${name}.${S}${E}.1080p.WEB-DL.DDP5.1.H.264-NTb`, { seeders: 60, size: 2.2e9 }),
    add(`${name}.${S}${E}.720p.HDTV.x264-KILLERS`, { seeders: 200, size: 9e8 }),
    add(`${name}.${S}E${String(Number(ep) + 1).padStart(2, '0')}.1080p.WEB-DL.x264-NTb`, { seeders: 60, size: 2.2e9 }),
    add(`Other.Show.${S}${E}.1080p.WEB-DL.x264`, { seeders: 99, size: 2e9 }),
  ];
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
const rss = (items, cat) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><title>Mock</title>
${items.map((r) => `<item><title>${esc(r.title)}</title><guid>http://localhost:${PORT}/details/${r.id}</guid>
<link>http://localhost:${PORT}/dl/${r.id}?apikey=idxkey</link><comments>http://localhost:${PORT}/details/${r.id}</comments>
<pubDate>${r.pub}</pubDate><size>${r.size}</size>
<enclosure url="http://localhost:${PORT}/dl/${r.id}?apikey=idxkey" length="${r.size}" type="application/x-bittorrent"/>
<torznab:attr name="category" value="${cat}"/><torznab:attr name="seeders" value="${r.seeders}"/><torznab:attr name="peers" value="${r.seeders + 5}"/>
</item>`).join('\n')}
</channel></rss>`;

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const q = url.searchParams;
  const xml = (s, code = 200) => { res.writeHead(code, { 'content-type': 'application/rss+xml' }); res.end(s); };
  let m;
  if ((m = url.pathname.match(/^\/dl\/(\d+)$/))) {
    const r = releases.get(Number(m[1]));
    if (!r) { res.writeHead(404); return res.end(); }
    const info = { length: Math.round(r.size), name: r.title, 'piece length': 262144, pieces: 'X'.repeat(20) };
    const torrent = Buffer.from(benc({ announce: 'http://tracker/announce', info }));
    if (r.redirect) {
      // Like Prowlarr/Jackett for magnet-only trackers
      import('node:crypto').then(({ createHash }) => {
        const hash = createHash('sha1').update(benc(info)).digest('hex');
        res.writeHead(302, { location: `magnet:?xt=urn:btih:${hash}&dn=${encodeURIComponent(r.title)}` });
        res.end();
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/x-bittorrent' });
    return res.end(torrent);
  }
  if (url.pathname !== '/api') { res.writeHead(404); return res.end(); }
  if (q.get('apikey') !== 'idxkey') return xml('<?xml version="1.0"?><error code="100" description="Incorrect user credentials"/>');
  const t = q.get('t');
  if (t === 'caps') {
    return xml(`<?xml version="1.0"?><caps><server title="Mock Prowlarr"/><limits max="100" default="100"/><searching>
      <search available="yes" supportedParams="q"/><tv-search available="yes" supportedParams="q,season,ep"/>
      <movie-search available="yes" supportedParams="q,imdbid"/></searching>
      <categories><category id="2000" name="Movies"><subcat id="2040" name="Movies/HD"/></category><category id="5000" name="TV"><subcat id="5040" name="TV/HD"/></category></categories></caps>`);
  }
  if (t === 'movie') {
    const IMDB = { '0133093': 'The Matrix 1999', '27205': 'Inception 2010', '155': 'The Dark Knight 2008', '348': 'Alien 1979' };
    const query = q.get('q') || IMDB[q.get('imdbid')] || '';
    if (!query) return xml(rss([...releases.values()].slice(-20), 2000)); // RSS: latest
    return xml(rss(forMovie(query), 2000));
  }
  if (t === 'tvsearch') {
    if (!q.get('q')) return xml(rss([...releases.values()].slice(-20), 5000));
    return xml(rss(forTv(q.get('q'), Number(q.get('season') || 1), q.get('ep') ? Number(q.get('ep')) : null), 5000));
  }
  if (t === 'search') return xml(rss(q.get('q') === 'test' ? [add('Test.Release.2020.1080p.WEB-DL')] : [], 2000));
  xml('<?xml version="1.0"?><error code="202" description="No such function"/>');
}).listen(PORT, () => console.log(`Mock indexer on :${PORT}`));
