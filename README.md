<img src="web/icon.svg" width="120" alt="Gawp logo: a yellow face with TV-screen eyes, drooling">

# Gawp

A self-hosted media server with library management built in, so there's no separate Sonarr/Radarr/Jellyseerr stack to run. Named for what you do at the telly.

**Status: all 6 chunks done.** Gawp scans your folders, fetches posters and details from TMDB, and plays everything in the browser. It also finds and downloads the films and shows you ask for, then renames and files them. Everyone in the house gets their own account and watch progress. Conversion runs on your graphics card when there is one. Jellyfin apps (Findroid, Swiftfin, Infuse, Jellyfin for Android TV) connect to it as if it were a Jellyfin server.

| Chunk | What it adds | Status |
|---|---|---|
| 1 | Library scanner, filename parser, TMDB metadata, database, browsing UI | ✅ Done |
| 2 | Playback in the browser: direct play, repackaging, conversion, subtitles, resume | ✅ Done |
| 3 | qBittorrent and SABnzbd, automatic import and renaming, manual import, upgrades | ✅ Done |
| 4 | Accounts, indexers, wanted list, quality profiles, automatic search and upgrades | ✅ Done |
| 5 | Graphics-card conversion (NVIDIA, Intel, AMD), HDR tone-mapping, quality picker, Now playing | ✅ Done |
| 6 | Jellyfin API compatibility, so Findroid, Swiftfin and Infuse work | ✅ Done |

## Running it on Unraid

1. Push this repo to GitHub as `wellsey001/gawp`. The Action runs the tests, then builds `ghcr.io/wellsey001/gawp:latest` for amd64 and arm64.
2. On GitHub, open the package and set its visibility to **Public** so Unraid can pull it without logging in.
3. On Unraid, copy `unraid/gawp.xml` to `/boot/config/plugins/dockerMan/templates-user/my-gawp.xml`. Then go to **Docker → Add Container** and pick **gawp** from the template list.
4. Map your media share to `/media` (read-only is fine) and open `http://<server>:8420`.
5. In **Settings**, paste a free TMDB key from <https://www.themoviedb.org/settings/api>, then add a library for each folder.

Or with plain Docker:

```sh
docker run -d --name gawp -p 8420:8420 \
  -v /mnt/user/appdata/gawp:/config \
  -v /mnt/user/media:/media:ro \
  --user 99:100 \
  ghcr.io/wellsey001/gawp:latest
```

## Running it locally

You need Node 22.13 or newer and `ffprobe` on your PATH. There are no npm dependencies.

```sh
npm start          # http://localhost:8420, data in ./data
npm test           # filename parser tests
```

To develop offline without a TMDB key, run the fake TMDB alongside it:

```sh
node test/mock-tmdb.js &
GAWP_TMDB_API=http://localhost:9999/3 GAWP_TMDB_IMAGES=http://localhost:9999/t/p TMDB_API_KEY=x npm run dev
```

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `GAWP_PORT` | `8420` | Web/API port |
| `GAWP_DATA` | `./data` (`/config` in Docker) | Database and image cache |
| `GAWP_BROWSE_ROOT` | `/` (`/media` in Docker) | Highest folder the folder picker can show |
| `TMDB_API_KEY` | none | Used when no key is saved in Settings. Takes a v3 key or a v4 read token |
| `GAWP_SCAN_ON_START` | `1` | Set to `0` to skip the scan at startup |
| `GAWP_MAX_TRANSCODES` | `3` | How many videos can be converted at once |
| `GAWP_DOWNLOAD_POLL` | `15` | Seconds between checks on the download clients |
| `GAWP_X264_PRESET` | `veryfast` | x264 speed/quality trade-off when converting (`ultrafast` for weak CPUs). Also in Settings → Playback |
| `GAWP_HW_ACCEL` | `auto` | `auto`, `nvenc`, `vaapi` or `cpu`. Also in Settings → Playback |
| `GAWP_FFMPEG` / `GAWP_FFPROBE` | jellyfin-ffmpeg if installed, else `ffmpeg` | Use a different FFmpeg |
| `GAWP_DISCOVERY` | `1` | Set to `0` to stop answering Jellyfin apps looking for servers on UDP 7359 |

