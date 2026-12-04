// Achievements, the leaderboard and the "what everyone's been watching" feed.
import { notify } from './notify.js';
// Only real finishes count (the player or a Jellyfin app reaching the credits), never "mark as watched".

const localDay = (d = new Date()) => d.toLocaleDateString('en-CA'); // YYYY-MM-DD in the server's time zone (TZ)
const daysAgo = (n) => localDay(new Date(Date.now() - n * 86400_000));

/** Badges. `tiers` are the thresholds; `metric` works out where someone is now. */
export const BADGES = [
  { key: 'first_night', name: 'Settling In', icon: 'sofa', tiers: [1], unit: 'thing finished', about: 'Finish your first film or episode.', metric: (m) => m.films + m.episodes },
  { key: 'square_eyes', name: 'Square Eyes', icon: 'eye', tiers: [10, 50, 100, 250], unit: 'hours watched', about: 'Hours spent watching, all told.', metric: (m) => Math.floor(m.seconds / 3600) },
  { key: 'film_buff', name: 'Film Buff', icon: 'film', tiers: [10, 25, 100], unit: 'films finished', about: 'Films watched to the end.', metric: (m) => m.films },
  { key: 'telly_addict', name: 'Telly Addict', icon: 'tv', tiers: [25, 100, 500], unit: 'episodes finished', about: 'Episodes watched to the end.', metric: (m) => m.episodes },
  { key: 'binge_merchant', name: 'Binge Merchant', icon: 'stack', tiers: [4, 8], unit: 'episodes of one show in a day', about: 'Episodes of the same show finished in one day.', metric: (m) => m.bingeMax },
  { key: 'night_owl', name: 'Night Owl', icon: 'moon', tiers: [1, 10], unit: 'finished after 1am', about: 'Finish something between 1am and 5am.', metric: (m) => m.night },
  { key: 'early_doors', name: 'Early Doors', icon: 'sun', tiers: [1, 10], unit: 'finished before 8am', about: 'Finish something between 5am and 8am.', metric: (m) => m.early },
  { key: 'streaker', name: 'Streaker', icon: 'flame', tiers: [7, 30, 100], unit: 'days in a row', about: 'Watch at least 10 minutes a day without missing one.', metric: (m) => m.bestStreak },
  { key: 'couch_potato', name: 'Couch Potato', icon: 'clock', tiers: [6, 10], unit: 'hours in one day', about: 'Hours watched in a single day.', metric: (m) => Math.floor(m.bestDay / 3600) },
  { key: 'completionist', name: 'Completionist', icon: 'check', tiers: [1], unit: 'series finished', about: 'Watch every episode of a series in the library.', metric: (m) => m.seriesDone },
  { key: 'box_set_bandit', name: 'Box Set Bandit', icon: 'box', tiers: [5, 15], unit: 'series finished', about: 'Watch every episode of several whole series.', metric: (m) => m.seriesDone },
  { key: 'time_traveller', name: 'Time Traveller', icon: 'hourglass', tiers: [5, 7], unit: 'decades', about: 'Finish films from different decades.', metric: (m) => m.decades },
  { key: 'rewind', name: 'Rewind', icon: 'rewind', tiers: [3], unit: 'times one film', about: 'Watch the same film to the end three times.', metric: (m) => m.rewatch },
  { key: 'brave', name: 'Brave', icon: 'ghost', tiers: [1, 10], unit: 'horror films', about: 'Finish horror films.', metric: (m) => m.genre.Horror || 0 },
  { key: 'belly_laughs', name: 'Belly Laughs', icon: 'smile', tiers: [5, 25], unit: 'comedies', about: 'Finish comedy films.', metric: (m) => m.genre.Comedy || 0 },
  { key: 'big_softie', name: 'Big Softie', icon: 'heart', tiers: [3, 10], unit: 'romances', about: 'Finish romance films.', metric: (m) => m.genre.Romance || 0 },
  { key: 'clever_clogs', name: 'Clever Clogs', icon: 'book', tiers: [3, 10], unit: 'documentaries', about: 'Finish documentaries.', metric: (m) => m.genre.Documentary || 0 },
  { key: 'curator', name: 'Curator', icon: 'star', tiers: [1, 10], unit: 'picks someone else watched', about: 'Add things on Wanted that someone else then watches.', metric: (m) => m.curated },
];
const TIER_NAMES = ['Bronze', 'Silver', 'Gold', 'Platinum'];
export const tierName = (badge, tier) => (badge.tiers.length === 1 ? null : TIER_NAMES[tier] || `Level ${tier + 1}`);

