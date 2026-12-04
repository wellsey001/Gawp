// Torznab / Newznab indexers (direct, or through Prowlarr or Jackett).
import crypto from 'node:crypto';

export class IndexerError extends Error {}

// ---------- tiny XML helpers (RSS from indexers is simple and regular) ----------

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function decode(s) {
  return String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .trim();
}

function tag(block, name) {
  const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'));
  return m ? decode(m[1]) : null;
}

function attrsOf(el) {
  const out = {};
  for (const m of el.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1].toLowerCase()] = decode(m[3] ?? m[4]);
  return out;
}

/** Parse a Torznab/Newznab RSS response into plain releases. */
export function parseResults(xml, protocol) {
  const err = xml.match(/<error\s[^>]*>/i);
  if (err) {
    const a = attrsOf(err[0]);
    throw new IndexerError(a.description || `Indexer error ${a.code || ''}`.trim());
  }
  const items = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const block = m[0];
    const attrs = {};
    for (const a of block.matchAll(/<(?:torznab|newznab):attr\s[^>]*>/gi)) {
      const at = attrsOf(a[0]);
      if (at.name) {
        if (at.name === 'category') (attrs.category ||= []).push(at.value);
        else attrs[at.name.toLowerCase()] = at.value;
      }
    }
    const encEl = block.match(/<enclosure\s[^>]*>/i);
    const enc = encEl ? attrsOf(encEl[0]) : {};
    const link = tag(block, 'link');
    const title = tag(block, 'title');
    if (!title) continue;
    const size = Number(attrs.size || enc.length || tag(block, 'size')) || null;
    const pub = tag(block, 'pubDate');
    items.push({
      title,
      guid: tag(block, 'guid') || link || title,
      link: attrs.magneturl || enc.url || link,
      downloadUrl: enc.url || link,
      magnet: attrs.magneturl || (link?.startsWith('magnet:') ? link : null),
      infoHash: attrs.infohash?.toLowerCase() || null,
      size,
      publishedAt: pub ? new Date(pub).toISOString() : null,
      seeders: attrs.seeders != null ? Number(attrs.seeders) : null,
      peers: attrs.peers != null ? Number(attrs.peers) : null,
      grabs: attrs.grabs != null ? Number(attrs.grabs) : null,
      categories: (attrs.category || []).map(Number),
      tmdbId: attrs.tmdbid ? Number(attrs.tmdbid) : null,
      imdbId: attrs.imdbid ? (attrs.imdbid.startsWith('tt') ? attrs.imdbid : `tt${attrs.imdbid.padStart(7, '0')}`) : null,
      tvdbId: attrs.tvdbid ? Number(attrs.tvdbid) : null,
      season: attrs.season ? Number(attrs.season) : null,
      episode: attrs.episode ? Number(attrs.episode) : null,
      protocol,
      infoUrl: tag(block, 'comments'),
    });
  }
  return items;
}

/** What searches does the indexer support? */
export function parseCaps(xml) {
  const modes = {};
  for (const m of xml.matchAll(/<(search|tv-search|movie-search)\s[^>]*>/gi)) {
    const a = attrsOf(m[0]);
    modes[m[1].toLowerCase()] = { available: a.available === 'yes', params: (a.supportedparams || 'q').split(',').map((s) => s.trim().toLowerCase()) };
  }
  const categories = [];
  for (const m of xml.matchAll(/<category\s[^>]*>/gi)) {
    const a = attrsOf(m[0]);
    if (a.id) categories.push({ id: Number(a.id), name: a.name });
  }
  const sub = xml.match(/<subcat\s/i);
  const server = xml.match(/<server\s[^>]*>/i);
  return { modes, categories, title: server ? attrsOf(server[0]).title || null : null, subcats: !!sub };
}

// ---------- client ----------