## Accounts

The first person to open Gawp creates the admin account. Add everyone else under **Settings → People**.

- **Members** can watch, and request films and shows (you can turn requests off).
- **Admins** can also change settings, libraries, downloads and other people.

Everyone has their own watch progress, "Carry on watching" and watched ticks. Progress from before accounts existed belongs to the first admin.

Locked out? In the Unraid console for the container:

```sh
node src/cli.js reset-password <username>
```

## Finding things to watch

1. Add your indexers under **Settings → Indexers**. The easy way is [Prowlarr](https://prowlarr.com): add your sites there, then paste each one's Torznab (torrents) or Newznab (Usenet) feed address into Gawp. Jackett works too.
2. Pick a quality profile under **Settings → Quality**, or make your own. It covers which qualities to grab, when it's "good enough" to stop upgrading, words to avoid or prefer, minimum seeders and size limits.
3. Go to **Wanted → Add something**, search for a film or show, and add it. For shows, choose every episode, new episodes only, or just the latest or first season.

From then on Gawp:

- Searches straight away if it's out. Films count as out once they're released to watch at home.
- Checks your indexers every 30 minutes for new releases of anything you want.
- Every 6 hours, searches again for a few things that are still missing.
- Picks the best release your profile allows, sends it to qBittorrent or SABnzbd, and imports it when it finishes. Because it knows exactly what it grabbed, these never need checking by hand.
- Grabs whole-season packs when most of a season is missing.
- Upgrades to better quality until the profile's "good enough" point.
- If a download fails, blocklists that release and tries the next best.

**Pick a release** on any film or episode shows every result, best first, with the reason any were turned down, plus its formats (HDR, Atmos, HEVC…), release group and score.

### Release rules

Each quality profile has words that must or mustn't appear, and scores. Every line can be a plain word, a format (`hdr`, `dv`, `atmos`, `hevc`, `remux`…), a release group (`group: FLUX`) or a regular expression (`/\bREPACK\b/`). Scores are `term = number`; set a lowest score to grab and minimum as well as maximum sizes.

### Waiting for a better release

**Settings → Requests and searching** can hold new finds for a while (separately for Usenet and torrents) in case something better turns up, prefer one when qualities tie, and skip the wait when the release is already good enough. Searching by hand never waits.

### Anime and daily shows

Shows have an **Episodes are named** setting: by season and episode, by date (daily shows like Taskmaster or talk shows) or counting from 1 (anime). Gawp guesses it from TMDB (Japanese animation, news and talk) and uses it when searching, matching releases, importing and scanning, so `Show - 105.mkv` and `Show 2026-12-04.mkv` land on the right TMDB episode.

### Lists

**Settings → Lists** follows TMDB lists, film collections, Trakt lists and watchlists, and public IMDb lists, every 6 hours. New entries go into Wanted. Remove something that came from a list and it won't be added back (the list page shows these, with "Allow again"). Film pages show the rest of their collection, with a button to get the others and follow it for new ones. Trakt needs a free client ID.

### Notifications

**Settings → Notifications** sends to Discord, ntfy, Pushover, Gotify, Telegram or any webhook (JSON, with an optional secret header). Pick per service: sent to download, ready to watch, failed, stuck, someone asked for something, added from a list, badge unlocked.

### Seeding

Each qBittorrent client can keep seeding imported torrents until a ratio or a number of hours, then remove them and their download files. Your library copy is a hardlink or copy, so it isn't touched.

## Moving from Sonarr and Radarr

**Settings → Import from Sonarr and Radarr**: paste each one's address and API key, check what Gawp found, and import. It copies:

- every show and film, into the library you pick for each root folder, keeping the quality profile and, for shows, exactly which episodes Sonarr is after and its anime/daily setting
- quality profiles, including custom formats that look at the release name or group (as scores; `-10000` becomes "must not contain") and Sonarr's release profile words
- the default delay profile, indexers (Sonarr and Radarr hide API keys, so you give Prowlarr's key once) and qBittorrent/SABnzbd clients with their categories and path mappings (re-enter passwords)

Nothing is searched for straight away, and nothing in Sonarr or Radarr is changed. Run it again later and only new things are added. Afterwards, turn off monitoring in Sonarr and Radarr so they don't grab the same things.

## Downloads and importing

In **Settings → Download clients**, add qBittorrent and/or SABnzbd. Gawp only looks at downloads in its own categories (`gawp-films` and `gawp-tv` by default). Set those as the category when you add something, or use **Add download** in Gawp and it sets the category for you.

When a download finishes, Gawp:

1. Works out what it is from the release name, and looks it up on TMDB.
2. Renames it, for example `The Matrix (1999) [tmdbid-603]/The Matrix (1999) - Bluray-1080p.mkv`. You can change the pattern under **Settings → Renaming**.
3. Puts it in the right library. Torrents are hardlinked, so they keep seeding without using extra space. Usenet downloads are moved.
4. Brings along subtitles (`.srt` next to the video, or in a `Subs` folder).
5. If you already have it in worse quality, swaps it. The old file goes to a `.gawp-recycle` folder in the library for 7 days.

Anything Gawp isn't sure about lands under **Downloads → Needs you** for you to check. **Import a folder** does the same for files you already have lying around.

### Paths, containers and hardlinks

If qBittorrent runs in its own container, it sees its downloads under a different path from Gawp. In the client settings, tell Gawp how they line up, for example `/data/torrents` in qBittorrent is `/downloads/torrents` in Gawp.

Hardlinks only work when the download and the library are on the same filesystem, and both are inside the **same** container mapping. With separate `Media` and `Downloads` mappings, Gawp falls back to copying, which works but uses double the space while a torrent seeds. To get hardlinks on Unraid, use the [TRaSH Guides](https://trash-guides.info/File-and-Folder-Structure/How-to-set-up/Unraid/) layout:

```
/mnt/user/data/
  torrents/   (qBittorrent writes here)
  usenet/     (SABnzbd writes here)
  media/      (your libraries)
```

Then map `/mnt/user/data` to `/data` in Gawp *and* in the download clients, and use `/data/media/...` for your libraries.

## Graphics card conversion

The Docker image includes [jellyfin-ffmpeg](https://github.com/jellyfin/jellyfin-ffmpeg), so Gawp can convert video on:

- **NVIDIA** cards (NVENC). Decoding, scaling and HDR tone-mapping all happen on the card.
- **Intel** graphics and **AMD** cards (VA-API). On Intel, HDR tone-mapping happens on the chip too.
- **The CPU**, if there's no graphics card. This always works, but it's slow, especially for 4K HDR.

Gawp doesn't take the setting's word for it. At startup, and when you press **Check again** in **Settings → Playback**, it runs a short real conversion on each option and uses the best one that works. If a graphics-card conversion fails anyway, it quietly retries on the CPU, and the Playback settings show why.

### Giving the container your graphics card on Unraid

**Intel or AMD:** edit the container, switch on Advanced View, and add `--device=/dev/dri` to **Extra Parameters**. If Gawp then says it can't open the device, it shows the exact `--group-add=…` to add as well.

**NVIDIA:**

1. Install the **Nvidia-Driver** plugin from Community Apps, then reboot.
2. Add `--runtime=nvidia` to **Extra Parameters**.
3. Set `NVIDIA_VISIBLE_DEVICES` to your GPU's UUID, shown in the plugin. Leave `NVIDIA_DRIVER_CAPABILITIES` as `all`.

### Quality and HDR

The player's subtitles menu also has a **Quality** list: Original, 4K, 1080p, 720p and 480p at a few bitrates. Lower qualities help over a slow connection. Gawp remembers your choice for each device.

HDR files that need converting are tone-mapped to normal (SDR) colour so they don't look washed out. You can turn this off under **Settings → Playback**.

**Now playing** in the sidebar shows who's watching what, and how each stream is being played. For conversions it shows the speed, where 1.0× means it's keeping up exactly. Anything below that will buffer, and the page warns you. There's also a Stop button for conversions.

## How playback works

The player works out what your browser can handle and picks the cheapest option:

| Mode | When | Cost |
|---|---|---|
| **Direct play** | MP4/WebM the browser supports, default audio track | None, the file is sent as-is |
| **Repackage** | MKV (or another audio track, or audio the browser can't play) with a supported picture | Very low, the picture isn't re-encoded |
| **Convert** | Picture codec the browser can't play (e.g. HEVC in Firefox, 10-bit H.264, MPEG-2), a lower quality you picked, or picture subtitles (PGS/DVD) to draw on | Low on a graphics card, high on the CPU |

If a mode fails, it falls back to the next one automatically. Repackaged and converted streams go through Media Source Extensions, so anything already loaded can be rewound instantly, and FFmpeg pauses when the player is 90 seconds ahead.

Subtitles come from the file or from `.srt`/`.vtt`/`.ass` files next to it (`Film (2010).en.srt`, `.en.forced.srt`). Your audio and subtitle language choices are remembered.

Keyboard: space or K play/pause, ← → 5s, J L 10s, ↑ ↓ volume, F fullscreen, M mute, C subtitles, Shift+N next episode, Esc back. On phones, double-tap either side to skip 10s.

Something is "watched" at 90%. You can resume anything you stopped after the first 20 seconds.

## Phone and TV apps

Gawp answers the parts of the Jellyfin API that apps use for films and TV, so you don't need a Gawp app:

| App | Platform |
|---|---|
| [Findroid](https://github.com/jarnedemeulemeester/findroid) | Android phones and tablets |
| Jellyfin for Android TV | Android TV, Google TV, Fire TV |
| Swiftfin | iPhone, iPad, Apple TV |
| Infuse | iPhone, iPad, Apple TV, Mac |

In the app, add a **Jellyfin** server, type Gawp's address (`http://192.168.1.20:8420`, the same one you use in the browser) and sign in with your Gawp username and password. Settings → Apps shows the address and every signed-in device, and you can sign a device out from there.

Progress, watched and favourites are shared with the web app, per person. The app plays files directly whenever it can (Findroid always does, using its own player, so 4K HEVC and every audio format work on the phone without the server doing anything). Apps that ask for something else get a converted stream on your graphics card, the same as the browser.

Subtitles from inside the file or next to it show up in the app. Text subtitles are handed over as `.srt` or `.ass` when the app asks for them that way.

Apps on the same network can find Gawp on their own over UDP port 7359. In Docker's bridge mode add that port to the container and type Gawp's real address in Settings → Apps, because the container doesn't know the address your server has on the network.

Not supported through apps: music, live TV, collections, SyncPlay, Quick Connect, trickplay previews, and the admin dashboard. The app's own settings screens for the server won't do anything; use Gawp's web page for those. Gawp tells the apps it is Jellyfin 12.4.0, the version Findroid's current SDK expects.

`test/jellyfin-replay.js` signs in as Findroid does and runs through its calls, checking every reply against the Jellyfin SDK's data models (taken from SDK 1.9.4, which Findroid uses):

```bash
node test/jellyfin-replay.js http://localhost:8420 yourname yourpassword
```

## Leaderboard and badges

Everyone in the house gets a leaderboard (this week, this month, all time, ranked by hours watched) and a feed of what people have finished and which badges they've earned. Home shows this week's top four and the latest goings-on.

Badges come in Bronze, Silver, Gold and Platinum where they have levels: Square Eyes (hours watched), Film Buff, Telly Addict, Binge Merchant (episodes of one show in a day), Night Owl (finished after 1am), Early Doors (before 8am), Streaker (days in a row), Couch Potato (hours in one day), Completionist and Box Set Bandit (whole series), Time Traveller (films from different decades), Rewind (the same film three times), Brave, Belly Laughs, Big Softie and Clever Clogs (horror, comedy, romance, documentaries) and Curator (things you added on Wanted that someone else watched).

Only real watching counts: getting to the credits in the browser or a Jellyfin app. "Mark as watched" doesn't. Times use the container's time zone, so set `TZ` (the Unraid template does). Anyone can turn off "Show me on the leaderboard" in their account; they still earn badges but nobody else sees what they watch.

## How files are recognised

Gawp works best with the layouts Radarr, Sonarr and Jellyfin already use, but it copes with scene names too.

```
Movies/
  The Matrix (1999)/The Matrix (1999).mkv
  Alien (1979) [tmdbid-348]/Alien (1979).mkv      ← id tags skip the guessing
  The.Dark.Knight.2008.1080p.BluRay.x264-GROUP.mkv
TV/
  Breaking Bad (2008)/Season 01/Breaking Bad - S01E02 - Title.mkv
  Sherlock/Season 2/03 - The Reichenbach Fall.mkv
  Taskmaster.S10E01.1080p.HDTV.x264.mkv
```

- Each movie folder is one film. Several files in it count as versions or parts (`part1`, `cd2`).
- Multi-episode files (`S01E01E02`, `S02E05-E07`) are linked to every episode they contain.
- `Extras`, `Featurettes`, `Behind The Scenes` and the like, plus anything ending in `-sample`, are skipped.
- A `poster.jpg`/`folder.jpg` or `fanart.jpg` next to the files is used instead of TMDB artwork.
- If a library folder is suddenly empty, for example an unmounted share, Gawp won't delete anything from the library.
- When a match is wrong, open the item and use **Fix match**. Fixed matches stay put on future scans.

## Layout

```
src/
  server.js    HTTP API, image cache, static files, scan schedule
  scanner.js   walks folders, probes files, builds movies / series → seasons → episodes
  parser.js    filename and folder parsing (pure functions, tested)
  metadata.js  matching and filling in details from TMDB
  tmdb.js      TMDB client and best-match scoring
  probe.js     ffprobe summary (codecs, HDR, audio and subtitle tracks)
  db.js        SQLite schema and migrations (Node's built-in node:sqlite)
  jellyfin.js  Jellyfin-compatible API for phone and TV apps, plus local discovery
  routes-home.js  home page widgets and the week calendar
  achievements.js  badges, the leaderboard and the activity feed
  numbering.js daily and anime episode mapping onto TMDB seasons
  notify.js    Discord, ntfy, Pushover, Gotify, Telegram and webhook messages
  lists.js     TMDB / Trakt / IMDb lists and collections
  arr.js       import from Sonarr and Radarr
web/           single-page UI, no build step
test/          unit tests, fake TMDB / indexer / download clients, Jellyfin app replay
```

## Known gaps

- If you open Gawp up to the internet, put it behind HTTPS (a reverse proxy like Nginx Proxy Manager or SWAG). Sign-in cookies are marked secure when Gawp sees it's on HTTPS.
- Download client passwords and indexer API keys are stored unencrypted in the database in `/config`.
- No Prowlarr sync yet. Each indexer is added by hand.
- RAR'd releases need unpacking first. SABnzbd does this itself; for torrents use something like Unpackerr.
- Only qBittorrent and SABnzbd so far. Transmission, Deluge and NZBGet could follow.
- Dolby Vision profile 5 files (some streaming rips) can't be tone-mapped correctly yet, so colours will look off when converted. Profile 7 and 8 files use their HDR10 layer and are fine.
- Intel Quick Sync (QSV) isn't used directly. VA-API drives the same hardware on Linux and is more reliable in containers.
- Picture subtitles (PGS/DVD) are drawn on by converting, which hasn't been tested on real Blu-ray rips yet.
- Anime where TMDB's seasons differ from the scene's (some long-runners) can be placed a season out. Fix the episode by hand if so.
- IMDb lists are read from the public page, so very long lists may only partly come through, and IMDb could change the page at any time.
- Custom formats that look at anything other than the release name or group (source, resolution, language, size) aren't copied from Sonarr/Radarr; the import says which.
- Jellyfin apps that need HLS for converted video (older Swiftfin builds with the native player) get a plain MP4 stream instead. Direct play is unaffected. Tested against Findroid's calls and data models; Swiftfin, Infuse and the TV app haven't been tried on real devices yet.