/** Longest run of consecutive days, and the run that's still going (ending today or yesterday). */
function streaks(days) {
  const set = new Set(days);
  let best = 0;
  for (const d of set) {
    const prev = localDay(new Date(new Date(`${d}T12:00:00`).getTime() - 86400_000));
    if (set.has(prev)) continue;
    let n = 0;
    let cur = new Date(`${d}T12:00:00`);
    while (set.has(localDay(cur))) { n += 1; cur = new Date(cur.getTime() + 86400_000); }
    best = Math.max(best, n);
  }
  let current = 0;
  let cur = new Date(`${set.has(daysAgo(0)) ? daysAgo(0) : daysAgo(1)}T12:00:00`);
  while (set.has(localDay(cur))) { current += 1; cur = new Date(cur.getTime() - 86400_000); }
  return { best, current };
}

function activeDays(db, userId, since = '0000') {
  const a = db.prepare('SELECT day FROM watch_days WHERE user_id = ? AND seconds >= 600 AND day >= ?').all(userId, since).map((r) => r.day);
  const b = db.prepare('SELECT DISTINCT local_day AS day FROM watch_events WHERE user_id = ? AND local_day >= ? AND backfilled = 0').all(userId, since).map((r) => r.day);
  return [...new Set([...a, ...b])];
}

/** Everything the badges are worked out from, for one person. */
export function metrics(db, userId) {
  const one = (sql, ...a) => Object.values(db.prepare(sql).get(userId, ...a) || {})[0] || 0;
  const genre = {};
  for (const r of db.prepare(`SELECT g.value AS genre, COUNT(DISTINCT e.item_id) AS n FROM watch_events e JOIN items i ON i.id = e.item_id, json_each(i.genres) g
                              WHERE e.user_id = ? AND e.item_type = 'movie' GROUP BY g.value`).all(userId)) genre[r.genre] = r.n;
  const st = streaks(activeDays(db, userId));
  return {
    seconds: one('SELECT SUM(seconds) FROM watch_days WHERE user_id = ?'),
    bestDay: one('SELECT MAX(seconds) FROM watch_days WHERE user_id = ?'),
    films: one("SELECT COUNT(DISTINCT COALESCE(item_id, label)) FROM watch_events WHERE user_id = ? AND item_type = 'movie'"),
    episodes: one("SELECT COUNT(DISTINCT COALESCE(item_id, label)) FROM watch_events WHERE user_id = ? AND item_type = 'episode'"),
    bingeMax: one(`SELECT MAX(n) FROM (SELECT COUNT(DISTINCT COALESCE(item_id, label)) AS n FROM watch_events
                   WHERE user_id = ? AND item_type = 'episode' AND series_id IS NOT NULL GROUP BY series_id, local_day)`),
    night: one('SELECT COUNT(*) FROM watch_events WHERE user_id = ? AND local_hour BETWEEN 1 AND 4'),
    early: one('SELECT COUNT(*) FROM watch_events WHERE user_id = ? AND local_hour BETWEEN 5 AND 7'),
    bestStreak: st.best,
    currentStreak: st.current,
    seriesDone: one(`SELECT COUNT(*) FROM items s WHERE s.type = 'series'
                     AND (SELECT COUNT(*) FROM items e WHERE e.series_id = s.id AND e.type = 'episode' AND e.season_number > 0) > 0
                     AND (SELECT COUNT(*) FROM items e WHERE e.series_id = s.id AND e.type = 'episode' AND e.season_number > 0)
                       = (SELECT COUNT(DISTINCT w.item_id) FROM watch_events w JOIN items e ON e.id = w.item_id
                          WHERE w.user_id = ?1 AND e.series_id = s.id AND e.season_number > 0)`),
    decades: one("SELECT COUNT(DISTINCT i.year / 10) FROM watch_events e JOIN items i ON i.id = e.item_id WHERE e.user_id = ? AND e.item_type = 'movie' AND i.year IS NOT NULL"),
    rewatch: one("SELECT MAX(p.play_count) FROM playstate p JOIN items i ON i.id = p.item_id WHERE p.user_id = ? AND i.type = 'movie'"),
    curated: one(`SELECT COUNT(*) FROM wanted w WHERE w.added_by = ?1 AND EXISTS (
                    SELECT 1 FROM watch_events e JOIN items i ON i.id = e.item_id
                    LEFT JOIN items s ON s.id = i.series_id
                    WHERE e.user_id != ?1 AND ((w.kind = 'movie' AND i.type = 'movie' AND i.tmdb_id = w.tmdb_id) OR (w.kind = 'series' AND s.tmdb_id = w.tmdb_id)))`),
    genre,
  };
}

