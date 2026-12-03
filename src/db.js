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
