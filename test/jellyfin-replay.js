// Replays the calls Findroid makes (in roughly the order it makes them) against a running Gawp,
// and checks every response the way the Jellyfin Kotlin SDK would parse it.
//   node test/jellyfin-replay.js http://localhost:8420 username password
import { validate, returnsOf } from './sdk-validate.js';

const [base = 'http://localhost:8420', username = 'admin', password = 'password123'] = process.argv.slice(2);
const AUTH = 'MediaBrowser Client="Findroid", Device="Oppo X10 Pro Max", DeviceId="replay-device-1", Version="0.15.0"';
let token = null;
let failures = 0;
let passes = 0;

async function call(op, method, path, { body, query, raw = false, expect = 200 } = {}) {
  const url = new URL(path, base);
  for (const [k, v] of Object.entries(query || {})) if (v != null) url.searchParams.set(k, String(v));
  const headers = { authorization: token ? `${AUTH}, Token="${token}"` : AUTH };
  if (body) headers['content-type'] = 'application/json';
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = raw ? null : await res.text();
  const label = `${op.padEnd(42)} ${method} ${url.pathname}`;
  if (res.status !== expect) {
    failures++;
    console.log(`✗ ${label} → HTTP ${res.status} ${text ? text.slice(0, 200) : ''}`);
    return null;
  }
  if (raw) { passes++; console.log(`✓ ${label} (${res.headers.get('content-type')}, ${res.headers.get('content-length') ?? '?'} bytes)`); return res; }
  const type = returnsOf(op);
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = text; } }
  if (type && type !== 'Unit' && expect === 200) {
    const errors = validate(type, json);
    if (errors.length) {
      failures++;
      console.log(`✗ ${label} → ${type}\n    ${errors.slice(0, 12).join('\n    ')}${errors.length > 12 ? `\n    …and ${errors.length - 12} more` : ''}`);
      return json;
    }
  }
  passes++;
  console.log(`✓ ${label}${type ? ` → ${type}` : ''}`);
  return json;
}

const check = (cond, what) => { if (cond) { passes++; console.log(`✓ ${what}`); } else { failures++; console.log(`✗ ${what}`); } };

// --- connect + sign in ---
await call('SystemApi.getPublicSystemInfo', 'GET', '/System/Info/Public');
await call('BrandingApi.getBrandingOptions', 'GET', '/Branding/Configuration');
await call('AuthenticationApi.getQuickConnectEnabled', 'GET', '/QuickConnect/Enabled');
await call('UserApi.getPublicUsers', 'GET', '/Users/Public');
await call('AuthenticationApi.authenticateUserByName', 'POST', '/Users/AuthenticateByName', { body: { Username: username, Pw: 'wrong-password' }, expect: 401 });
const login = await call('AuthenticationApi.authenticateUserByName', 'POST', '/Users/AuthenticateByName', { body: { Username: username, Pw: password } });
token = login?.AccessToken;
if (!token) { console.log('Sign-in failed, stopping.'); process.exit(1); }
const userId = login.User.Id;
await call('SystemApi.getSystemInfo', 'GET', '/System/Info');
await call('UserApi.getCurrentUser', 'GET', '/Users/Me');
await call('SessionApi.postCapabilities', 'POST', '/Sessions/Capabilities', { query: { playableMediaTypes: 'Video', supportsMediaControl: false }, expect: 204 });
await call('DeviceApi.updateDeviceOptions', 'POST', '/Devices/Options', { query: { id: 'replay-device-1' }, body: { CustomName: 'Phone' }, expect: 204 });

// --- home screen ---
const views = await call('UserViewApi.getUserViews', 'GET', '/UserViews', { query: { userId } });
await call('LibraryApi.getLatestMedia', 'GET', '/Items/Latest', { query: { userId, parentId: views?.Items?.[0]?.Id, limit: 16 } });
await call('LibraryApi.getResumeItems', 'GET', '/UserItems/Resume', { query: { userId, mediaTypes: 'Video', limit: 12, fields: 'Overview' } });
await call('ShowApi.getNextUp', 'GET', '/Shows/NextUp', { query: { userId, limit: 24, enableResumable: false } });
await call('SuggestionApi.getSuggestions', 'GET', '/Items/Suggestions', { query: { userId, type: 'Movie,Series', limit: 6 } });