export class Indexer {
  constructor(row) {
    this.row = row;
    this.protocol = row.type === 'torznab' ? 'torrent' : 'usenet';
    // People paste either ".../api" or the base; Prowlarr/Jackett give ".../api" already.
    this.base = row.url.replace(/\/+$/, '');
    if (!/\/api$/i.test(this.base) && !/[?&]/.test(this.base)) this.base += '/api';
    this.caps = row.caps ? JSON.parse(row.caps) : null;
  }

  async call(params, timeout = 30_000) {
    const url = new URL(this.base);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    if (this.row.api_key) url.searchParams.set('apikey', this.row.api_key);
    let res;
    try {
      res = await fetch(url, { headers: { 'user-agent': 'Gawp', accept: 'application/rss+xml, application/xml, text/xml' }, signal: AbortSignal.timeout(timeout) });
    } catch (err) {
      throw new IndexerError(`Couldn't reach ${url.host}: ${err.cause?.code || err.name === 'TimeoutError' ? 'it took too long to answer' : err.message}`);
    }
    const text = await res.text();
    if (res.status === 401 || res.status === 403 || /Invalid API Key|Incorrect user credentials/i.test(text)) throw new IndexerError('The indexer rejected the API key');
    if (res.status === 429) throw new IndexerError('The indexer says you’ve hit its request limit');
    if (!res.ok) throw new IndexerError(`The indexer said ${res.status}`);
    if (!/<(rss|caps|error)[\s>]/i.test(text)) throw new IndexerError('That doesn’t look like a Torznab/Newznab address');
    return text;
  }

  async fetchCaps() {
    this.caps = parseCaps(await this.call({ t: 'caps' }, 20_000));
    return this.caps;
  }

  supports(mode, param) {
    const m = this.caps?.modes?.[mode];
    if (!m) return mode === 'search' && param === 'q';
    return m.available && m.params.includes(param);
  }

  cats(kind) {
    return (kind === 'movie' ? this.row.movie_cats : this.row.tv_cats).split(',').map((s) => s.trim()).filter(Boolean).join(',');
  }

  async search(params) {
    return parseResults(await this.call({ extended: 1, limit: 100, ...params }), this.protocol);
  }

  /** Search for a film, by id where the indexer supports it, otherwise by title and year. */
  async searchMovie({ title, year, imdbId, tmdbId }) {
    const cat = this.cats('movie');
    if (tmdbId && this.supports('movie-search', 'tmdbid')) return this.search({ t: 'movie', tmdbid: tmdbId, cat });
    if (imdbId && this.supports('movie-search', 'imdbid')) return this.search({ t: 'movie', imdbid: imdbId.replace(/^tt/, ''), cat });
    const q = `${title}${year ? ` ${year}` : ''}`;
    if (this.supports('movie-search', 'q')) return this.search({ t: 'movie', q, cat });
    return this.search({ t: 'search', q, cat });
  }

  /** Search for an episode (or a whole season when episode is null). */
  async searchEpisode({ title, tvdbId, tmdbId, season, episode, airDate = null, absolute = null }) {
    const cat = this.cats('tv');
    if (airDate) {
      // Daily shows: Newznab/Torznab take the year as the season and "MM/DD" as the episode
      const [y, mo, d] = airDate.split('-');
      const p = { t: 'tvsearch', cat, season: y, ep: `${mo}/${d}` };
      const byId = tvdbId && this.supports('tv-search', 'tvdbid') ? await this.search({ ...p, tvdbid: tvdbId }).catch(() => []) : [];
      const byText = await this.search({ t: 'search', q: `${title} ${y} ${mo} ${d}`, cat }).catch(() => []);
      return [...byId, ...byText];
    }
    if (absolute) {
      // Anime: releases are usually named "Show - 105", so search for that as well as the season/episode
      const std = await this.searchEpisode({ title, tvdbId, tmdbId, season, episode }).catch(() => []);
      const abs = await this.search({ t: 'search', q: `${title} ${String(absolute).padStart(2, '0')}`, cat }).catch(() => []);
      return [...std, ...abs];
    }
    const p = { t: 'tvsearch', cat, season, ep: episode ?? undefined };
    if (tvdbId && this.supports('tv-search', 'tvdbid')) return this.search({ ...p, tvdbid: tvdbId });
    if (tmdbId && this.supports('tv-search', 'tmdbid')) return this.search({ ...p, tmdbid: tmdbId });
    if (this.supports('tv-search', 'q') || this.supports('tv-search', 'season')) return this.search({ ...p, q: title });
    const code = `S${String(season).padStart(2, '0')}${episode != null ? `E${String(episode).padStart(2, '0')}` : ''}`;
    return this.search({ t: 'search', q: `${title} ${code}`, cat });
  }

