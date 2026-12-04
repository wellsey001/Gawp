// A tiny fake TMDB for offline development and tests.
// Run: node test/mock-tmdb.js  → then start Gawp with
//   GAWP_TMDB_API=http://localhost:9999/3 GAWP_TMDB_IMAGES=http://localhost:9999/t/p
import http from 'node:http';
import { createRequire } from 'node:module';

const PORT = Number(process.env.MOCK_PORT || 9999);
let sharp = null;
try { sharp = createRequire(import.meta.url)(process.env.SHARP_PATH || 'sharp'); } catch { /* optional */ }

const movies = [
  { id: 603, title: 'The Matrix', release_date: '1999-03-31', genres: ['Action', 'Science Fiction'], runtime: 136, vote: 8.2, cert: '15', hue: 140, imdb: 'tt0133093' },
  { id: 27205, title: 'Inception', release_date: '2010-07-15', genres: ['Action', 'Science Fiction', 'Adventure'], runtime: 148, vote: 8.4, cert: '12A', hue: 210 },
  { id: 155, title: 'The Dark Knight', release_date: '2008-07-16', genres: ['Drama', 'Action', 'Crime'], runtime: 152, vote: 8.5, cert: '12A', hue: 30 },
  { id: 335984, title: 'Blade Runner 2049', release_date: '2017-10-04', genres: ['Science Fiction', 'Drama'], runtime: 164, vote: 7.6, cert: '15', hue: 25 },
  { id: 348, title: 'Alien', release_date: '1979-05-25', genres: ['Horror', 'Science Fiction'], runtime: 117, vote: 8.1, cert: '15', hue: 160 },
  { id: 530915, title: '1917', release_date: '2019-12-25', genres: ['War', 'Drama', 'History'], runtime: 119, vote: 8.0, cert: '15', hue: 45 },
  { id: 1891, title: 'The Empire Strikes Back', release_date: '1980-05-20', genres: ['Adventure', 'Action', 'Science Fiction'], runtime: 124, vote: 8.4, cert: 'U', hue: 200 },
  { id: 999001, title: 'Next Summer Blockbuster', release_date: new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10), genres: ['Action'], runtime: 130, vote: 0, cert: '12A', hue: 300 },
  { id: 120, title: 'The Lord of the Rings: The Fellowship of the Ring', release_date: '2001-12-18', genres: ['Adventure', 'Fantasy'], runtime: 179, vote: 8.4, cert: '12', hue: 90 },
];
const shows = [
  { id: 1396, name: 'Breaking Bad', first_air_date: '2008-01-20', genres: ['Drama', 'Crime'], vote: 8.9, cert: '15', hue: 80, seasons: { 1: 7, 2: 13 }, network: 'AMC' },
  { id: 19885, name: 'Sherlock', first_air_date: '2010-07-25', genres: ['Crime', 'Drama', 'Mystery'], vote: 8.5, cert: '12', hue: 220, seasons: { 1: 3, 2: 3 }, network: 'BBC One' },
  { id: 63404, name: 'Taskmaster', first_air_date: '2015-07-28', genres: ['Comedy', 'Reality'], vote: 8.3, cert: '12', hue: 0, seasons: { 10: 10 }, network: 'Channel 4' },
  { id: 95480, name: 'Slow Horses', first_air_date: '2022-04-01', genres: ['Drama', 'Thriller'], vote: 8.2, cert: '15', hue: 120, seasons: { 1: 6, 5: 6 }, network: 'Apple TV+', weekly: 5 },
  { id: 2316, name: 'The Office', first_air_date: '2005-03-24', genres: ['Comedy'], vote: 8.6, cert: '12', hue: 190, seasons: { 3: 25 }, network: 'NBC' },
];

const blurb = (t) => `Placeholder description for ${t}, served by the mock metadata server so the interface has something to show while developing offline.`;
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-');
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const cast = (t) => ['Alex Morgan', 'Sam Okafor', 'Priya Shah', 'Jamie Clarke', 'Robin Hale', 'Chris Ito'].map((n, i) => ({ name: n, character: `Character ${i + 1}`, profile_path: `/person-${slug(n)}.jpg` }));

