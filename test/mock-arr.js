// Pretend Sonarr (port 8989) and Radarr (port 7878) for testing the import. node test/mock-arr.js
import http from 'node:http';

const KEY = 'arrkey';
const q = (id, name) => ({ quality: { id, name }, allowed: true, items: [] });
const sonarr = {
  'system/status': { appName: 'Sonarr', version: '4.0.11.2680' },
  series: [
    { id: 1, title: 'Breaking Bad', tvdbId: 4188, tmdbId: 0, imdbId: 'tt1396', monitored: true, monitorNewItems: 'all', qualityProfileId: 4, seriesType: 'standard', rootFolderPath: '/tv/', path: '/tv/Breaking Bad' },
    { id: 2, title: 'Taskmaster', tvdbId: 0, tmdbId: 63404, monitored: true, monitorNewItems: 'all', qualityProfileId: 4, seriesType: 'daily', rootFolderPath: '/tv/', path: '/tv/Taskmaster' },
    { id: 3, title: 'Not On TMDB', tvdbId: 1, tmdbId: 0, monitored: false, qualityProfileId: 4, seriesType: 'standard', rootFolderPath: '/tv/', path: '/tv/Nope' },
  ],
  'episode?seriesId=1': [1, 2, 3, 4, 5, 6, 7].map((e) => ({ seasonNumber: 1, episodeNumber: e, monitored: e > 4 })).concat([{ seasonNumber: 2, episodeNumber: 1, monitored: true }]),
  'episode?seriesId=2': [{ seasonNumber: 10, episodeNumber: 1, monitored: true }],
  qualityprofile: [{ id: 4, name: 'HD-1080p', upgradeAllowed: true, cutoff: 1001, minFormatScore: 0,
    items: [q(1, 'SDTV'), { id: 1001, name: 'WEB 1080p', allowed: true, items: [q(3, 'WEBDL-1080p'), q(15, 'WEBRip-1080p')] }, q(7, 'Bluray-1080p'), { ...q(20, 'Bluray-1080p Remux'), allowed: false }, q(13, 'Bluray-480p')],
    formatItems: [{ format: 1, name: 'x265', score: -50 }, { format: 2, name: 'Repack', score: 5 }, { format: 3, name: 'BR-DISK', score: -10000 }, { format: 4, name: 'HDR', score: 10 }] }],
  customformat: [
    { id: 1, name: 'x265', specifications: [{ implementation: 'ReleaseTitleSpecification', negate: false, required: true, fields: [{ name: 'value', value: '[xh][ ._-]?265|\\bHEVC(\\b|\\d)' }] }] },
    { id: 2, name: 'Repack', specifications: [{ implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: [{ name: 'value', value: '\\bRepack\\b' }] }] },
    { id: 3, name: 'BR-DISK', specifications: [{ implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: [{ name: 'value', value: '^(?!.*\\b(?:remux|mkv)\\b).*\\b(COMPLETE|ISO|BDISO)\\b' }] }] },
    { id: 4, name: 'HDR', specifications: [{ implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 7 }] }] },
  ],
  indexer: [
    { name: 'NZBgeek (Prowlarr)', implementation: 'Newznab', priority: 10, enableRss: true, fields: [{ name: 'baseUrl', value: 'http://prowlarr:9696/1/' }, { name: 'apiPath', value: '/api' }, { name: 'apiKey', value: '********' }, { name: 'categories', value: [5030, 5040] }] },
    { name: '1337x (Prowlarr)', implementation: 'Torznab', priority: 25, enableRss: true, fields: [{ name: 'baseUrl', value: 'http://prowlarr:9696/2/' }, { name: 'apiPath', value: '/api' }, { name: 'apiKey', value: '********' }, { name: 'categories', value: [5000] }] },
    { name: 'RARBG RSS', implementation: 'TorrentRssIndexer', fields: [] },
  ],
  downloadclient: [
    { name: 'qBittorrent', implementation: 'QBittorrent', removeCompletedDownloads: false, fields: [{ name: 'host', value: 'qbittorrent' }, { name: 'port', value: 8080 }, { name: 'useSsl', value: false }, { name: 'urlBase', value: '' }, { name: 'username', value: 'admin' }, { name: 'password', value: '********' }, { name: 'tvCategory', value: 'tv-sonarr' }] },
    { name: 'SABnzbd', implementation: 'Sabnzbd', removeCompletedDownloads: true, fields: [{ name: 'host', value: 'sabnzbd' }, { name: 'port', value: 8081 }, { name: 'useSsl', value: false }, { name: 'urlBase', value: '' }, { name: 'apiKey', value: '********' }, { name: 'tvCategory', value: 'tv' }] },
  ],
  rootfolder: [{ id: 1, path: '/tv' }],
  remotepathmapping: [{ host: 'qbittorrent', remotePath: '/downloads/', localPath: '/data/downloads/' }],
  delayprofile: [{ id: 1, order: 2147483647, enableUsenet: true, enableTorrent: true, preferredProtocol: 'usenet', usenetDelay: 60, torrentDelay: 120, bypassIfHighestQuality: true, tags: [] }],
  releaseprofile: [{ enabled: true, required: [], ignored: ['dubbed'], tags: [] }],
};
const radarr = {
  'system/status': { appName: 'Radarr', version: '5.14.0.9383' },
  movie: [
    { id: 1, title: 'The Matrix', tmdbId: 603, monitored: true, hasFile: true, qualityProfileId: 6, rootFolderPath: '/movies/', path: '/movies/The Matrix (1999)' },
    { id: 2, title: 'Alien', tmdbId: 348, monitored: true, hasFile: false, qualityProfileId: 6, rootFolderPath: '/movies/', path: '/movies/Alien (1979)' },
    { id: 3, title: '1917', tmdbId: 530915, monitored: false, hasFile: false, qualityProfileId: 7, rootFolderPath: '/movies-4k/', path: '/movies-4k/1917 (2019)' },
  ],
  qualityprofile: [
    { id: 6, name: 'HD-1080p', upgradeAllowed: true, cutoff: 7, items: [q(7, 'Bluray-1080p'), q(3, 'WEBDL-1080p'), q(15, 'WEBRip-1080p'), { ...q(24, 'CAM'), allowed: true }], formatItems: [] },
    { id: 7, name: 'Ultra-HD', upgradeAllowed: false, cutoff: 19, items: [q(19, 'Bluray-2160p'), q(18, 'WEBDL-2160p'), q(31, 'Remux-2160p')], formatItems: [] },
  ],
  customformat: [],
  indexer: [
    { name: 'NZBgeek (Prowlarr)', implementation: 'Newznab', priority: 10, enableRss: true, fields: [{ name: 'baseUrl', value: 'http://prowlarr:9696/1/' }, { name: 'apiPath', value: '/api' }, { name: 'apiKey', value: '********' }, { name: 'categories', value: [2000, 2040] }] },
  ],
  downloadclient: [
    { name: 'qBittorrent', implementation: 'QBittorrent', fields: [{ name: 'host', value: 'qbittorrent' }, { name: 'port', value: 8080 }, { name: 'useSsl', value: false }, { name: 'urlBase', value: '' }, { name: 'username', value: 'admin' }, { name: 'password', value: '********' }, { name: 'movieCategory', value: 'radarr' }] },
    { name: 'Transmission', implementation: 'Transmission', fields: [] },
  ],
  rootfolder: [{ id: 1, path: '/movies' }, { id: 2, path: '/movies-4k' }],
  remotepathmapping: [],
  delayprofile: [],
};

for (const [port, data] of [[8989, sonarr], [7878, radarr]]) {
  http.createServer((req, res) => {
    const path = req.url.replace(/^\/api\/v3\//, '');
    if (req.headers['x-api-key'] !== KEY) { res.writeHead(401); return res.end('Unauthorized'); }
    if (!(path in data)) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(data[path]));
  }).listen(port, () => console.log(`mock ${data['system/status'].appName} on ${port}`));
}