/** Award any badges someone has earned. `seen` marks them as already announced (used when catching up at startup). */
export function evaluate(db, userId, { seen = false } = {}) {
  const m = metrics(db, userId);
  const have = new Set(db.prepare('SELECT key, tier FROM achievements WHERE user_id = ?').all(userId).map((r) => `${r.key}:${r.tier}`));
  const add = db.prepare('INSERT OR IGNORE INTO achievements (user_id, key, tier, seen) VALUES (?, ?, ?, ?)');
  const fresh = [];
  for (const b of BADGES) {
    const v = b.metric(m);
    b.tiers.forEach((t, i) => {
      if (v >= t && !have.has(`${b.key}:${i}`)) { add.run(userId, b.key, i, seen ? 1 : 0); fresh.push({ key: b.key, tier: i }); }
    });
  }
  // Backfills (seen) stay quiet; real unlocks get announced, one message per badge at its highest new level
  if (!seen && fresh.length) {
    const who = db.prepare('SELECT username FROM users WHERE id = ?').get(userId)?.username;
    const top = new Map();
    for (const f of fresh) top.set(f.key, Math.max(top.get(f.key) ?? -1, f.tier));
    for (const [key, tier] of top) { const b = BADGES.find((x) => x.key === key); notify(db, 'badge', { who, badge: b.name, tier: tierName(b, tier) }); }
  }
  return { metrics: m, fresh };
}

const lastCheck = new Map();
/** Called from progress saving: re-check badges for this person now and then (not on every report). */
export function maybeEvaluate(db, userId) {
  const now = Date.now();
  if (now - (lastCheck.get(userId) || 0) < 60_000) return;
  lastCheck.set(userId, now);
  try { evaluate(db, userId); } catch { /* never let badges break playback */ }
}