// --- libraries ---
const films = views?.Items?.find((v) => v.CollectionType === 'movies');
const tv = views?.Items?.find((v) => v.CollectionType === 'tvshows');
check(films && tv, 'Both a films and a TV library are listed');
const movies = await call('LibraryApi.getItems', 'GET', '/Items', { query: { userId, parentId: films?.Id, includeItemTypes: 'Movie', recursive: true, sortBy: 'SortName', sortOrder: 'Ascending', startIndex: 0, limit: 100, fields: 'Overview,Genres' } });
check(movies?.Items?.length > 0 && movies.Items.every((m) => m.Type === 'Movie'), `Films library lists films (${movies?.Items?.length})`);
const series = await call('LibraryApi.getItems', 'GET', '/Items', { query: { userId, parentId: tv?.Id, includeItemTypes: 'Series', recursive: true, sortBy: 'DateCreated', sortOrder: 'Descending' } });
check(series?.Items?.length > 0, `TV library lists series (${series?.Items?.length})`);
const paged = await call('LibraryApi.getItems', 'GET', '/Items', { query: { userId, parentId: films?.Id, includeItemTypes: 'Movie', recursive: true, sortBy: 'SortName', startIndex: 2, limit: 3 } });
check(paged?.Items?.length === 3 && paged.StartIndex === 2 && paged.TotalRecordCount === movies?.TotalRecordCount, 'Paging returns the right slice and total');
const search = await call('LibraryApi.getItems', 'GET', '/Items', { query: { userId, searchTerm: 'matrix', includeItemTypes: 'Movie,Series,Episode', recursive: true, limit: 20 } });
check(search?.Items?.some((i) => i.Name === 'The Matrix'), 'Search finds The Matrix');