function movieOut(m) {
  return {
    id: m.id, title: m.title, original_title: m.title, release_date: m.release_date, overview: blurb(m.title),
    tagline: 'A placeholder tagline.', runtime: m.runtime, vote_average: m.vote, popularity: 50,
    genres: m.genres.map((name, i) => ({ id: i, name })), production_companies: [{ name: 'Mock Pictures' }],
    poster_path: `/poster-${slug(m.title)}.jpg`, backdrop_path: `/backdrop-${slug(m.title)}.jpg`, imdb_id: m.imdb || `tt${m.id}`, belongs_to_collection: m.id === 1891 ? { id: 10, name: 'Star Wars Collection' } : null,
    credits: { cast: cast(m.title), crew: [{ job: 'Director', name: 'Dana Director', profile_path: null }] },
    release_dates: { results: [{ iso_3166_1: 'GB', release_dates: [
      { certification: m.cert, type: 3, release_date: `${m.release_date}T00:00:00.000Z` },
      { certification: m.cert, type: 4, release_date: new Date(Date.parse(m.release_date) + 100 * 86400000).toISOString() },
    ] }] },
    images: { logos: [] },
  };
}
function tvOut(s) {
  return {
    id: s.id, name: s.name, original_name: s.name, first_air_date: s.first_air_date, overview: blurb(s.name), vote_average: s.vote,
    popularity: 50, genres: s.genres.map((name, i) => ({ id: i, name })), networks: [{ name: s.network }], status: 'Ended',
    episode_run_time: [45], poster_path: `/poster-${slug(s.name)}.jpg`, backdrop_path: `/backdrop-${slug(s.name)}.jpg`,
    seasons: Object.keys(s.seasons).map((n) => ({ season_number: Number(n) })),
    created_by: [{ name: 'Casey Creator' }], credits: { cast: cast(s.name), crew: [] },
    external_ids: { imdb_id: `tt${s.id}`, tvdb_id: s.id * 3 }, status: s.weekly ? 'Returning Series' : 'Ended', content_ratings: { results: [{ iso_3166_1: 'GB', rating: s.cert }] },
    images: { logos: [] },
  };
}