/** A film or episode reached the credits. */
export function recordFinish(db, userId, item) {
  let label = item.title;
  if (item.type === 'episode') {
    const s = db.prepare('SELECT title FROM items WHERE id = ?').get(item.series_id);
    label = `${s?.title || 'Episode'} S${item.season_number} E${item.episode_number}`;
  }
  const now = new Date();
  db.prepare('INSERT INTO watch_events (user_id, item_id, item_type, series_id, label, local_day, local_hour) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(userId, item.id, item.type, item.series_id || null, label, localDay(now), now.getHours());
  lastCheck.set(userId, Date.now());
  try { evaluate(db, userId); } catch { /* ignore */ }
}

const PERIODS = {
  week: () => { const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return localDay(d); },
  month: () => { const d = new Date(); d.setDate(1); return localDay(d); },
  all: () => '0000-00-00',
};

export function registerAchievementRoutes({ route, db, HttpError, uid, currentUser, imageUrl }) {
  const badgeOut = (b, rows, m) => {
    const value = m ? b.metric(m) : null;
    const got = rows.filter((r) => r.key === b.key).sort((x, y) => x.tier - y.tier);
    const tier = got.length ? got[got.length - 1].tier : -1;
    const next = b.tiers[tier + 1] ?? null;
    return {
      key: b.key, name: b.name, icon: b.icon, about: b.about, unit: b.unit, tiers: b.tiers,
      tier, tierName: tier >= 0 ? tierName(b, tier) : null, unlockedAt: got.length ? got[got.length - 1].unlocked_at : null,
      value, next, progress: next && value != null ? Math.min(1, value / next) : tier >= 0 ? 1 : 0,
    };
  };

  const visible = () => db.prepare('SELECT id, username, leaderboard_hidden FROM users ORDER BY id').all();

  // Your own badges, or someone else's (unless they've hidden themselves)
  route('GET', '/api/achievements', ({ query }) => {
    const me = currentUser();
    const who = Number(query.get('user')) || me.id;
    const u = db.prepare('SELECT id, username, leaderboard_hidden FROM users WHERE id = ?').get(who);
    if (!u || (u.id !== me.id && u.leaderboard_hidden)) throw new HttpError(404, 'Not found');
    const { metrics: m } = evaluate(db, u.id);
    const rows = db.prepare('SELECT * FROM achievements WHERE user_id = ?').all(u.id);
    const badges = BADGES.map((b) => badgeOut(b, rows, m));
    return {
      user: { id: u.id, name: u.username, you: u.id === me.id, hidden: !!u.leaderboard_hidden },
      stats: { hours: Math.round(m.seconds / 360) / 10, films: m.films, episodes: m.episodes, streak: m.currentStreak, bestStreak: m.bestStreak, seriesDone: m.seriesDone },
      earned: rows.length, total: BADGES.reduce((a, b) => a + b.tiers.length, 0), badges,
    };
  }, 'member');

  // Badges unlocked since you last looked, for the "unlocked!" toast
  route('GET', '/api/achievements/new', () => {
    const rows = db.prepare('SELECT * FROM achievements WHERE user_id = ? AND seen = 0 ORDER BY unlocked_at').all(uid());
    if (rows.length) db.prepare('UPDATE achievements SET seen = 1 WHERE user_id = ? AND seen = 0').run(uid());
    return rows.map((r) => { const b = BADGES.find((x) => x.key === r.key); return b ? { key: r.key, name: b.name, icon: b.icon, tierName: tierName(b, r.tier) } : null; }).filter(Boolean);
  }, 'member');

  route('PUT', '/api/me/leaderboard', ({ body }) => {
    db.prepare('UPDATE users SET leaderboard_hidden = ? WHERE id = ?').run(body.hidden ? 1 : 0, uid());
    return { hidden: !!body.hidden };
  }, 'member');

  function board(period) {
    const since = (PERIODS[period] || PERIODS.week)();
    const me = currentUser();
    const people = visible().filter((u) => !u.leaderboard_hidden || u.id === me.id).map((u) => {
      const secs = db.prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM watch_days WHERE user_id = ? AND day >= ?').get(u.id, since).s;
      const c = db.prepare(`SELECT SUM(item_type = 'movie') AS films, SUM(item_type = 'episode') AS eps FROM watch_events WHERE user_id = ? AND local_day >= ?`).get(u.id, since);
      const st = streaks(activeDays(db, u.id));
      const badges = db.prepare('SELECT key, tier, unlocked_at FROM achievements WHERE user_id = ? ORDER BY unlocked_at DESC').all(u.id);
      return {
        id: u.id, name: u.username, you: u.id === me.id, hidden: !!u.leaderboard_hidden,
        seconds: secs, films: c.films || 0, episodes: c.eps || 0, streak: st.current, badges: badges.length,
        latest: badges.slice(0, 3).map((r) => { const b = BADGES.find((x) => x.key === r.key); return b ? { key: b.key, name: b.name, icon: b.icon, tierName: tierName(b, r.tier) } : null; }).filter(Boolean),
      };
    });
    people.sort((a, b) => b.seconds - a.seconds || b.films + b.episodes - (a.films + a.episodes) || b.badges - a.badges);
    let rank = 0;
    let last = null;
    people.forEach((p, i) => { if (p.seconds !== last) { rank = i + 1; last = p.seconds; } p.rank = rank; });
    return { period, since, people };
  }

  route('GET', '/api/leaderboard', ({ query }) => board(query.get('period') || 'week'), 'member');

  // What everyone's been watching: finishes (a run of episodes of one show on one day is grouped) and badges
  route('GET', '/api/feed', ({ query }) => {
    const limit = Math.min(60, Number(query.get('limit')) || 30);
    const shown = visible().filter((u) => !u.leaderboard_hidden);
    if (!shown.length) return { items: [] };
    const ids = shown.map((u) => u.id);
    const names = new Map(shown.map((u) => [u.id, u.username]));
    const marks = ids.map(() => '?').join(',');
    const events = db.prepare(`SELECT e.*, i.title AS item_title, i.poster, i.still, i.id AS live_id, s.title AS series_title, s.poster AS series_poster, s.id AS sid
                               FROM watch_events e LEFT JOIN items i ON i.id = e.item_id LEFT JOIN items s ON s.id = e.series_id
                               WHERE e.user_id IN (${marks}) AND e.backfilled = 0 ORDER BY e.at DESC LIMIT 400`).all(...ids);
    const out = [];
    const groups = new Map();
    for (const e of events) {
      if (e.item_type === 'episode' && e.series_id) {
        const k = `${e.user_id}:${e.series_id}:${e.local_day}`;
        if (groups.has(k)) { groups.get(k).count += 1; continue; }
        const g = { kind: 'episodes', at: e.at, userId: e.user_id, who: names.get(e.user_id), count: 1, title: e.series_title || e.label.replace(/ S\d+ E\d+$/, ''), detail: e.label.match(/S\d+ E\d+$/)?.[0] || '', itemId: e.sid || null, image: e.sid ? imageUrl({ id: e.sid, poster: e.series_poster }, 'poster') : null };
        groups.set(k, g);
        out.push(g);
      } else {
        out.push({ kind: 'film', at: e.at, userId: e.user_id, who: names.get(e.user_id), title: e.item_title || e.label, itemId: e.live_id || null, image: e.live_id ? imageUrl({ id: e.live_id, poster: e.poster }, 'poster') : null });
      }
    }
    for (const a of db.prepare(`SELECT * FROM achievements WHERE user_id IN (${marks}) ORDER BY unlocked_at DESC LIMIT 100`).all(...ids)) {
      const b = BADGES.find((x) => x.key === a.key);
      if (b) out.push({ kind: 'badge', at: a.unlocked_at, userId: a.user_id, who: names.get(a.user_id), title: b.name, tierName: tierName(b, a.tier), icon: b.icon, key: b.key });
    }
    out.sort((a, b) => b.at.localeCompare(a.at));
    return { items: out.slice(0, limit) };
  }, 'member');

  return { board };
}

/** Catch up at startup: award anything earned from history, without a flood of "unlocked" toasts. */
export function catchUp(db) {
  for (const u of db.prepare('SELECT id FROM users').all()) {
    try { evaluate(db, u.id, { seen: true }); } catch { /* ignore */ }
  }
}