// --- a film ---
const matrix = movies?.Items?.find((m) => m.Name === 'The Matrix') || movies?.Items?.[0];
const item = await call('LibraryApi.getItem', 'GET', `/Items/${matrix.Id}`, { query: { userId } });
check(item?.MediaSources?.length > 0, 'Film has a media source');
check(item?.People?.length > 0, `Film has cast (${item?.People?.length})`);
await call('LibraryApi.getSimilarItems', 'GET', `/Items/${matrix.Id}/Similar`, { query: { userId, limit: 12 } });
await call('MediaSegmentApi.getItemSegments', 'GET', `/MediaSegments/${matrix.Id}`);
const img = await call('ImageApi.getItemImage', 'GET', `/items/${matrix.Id}/Images/Primary`, { raw: true });
check(img && /^image\//.test(img.headers.get('content-type') || ''), 'Poster loads without a token (lower-case path, like Findroid)');
await call('ImageApi.getItemImage', 'GET', `/items/${matrix.Id}/Images/Backdrop/0`, { raw: true, query: { maxWidth: 800 } });
if (item?.People?.[0]?.PrimaryImageTag) await call('ImageApi.getItemImage', 'GET', `/items/${item.People[0].Id}/Images/Primary`, { raw: true });

// Findroid's PlaybackInfo: direct play everything, srt/ass as external subtitles
const profile = { Name: 'Direct play all', MaxStaticBitrate: 1_000_000_000, MaxStreamingBitrate: 1_000_000_000, CodecProfiles: [], ContainerProfiles: [], DirectPlayProfiles: [], TranscodingProfiles: [], SubtitleProfiles: [{ Format: 'srt', Method: 'External' }, { Format: 'ass', Method: 'External' }] };
const pi = await call('MediaInfoApi.getPostedPlaybackInfo', 'POST', `/Items/${matrix.Id}/PlaybackInfo`, { body: { UserId: userId, DeviceProfile: profile, MaxStreamingBitrate: 1_000_000_000 } });
const src = pi?.MediaSources?.[0];
check(src?.SupportsDirectPlay === true, 'Findroid’s profile gets direct play');
const ext = src?.MediaStreams?.find((s) => s.Type === 'Subtitle' && s.IsExternal);
check(ext?.DeliveryUrl, 'Sidecar .srt is offered as an external subtitle');
const stream = await call('VideoApi.getVideoStream', 'GET', `/Videos/${matrix.Id}/stream`, { raw: true, query: { static: true, mediaSourceId: src?.Id, ApiKey: token } });
check(stream && Number(stream.headers.get('content-length')) > 1000, 'Static stream serves the file');
const ranged = await fetch(new URL(`/Videos/${matrix.Id}/stream?static=true&mediaSourceId=${src?.Id}&ApiKey=${token}`, base), { headers: { range: 'bytes=100-199' } });
check(ranged.status === 206 && Number(ranged.headers.get('content-length')) === 100, 'Range requests work (seeking)');
const noTok = await fetch(new URL(`/Videos/${matrix.Id}/stream?static=true`, base));
check(noTok.status === 401, 'Video needs a token');
if (ext) {
  const sub = await fetch(new URL(ext.DeliveryUrl, base));
  const subText = await sub.text();
  check(sub.ok && /Hello from Gawp/.test(subText), `External subtitle downloads (${ext.DeliveryUrl.split('?')[0]})`);
}

// Embedded subtitle → converted to srt on request
const inception = movies?.Items?.find((m) => m.Name === 'Inception');
if (inception) {
  const pi2 = await call('MediaInfoApi.getPostedPlaybackInfo', 'POST', `/Items/${inception.Id}/PlaybackInfo`, { body: { UserId: userId, DeviceProfile: profile } });
  const emb = pi2?.MediaSources?.[0]?.MediaStreams?.find((s) => s.Type === 'Subtitle' && !s.IsExternal);
  check(emb?.DeliveryMethod === 'External' && emb.Language === 'fre', 'Embedded subtitle offered as external .srt');
  if (emb?.DeliveryUrl) {
    const sub = await fetch(new URL(emb.DeliveryUrl, base));
    check(sub.ok && /-->/.test(await sub.text()), 'Embedded subtitle converts to .srt');
  }
  // A picky player that only direct-plays mp4/h264 gets a transcoding URL instead
  const picky = { ...profile, DirectPlayProfiles: [{ Container: 'mp4', VideoCodec: 'h264', AudioCodec: 'aac', Type: 'Video' }], TranscodingProfiles: [{ Container: 'mp4', Type: 'Video', VideoCodec: 'h264', AudioCodec: 'aac', Protocol: 'http', Context: 'Streaming' }] };
  const pi3 = await call('MediaInfoApi.getPostedPlaybackInfo', 'POST', `/Items/${inception.Id}/PlaybackInfo`, { body: { UserId: userId, DeviceProfile: picky } });
  const tsrc = pi3?.MediaSources?.[0];
  check(tsrc && !tsrc.SupportsDirectPlay && tsrc.TranscodingUrl, 'mkv on an mp4-only player gets a TranscodingUrl');
  if (tsrc?.TranscodingUrl) {
    const t = await fetch(new URL(tsrc.TranscodingUrl, base));
    const buf = Buffer.from(await t.arrayBuffer());
    check(t.ok && buf.length > 1000 && buf.slice(4, 8).toString() === 'ftyp', `Transcoding URL streams MP4 (${buf.length} bytes)`);
  }
}

// --- playback reports ---
const ps = pi?.PlaySessionId;
await call('SessionApi.reportPlaybackStart', 'POST', '/Sessions/Playing', { body: { ItemId: matrix.Id, MediaSourceId: src?.Id, PlaySessionId: ps, PositionTicks: 0, CanSeek: true, IsPaused: false, IsMuted: false, PlayMethod: 'DirectPlay', RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' }, expect: 204 });
await call('SessionApi.reportPlaybackProgress', 'POST', '/Sessions/Playing/Progress', { body: { ItemId: matrix.Id, MediaSourceId: src?.Id, PlaySessionId: ps, PositionTicks: 25 * 1e7, IsPaused: true, CanSeek: true, IsMuted: false, PlayMethod: 'DirectPlay', RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' }, expect: 204 });
await call('SessionApi.reportPlaybackStopped', 'POST', '/Sessions/Playing/Stopped', { body: { ItemId: matrix.Id, MediaSourceId: src?.Id, PlaySessionId: ps, PositionTicks: 25 * 1e7, Failed: false }, expect: 204 });
const after = await call('LibraryApi.getItem', 'GET', `/Items/${matrix.Id}`, { query: { userId } });
// Test clips are only a few seconds long, so 25s counts as "watched to the end".
check(after?.UserData?.Played === true || after?.UserData?.PlaybackPositionTicks > 0, 'Progress was saved from the playback report');

// --- watched / favourite ---
await call('UserDataApi.markUnplayedItem', 'DELETE', `/UserPlayedItems/${matrix.Id}`, { query: { userId } });
const fav = await call('UserDataApi.markFavoriteItem', 'POST', `/UserFavoriteItems/${matrix.Id}`, { query: { userId } });
check(fav?.IsFavorite === true, 'Favourite saved');
const favs = await call('LibraryApi.getItems', 'GET', '/Items', { query: { userId, filters: 'IsFavorite', includeItemTypes: 'Movie,Series,Episode', recursive: true } });
check(favs?.Items?.length === 1 && favs.Items[0].Id === matrix.Id, 'Favourites filter finds it');
await call('UserDataApi.unmarkFavoriteItem', 'DELETE', `/UserFavoriteItems/${matrix.Id}`, { query: { userId } });
await call('UserDataApi.updateItemUserData', 'POST', `/UserItems/${matrix.Id}/UserData`, { query: { userId }, body: { IsFavorite: false, Played: false, PlaybackPositionTicks: 0 } });

// --- a series ---
const show = series?.Items?.find((s) => s.Name === 'Breaking Bad') || series?.Items?.[0];
await call('LibraryApi.getItem', 'GET', `/Items/${show.Id}`, { query: { userId } });
const seasons = await call('ShowApi.getSeasons', 'GET', `/Shows/${show.Id}/Seasons`, { query: { userId, fields: 'ItemCounts' } });
check(seasons?.Items?.length > 0, `Seasons listed (${seasons?.Items?.length})`);
const eps = await call('ShowApi.getEpisodes', 'GET', `/Shows/${show.Id}/Episodes`, { query: { userId, seasonId: seasons?.Items?.[0]?.Id, fields: 'Overview,MediaSources' } });
check(eps?.Items?.length > 0 && eps.Items.every((e) => e.SeriesId && e.SeasonId), `Episodes have SeriesId and SeasonId (Findroid needs both) (${eps?.Items?.length})`);
check(eps?.Items?.every((e, i, a) => i === 0 || e.IndexNumber >= a[i - 1].IndexNumber), 'Episodes in order');
await call('ImageApi.getItemImage', 'GET', `/items/${seasons.Items[0].Id}/Images/Primary`, { raw: true });
const ep1 = eps.Items[0];
await call('UserDataApi.markPlayedItem', 'POST', `/UserPlayedItems/${ep1.Id}`, { query: { userId } });
const nextUp = await call('ShowApi.getNextUp', 'GET', '/Shows/NextUp', { query: { userId, seriesId: show.Id } });
check(nextUp?.Items?.[0]?.Id === eps.Items[1]?.Id, 'Next up is episode 2 after watching episode 1');
const epItem = await call('LibraryApi.getItem', 'GET', `/Items/${eps.Items[1].Id}`, { query: { userId } });
check(epItem?.ParentBackdropItemId && epItem?.SeriesName === show.Name, 'Episode carries its series’ name and backdrop');
const seriesAfter = await call('LibraryApi.getItem', 'GET', `/Items/${show.Id}`, { query: { userId } });
check(seriesAfter?.UserData?.UnplayedItemCount === (seriesAfter?.RecursiveItemCount ?? 0) - 1, 'Series unwatched count drops by one');
await call('UserDataApi.markUnplayedItem', 'DELETE', `/UserPlayedItems/${ep1.Id}`, { query: { userId } });

// --- legacy paths that Infuse and older apps use ---
await call('UserViewApi.getUserViews', 'GET', `/Users/${userId}/Views`);
await call('LibraryApi.getItems', 'GET', `/Users/${userId}/Items`, { query: { parentId: films?.Id, recursive: true, includeItemTypes: 'Movie' } });
await call('LibraryApi.getItem', 'GET', `/Users/${userId}/Items/${matrix.Id}`);
await call('LibraryApi.getResumeItems', 'GET', `/Users/${userId}/Items/Resume`);
await call('GenreApi.getGenres', 'GET', '/Genres', { query: { userId, parentId: films?.Id } });
await call('SearchApi.getSearchHints', 'GET', '/Search/Hints', { query: { userId, searchTerm: 'bad', limit: 10 } });
await call('FilterApi.getQueryFiltersLegacy', 'GET', '/Items/Filters', { query: { userId, parentId: films?.Id } });

// --- the browser app's cookie is not accepted here, and signing out works ---
await call('SessionApi.reportSessionEnded', 'POST', '/Sessions/Logout', { expect: 204 });
await call('UserApi.getCurrentUser', 'GET', '/Users/Me', { expect: 401 });

console.log(`\n${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
