// SQLite storage using Node's built-in node:sqlite (no native dependencies).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const MIGRATIONS = [
  // 1 — initial schema
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE libraries (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL CHECK (type IN ('movies', 'tv')),
    paths      TEXT NOT NULL,             -- JSON array of folders
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_scan  TEXT
  );

  -- Movies, series, seasons and episodes all live here.
  CREATE TABLE items (
    id              INTEGER PRIMARY KEY,
    library_id      INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    type            TEXT NOT NULL CHECK (type IN ('movie', 'series', 'season', 'episode')),
    parent_id       INTEGER REFERENCES items(id) ON DELETE CASCADE,  -- season → series, episode → season
    series_id       INTEGER REFERENCES items(id) ON DELETE CASCADE,
    folder_key      TEXT,          -- movies: folder/file key; series: folder name
    title           TEXT NOT NULL,
    sort_title      TEXT NOT NULL,
    original_title  TEXT,
    year            INTEGER,
    overview        TEXT,
    tagline         TEXT,
    runtime         INTEGER,       -- minutes
    rating          REAL,
    certification   TEXT,
    genres          TEXT,          -- JSON array
    people          TEXT,          -- JSON array of {name, character, profile}
    studios         TEXT,          -- JSON array
    status          TEXT,          -- series status (Returning Series, Ended…)
    season_number   INTEGER,
    episode_number  INTEGER,
    air_date        TEXT,
    tmdb_id         INTEGER,
    imdb_id         TEXT,
    tvdb_id         INTEGER,
    poster          TEXT,          -- "tmdb:/abc.jpg" or "local:/path/poster.jpg"
    backdrop        TEXT,
    still           TEXT,
    logo            TEXT,
    match_status    TEXT NOT NULL DEFAULT 'pending' CHECK (match_status IN ('pending', 'matched', 'unmatched', 'locked')),
    parsed          TEXT,          -- JSON from the filename parser
    added_at        TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX items_library ON items(library_id, type);
  CREATE INDEX items_parent ON items(parent_id);
  CREATE INDEX items_series ON items(series_id);
  CREATE UNIQUE INDEX items_movie_key ON items(library_id, folder_key) WHERE type = 'movie';
  CREATE UNIQUE INDEX items_series_key ON items(library_id, folder_key) WHERE type = 'series';
  CREATE UNIQUE INDEX items_season_key ON items(series_id, season_number) WHERE type = 'season';
  CREATE UNIQUE INDEX items_episode_key ON items(series_id, season_number, episode_number) WHERE type = 'episode';

  CREATE TABLE media_files (
    id          INTEGER PRIMARY KEY,
    library_id  INTEGER NOT NULL REFERENCES libraries(id) ON DELETE CASCADE,
    path        TEXT NOT NULL UNIQUE,
    size        INTEGER NOT NULL,
    mtime       INTEGER NOT NULL,
    probe       TEXT,                -- JSON summary from ffprobe
    quality     TEXT,                -- JSON from the filename parser
    part        INTEGER,
    added_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- A file can hold several episodes (S01E01E02); an item can have several files (versions / parts).
  CREATE TABLE file_items (
    file_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    PRIMARY KEY (file_id, item_id)
  );
  CREATE INDEX file_items_item ON file_items(item_id);
  `,
  // 2 — watch progress (single household for now; a user_id column arrives with accounts)
  `
  CREATE TABLE playstate (
    item_id     INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    position    REAL NOT NULL DEFAULT 0,   -- seconds; 0 when finished or barely started
    duration    REAL,
    played      INTEGER NOT NULL DEFAULT 0,
    play_count  INTEGER NOT NULL DEFAULT 0,
    last_played TEXT
  );
  CREATE INDEX playstate_recent ON playstate(last_played);
  `,
  // 3 — download clients, the downloads they're handling, and what got imported
  `
  CREATE TABLE download_clients (
    id                  INTEGER PRIMARY KEY,
    name                TEXT NOT NULL,
    type                TEXT NOT NULL,            -- qbittorrent | sabnzbd
    url                 TEXT NOT NULL,
    username            TEXT,
    password            TEXT,
    api_key             TEXT,
    movie_category      TEXT,
    tv_category         TEXT,
    movie_library_id    INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
    tv_library_id       INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
    path_maps           TEXT NOT NULL DEFAULT '[]',  -- [{remote, local}]
    import_action       TEXT NOT NULL DEFAULT 'auto', -- auto | hardlink | copy | move
    remove_after_import INTEGER NOT NULL DEFAULT 0,
    enabled             INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE downloads (
    id             INTEGER PRIMARY KEY,
    client_id      INTEGER NOT NULL REFERENCES download_clients(id) ON DELETE CASCADE,
    remote_id      TEXT NOT NULL,
    title          TEXT NOT NULL,
    category       TEXT,
    kind           TEXT,                 -- movie | episode
    library_id     INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
    status         TEXT NOT NULL,        -- queued | downloading | paused | stalled | checking | completed | seeding | failed | removed
    progress       REAL NOT NULL DEFAULT 0,
    size           INTEGER,
    speed          INTEGER,
    eta            INTEGER,
    remote_path    TEXT,
    local_path     TEXT,
    error          TEXT,
    is_torrent     INTEGER NOT NULL DEFAULT 0,
    import_status  TEXT NOT NULL DEFAULT 'waiting', -- waiting | pending | importing | imported | partial | skipped | review | failed | ignored
    import_message TEXT,
    import_attempts INTEGER NOT NULL DEFAULT 0,
    added_at       TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at    TEXT,
    UNIQUE (client_id, remote_id)
  );
  CREATE INDEX downloads_status ON downloads(import_status);

  CREATE TABLE import_history (
    id          INTEGER PRIMARY KEY,
    download_id INTEGER REFERENCES downloads(id) ON DELETE SET NULL,
    source_path TEXT NOT NULL,
    dest_path   TEXT,
    library_id  INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
    title       TEXT,
    kind        TEXT,
    action      TEXT,          -- hardlink | copy | move
    result      TEXT NOT NULL, -- imported | upgraded | skipped | failed
    message     TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX import_history_recent ON import_history(created_at);
  `,
  // 4 — accounts; watch progress becomes per person (existing progress goes to the first admin, id 1)
  `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('admin', 'member')),
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    last_login    TEXT
  );
  CREATE TABLE auth_sessions (
    id          INTEGER PRIMARY KEY,
    token_hash  TEXT NOT NULL UNIQUE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen   TEXT,
    expires_at  TEXT NOT NULL,
    user_agent  TEXT,
    ip          TEXT
  );
  CREATE TABLE playstate_new (
    user_id     INTEGER NOT NULL,
    item_id     INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    position    REAL NOT NULL DEFAULT 0,
    duration    REAL,
    played      INTEGER NOT NULL DEFAULT 0,
    play_count  INTEGER NOT NULL DEFAULT 0,
    last_played TEXT,
    PRIMARY KEY (user_id, item_id)
  );
  INSERT INTO playstate_new (user_id, item_id, position, duration, played, play_count, last_played)
    SELECT 1, item_id, position, duration, played, play_count, last_played FROM playstate;
  DROP TABLE playstate;
  ALTER TABLE playstate_new RENAME TO playstate;
  CREATE INDEX playstate_recent ON playstate(user_id, last_played);
  `,
  // 5 — indexers, quality profiles, the wanted list, and what was grabbed for it
  `
  CREATE TABLE indexers (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    type        TEXT NOT NULL CHECK (type IN ('torznab', 'newznab')),
    url         TEXT NOT NULL,
    api_key     TEXT,
    movie_cats  TEXT NOT NULL DEFAULT '2000',
    tv_cats     TEXT NOT NULL DEFAULT '5000',
    priority    INTEGER NOT NULL DEFAULT 25,
    enabled     INTEGER NOT NULL DEFAULT 1,
    caps        TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE quality_profiles (
    id               INTEGER PRIMARY KEY,
    name             TEXT NOT NULL,
    qualities        TEXT NOT NULL,          -- JSON list of allowed quality keys
    cutoff           TEXT NOT NULL,          -- stop upgrading once we have this
    upgrades         INTEGER NOT NULL DEFAULT 1,
    must_contain     TEXT NOT NULL DEFAULT '',
    must_not_contain TEXT NOT NULL DEFAULT '',
    preferred        TEXT NOT NULL DEFAULT '', -- "word = score" per line
    min_seeders      INTEGER NOT NULL DEFAULT 1,
    max_movie_gb     REAL,
    max_episode_gb   REAL
  );
  INSERT INTO quality_profiles (name, qualities, cutoff, must_not_contain) VALUES
    ('HD (1080p)', '["Bluray-1080p","WEBDL-1080p","WEBRip-1080p","HDTV-1080p","Bluray-720p","WEBDL-720p","WEBRip-720p","HDTV-720p"]', 'WEBDL-1080p', ''),
    ('Any', '["Remux-2160p","Bluray-2160p","WEBDL-2160p","WEBRip-2160p","Remux-1080p","Bluray-1080p","WEBDL-1080p","WEBRip-1080p","HDTV-1080p","Bluray-720p","WEBDL-720p","WEBRip-720p","HDTV-720p","DVD","SDTV"]', 'WEBDL-1080p', ''),
    ('4K', '["Remux-2160p","Bluray-2160p","WEBDL-2160p","WEBRip-2160p"]', 'WEBDL-2160p', ''),
    ('Small 720p', '["WEBDL-720p","WEBRip-720p","HDTV-720p","Bluray-720p"]', 'WEBDL-720p', '');

  CREATE TABLE wanted (
    id            INTEGER PRIMARY KEY,
    kind          TEXT NOT NULL CHECK (kind IN ('movie', 'series')),
    tmdb_id       INTEGER NOT NULL,
    imdb_id       TEXT,
    tvdb_id       INTEGER,
    title         TEXT NOT NULL,
    original_title TEXT,
    year          INTEGER,
    overview      TEXT,
    poster        TEXT,
    backdrop      TEXT,
    library_id    INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
    profile_id    INTEGER REFERENCES quality_profiles(id) ON DELETE SET NULL,
    monitor       TEXT NOT NULL DEFAULT 'all',  -- films: all | none; shows: all | future | latest | first | none
    release_date  TEXT,                         -- films: when it's out at home (digital/physical)
    series_status TEXT,
    added_by      INTEGER,
    added_at      TEXT NOT NULL DEFAULT (datetime('now')),
    refreshed_at  TEXT,
    searched_at   TEXT,
    UNIQUE (kind, tmdb_id)
  );
  CREATE TABLE wanted_episodes (
    id          INTEGER PRIMARY KEY,
    wanted_id   INTEGER NOT NULL REFERENCES wanted(id) ON DELETE CASCADE,
    season      INTEGER NOT NULL,
    episode     INTEGER NOT NULL,
    title       TEXT,
    air_date    TEXT,
    monitored   INTEGER NOT NULL DEFAULT 1,
    searched_at TEXT,
    UNIQUE (wanted_id, season, episode)
  );
  CREATE TABLE grabs (
    id            INTEGER PRIMARY KEY,
    wanted_id     INTEGER REFERENCES wanted(id) ON DELETE CASCADE,
    episode_keys  TEXT,          -- JSON [[season, episode], …] for TV
    indexer_id    INTEGER REFERENCES indexers(id) ON DELETE SET NULL,
    release_title TEXT NOT NULL,
    guid          TEXT,
    protocol      TEXT NOT NULL,  -- torrent | usenet
    quality       TEXT,
    size          INTEGER,
    client_id     INTEGER,
    remote_id     TEXT,
    status        TEXT NOT NULL DEFAULT 'grabbed', -- grabbed | imported | failed
    message       TEXT,
    grabbed_by    INTEGER,
    grabbed_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX grabs_remote ON grabs(client_id, remote_id);
  CREATE TABLE blocklist (
    id            INTEGER PRIMARY KEY,
    wanted_id     INTEGER REFERENCES wanted(id) ON DELETE CASCADE,
    release_title TEXT NOT NULL,
    guid          TEXT,
    reason        TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );
  ALTER TABLE downloads ADD COLUMN grab_id INTEGER REFERENCES grabs(id) ON DELETE SET NULL;
  `,
  // 6 — Jellyfin-compatible apps: an access token per device, and favourites
  `
  CREATE TABLE app_tokens (
    id          INTEGER PRIMARY KEY,
    token_hash  TEXT NOT NULL UNIQUE,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id   TEXT NOT NULL,
    device_name TEXT,
    client      TEXT,
    version     TEXT,
    ip          TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    last_used   TEXT
  );
  CREATE INDEX app_tokens_device ON app_tokens(user_id, device_id);
  CREATE TABLE favourites (
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, item_id)
  );
  `,
  // 7 — how long each person watched each day, for the home page
  `
  CREATE TABLE watch_days (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day     TEXT NOT NULL,
    seconds INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day)
  );
  `,
  // 8 — achievements and the leaderboard: every real finish, badges earned, and a way to stay off the board
  `
  CREATE TABLE watch_events (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id    INTEGER REFERENCES items(id) ON DELETE SET NULL,
    item_type  TEXT,
    series_id  INTEGER,
    label      TEXT,
    at         TEXT NOT NULL DEFAULT (datetime('now')),
    local_day  TEXT,
    local_hour INTEGER,
    backfilled INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX watch_events_user ON watch_events(user_id, at);
  CREATE TABLE achievements (
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key         TEXT NOT NULL,
    tier        INTEGER NOT NULL,
    unlocked_at TEXT NOT NULL DEFAULT (datetime('now')),
    seen        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, key, tier)
  );
  ALTER TABLE users ADD COLUMN leaderboard_hidden INTEGER NOT NULL DEFAULT 0;
  INSERT INTO watch_events (user_id, item_id, item_type, series_id, label, at, local_day, backfilled)
    SELECT p.user_id, p.item_id, i.type, i.series_id,
           CASE WHEN i.type = 'episode' THEN (SELECT s.title FROM items s WHERE s.id = i.series_id) || ' S' || i.season_number || ' E' || i.episode_number ELSE i.title END,
           p.last_played, substr(p.last_played, 1, 10), 1
    FROM playstate p JOIN items i ON i.id = p.item_id WHERE p.played = 1 AND p.last_played IS NOT NULL;
  `,
  // 9 — catching up with Sonarr/Radarr: release rules, delays, seeding, anime/daily shows, notifications, lists
  `
  ALTER TABLE quality_profiles ADD COLUMN min_movie_gb REAL;
  ALTER TABLE quality_profiles ADD COLUMN min_episode_gb REAL;
  ALTER TABLE quality_profiles ADD COLUMN min_score INTEGER;
  ALTER TABLE download_clients ADD COLUMN seed_ratio REAL;
  ALTER TABLE download_clients ADD COLUMN seed_minutes INTEGER;
  ALTER TABLE wanted ADD COLUMN series_type TEXT NOT NULL DEFAULT 'standard';
  ALTER TABLE wanted ADD COLUMN list_id INTEGER;
  CREATE TABLE pending_releases (
    id           INTEGER PRIMARY KEY,
    wanted_id    INTEGER NOT NULL REFERENCES wanted(id) ON DELETE CASCADE,
    episode_keys TEXT,
    title        TEXT NOT NULL,
    release      TEXT NOT NULL,
    available_at TEXT NOT NULL,
    created_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE notifications (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    type       TEXT NOT NULL,
    config     TEXT NOT NULL DEFAULT '{}',
    events     TEXT NOT NULL DEFAULT '[]',
    enabled    INTEGER NOT NULL DEFAULT 1,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE lists (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    type        TEXT NOT NULL,
    source      TEXT NOT NULL,
    library_id  INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
    tv_library_id INTEGER REFERENCES libraries(id) ON DELETE SET NULL,
    profile_id  INTEGER REFERENCES quality_profiles(id) ON DELETE SET NULL,
    monitor     TEXT NOT NULL DEFAULT 'all',
    search      INTEGER NOT NULL DEFAULT 1,
    enabled     INTEGER NOT NULL DEFAULT 1,
    last_sync   TEXT,
    last_result TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE list_exclusions (
    kind       TEXT NOT NULL,
    tmdb_id    INTEGER NOT NULL,
    title      TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (kind, tmdb_id)
  );
  `,
];

export function openDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'gawp.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

/** Run fn inside a transaction. */
export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : fallback;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

/** "The Matrix" → "matrix" for sorting. */
export function sortTitle(title) {
  return (title || '').toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/[^\p{L}\p{N} ]/gu, '').trim();
}
