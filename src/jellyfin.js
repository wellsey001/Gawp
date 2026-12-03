// Jellyfin-compatible API, so Findroid, Swiftfin, Infuse, Jellyfin for Android TV and friends can browse and play.
// Only the parts those apps use for films and TV. Gawp's own web app doesn't use any of this.
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getSetting, setSetting } from './db.js';
import { als, verifyPassword, clientIp, loginBlocked, loginFailed, loginSucceeded } from './auth.js';
import { directStream, ffmpegStream, findKeyframe, sidecarSubtitles, subtitleFile, TEXT_SUB_CODECS } from './playback.js';
import { playbackOptions, reportPlaying } from './routes-playback.js';

export const JF_VERSION = '12.4.0'; // what Findroid's SDK (1.9.x) was built against; older versions get a warning
const API_PREFIXES = new Set(['system', 'users', 'items', 'useritems', 'userviews', 'shows', 'videos', 'sessions', 'branding',
  'quickconnect', 'mediasegments', 'userplayeditems', 'userfavoriteitems', 'playingitems', 'displaypreferences', 'devices',
  'genres', 'search', 'localization', 'plugins', 'persons', 'studios', 'library', 'movies', 'auth', 'startup', 'emby', 'jellyfin',
  'socket', 'clientlog', 'scheduledtasks', 'livetv', 'channels', 'playlists', 'artists', 'musicgenres', 'trickplay']);

// ---------- ids ----------
// Jellyfin ids are GUIDs. Ours are small numbers, so each kind gets its own fixed prefix.
const PREFIX = { item: '0000000000004000a000', view: '0000000000004000b000', user: '0000000000004000c000', file: '0000000000004000d000' };
const jfId = (kind, n) => PREFIX[kind] + Number(n).toString(16).padStart(12, '0');
const hashId = (kind, name) => kind + crypto.createHash('sha1').update(String(name).toLowerCase()).digest('hex').slice(0, 31);
function parseId(s) {
  const hex = String(s || '').toLowerCase().replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  for (const [kind, p] of Object.entries(PREFIX)) if (hex.startsWith(p)) return { kind, id: parseInt(hex.slice(20), 16) };
  if (hex[0] === 'e') return { kind: 'person', hash: hex };
  if (hex[0] === 'f') return { kind: 'genre', hash: hex };
  return { kind: 'unknown', hex };
}

