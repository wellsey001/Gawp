<img src="web/icon.svg" width="120" alt="Gawp logo: a yellow face with TV-screen eyes, drooling">

# Gawp

A self-hosted media server with library management built in, so there's no separate Sonarr/Radarr/Jellyseerr stack to run. Named for what you do at the telly.

**Status: chunk 1 of 6.** Gawp scans your folders, works out what each file is, fetches posters and details from TMDB, and lets you browse it all. It can't play anything yet. Playback comes next.

| Chunk | What it adds | Status |
|---|---|---|
| 1 | Library scanner, filename parser, TMDB metadata, database, browsing UI | ✅ Done |
| 2 | Direct play in the browser (stream files as they are) | Next |
| 3 | Download-client integration, import and rename | |
| 4 | Indexer search, release parsing, quality profiles | |
| 5 | Transcoding with FFmpeg, then hardware acceleration | |
| 6 | Jellyfin API compatibility, so Findroid, Swiftfin and Infuse work | |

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
web/           single-page UI, no build step
test/          parser tests and a fake TMDB server
```

## Known gaps

- **No sign-in yet.** Keep the port on your LAN. Don't forward it to the internet until user accounts land.
- Daily shows (`Show 2024-03-15.mkv`) are grouped by year and don't get per-episode details yet.
- Anime absolute numbering (`Show - 105.mkv`) isn't handled yet.