  /** The newest releases, for watching what's appearing (RSS sync). */
  async recent(kind) {
    return this.search({ t: kind === 'movie' ? 'movie' : 'tvsearch', cat: this.cats(kind) }).catch(() => this.search({ t: 'search', cat: this.cats(kind) }));
  }
}

// ---------- torrents: info-hashes and getting the actual torrent ----------

/** Info-hash (hex) from a magnet link. Handles hex and base32 forms. */
export function magnetHash(magnet) {
  const m = String(magnet).match(/xt=urn:btih:([a-z0-9]+)/i);
  if (!m) return null;
  const h = m[1];
  if (h.length === 40) return h.toLowerCase();
  if (h.length === 32) {
    const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const c of h.toUpperCase()) bits += alpha.indexOf(c).toString(2).padStart(5, '0');
    return bits.match(/.{8}/g).map((b) => parseInt(b, 2).toString(16).padStart(2, '0')).join('');
  }
  return null;
}

/** Info-hash of a .torrent file: SHA-1 of the bencoded "info" dictionary, exactly as stored. */
export function torrentHash(buf) {
  let i = 0;
  const skip = () => {
    const c = buf[i];
    if (c === 0x69) { i = buf.indexOf(0x65, i) + 1; return; } // i…e
    if (c === 0x6c || c === 0x64) { // l…e, d…e
      i++;
      while (buf[i] !== 0x65) { if (c === 0x64) skip(); skip(); }
      i++;
      return;
    }
    const colon = buf.indexOf(0x3a, i); // <len>:<bytes>
    const len = Number(buf.subarray(i, colon).toString());
    i = colon + 1 + len;
  };
  if (buf[0] !== 0x64) return null;
  i = 1;
  while (i < buf.length && buf[i] !== 0x65) {
    const colon = buf.indexOf(0x3a, i);
    const len = Number(buf.subarray(i, colon).toString());
    const key = buf.subarray(colon + 1, colon + 1 + len).toString();
    i = colon + 1 + len;
    const start = i;
    skip();
    if (key === 'info') return crypto.createHash('sha1').update(buf.subarray(start, i)).digest('hex');
  }
  return null;
}

/**
 * Turn an indexer link into something to give the client: a magnet, or the .torrent file's bytes.
 * Prowlarr/Jackett links often redirect to a magnet, which qBittorrent can't follow itself.
 */
export async function resolveTorrent(release) {
  if (release.magnet) return { magnet: release.magnet, hash: release.infoHash || magnetHash(release.magnet) };
  let url = release.downloadUrl;
  for (let hop = 0; hop < 5; hop++) {
    if (url.startsWith('magnet:')) return { magnet: url, hash: release.infoHash || magnetHash(url) };
    const res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': 'Gawp' }, signal: AbortSignal.timeout(30_000) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) { url = new URL(res.headers.get('location'), url).href; continue; }
    if (!res.ok) throw new IndexerError(`The indexer wouldn't hand over the torrent (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    const hash = torrentHash(buf);
    if (!hash) throw new IndexerError('The indexer sent something that isn’t a torrent file');
    return { file: buf, hash };
  }
  throw new IndexerError('Too many redirects fetching the torrent');
}