const TICKS = 10_000_000;
const RAW = Symbol('handler wrote the response itself');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const tag = (ref) => crypto.createHash('sha1').update(String(ref)).digest('hex').slice(0, 16);
/** SQLite "2026-01-01 10:00:00" (UTC) → "2026-01-01T10:00:00.0000000Z" */
function isoDate(s) {
  if (!s) return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00.0000000Z`;
  const d = new Date(/Z|[+-]\d\d:\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().replace(/\.(\d{3})Z$/, '.$10000Z');
}
const parseJson = (v, fb) => { if (v == null) return fb; try { return JSON.parse(v); } catch { return fb; } };

const KIND = { movie: 'Movie', series: 'Series', season: 'Season', episode: 'Episode' };
const TYPE_OF = { movie: 'movie', series: 'series', season: 'season', episode: 'episode', video: 'movie' };

// ---------- request helpers ----------

/** Parse `MediaBrowser Client="Findroid", Device="…", DeviceId="…", Version="…", Token="…"`. */
function authHeader(req) {
  const raw = req.headers.authorization || req.headers['x-emby-authorization'] || '';
  const out = {};
  for (const m of String(raw).matchAll(/(\w+)="([^"]*)"/g)) out[m[1].toLowerCase()] = decodeURIComponent(m[2]);
  return out;
}

/** Case-insensitive query access; lists accept commas and repeated keys. */
function queryOf(url) {
  const map = new Map();
  for (const [k, v] of url.searchParams) {
    const key = k.toLowerCase();
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(v);
  }
  const get = (k) => map.get(k.toLowerCase())?.[0] ?? null;
  return {
    get,
    list: (k) => (map.get(k.toLowerCase()) || []).flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean),
    bool: (k) => { const v = get(k); return v == null || v === '' ? null : /^(true|1)$/i.test(v); },
    int: (k) => { const v = get(k); return v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v); },
  };
}

export function createJellyfin({ db, log, HttpError, send, readJson, getItem, saveProgress, setPlayed, handleItemImage, tmdbImage, serveFile, nextEpisode, seriesNextUp, DATA_DIR, PORT }) {
  const serverId = () => {
    let id = getSetting(db, 'jf_server_id', null);
    if (!id) { id = crypto.randomBytes(16).toString('hex'); setSetting(db, 'jf_server_id', id); }
    return id;
  };
  const serverName = () => getSetting(db, 'server_name', null) || 'Gawp';
  const enabled = () => getSetting(db, 'jellyfin_api', true) !== false;

  // Last few requests we didn't understand, for the Apps settings page.
  const unhandled = [];
  const noteUnhandled = (req, pathname, client) => {
    unhandled.unshift({ at: new Date().toISOString(), method: req.method, path: pathname, client: client || null });
    unhandled.length = Math.min(unhandled.length, 25);
  };

  // ---------- tokens ----------

  function tokenFrom(req, url, auth) {
    const q = queryOf(url);
    return auth.token || req.headers['x-emby-token'] || req.headers['x-mediabrowser-token'] || q.get('api_key') || q.get('ApiKey') || null;
  }

  function userForToken(token) {
    if (!token) return null;
    const row = db.prepare(`SELECT t.id AS tid, t.last_used, t.device_id, t.device_name, t.client, t.version, u.id, u.username, u.role
                            FROM app_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`).get(sha(token));
    if (!row) return null;
    if (!row.last_used || Date.now() - Date.parse(`${row.last_used.replace(' ', 'T')}Z`) > 300_000) {
      db.prepare("UPDATE app_tokens SET last_used = datetime('now') WHERE id = ?").run(row.tid);
    }
    return { id: row.id, username: row.username, role: row.role, tokenId: row.tid, token, device: { id: row.device_id, name: row.device_name, client: row.client, version: row.version } };
  }

  // ---------- DTOs ----------

  function userDto(u) {
    const full = db.prepare('SELECT * FROM users WHERE id = ?').get(u.id) || u;
    const admin = full.role === 'admin';
    return {
      Name: full.username, ServerId: serverId(), Id: jfId('user', full.id),
      HasPassword: true, HasConfiguredPassword: true, HasConfiguredEasyPassword: false, EnableAutoLogin: false,
      LastLoginDate: isoDate(full.last_login), LastActivityDate: isoDate(full.last_login),
      Configuration: {
        PlayDefaultAudioTrack: true, SubtitleLanguagePreference: '', DisplayMissingEpisodes: false, GroupedFolders: [], SubtitleMode: 'Default',
        DisplayCollectionsView: false, EnableLocalPassword: false, OrderedViews: [], LatestItemsExcludes: [], MyMediaExcludes: [],
        HidePlayedInLatest: true, RememberAudioSelections: true, RememberSubtitleSelections: true, EnableNextEpisodeAutoPlay: true,
      },
      Policy: {
        IsAdministrator: admin, IsHidden: true, EnableCollectionManagement: false, EnableSubtitleManagement: false, EnableLyricManagement: false,
        IsDisabled: false, BlockedTags: [], AllowedTags: [], EnableUserPreferenceAccess: true, AccessSchedules: [], BlockUnratedItems: [],
        EnableRemoteControlOfOtherUsers: false, EnableSharedDeviceControl: false, EnableRemoteAccess: true, EnableLiveTvManagement: false,
        EnableLiveTvAccess: false, EnableMediaPlayback: true, EnableAudioPlaybackTranscoding: true, EnableVideoPlaybackTranscoding: true,
        EnablePlaybackRemuxing: true, ForceRemoteSourceTranscoding: false, EnableContentDeletion: false, EnableContentDeletionFromFolders: [],
        EnableContentDownloading: true, EnableSyncTranscoding: false, EnableMediaConversion: false, EnabledDevices: [], EnableAllDevices: true,
        EnabledChannels: [], EnableAllChannels: true, EnabledFolders: [], EnableAllFolders: true, InvalidLoginAttemptCount: 0,
        LoginAttemptsBeforeLockout: -1, MaxActiveSessions: 0, EnablePublicSharing: false, BlockedMediaFolders: [], BlockedChannels: [],
        RemoteClientBitrateLimit: 0, AuthenticationProviderId: 'Gawp', PasswordResetProviderId: 'Gawp', SyncPlayAccess: 'None',
      },
    };
  }

  function sessionDto(u) {
    const now = new Date().toISOString();
    return {
      PlayState: { CanSeek: false, IsPaused: false, IsMuted: false, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' },
      AdditionalUsers: [], Capabilities: { PlayableMediaTypes: ['Video'], SupportedCommands: [], SupportsMediaControl: false, SupportsPersistentIdentifier: true },
      RemoteEndPoint: '', PlayableMediaTypes: ['Video'], Id: u.device?.id ? sha(u.device.id).slice(0, 32) : '', UserId: jfId('user', u.id),
      UserName: u.username, Client: u.device?.client || '', LastActivityDate: now, LastPlaybackCheckIn: now,
      DeviceName: u.device?.name || '', DeviceId: u.device?.id || '', ApplicationVersion: u.device?.version || '',
      IsActive: true, SupportsMediaControl: false, SupportsRemoteControl: false, NowPlayingQueue: [], NowPlayingQueueFullItems: [],
      HasCustomDeviceName: false, ServerId: serverId(), SupportedCommands: [],
    };
  }

  const libs = () => db.prepare('SELECT * FROM libraries ORDER BY name').all();

  function viewDto(lib) {
    const counts = db.prepare(`SELECT COUNT(*) AS n FROM items WHERE library_id = ? AND type IN ('movie','series')`).get(lib.id).n;
    const sample = db.prepare(`SELECT id, backdrop, poster FROM items WHERE library_id = ? AND type IN ('movie','series') AND backdrop IS NOT NULL ORDER BY added_at DESC LIMIT 1`).get(lib.id);
    return {
      Name: lib.name, ServerId: serverId(), Id: jfId('view', lib.id), Etag: tag(`${lib.id}${lib.last_scan}`), DateCreated: isoDate(lib.created_at),
      CanDelete: false, CanDownload: false, SortName: lib.name.toLowerCase(), ExternalUrls: [], Path: '', EnableMediaSourceDisplay: true,
      ChildCount: counts, IsFolder: true, Type: 'CollectionFolder', CollectionType: lib.type === 'tv' ? 'tvshows' : 'movies',
      ParentId: serverId(), LocationType: 'FileSystem', MediaType: 'Unknown', LockedFields: [], LockData: false,
      ImageTags: sample ? { Primary: tag(`view${sample.backdrop}`) } : {}, BackdropImageTags: [], ImageBlurHashes: {},
      PrimaryImageAspectRatio: sample ? 16 / 9 : undefined,
      UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: String(lib.id), ItemId: jfId('view', lib.id) },
    };
  }

  /** Per-request cache of watch state and favourites for the current user. */
  function stateFor(userId) {
    const ps = new Map(db.prepare('SELECT * FROM playstate WHERE user_id = ?').all(userId).map((r) => [r.item_id, r]));
    const fav = new Set(db.prepare('SELECT item_id FROM favourites WHERE user_id = ?').all(userId).map((r) => r.item_id));
    return { ps, fav, userId };
  }

  const itemCache = new Map();
  const itemRow = (id) => {
    if (!itemCache.has(id)) itemCache.set(id, db.prepare('SELECT * FROM items WHERE id = ?').get(id) || null);
    return itemCache.get(id);
  };

  function filesOf(itemId) {
    return db.prepare('SELECT f.* FROM media_files f JOIN file_items fi ON fi.file_id = f.id WHERE fi.item_id = ? ORDER BY f.part, f.path').all(itemId);
  }

  const primaryRef = (it) => (it.type === 'episode' ? it.still : it.poster);

  function userData(it, st) {
    const key = String(it.id);
    const base = { Rating: undefined, PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: st.fav.has(it.id), Played: false, Key: key, ItemId: jfId('item', it.id) };
    if (it.type === 'movie' || it.type === 'episode') {
      const r = st.ps.get(it.id);
      if (r) {
        base.PlaybackPositionTicks = Math.round((r.position || 0) * TICKS);
        base.PlayCount = r.play_count || 0;
        base.Played = !!r.played;
        base.LastPlayedDate = isoDate(r.last_played);
        if (r.position > 0 && r.duration) base.PlayedPercentage = Math.min(100, (r.position / r.duration) * 100);
      }
    } else {
      const col = it.type === 'series' ? 'series_id' : 'parent_id';
      const eps = db.prepare(`SELECT id FROM items WHERE ${col} = ? AND type = 'episode'`).all(it.id);
      const played = eps.filter((e) => st.ps.get(e.id)?.played).length;
      base.UnplayedItemCount = eps.length - played;
      base.Played = eps.length > 0 && played === eps.length;
      if (eps.length) base.PlayedPercentage = (played / eps.length) * 100;
    }
    return base;
  }

  function itemDto(it, st, opts = {}) {
    const series = it.series_id ? itemRow(it.series_id) : null;
    const season = it.type === 'episode' && it.parent_id ? itemRow(it.parent_id) : null;
    const genres = parseJson(it.genres, []);
    const studios = parseJson(it.studios, []);
    const prim = primaryRef(it);
    const imageTags = {};
    if (prim) imageTags.Primary = tag(prim);
    if (it.logo) imageTags.Logo = tag(it.logo);
    if (it.backdrop) imageTags.Thumb = tag(`thumb${it.backdrop}`);
    const leaf = it.type === 'movie' || it.type === 'episode';
    const files = leaf ? filesOf(it.id) : [];
    const probe = files.length ? parseJson(files[0].probe, {}) : {};
    const runtimeSecs = probe.duration || (it.runtime ? it.runtime * 60 : null);
    const out = {
      Name: it.title, OriginalTitle: it.original_title || undefined, ServerId: serverId(), Id: jfId('item', it.id), Etag: tag(`${it.id}${it.updated_at}`),
      DateCreated: isoDate(it.added_at), CanDelete: false, CanDownload: leaf, SortName: it.sort_title,
      PremiereDate: isoDate(it.air_date) || (it.year ? `${it.year}-01-01T00:00:00.0000000Z` : undefined),
      ExternalUrls: [], Path: undefined, EnableMediaSourceDisplay: true, OfficialRating: it.certification || undefined, ChannelId: undefined,
      Overview: it.overview || undefined, Taglines: it.tagline ? [it.tagline] : [], Genres: genres,
      CommunityRating: it.rating != null ? Math.round(it.rating * 10) / 10 : undefined,
      RunTimeTicks: runtimeSecs ? Math.round(runtimeSecs * TICKS) : undefined,
      ProductionYear: it.year || undefined, IndexNumber: undefined, ParentIndexNumber: undefined,
      ProviderIds: Object.fromEntries(Object.entries({ Tmdb: it.tmdb_id, Imdb: it.imdb_id, Tvdb: it.tvdb_id }).filter(([, v]) => v).map(([k, v]) => [k, String(v)])),
      IsFolder: !leaf, ParentId: undefined, Type: KIND[it.type],
      Studios: studios.map((s) => ({ Name: s, Id: hashId('d', s) })),
      GenreItems: genres.map((g) => ({ Name: g, Id: hashId('f', g) })),
      LocalTrailerCount: 0, UserData: userData(it, st), ChildCount: undefined,
      SpecialFeatureCount: 0, DisplayPreferencesId: jfId('item', it.id), Tags: [],
      PrimaryImageAspectRatio: it.type === 'episode' ? 16 / 9 : 2 / 3,
      ImageTags: imageTags, BackdropImageTags: it.backdrop ? [tag(it.backdrop)] : [], ImageBlurHashes: {},
      LocationType: 'FileSystem', MediaType: leaf ? 'Video' : 'Unknown', LockedFields: [], LockData: false,
      Status: it.type === 'series' ? (/ended|cancel/i.test(it.status || '') ? 'Ended' : it.status ? 'Continuing' : undefined) : undefined,
      Chapters: leaf ? [] : undefined,
      Trickplay: undefined,
    };
    if (it.type === 'movie') out.ParentId = jfId('view', it.library_id);
    if (it.type === 'series') {
      out.ParentId = jfId('view', it.library_id);
      const c = db.prepare(`SELECT SUM(type = 'season') AS seasons, SUM(type = 'episode') AS eps FROM items WHERE series_id = ?`).get(it.id);
      out.ChildCount = c.seasons || 0;
      out.RecursiveItemCount = c.eps || 0;
      out.AirDays = [];
      if (it.year) out.ProductionYear = it.year;
    }
    if (it.type === 'season' || it.type === 'episode') {
      out.SeriesId = jfId('item', series.id);
      out.SeriesName = series.title;
      out.ParentLogoItemId = series.logo ? jfId('item', series.id) : undefined;
      out.ParentLogoImageTag = series.logo ? tag(series.logo) : undefined;
      out.ParentBackdropItemId = series.backdrop ? jfId('item', series.id) : undefined;
      out.ParentBackdropImageTags = series.backdrop ? [tag(series.backdrop)] : undefined;
      out.ParentThumbItemId = series.backdrop ? jfId('item', series.id) : undefined;
      out.ParentThumbImageTag = series.backdrop ? tag(`thumb${series.backdrop}`) : undefined;
      out.SeriesPrimaryImageTag = series.poster ? tag(series.poster) : undefined;
      out.SeriesStudio = parseJson(series.studios, [])[0];
      if (!it.genres) out.Genres = parseJson(series.genres, []);
      if (!out.OfficialRating && series.certification) out.OfficialRating = series.certification;
    }
    if (it.type === 'season') {
      out.IndexNumber = it.season_number;
      out.ParentId = out.SeriesId;
      const n = db.prepare("SELECT COUNT(*) AS n FROM items WHERE parent_id = ? AND type = 'episode'").get(it.id).n;
      out.ChildCount = n;
      out.RecursiveItemCount = n;
      if (!it.poster && series.poster) out.ImageTags.Primary = tag(`season${series.poster}`); // served from the series
      out.PrimaryImageAspectRatio = 2 / 3;
    }
    if (it.type === 'episode') {
      out.IndexNumber = it.episode_number ?? undefined;
      out.ParentIndexNumber = it.season_number ?? undefined;
      const extra = db.prepare("SELECT MAX(i.episode_number) AS last FROM file_items a JOIN file_items b ON b.file_id = a.file_id JOIN items i ON i.id = b.item_id WHERE a.item_id = ?").get(it.id);
      if (extra?.last && extra.last > it.episode_number) out.IndexNumberEnd = extra.last;
      if (season) {
        out.SeasonId = jfId('item', season.id);
        out.SeasonName = season.title;
        out.ParentId = out.SeasonId;
      }
      out.PremiereDate = isoDate(it.air_date);
      out.ProductionYear = it.air_date ? Number(it.air_date.slice(0, 4)) : undefined;
      if (!it.backdrop && series.backdrop) out.BackdropImageTags = [];
    }
    if (leaf) {
      out.VideoType = 'VideoFile';
      out.Container = files[0] ? containerOf(files[0].path) : undefined;
      out.HasSubtitles = files.some((f) => (parseJson(f.probe, {}).subtitles || []).length || (opts.mediaSources && sidecarSubtitles(f.path).length > 0));
      out.Width = probe.video?.width;
      out.Height = probe.video?.height;
      out.IsHD = (probe.video?.height || 0) >= 720;
      out.MediaSourceCount = files.length || undefined;
      if (opts.mediaSources) out.MediaSources = files.map((f) => mediaSource(it, f, null, opts.token));
      if (opts.mediaSources) out.MediaStreams = out.MediaSources[0]?.MediaStreams || [];
      if (!files.length) out.LocationType = 'Virtual';
    }
    if (opts.people || opts.full) {
      out.People = parseJson((it.type === 'episode' || it.type === 'season') && !it.people ? series.people : it.people, []).slice(0, 40).map((p) => ({
        Name: p.name, Id: hashId('e', p.name), Role: p.character || p.job || undefined, Type: p.character ? 'Actor' : (p.job === 'Director' ? 'Director' : p.job === 'Writer' || p.job === 'Screenplay' ? 'Writer' : 'Actor'),
        PrimaryImageTag: p.profile ? tag(p.profile) : undefined, ImageBlurHashes: {},
      }));
    }
    // Drop undefined so the JSON stays tidy (the SDK treats missing and null the same).
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  }

  // ---------- media sources ----------

  function containerOf(file) {
    const ext = path.extname(file).slice(1).toLowerCase();
    return { mkv: 'mkv', mp4: 'mp4', m4v: 'mp4', mov: 'mov', avi: 'avi', ts: 'ts', m2ts: 'ts', webm: 'webm', wmv: 'asf' }[ext] || ext;
  }

  const SUB_FORMAT = { subrip: 'srt', srt: 'srt', ass: 'ass', ssa: 'ssa', webvtt: 'vtt', vtt: 'vtt', mov_text: 'srt', text: 'srt' };
  const IMG_SUBS = { hdmv_pgs_subtitle: 'PGSSUB', pgssub: 'PGSSUB', dvd_subtitle: 'DVDSUB', dvdsub: 'DVDSUB', dvb_subtitle: 'DVBSUB' };
  const langName = (l) => {
    if (!l) return null;
    try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(l.length === 3 ? ({ eng: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', ita: 'it', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru', por: 'pt', dut: 'nl', nld: 'nl', swe: 'sv', dan: 'da', nor: 'no', fin: 'fi', pol: 'pl' }[l] || l) : l); } catch { return l; }
  };
  const channelsLabel = (c) => ({ 1: 'Mono', 2: 'Stereo', 6: '5.1', 8: '7.1' }[c] || (c ? `${c} ch` : ''));

  /** Map each Jellyfin stream index to what Gawp knows about it. Sidecar files come after the embedded streams. */
  function streamsFor(f, probe) {
    const used = new Set([...(probe.audio || []), ...(probe.subtitles || [])].map((s) => s.index));
    let videoIndex = 0;
    while (used.has(videoIndex)) videoIndex++;
    const maxIdx = Math.max(videoIndex, ...used, -1);
    const sidecars = sidecarSubtitles(f.path).map((s, i) => ({ ...s, index: maxIdx + 1 + i }));
    return { videoIndex, sidecars };
  }

  function subtitleDelivery(codec, external, profile, transcoding) {
    const fmt = SUB_FORMAT[codec];
    const subs = profile?.SubtitleProfiles;
    if (!fmt) return transcoding ? 'Encode' : 'Embed'; // picture subtitles
    if (!subs || !subs.length) return external ? 'External' : 'Embed';
    const has = (method, f) => subs.some((p) => p.Method === method && String(p.Format || '').toLowerCase().split(',').includes(f));
    if (!external && !transcoding && has('Embed', fmt)) return 'Embed';
    if (has('External', fmt) || subs.some((p) => p.Method === 'External')) return 'External';
    if (!external && !transcoding) return 'Embed';
    return transcoding ? 'Encode' : 'External';
  }

  function externalFormat(codec, profile) {
    const fmt = SUB_FORMAT[codec] || 'srt';
    const ext = (profile?.SubtitleProfiles || []).filter((p) => p.Method === 'External').map((p) => String(p.Format || '').toLowerCase());
    if (!ext.length || ext.some((e) => e.split(',').includes(fmt))) return fmt === 'ssa' ? 'ass' : fmt;
    for (const e of ['srt', 'vtt', 'ass']) if (ext.some((x) => x.split(',').includes(e))) return e;
    return 'srt';
  }

  function mediaStreams(it, f, profile, token, transcoding) {
    const probe = parseJson(f.probe, {});
    const { videoIndex, sidecars } = streamsFor(f, probe);
    const out = [];
    const v = probe.video;
    const msid = jfId('file', f.id);
    if (v) {
      const rangeType = { HDR10: 'HDR10', HLG: 'HLG', 'Dolby Vision': 'DOVI' }[v.hdr] || 'SDR';
      const res = v.height >= 2000 || v.width >= 3800 ? '4K' : v.height >= 1000 || v.width >= 1900 ? '1080p' : v.height >= 700 || v.width >= 1260 ? '720p' : v.height ? `${v.height}p` : '';
      out.push({
        Codec: v.codec, Profile: v.profile || undefined, Type: 'Video', Index: videoIndex, Width: v.width, Height: v.height,
        BitDepth: v.bitDepth, PixelFormat: v.pixFmt || undefined, AverageFrameRate: v.fps || undefined, RealFrameRate: v.fps || undefined,
        AspectRatio: v.width && v.height ? `${v.width}:${v.height}` : undefined, BitRate: probe.bitrate || undefined,
        VideoRange: rangeType === 'SDR' ? 'SDR' : 'HDR', VideoRangeType: rangeType, ColorTransfer: undefined,
        DisplayTitle: [res, String(v.codec || '').toUpperCase(), rangeType !== 'SDR' ? rangeType : ''].filter(Boolean).join(' '),
        IsInterlaced: false, IsDefault: true, IsForced: false, IsHearingImpaired: false, IsOriginal: false, IsExternal: false,
        IsTextSubtitleStream: false, SupportsExternalStream: false, IsAVC: v.codec === 'h264', Level: 0,
      });
    }
    for (const a of probe.audio || []) {
      out.push({
        Codec: a.codec, Profile: a.profile || undefined, Type: 'Audio', Index: a.index, Channels: a.channels || undefined, ChannelLayout: a.layout || undefined,
        Language: a.language || undefined, Title: a.title || undefined,
        DisplayTitle: [a.title || langName(a.language) || 'Unknown', String(a.codec || '').toUpperCase(), channelsLabel(a.channels), a.default ? 'Default' : ''].filter(Boolean).join(' - '),
        IsInterlaced: false, IsDefault: !!a.default, IsForced: false, IsHearingImpaired: false, IsOriginal: false, IsExternal: false,
        IsTextSubtitleStream: false, SupportsExternalStream: false,
      });
    }
    const sub = (s, external) => {
      const isText = external || TEXT_SUB_CODECS.has(s.codec);
      const method = subtitleDelivery(external ? s.codec : s.codec, external, profile, transcoding);
      const codec = external ? (s.codec === 'srt' ? 'subrip' : s.codec) : s.codec;
      const stream = {
        Codec: IMG_SUBS[codec] ? IMG_SUBS[codec] : codec, Type: 'Subtitle', Index: s.index, Language: s.language || undefined, Title: s.title || undefined,
        DisplayTitle: [s.title || langName(s.language) || 'Unknown', s.forced ? 'Forced' : '', s.sdh ? 'SDH' : '', String(SUB_FORMAT[codec] || codec || '').toUpperCase(), external ? 'External' : (s.default ? 'Default' : '')].filter(Boolean).join(' - '),
        IsInterlaced: false, IsDefault: !!s.default, IsForced: !!s.forced, IsHearingImpaired: !!(s.sdh || /sdh|hearing/i.test(s.title || '')),
        IsOriginal: false, IsExternal: !!external, IsTextSubtitleStream: isText, SupportsExternalStream: isText, DeliveryMethod: method,
      };
      if (external) stream.Path = path.basename(s.path);
      if (method === 'External') {
        const fmt = externalFormat(codec, profile);
        stream.DeliveryUrl = `/Videos/${jfId('item', it.id)}/${msid}/Subtitles/${s.index}/0/Stream.${fmt}${token ? `?ApiKey=${token}` : ''}`;
        stream.IsExternalUrl = false;
      }
      return stream;
    };
    for (const s of probe.subtitles || []) out.push(sub({ ...s, sdh: /sdh|hearing/i.test(s.title || '') }, false));
    for (const s of sidecars) out.push(sub(s, true));
    for (const s of out) for (const k of Object.keys(s)) if (s[k] === undefined) delete s[k];
    return out;
  }

  /** Can the app play this file as it is? Jellyfin's rules, simplified: container + video codec + audio codec + bitrate. */
  function directPlayable(f, probe, profile, maxBitrate, audioIndex) {
    if (maxBitrate && probe.bitrate && probe.bitrate > maxBitrate) return { ok: false, why: 'bitrate' };
    const dps = profile?.DirectPlayProfiles;
    if (!profile || !Array.isArray(dps) || dps.length === 0) return { ok: true };
    const container = containerOf(f.path);
    const aliases = { mkv: ['mkv', 'matroska', 'webm'], mp4: ['mp4', 'm4v', 'mov'], mov: ['mov', 'mp4'], ts: ['ts', 'mpegts', 'm2ts'], webm: ['webm', 'mkv'], avi: ['avi'], asf: ['asf', 'wmv'] };
    const vcodec = String(probe.video?.codec || '').toLowerCase();
    const audio = (probe.audio || []).find((a) => a.index === audioIndex) || (probe.audio || []).find((a) => a.default) || (probe.audio || [])[0];
    const acodec = String(audio?.codec || '').toLowerCase();
    const list = (s) => String(s || '').toLowerCase().split(',').map((x) => x.trim()).filter(Boolean);
    const codecAlias = { hevc: ['hevc', 'h265'], h264: ['h264', 'avc'], mpeg4: ['mpeg4', 'xvid', 'divx'], eac3: ['eac3', 'ec3'], truehd: ['truehd', 'mlp'], dts: ['dts', 'dca'] };
    const match = (allowed, codec) => !allowed.length || !codec || (codecAlias[codec] || [codec]).some((c) => allowed.includes(c));
    for (const p of dps) {
      if (p.Type && p.Type !== 'Video') continue;
      const cs = list(p.Container);
      if (cs.length && !(aliases[container] || [container]).some((c) => cs.includes(c))) continue;
      if (!match(list(p.VideoCodec), vcodec)) continue;
      if (!match(list(p.AudioCodec), acodec)) continue;
      return { ok: true };
    }
    return { ok: false, why: 'profile', copyVideo: dps.some((p) => list(p.VideoCodec).some((c) => (codecAlias[vcodec] || [vcodec]).includes(c))) };
  }

  function mediaSource(it, f, request, token) {
    const probe = parseJson(f.probe, {});
    const profile = request?.DeviceProfile || null;
    const maxBitrate = Number(request?.MaxStreamingBitrate) || null;
    const audioIndex = request?.AudioStreamIndex ?? null;
    const allowDirect = request?.EnableDirectPlay !== false && request?.EnableDirectStream !== false;
    const dp = allowDirect ? directPlayable(f, probe, profile, maxBitrate, audioIndex) : { ok: false, why: 'disabled', copyVideo: false };
    const transcoding = !dp.ok;
    const id = jfId('file', f.id);
    const audioStreams = probe.audio || [];
    const defAudio = audioStreams.find((a) => a.default) || audioStreams[0];
    const qual = parseJson(f.quality, {});
    const src = {
      Protocol: 'File', Id: id, Path: path.basename(f.path), Type: 'Default', Container: containerOf(f.path), Size: f.size,
      Name: files_label(f, probe, qual), IsRemote: false, ETag: tag(`${f.path}${f.mtime}`),
      RunTimeTicks: probe.duration ? Math.round(probe.duration * TICKS) : (it.runtime ? it.runtime * 60 * TICKS : undefined),
      ReadAtNativeFramerate: false, IgnoreDts: false, IgnoreIndex: false, GenPtsInput: false,
      SupportsTranscoding: true, SupportsDirectStream: dp.ok, SupportsDirectPlay: dp.ok, IsInfiniteStream: false,
      UseMostCompatibleTranscodingProfile: false, RequiresOpening: false, RequiresClosing: false, RequiresLooping: false, SupportsProbing: true,
      VideoType: 'VideoFile', MediaStreams: mediaStreams(it, f, profile, token, transcoding), MediaAttachments: [], Formats: [],
      Bitrate: probe.bitrate || undefined, RequiredHttpHeaders: {}, DefaultAudioStreamIndex: defAudio?.index,
      TranscodingSubProtocol: 'http', HasSegments: false,
    };
    if (transcoding) {
      const height = Math.min(probe.video?.height || 1080, maxBitrate && maxBitrate < 4e6 ? 720 : 1080);
      const mode = dp.why === 'profile' && dp.copyVideo ? 'remux' : 'transcode';
      const q = new URLSearchParams({
        static: 'false', mediaSourceId: id, playSessionId: request?.PlaySessionId || '', mode,
        maxHeight: String(height), ...(maxBitrate ? { videoBitRate: String(Math.round(maxBitrate * 0.9)) } : {}),
        ...(audioIndex != null ? { audioStreamIndex: String(audioIndex) } : {}),
        ...(request?.SubtitleStreamIndex != null && request.SubtitleStreamIndex >= 0 ? { subtitleStreamIndex: String(request.SubtitleStreamIndex) } : {}),
        ...(token ? { ApiKey: token } : {}),
      });
      src.TranscodingUrl = `/Videos/${jfId('item', it.id)}/stream.mp4?${q}`;
      src.TranscodingContainer = 'mp4';
      src.TranscodeReasons = dp.why === 'bitrate' ? ['ContainerBitrateExceedsLimit'] : ['VideoCodecNotSupported'];
    }
    for (const k of Object.keys(src)) if (src[k] === undefined) delete src[k];
    return src;
  }

  function files_label(f, probe, qual) {
    const res = probe.video?.height ? (probe.video.height >= 2000 ? '4K' : `${probe.video.height >= 1000 ? 1080 : probe.video.height >= 700 ? 720 : probe.video.height}p`) : qual.resolution;
    return [res, qual.source, path.basename(f.path, path.extname(f.path))].filter(Boolean).slice(0, 1).join(' ') || path.basename(f.path);
  }

  // ---------- queries ----------

  const allItems = () => db.prepare('SELECT * FROM items').all();
  const EP_SORT = (a, b) => ((a.season_number === 0) - (b.season_number === 0)) || (a.season_number - b.season_number) || ((a.episode_number ?? 0) - (b.episode_number ?? 0)) || String(a.air_date || '').localeCompare(String(b.air_date || ''));

  let personIndex = { at: 0, map: new Map() };
  function personByHash(hash) {
    if (Date.now() - personIndex.at > 120_000) {
      const map = new Map();
      for (const r of db.prepare("SELECT id, people FROM items WHERE people IS NOT NULL AND type IN ('movie','series')").all()) {
        for (const p of parseJson(r.people, [])) {
          const h = hashId('e', p.name);
          if (!map.has(h)) map.set(h, { name: p.name, profile: p.profile, items: new Set() });
          map.get(h).items.add(r.id);
        }
      }
      personIndex = { at: Date.now(), map };
    }
    return personIndex.map.get(hash) || null;
  }

  function sortItems(list, st, sortBy, sortOrder) {
    const keys = sortBy.length ? sortBy : ['SortName'];
    const orders = sortOrder.length ? sortOrder : ['Ascending'];
    const val = (it, k) => {
      switch (k.toLowerCase()) {
        case 'sortname': case 'name': return (it.sort_title || it.title || '').toLowerCase();
        case 'datecreated': return it.added_at || '';
        case 'premieredate': case 'productionyear': return it.air_date || (it.year ? `${it.year}` : '');
        case 'communityrating': case 'criticrating': return it.rating ?? -1;
        case 'officialrating': return it.certification || '';
        case 'runtime': return it.runtime || 0;
        case 'dateplayed': case 'datelastcontentadded': return k.toLowerCase() === 'dateplayed' ? (st.ps.get(it.id)?.last_played || '') : (it._latest || it.added_at || '');
        case 'playcount': return st.ps.get(it.id)?.play_count || 0;
        case 'indexnumber': return it.type === 'season' ? it.season_number : it.episode_number ?? 0;
        case 'parentindexnumber': return it.season_number ?? 0;
        case 'airedepisodeorder': return `${String(it.season_number ?? 0).padStart(4, '0')}${String(it.episode_number ?? 0).padStart(5, '0')}`;
        case 'random': return Math.random();
        default: return (it.sort_title || '').toLowerCase();
      }
    };
    return list.sort((a, b) => {
      for (let i = 0; i < keys.length; i++) {
        const dir = /^desc/i.test(orders[Math.min(i, orders.length - 1)]) ? -1 : 1;
        const x = val(a, keys[i]);
        const y = val(b, keys[i]);
        if (x < y) return -dir;
        if (x > y) return dir;
      }
      return 0;
    });
  }

  function page(list, q) {
    const start = Math.max(0, q.int('startIndex') || 0);
    const limit = q.int('limit');
    const slice = limit != null && limit >= 0 ? list.slice(start, start + limit) : list.slice(start);
    return { slice, total: list.length, start };
  }

  function queryItems(q, st) {
    let list;
    const parent = q.get('parentId') ? parseId(q.get('parentId')) : null;
    const recursive = q.bool('recursive') === true;
    const types = q.list('includeItemTypes').map((t) => TYPE_OF[t.toLowerCase()]).filter(Boolean);
    const wantedTypes = q.list('includeItemTypes');
    const exclude = q.list('excludeItemTypes').map((t) => TYPE_OF[t.toLowerCase()]).filter(Boolean);
    const ids = q.list('ids').map(parseId).filter((x) => x?.kind === 'item').map((x) => x.id);

    if (wantedTypes.length && !types.length) return { slice: [], total: 0, start: 0 }; // only asked for things we don't have (music, books…)
    if (ids.length) {
      list = ids.map(itemRow).filter(Boolean);
    } else if (parent?.kind === 'view') {
      list = db.prepare('SELECT * FROM items WHERE library_id = ?').all(parent.id);
      if (!recursive && !types.length) list = list.filter((i) => i.type === 'movie' || i.type === 'series');
    } else if (parent?.kind === 'item') {
      const p = itemRow(parent.id);
      if (!p) throw new HttpError(404, 'Not found');
      if (p.type === 'series') list = db.prepare(recursive ? "SELECT * FROM items WHERE series_id = ?" : "SELECT * FROM items WHERE parent_id = ? AND type = 'season'").all(p.id);
      else if (p.type === 'season') list = db.prepare("SELECT * FROM items WHERE parent_id = ? AND type = 'episode'").all(p.id);
      else list = [];
    } else if (parent?.kind === 'person') {
      const person = personByHash(parent.hash);
      list = person ? [...person.items].map(itemRow).filter(Boolean) : [];
    } else if (parent?.kind === 'genre') {
      list = allItems().filter((i) => (i.type === 'movie' || i.type === 'series') && parseJson(i.genres, []).some((g) => hashId('f', g) === parent.hash));
    } else if (parent) {
      list = [];
    } else if (!recursive && !types.length && !q.get('searchTerm') && !q.list('filters').length && q.bool('isFavorite') == null) {
      return { views: true };
    } else {
      list = allItems();
    }

    if (types.length) list = list.filter((i) => types.includes(i.type));
    else if (recursive && !ids.length && !parent) list = list.filter((i) => i.type === 'movie' || i.type === 'series' || i.type === 'episode');
    if (exclude.length) list = list.filter((i) => !exclude.includes(i.type));

    const filters = q.list('filters').map((f) => f.toLowerCase());
    const fav = q.bool('isFavorite') ?? (filters.includes('isfavorite') ? true : null);
    if (fav != null) list = list.filter((i) => st.fav.has(i.id) === fav);
    let played = q.bool('isPlayed');
    if (filters.includes('isplayed')) played = true;
    if (filters.includes('isunplayed')) played = false;
    if (played != null) list = list.filter((i) => !!userData(i, st).Played === played);
    if (filters.includes('isresumable')) list = list.filter((i) => { const r = st.ps.get(i.id); return r && r.position > 0 && !r.played; });
    if (filters.includes('isfolder')) list = list.filter((i) => i.type === 'series' || i.type === 'season');
    if (filters.includes('isnotfolder')) list = list.filter((i) => i.type === 'movie' || i.type === 'episode');

    const term = (q.get('searchTerm') || '').trim().toLowerCase();
    if (term) {
      const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      list = list.filter((i) => norm(i.title).includes(norm(term)) || norm(i.original_title).includes(norm(term)));
    }
    const start = (q.get('nameStartsWith') || '').toLowerCase();
    if (start) list = list.filter((i) => (i.sort_title || i.title).toLowerCase().startsWith(start));
    const lt = (q.get('nameLessThan') || '').toLowerCase();
    if (lt) list = list.filter((i) => (i.sort_title || i.title).toLowerCase() < lt);
    const persons = q.list('personIds').map(parseId).filter((p) => p?.kind === 'person');
    if (persons.length) {
      const ok = new Set(persons.flatMap((p) => [...(personByHash(p.hash)?.items || [])]));
      list = list.filter((i) => ok.has(i.id));
    }
    const genres = q.list('genres').map((g) => g.toLowerCase());
    const genreIds = q.list('genreIds').map((g) => g.toLowerCase().replace(/-/g, ''));
    if (genres.length || genreIds.length) {
      list = list.filter((i) => parseJson(i.genres, []).some((g) => genres.includes(g.toLowerCase()) || genreIds.includes(hashId('f', g))));
    }
    const years = q.list('years').map(Number);
    if (years.length) list = list.filter((i) => years.includes(i.year));
    if (q.list('mediaTypes').length && !q.list('mediaTypes').some((m) => /^video$/i.test(m))) list = [];
    if (q.list('mediaTypes').some((m) => /^video$/i.test(m))) list = list.filter((i) => i.type === 'movie' || i.type === 'episode');
    if (q.bool('hasTmdbId')) list = list.filter((i) => i.tmdb_id);
    const seriesStatus = q.list('seriesStatus').map((s) => s.toLowerCase());
    if (seriesStatus.length) list = list.filter((i) => i.type !== 'series' || seriesStatus.includes(/ended|cancel/i.test(i.status || '') ? 'ended' : 'continuing'));
    const minRating = q.int('minCommunityRating');
    if (minRating != null) list = list.filter((i) => (i.rating || 0) >= minRating);

    const sortBy = q.list('sortBy');
    if (!sortBy.length && list.every((i) => i.type === 'episode')) list.sort(EP_SORT);
    else if (!sortBy.length && list.every((i) => i.type === 'season')) list.sort((a, b) => ((a.season_number === 0) - (b.season_number === 0)) || a.season_number - b.season_number);
    else sortItems(list, st, sortBy, q.list('sortOrder'));
    return page(list, q);
  }

  // ---------- routes ----------

  const routes = [];
  const r = (method, patterns, handler, access = 'user') => {
    for (const pattern of patterns.split('|')) {
      const keys = [];
      const re = new RegExp(`^${pattern.replace(/\./g, '\\.').replace(/\{(\w+)\}/g, (_, k) => { keys.push(k); return '([^/]+?)'; })}/?$`, 'i');
      for (const m of method.split('|')) routes.push({ method: m, re, keys, handler, access });
    }
  };

  const result = (items, total, start) => ({ Items: items, TotalRecordCount: total ?? items.length, StartIndex: start || 0 });
  const wantsSources = (q) => q.list('fields').some((f) => /^mediasources$|^mediastreams$/i.test(f));
  const wantsPeople = (q) => q.list('fields').some((f) => /^people$/i.test(f));
  const dto = (c) => (it) => itemDto(it, c.st, { mediaSources: wantsSources(c.q), people: wantsPeople(c.q), token: c.user.token });

  function needItem(idStr) {
    const p = parseId(idStr);
    if (!p || p.kind !== 'item') throw new HttpError(404, 'Not found');
    const it = itemRow(p.id);
    if (!it) throw new HttpError(404, 'Not found');
    return it;
  }

  // System
  const publicInfo = () => ({
    LocalAddress: getSetting(db, 'jf_address', null) || `http://${lanAddress()}:${PORT}`, ServerName: serverName(), Version: JF_VERSION,
    ProductName: 'Jellyfin Server', OperatingSystem: '', Id: serverId(), StartupWizardCompleted: true,
  });
  r('GET', '/System/Info/Public', () => publicInfo(), 'public');
  r('GET', '/System/Info', () => ({
    ...publicInfo(), OperatingSystemDisplayName: 'Linux', PackageName: 'gawp', HasPendingRestart: false, IsShuttingDown: false,
    SupportsLibraryMonitor: false, WebSocketPortNumber: Number(PORT), CompletedInstallations: [], CanSelfRestart: false,
    CanLaunchWebBrowser: false, ProgramDataPath: '', WebPath: '', ItemsByNamePath: '', CachePath: '', LogPath: '', InternalMetadataPath: '',
    TranscodingTempPath: '', CastReceiverApplications: [], HasUpdateAvailable: false, EncoderLocation: 'System', SystemArchitecture: os.arch(),
  }));
  r('GET|POST', '/System/Ping', () => 'Jellyfin Server', 'public');
  r('GET', '/System/Endpoint', ({ req }) => ({ IsLocal: true, IsInNetwork: true, IsRemote: !!clientIp(req) && false }));
  r('GET', '/Branding/Configuration', () => ({ LoginDisclaimer: '', CustomCss: '', SplashscreenEnabled: false }), 'public');
  r('GET', '/Branding/Css|/Branding/Css.css', () => '', 'public');
  r('GET', '/QuickConnect/Enabled', () => false, 'public');
  r('GET', '/Localization/Cultures|/Localization/Countries|/Localization/ParentalRatings', () => [], 'public');
  r('GET', '/Localization/Options', () => [{ Name: 'English', Value: 'en-GB' }], 'public');
  r('GET', '/Plugins', () => []);
  r('GET', '/Startup/Configuration', () => ({ UICulture: 'en-GB', MetadataCountryCode: 'GB', PreferredMetadataLanguage: 'en' }), 'public');

  // Users
  r('GET', '/Users/Public', () => [], 'public'); // don't list accounts to strangers; apps fall back to a username box
  r('POST', '/Users/AuthenticateByName', async ({ req, body, auth }) => {
    const wait = loginBlocked(req);
    if (wait) throw new HttpError(429, `Too many attempts. Try again in ${wait} minutes.`);
    const name = String(body.Username || body.username || '').trim();
    const pw = String(body.Pw ?? body.pw ?? body.Password ?? '');
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(name);
    if (!u || !verifyPassword(pw, u.password_hash)) {
      loginFailed(req);
      log(`App sign-in failed for "${name.slice(0, 40)}" from ${clientIp(req)} (${auth.client || 'unknown app'})`);
      throw new HttpError(401, 'Wrong username or password');
    }
    loginSucceeded(req);
    const deviceId = String(auth.deviceid || req.headers['x-emby-device-id'] || `anon-${clientIp(req)}`).slice(0, 200);
    const token = crypto.randomBytes(24).toString('hex');
    db.prepare('DELETE FROM app_tokens WHERE user_id = ? AND device_id = ?').run(u.id, deviceId);
    db.prepare('INSERT INTO app_tokens (token_hash, user_id, device_id, device_name, client, version, ip, last_used) VALUES (?, ?, ?, ?, ?, ?, ?, datetime(\'now\'))')
      .run(sha(token), u.id, deviceId, String(auth.device || '').slice(0, 100), String(auth.client || '').slice(0, 100), String(auth.version || '').slice(0, 40), clientIp(req));
    db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(u.id);
    log(`${u.username} signed in from ${auth.client || 'an app'} on ${auth.device || 'a device'}`);
    const user = { id: u.id, username: u.username, role: u.role, device: { id: deviceId, name: auth.device, client: auth.client, version: auth.version } };
    return { User: userDto(user), SessionInfo: sessionDto(user), AccessToken: token, ServerId: serverId() };
  }, 'public');
  r('GET', '/Users/Me', ({ user }) => userDto(user));
  r('GET', '/Users', ({ user }) => (user.role === 'admin' ? db.prepare('SELECT * FROM users ORDER BY id').all() : [user]).map(userDto));
  r('GET', '/Users/{userId}', ({ user, params }) => {
    const p = parseId(params.userId);
    if (!p || p.kind !== 'user') throw new HttpError(404, 'Not found');
    if (p.id !== user.id && user.role !== 'admin') throw new HttpError(403, 'Forbidden');
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(p.id);
    if (!u) throw new HttpError(404, 'Not found');
    return userDto(u);
  });
  r('GET|HEAD', '/Users/{userId}/Images/{type}|/UserImage', () => { throw new HttpError(404, 'No picture'); }, 'public');
  r('POST', '/Sessions/Logout', ({ user }) => { db.prepare('DELETE FROM app_tokens WHERE id = ?').run(user.tokenId); return null; });
  r('GET', '/Sessions', ({ user }) => [sessionDto(user)]);
  r('POST', '/Sessions/Capabilities|/Sessions/Capabilities/Full', () => null);
  r('POST', '/Devices/Options', () => null);
  r('GET', '/DisplayPreferences/{id}', ({ params }) => ({
    Id: params.id, SortBy: 'SortName', RememberIndexing: false, PrimaryImageHeight: 250, PrimaryImageWidth: 250, CustomPrefs: {},
    ScrollDirection: 'Horizontal', ShowBackdrop: true, RememberSorting: false, SortOrder: 'Ascending', ShowSidebar: false, Client: 'emby',
  }));
  r('POST', '/DisplayPreferences/{id}', () => null);

  // Libraries
  const views = () => libs().map(viewDto);
  r('GET', '/UserViews|/Users/{userId}/Views', () => { const v = views(); return result(v, v.length, 0); });
  r('GET', '/Library/VirtualFolders', () => libs().map((l) => ({ Name: l.name, Locations: [], CollectionType: l.type === 'tv' ? 'tvshows' : 'movies', ItemId: jfId('view', l.id) })));
  r('GET', '/Library/MediaFolders', () => { const v = views(); return result(v, v.length, 0); });
  r('GET', '/Items/Counts', () => {
    const c = db.prepare("SELECT SUM(type = 'movie') AS m, SUM(type = 'series') AS s, SUM(type = 'episode') AS e FROM items").get();
    return { MovieCount: c.m || 0, SeriesCount: c.s || 0, EpisodeCount: c.e || 0, ArtistCount: 0, ProgramCount: 0, TrailerCount: 0, SongCount: 0, AlbumCount: 0, MusicVideoCount: 0, BoxSetCount: 0, BookCount: 0, ItemCount: (c.m || 0) + (c.s || 0) + (c.e || 0) };
  });

  // Items
  const itemsHandler = (c) => {
    const res = queryItems(c.q, c.st);
    if (res.views) { const v = views(); return result(v, v.length, 0); }
    return result(res.slice.map(dto(c)), res.total, res.start);
  };
  r('GET', '/Items|/Users/{userId}/Items', itemsHandler);

  const latest = (c) => {
    const parent = c.q.get('parentId') ? parseId(c.q.get('parentId')) : null;
    const limit = c.q.int('limit') ?? 20;
    const types = c.q.list('includeItemTypes').map((t) => TYPE_OF[t.toLowerCase()]).filter(Boolean);
    const libIds = parent?.kind === 'view' ? [parent.id] : libs().map((l) => l.id);
    let out = [];
    for (const libId of libIds) {
      const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(libId);
      if (!lib) continue;
      if (lib.type === 'movies') {
        out.push(...db.prepare("SELECT * FROM items WHERE library_id = ? AND type = 'movie' ORDER BY added_at DESC LIMIT ?").all(libId, limit * 2));
      } else if (types.includes('episode') && c.q.bool('groupItems') === false) {
        out.push(...db.prepare("SELECT * FROM items WHERE library_id = ? AND type = 'episode' ORDER BY added_at DESC LIMIT ?").all(libId, limit * 2));
      } else {
        // Group new episodes into their series, newest first
        out.push(...db.prepare(`SELECT s.*, MAX(e.added_at) AS _latest FROM items s JOIN items e ON e.series_id = s.id AND e.type = 'episode'
                                WHERE s.library_id = ? AND s.type = 'series' GROUP BY s.id ORDER BY _latest DESC LIMIT ?`).all(libId, limit * 2));
      }
    }
    if (types.length) out = out.filter((i) => types.includes(i.type));
    if (c.q.bool('isPlayed') === false) out = out.filter((i) => !userData(i, c.st).Played);
    out.sort((a, b) => String(b._latest || b.added_at).localeCompare(String(a._latest || a.added_at)));
    return out.slice(0, limit).map(dto(c));
  };
  r('GET', '/Items/Latest|/Users/{userId}/Items/Latest', latest);

  const resume = (c) => {
    const parent = c.q.get('parentId') ? parseId(c.q.get('parentId')) : null;
    const types = c.q.list('includeItemTypes').map((t) => TYPE_OF[t.toLowerCase()]).filter(Boolean);
    let list = db.prepare(`SELECT i.*, p.last_played AS _lp FROM items i JOIN playstate p ON p.item_id = i.id AND p.user_id = ?
                           WHERE p.position > 0 AND p.played = 0 AND i.type IN ('movie','episode') ORDER BY p.last_played DESC`).all(c.user.id);
    if (parent?.kind === 'view') list = list.filter((i) => i.library_id === parent.id);
    if (types.length) list = list.filter((i) => types.includes(i.type));
    const term = (c.q.get('searchTerm') || '').toLowerCase();
    if (term) list = list.filter((i) => i.title.toLowerCase().includes(term));
    const { slice, total, start } = page(list, c.q);
    return result(slice.map(dto(c)), total, start);
  };
  r('GET', '/UserItems/Resume|/Users/{userId}/Items/Resume', resume);

  r('GET', '/Items/Suggestions|/Users/{userId}/Suggestions', (c) => {
    const types = c.q.list('type').concat(c.q.list('includeItemTypes')).map((t) => TYPE_OF[t.toLowerCase()]).filter(Boolean);
    let list = db.prepare("SELECT * FROM items WHERE type IN ('movie','series') ORDER BY RANDOM() LIMIT 200").all();
    if (types.length) list = list.filter((i) => types.includes(i.type));
    list = list.filter((i) => !userData(i, c.st).Played);
    const { slice, total, start } = page(list, c.q);
    return result(slice.map(dto(c)), total, start);
  });

  r('GET', '/Items/Filters|/Items/Filters2', () => {
    const rows = db.prepare("SELECT genres, year, certification FROM items WHERE type IN ('movie','series')").all();
    const genres = new Set(); const years = new Set(); const ratings = new Set();
    for (const row of rows) { parseJson(row.genres, []).forEach((g) => genres.add(g)); if (row.year) years.add(row.year); if (row.certification) ratings.add(row.certification); }
    return { Genres: [...genres].sort(), Tags: [], OfficialRatings: [...ratings].sort(), Years: [...years].sort((a, b) => a - b) };
  });

  r('GET', '/Genres', (c) => {
    const parent = c.q.get('parentId') ? parseId(c.q.get('parentId')) : null;
    const rows = db.prepare(`SELECT genres FROM items WHERE type IN ('movie','series') ${parent?.kind === 'view' ? 'AND library_id = ?' : ''}`).all(...(parent?.kind === 'view' ? [parent.id] : []));
    const counts = new Map();
    for (const row of rows) for (const g of parseJson(row.genres, [])) counts.set(g, (counts.get(g) || 0) + 1);
    const all = [...counts.keys()].sort().map((g) => ({ Name: g, ServerId: serverId(), Id: hashId('f', g), Type: 'Genre', IsFolder: true, ChildCount: counts.get(g), ImageTags: {}, BackdropImageTags: [], LocationType: 'Virtual', MediaType: 'Unknown', UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: g, ItemId: hashId('f', g) } }));
    const { slice, total, start } = page(all, c.q);
    return result(slice, total, start);
  });

  r('GET', '/Search/Hints', (c) => {
    const term = (c.q.get('searchTerm') || '').trim().toLowerCase();
    if (!term) return { SearchHints: [], TotalRecordCount: 0 };
    const list = db.prepare("SELECT * FROM items WHERE type IN ('movie','series','episode') AND (LOWER(title) LIKE ? OR LOWER(original_title) LIKE ?) ORDER BY type = 'episode', sort_title LIMIT 200").all(`%${term}%`, `%${term}%`);
    const { slice, total } = page(list, c.q);
    return {
      SearchHints: slice.map((i) => {
        const series = i.series_id ? itemRow(i.series_id) : null;
        const prim = primaryRef(i);
        return {
          ItemId: jfId('item', i.id), Id: jfId('item', i.id), Name: i.title, Type: KIND[i.type], ProductionYear: i.year || undefined,
          PrimaryImageTag: prim ? tag(prim) : undefined, MediaType: i.type === 'movie' || i.type === 'episode' ? 'Video' : 'Unknown',
          IsFolder: i.type === 'series', Series: series?.title, IndexNumber: i.episode_number ?? undefined, ParentIndexNumber: i.season_number ?? undefined, Artists: [],
        };
      }).map((h) => { for (const k of Object.keys(h)) if (h[k] === undefined) delete h[k]; return h; }),
      TotalRecordCount: total,
    };
  });

  r('GET', '/Persons', (c) => {
    personByHash('');
    const term = (c.q.get('searchTerm') || '').toLowerCase();
    let list = [...personIndex.map.entries()].filter(([, p]) => !term || p.name.toLowerCase().includes(term));
    list.sort((a, b) => b[1].items.size - a[1].items.size);
    const { slice, total, start } = page(list, c.q);
    return result(slice.map(([h, p]) => ({ Name: p.name, ServerId: serverId(), Id: h, Type: 'Person', ImageTags: p.profile ? { Primary: tag(p.profile) } : {}, BackdropImageTags: [], LocationType: 'Virtual', MediaType: 'Unknown', IsFolder: false })), total, start);
  });

  r('GET', '/Items/{id}|/Users/{userId}/Items/{id}', (c) => {
    const p = parseId(c.params.id);
    if (p?.kind === 'view') {
      const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(p.id);
      if (!lib) throw new HttpError(404, 'Not found');
      return viewDto(lib);
    }
    if (p?.kind === 'person') {
      const person = personByHash(p.hash);
      if (!person) throw new HttpError(404, 'Not found');
      return { Name: person.name, ServerId: serverId(), Id: p.hash, Type: 'Person', ImageTags: person.profile ? { Primary: tag(person.profile) } : {}, BackdropImageTags: [], LocationType: 'Virtual', MediaType: 'Unknown', IsFolder: false, Overview: '', ProviderIds: {}, UserData: { PlaybackPositionTicks: 0, PlayCount: 0, IsFavorite: false, Played: false, Key: p.hash, ItemId: p.hash } };
    }
    if (p?.kind === 'genre') throw new HttpError(404, 'Not found');
    if (p?.kind === 'unknown' && p.hex === serverId()) return { Name: 'Root', ServerId: serverId(), Id: serverId(), Type: 'UserRootFolder', IsFolder: true, ImageTags: {}, BackdropImageTags: [], LocationType: 'FileSystem', MediaType: 'Unknown' };
    const it = needItem(c.params.id);
    return itemDto(it, c.st, { mediaSources: true, people: true, full: true, token: c.user.token });
  });

  r('GET', '/Items/{id}/Similar|/Shows/{id}/Similar|/Movies/{id}/Similar', (c) => {
    const it = needItem(c.params.id);
    const g = new Set(parseJson(it.genres, []));
    const limit = c.q.int('limit') ?? 12;
    const list = db.prepare('SELECT * FROM items WHERE type = ? AND id != ?').all(it.type === 'movie' ? 'movie' : 'series', it.id)
      .map((x) => ({ x, score: parseJson(x.genres, []).filter((y) => g.has(y)).length + Math.random() * 0.5 }))
      .filter((s) => s.score >= 1).sort((a, b) => b.score - a.score).slice(0, limit).map((s) => s.x);
    return result(list.map(dto(c)), list.length, 0);
  });
  r('GET', '/Items/{id}/Intros|/Users/{userId}/Items/{id}/Intros', () => result([], 0, 0));
  r('GET', '/Items/{id}/LocalTrailers|/Users/{userId}/Items/{id}/LocalTrailers|/Items/{id}/SpecialFeatures|/Users/{userId}/Items/{id}/SpecialFeatures', () => []);
  r('GET', '/Items/{id}/ThemeMedia', () => {
    const empty = { Items: [], TotalRecordCount: 0, StartIndex: 0 };
    return { ThemeVideosResult: empty, ThemeSongsResult: empty, SoundtrackSongsResult: empty };
  });
  r('GET', '/Items/{id}/Ancestors', (c) => {
    const it = needItem(c.params.id);
    const out = [];
    let cur = it;
    while (cur?.parent_id) { cur = itemRow(cur.parent_id); if (cur) out.push(dto(c)(cur)); }
    const lib = db.prepare('SELECT * FROM libraries WHERE id = ?').get(it.library_id);
    if (lib) out.push(viewDto(lib));
    return out;
  });
  r('GET', '/MediaSegments/{id}', () => result([], 0, 0));
  r('GET', '/Videos/{id}/Trickplay/{w}/tiles.m3u8|/Videos/{id}/Trickplay/{w}/{i}.jpg', () => { throw new HttpError(404, 'No trickplay'); });

  // Shows
  r('GET', '/Shows/{id}/Seasons', (c) => {
    const it = needItem(c.params.id);
    let list = db.prepare("SELECT * FROM items WHERE parent_id = ? AND type = 'season'").all(it.id);
    list.sort((a, b) => ((a.season_number === 0) - (b.season_number === 0)) || a.season_number - b.season_number);
    if (c.q.bool('isSpecialSeason') != null) list = list.filter((s) => (s.season_number === 0) === c.q.bool('isSpecialSeason'));
    return result(list.map(dto(c)), list.length, 0);
  });
  r('GET', '/Shows/{id}/Episodes', (c) => {
    const it = needItem(c.params.id);
    let list = db.prepare("SELECT * FROM items WHERE series_id = ? AND type = 'episode'").all(it.id).sort(EP_SORT);
    const seasonId = c.q.get('seasonId') ? parseId(c.q.get('seasonId')) : null;
    if (seasonId?.kind === 'item') list = list.filter((e) => e.parent_id === seasonId.id);
    const season = c.q.int('season');
    if (season != null) list = list.filter((e) => e.season_number === season);
    const startItem = c.q.get('startItemId') ? parseId(c.q.get('startItemId')) : null;
    if (startItem?.kind === 'item') { const i = list.findIndex((e) => e.id === startItem.id); if (i >= 0) list = list.slice(i); }
    if (c.q.list('sortBy').length && !c.q.list('sortBy').every((s) => /airedepisodeorder|indexnumber|parentindexnumber|sortname/i.test(s))) sortItems(list, c.st, c.q.list('sortBy'), c.q.list('sortOrder'));
    const { slice, total, start } = page(list, c.q);
    return result(slice.map(dto(c)), total, start);
  });
  r('GET', '/Shows/NextUp', (c) => {
    const seriesId = c.q.get('seriesId') ? parseId(c.q.get('seriesId')) : null;
    const parent = c.q.get('parentId') ? parseId(c.q.get('parentId')) : null;
    const rewatch = c.q.bool('enableRewatching') === true;
    const resumable = c.q.bool('enableResumable') !== false;
    let series;
    if (seriesId?.kind === 'item') series = [{ series_id: seriesId.id, lp: '' }];
    else {
      series = db.prepare(`SELECT e.series_id, MAX(p.last_played) AS lp FROM playstate p JOIN items e ON e.id = p.item_id AND e.type = 'episode'
                           WHERE p.user_id = ? AND (p.played = 1 OR p.position > 0) GROUP BY e.series_id ORDER BY lp DESC`).all(c.user.id);
    }
    const out = [];
    for (const s of series) {
      const sr = itemRow(s.series_id);
      if (!sr || (parent?.kind === 'view' && sr.library_id !== parent.id)) continue;
      const next = seriesNextUp(s.series_id);
      if (next == null && !rewatch) continue;
      const ep = itemRow(next);
      if (!ep) continue;
      const r0 = c.st.ps.get(ep.id);
      if (!resumable && r0?.position > 0) continue;
      out.push(ep);
    }
    const { slice, total, start } = page(out, c.q);
    return result(slice.map(dto(c)), total, start);
  });

  // Watched + favourites
  const markPlayed = (c, played) => { const it = needItem(c.params.id); setPlayed(it, played); return userData(it, stateFor(c.user.id)); };
  r('POST', '/UserPlayedItems/{id}|/Users/{userId}/PlayedItems/{id}', (c) => markPlayed(c, true));
  r('DELETE', '/UserPlayedItems/{id}|/Users/{userId}/PlayedItems/{id}', (c) => markPlayed(c, false));
  const markFav = (c, fav) => {
    const it = needItem(c.params.id);
    if (fav) db.prepare('INSERT OR IGNORE INTO favourites (user_id, item_id) VALUES (?, ?)').run(c.user.id, it.id);
    else db.prepare('DELETE FROM favourites WHERE user_id = ? AND item_id = ?').run(c.user.id, it.id);
    return userData(it, stateFor(c.user.id));
  };
  r('POST', '/UserFavoriteItems/{id}|/Users/{userId}/FavoriteItems/{id}', (c) => markFav(c, true));
  r('DELETE', '/UserFavoriteItems/{id}|/Users/{userId}/FavoriteItems/{id}', (c) => markFav(c, false));
  r('GET', '/UserItems/{id}/UserData|/Users/{userId}/Items/{id}/UserData', (c) => userData(needItem(c.params.id), c.st));
  r('POST', '/UserItems/{id}/UserData|/Users/{userId}/Items/{id}/UserData', (c) => {
    const it = needItem(c.params.id);
    const b = c.body || {};
    if (typeof b.IsFavorite === 'boolean') markFav(c, b.IsFavorite);
    if (typeof b.Played === 'boolean') setPlayed(it, b.Played);
    if (typeof b.PlaybackPositionTicks === 'number' && (it.type === 'movie' || it.type === 'episode')) {
      if (b.PlaybackPositionTicks > 0) saveProgress(it, b.PlaybackPositionTicks / TICKS, durationOf(it));
      else if (b.Played !== true) db.prepare('UPDATE playstate SET position = 0 WHERE user_id = ? AND item_id = ?').run(c.user.id, it.id);
    }
    return userData(it, stateFor(c.user.id));
  });

  // Playback
  function durationOf(it) {
    const f = filesOf(it.id)[0];
    const d = f ? parseJson(f.probe, {}).duration : null;
    return d || (it.runtime ? it.runtime * 60 : null);
  }

  const playbackInfo = async (c) => {
    const it = needItem(c.params.id);
    if (it.type !== 'movie' && it.type !== 'episode') throw new HttpError(400, 'Only films and episodes can be played');
    const b = { ...(c.body || {}) };
    for (const k of ['MaxStreamingBitrate', 'AudioStreamIndex', 'SubtitleStreamIndex', 'MediaSourceId', 'StartTimeTicks']) {
      if (b[k] == null && c.q.get(k) != null) b[k] = k === 'MediaSourceId' ? c.q.get(k) : Number(c.q.get(k));
    }
    for (const k of ['EnableDirectPlay', 'EnableDirectStream', 'EnableTranscoding']) if (b[k] == null && c.q.bool(k) != null) b[k] = c.q.bool(k);
    b.PlaySessionId = crypto.randomBytes(16).toString('hex');
    let files = filesOf(it.id);
    if (b.MediaSourceId) {
      const p = parseId(b.MediaSourceId);
      if (p?.kind === 'file') files = files.filter((f) => f.id === p.id);
    }
    if (!files.length) return { MediaSources: [], PlaySessionId: b.PlaySessionId, ErrorCode: 'NoCompatibleStream' };
    return { MediaSources: files.map((f) => mediaSource(it, f, b, c.user.token)), PlaySessionId: b.PlaySessionId };
  };
  r('GET|POST', '/Items/{id}/PlaybackInfo|/Users/{userId}/Items/{id}/PlaybackInfo', playbackInfo);

  function fileFor(it, mediaSourceId) {
    const files = filesOf(it.id);
    const p = mediaSourceId ? parseId(mediaSourceId) : null;
    const f = (p?.kind === 'file' ? files.find((x) => x.id === p.id) : null) || files[0];
    if (!f) throw new HttpError(404, 'No file');
    if (!fs.existsSync(f.path)) throw new HttpError(404, 'The file has gone missing');
    return f;
  }

  const stream = async (c) => {
    const it = needItem(c.params.id);
    const f = fileFor(it, c.q.get('mediaSourceId'));
    const isStatic = c.q.bool('static');
    if (isStatic !== false && !c.q.get('mode')) { directStream(c.req, c.res, f.path); return RAW; }
    const probe = parseJson(f.probe, {});
    const mode = c.q.get('mode') === 'remux' ? 'remux' : 'transcode';
    const audioIndex = c.q.int('audioStreamIndex');
    const subIndex = c.q.int('subtitleStreamIndex');
    let start = (c.q.int('startTimeTicks') || 0) / TICKS;
    if (mode === 'remux' && start > 0) start = await findKeyframe(f.path, start).catch(() => start);
    const burn = subIndex != null && (probe.subtitles || []).some((s) => s.index === subIndex) && !TEXT_SUB_CODECS.has((probe.subtitles || []).find((s) => s.index === subIndex)?.codec) ? subIndex : null;
    ffmpegStream(c.req, c.res, {
      ...playbackOptions(db), filePath: f.path, probe, mode, start,
      audioIndex: audioIndex != null && probe.audio?.some((a) => a.index === audioIndex) ? audioIndex : null,
      burnIndex: mode === 'transcode' ? burn : null,
      maxHeight: Math.min(2160, Math.max(240, c.q.int('maxHeight') || 1080)),
      bitrate: c.q.int('videoBitRate') ? Math.round(c.q.int('videoBitRate') / 1000) : null,
      playId: c.q.get('playSessionId') || null, userId: c.user.id, log,
    });
    return RAW;
  };
  r('GET|HEAD', '/Videos/{id}/stream|/Videos/{id}/stream.{ext}|/Videos/{id}/{msid}/stream.{ext}', stream, 'stream');

  const subtitles = async (c) => {
    const it = needItem(c.params.id);
    const f = fileFor(it, c.params.msid);
    const probe = parseJson(f.probe, {});
    const idx = Number(c.params.idx);
    const fmt = String(c.params.fmt || 'srt').toLowerCase();
    let key = null;
    if ((probe.subtitles || []).some((s) => s.index === idx)) key = `i${idx}`;
    else {
      const side = streamsFor(f, probe).sidecars.find((s) => s.index === idx);
      if (side) {
        key = side.key;
        if (side.codec === fmt || (side.codec === 'ssa' && fmt === 'ass')) {
          await serveFile(c.req, c.res, side.path, 'private, max-age=3600');
          return RAW;
        }
      }
    }
    if (!key) throw new HttpError(404, 'No such subtitle');
    const file = await subtitleFile(f, key, path.join(DATA_DIR, 'cache'), fmt === 'ssa' ? 'ass' : fmt).catch((err) => { throw new HttpError(err.status || 500, err.message); });
    await serveFile(c.req, c.res, file, 'private, max-age=3600');
    return RAW;
  };
  r('GET', '/Videos/{id}/{msid}/Subtitles/{idx}/{ticks}/Stream.{fmt}|/Videos/{id}/{msid}/Subtitles/{idx}/Stream.{fmt}', subtitles, 'stream');

  const playId = (c, b) => String(b.PlaySessionId || `jf-${c.user.tokenId}-${b.ItemId}`).slice(0, 64);
  const playReport = (c, ended) => {
    const b = c.body || {};
    const it = needItem(b.ItemId || c.params.id);
    if (it.type !== 'movie' && it.type !== 'episode') return null;
    const pos = (Number(b.PositionTicks) || 0) / TICKS;
    const dur = durationOf(it);
    const method = String(b.PlayMethod || '').toLowerCase();
    reportPlaying(db, it, {
      playId: playId(c, b), position: pos, duration: dur, paused: !!b.IsPaused, ended,
      mode: method === 'transcode' ? 'transcode' : method === 'directstream' ? 'remux' : 'direct',
      device: [c.user.device?.client, c.user.device?.name].filter(Boolean).join(' on '), quality: '',
    });
    if (pos > 0 || ended) saveProgress(it, pos, dur);
    return null;
  };
  r('POST', '/Sessions/Playing', (c) => playReport(c, false));
  r('POST', '/Sessions/Playing/Progress', (c) => playReport(c, false));
  r('POST', '/Sessions/Playing/Stopped', (c) => playReport(c, true));
  r('POST', '/Sessions/Playing/Ping', () => null);
  r('POST|DELETE', '/PlayingItems/{id}|/PlayingItems/{id}/Progress|/Users/{userId}/PlayingItems/{id}|/Users/{userId}/PlayingItems/{id}/Progress', (c) => {
    const ticks = c.q.int('positionTicks');
    c.body = { ItemId: c.params.id, PositionTicks: ticks, IsPaused: c.q.bool('isPaused'), PlaySessionId: c.q.get('playSessionId'), MediaSourceId: c.q.get('mediaSourceId') };
    return playReport(c, c.req.method === 'DELETE');
  });

  // Images (public, like Jellyfin: apps load them without a token)
  const SIZES = { poster: [92, 154, 185, 342, 500, 780], backdrop: [300, 780, 1280], still: [92, 185, 300], logo: [92, 154, 185, 300, 500], profile: [45, 185] };
  const pickSize = (kind, w) => {
    if (!w) return null;
    const list = SIZES[kind] || SIZES.poster;
    const s = list.find((x) => x >= w) || 'original';
    return s === 'original' ? 'original' : `w${s}`;
  };
  const image = async (c) => {
    const p = parseId(c.params.id);
    const type = String(c.params.type || '').toLowerCase();
    const w = c.q.int('maxWidth') || c.q.int('fillWidth') || c.q.int('width') || null;
    if (p?.kind === 'view') {
      const sample = db.prepare(`SELECT id FROM items WHERE library_id = ? AND type IN ('movie','series') AND backdrop IS NOT NULL ORDER BY added_at DESC LIMIT 1`).get(p.id);
      if (!sample) throw new HttpError(404, 'No image');
      await handleItemImage(c.req, c.res, sample.id, 'backdrop', pickSize('backdrop', w) || 'w780');
      return RAW;
    }
    if (p?.kind === 'person') {
      const person = personByHash(p.hash);
      if (!person?.profile || !/^\/[A-Za-z0-9_-]+\.(jpg|png)$/.test(person.profile)) throw new HttpError(404, 'No image');
      await tmdbImage(c.req, c.res, w && w > 185 ? 'original' : 'w185', person.profile);
      return RAW;
    }
    if (p?.kind !== 'item') throw new HttpError(404, 'No image');
    let it = itemRow(p.id);
    if (!it) throw new HttpError(404, 'No image');
    // eslint-disable-next-line prefer-const
    let kind = { primary: it.type === 'episode' ? 'still' : 'poster', backdrop: 'backdrop', logo: 'logo', thumb: 'backdrop', banner: 'backdrop', art: 'logo' }[type];
    if (!kind) throw new HttpError(404, 'No image');
    // Seasons without their own poster borrow the series one; episodes and seasons borrow backdrops and logos.
    if (!it[kind] && it.series_id) {
      const series = itemRow(it.series_id);
      if (series && (kind !== 'still')) it = series;
      else if (series && kind === 'still' && series.backdrop) { it = series; kind = 'backdrop'; }
    }
    if (!it[kind]) throw new HttpError(404, 'No image');
    await handleItemImage(c.req, c.res, it.id, kind, pickSize(kind, w));
      return RAW;
  };
  r('GET|HEAD', '/Items/{id}/Images/{type}|/Items/{id}/Images/{type}/{index}', image, 'public');

  // ---------- dispatcher ----------

  async function handle(req, res, url) {
    let pathname = decodeURIComponent(url.pathname).replace(/^\/(emby|jellyfin)(?=\/)/i, '');
    const auth = authHeader(req);
    if (!enabled()) throw new HttpError(404, 'The Jellyfin app connection is turned off in Settings → Apps');
    const token = tokenFrom(req, url, auth);
    const user = userForToken(token);
    for (const rt of routes) {
      if (rt.method !== req.method && !(rt.method === 'GET' && req.method === 'HEAD' && rt.access !== 'stream')) continue;
      const m = pathname.match(rt.re);
      if (!m) continue;
      if (rt.access !== 'public' && !user) { res.writeHead(401, { 'content-type': 'text/plain' }); return res.end('Unauthorized'); }
      const params = Object.fromEntries(rt.keys.map((k, i) => [k, m[i + 1]]));
      const body = ['POST', 'PUT'].includes(req.method) ? await readJson(req).catch(() => ({})) : {};
      const c = { req, res, url, params, body, auth, user, q: queryOf(url), st: user ? stateFor(user.id) : null };
      itemCache.clear();
      const out = await als.run({ user }, () => rt.handler(c));
      if (out === RAW || res.headersSent || res.writableEnded) return undefined;
      if (out === null || out === undefined) { res.writeHead(204); return res.end(); }
      if (typeof out === 'string') return send(res, 200, out, { 'content-type': 'text/plain; charset=utf-8' });
      return send(res, 200, out, { 'cache-control': 'no-store' });
    }
    noteUnhandled(req, pathname, auth.client);
    if (req.method === 'POST' || req.method === 'DELETE') { res.writeHead(204); return res.end(); } // be forgiving with reports we don't use
    throw new HttpError(404, 'Not supported by Gawp');
  }

  /** Is this a Jellyfin API path (rather than Gawp's own web app)? */
  function matches(pathname) {
    const first = pathname.split('/')[1]?.toLowerCase();
    return !!first && API_PREFIXES.has(first);
  }

  // ---------- local network discovery ----------

  function lanAddress() {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
    }
    return '127.0.0.1';
  }

  let udp = null;
  function startDiscovery() {
    if (process.env.GAWP_DISCOVERY === '0') return;
    udp = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    udp.on('message', (msg, rinfo) => {
      if (!enabled() || !/^who is (jellyfin|emby|mediabrowser)server\?$/i.test(String(msg).trim())) return;
      const reply = JSON.stringify({ Address: getSetting(db, 'jf_address', null) || `http://${lanAddress()}:${PORT}`, Id: serverId(), Name: serverName(), EndpointAddress: null });
      udp.send(reply, rinfo.port, rinfo.address);
    });
    udp.on('error', (err) => { log(`Local discovery (UDP 7359) is off: ${err.message}`); try { udp.close(); } catch { /* already closed */ } udp = null; });
    udp.bind(Number(process.env.GAWP_DISCOVERY_PORT || 7359));
  }
  function stopDiscovery() { try { udp?.close(); } catch { /* already closed */ } }

  // ---------- for Gawp's own settings page ----------

  function devices(user) {
    const rows = user.role === 'admin'
      ? db.prepare('SELECT t.*, u.username FROM app_tokens t JOIN users u ON u.id = t.user_id ORDER BY t.last_used DESC').all()
      : db.prepare('SELECT t.*, u.username FROM app_tokens t JOIN users u ON u.id = t.user_id WHERE t.user_id = ? ORDER BY t.last_used DESC').all(user.id);
    return rows.map((t) => ({ id: t.id, user: t.username, userId: t.user_id, device: t.device_name, client: t.client, version: t.version, ip: t.ip, createdAt: t.created_at, lastUsed: t.last_used }));
  }

  return { handle, matches, startDiscovery, stopDiscovery, devices, unhandled, serverId, serverName, lanAddress, enabled, parseId, jfId };
}