function poster(file, size) {
  const all = [...movies.map((m) => [slug(m.title), m.title, m.hue]), ...shows.map((s) => [slug(s.name), s.name, s.hue])];
  const hit = all.find(([sl]) => file.includes(sl));
  const [, title, hue] = hit || [null, file.replace(/^\/|\.jpg$/g, '').replace(/-/g, ' '), (file.length * 37) % 360];
  const wide = /backdrop|still/.test(file);
  const person = /person/.test(file);
  const [w, h] = person ? [185, 278] : wide ? [1280, 720] : [500, 750];
  const words = title.split(' ');
  const lines = [];
  for (const word of words) { const l = lines[lines.length - 1]; if (l && (l + ' ' + word).length < (wide ? 28 : 14)) lines[lines.length - 1] = l + ' ' + word; else lines.push(word); }
  const fs = wide ? 64 : person ? 20 : 52;
  const text = person ? '' : lines.map((l, i) => `<text x="${wide ? 80 : 40}" y="${(wide ? h - 120 : h - 80) - (lines.length - 1 - i) * fs * 1.1}" font-family="DejaVu Sans, sans-serif" font-weight="700" font-size="${fs}" fill="white" opacity="${wide ? 0.25 : 0.95}">${l.replace(/&/g, '&amp;')}</text>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="hsl(${hue},55%,${person ? 45 : 38}%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},60%,12%)"/></linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#g)"/>
    <circle cx="${w * 0.75}" cy="${h * 0.3}" r="${Math.min(w, h) * 0.35}" fill="hsl(${(hue + 180) % 360},70%,60%)" opacity="0.18"/>
    ${person ? `<circle cx="${w / 2}" cy="${h * 0.38}" r="${w * 0.22}" fill="white" opacity="0.5"/><rect x="${w * 0.2}" y="${h * 0.62}" width="${w * 0.6}" height="${h * 0.5}" rx="${w * 0.3}" fill="white" opacity="0.5"/>` : ''}
    ${text}</svg>`;
  return svg;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const json = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  let m;
  if ((m = p.match(/^\/t\/p\/\w+(\/.+)$/))) {
    const svg = poster(m[1]);
    if (sharp) {
      const buf = await sharp(Buffer.from(svg)).jpeg({ quality: 80 }).toBuffer();
      res.writeHead(200, { 'content-type': 'image/jpeg' }); return res.end(buf);
    }
    res.writeHead(200, { 'content-type': 'image/svg+xml' }); return res.end(svg);
  }
  if (p === '/3/configuration') return json({ images: {} });
  if (p === '/3/search/movie') {
    const q = norm(url.searchParams.get('query') || '');
    const results = movies.filter((x) => norm(x.title).includes(q) || q.includes(norm(x.title))).map(movieOut);
    return json({ results });
  }
  if (p === '/3/search/tv') {
    const q = norm(url.searchParams.get('query') || '');
    const results = shows.filter((x) => norm(x.name).includes(q) || q.includes(norm(x.name))).map(tvOut);
    return json({ results });
  }
  if (p.startsWith('/3/find/')) {
    const id = p.split('/').pop();
    const src = url.searchParams.get('external_source');
    if (src === 'tvdb_id') return json({ movie_results: [], tv_results: shows.filter((x) => x.id * 3 === Number(id)).map(tvOut) });
    return json({ movie_results: movies.filter((x) => (x.imdb || `tt${x.id}`) === id).map(movieOut), tv_results: shows.filter((x) => `tt${x.id}` === id).map(tvOut) });
  }
  // One collection (Star Wars-ish) and one list, for the Lists feature
  if (p === '/3/search/collection') return json({ results: [{ id: 10, name: 'Star Wars Collection', poster_path: '/poster-star-wars.jpg' }] });
  if (p === '/3/collection/10') return json({ id: 10, name: 'Star Wars Collection', parts: [1891, 999001].map((id) => movieOut(movies.find((x) => x.id === id))) });
  if (p === '/3/list/8204859') return json({ id: 8204859, name: 'Mock list', total_pages: 1, items: [{ ...movieOut(movies.find((x) => x.id === 348)), media_type: 'movie' }, { ...tvOut(shows.find((x) => x.id === 2316)), media_type: 'tv' }] });
  if ((m = p.match(/^\/3\/movie\/(\d+)$/))) {
    const x = movies.find((y) => y.id === Number(m[1]));
    return x ? json(movieOut(x)) : json({}, 404);
  }
  if ((m = p.match(/^\/3\/tv\/(\d+)$/))) {
    const x = shows.find((y) => y.id === Number(m[1]));
    return x ? json(tvOut(x)) : json({}, 404);
  }
  if ((m = p.match(/^\/3\/tv\/(\d+)\/season\/(\d+)$/))) {
    const x = shows.find((y) => y.id === Number(m[1]));
    const n = Number(m[2]);
    if (!x || !x.seasons[n]) return json({}, 404);
    return json({
      id: x.id * 100 + n, name: `Series ${n}`, overview: `Placeholder overview for series ${n}.`, air_date: x.first_air_date,
      poster_path: `/poster-${slug(x.name)}-s${n}.jpg`,
      episodes: Array.from({ length: x.seasons[n] }, (_, i) => ({
        id: x.id * 10000 + n * 100 + i + 1, episode_number: i + 1, name: `${x.name} Episode ${i + 1}`,
        overview: `Placeholder synopsis for episode ${i + 1}.`, still_path: `/still-${slug(x.name)}-${n}-${i + 1}.jpg`,
        // A show with "weekly" set has that season airing one episode a week, starting 3 days ago
        air_date: x.weekly === n ? new Date(Date.now() + (i * 7 - 3) * 86400000).toISOString().slice(0, 10) : x.first_air_date,
        runtime: 45, vote_average: 8, crew: [], guest_stars: [],
      })),
    });
  }
  json({ status_message: 'not found' }, 404);
});

server.listen(PORT, () => console.log(`Mock TMDB on http://localhost:${PORT}`));
