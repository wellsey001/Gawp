// Data for the home page widgets and the week calendar.
import { wantedStatus } from './wanted.js';

const isoDay = (d) => d.toISOString().slice(0, 10);

/** Monday of the week containing `d` (UTC dates, which match UK time closely enough for a calendar). */
export function mondayOf(d = new Date()) {
  const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x;
}

export function registerHomeRoutes({ route, db, HttpError, card, withState, imageUrl, seriesNextUp, uid, currentUser }) {
  const STATE = { downloaded: 'ready', upgrade: 'ready', downloading: 'downloading', missing: 'wanted', unreleased: 'wanted', unmonitored: 'skipped' };

  /** Everything airing or coming out in the 7 days from `start`. */
  function calendar(start) {
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(start); d.setUTCDate(d.getUTCDate() + i); return isoDay(d); });
    const from = days[0];
    const to = days[6];
    const byDay = new Map(days.map((d) => [d, []]));
    const seen = new Set();

    // Shows Gawp is getting: their monitored episodes, with where each one's up to
    const shows = db.prepare(`SELECT DISTINCT w.* FROM wanted w JOIN wanted_episodes e ON e.wanted_id = w.id
                              WHERE w.kind = 'series' AND e.air_date >= ? AND e.air_date <= ?`).all(from, to);
    for (const w of shows) {
      const st = wantedStatus(db, w, { withEpisodes: true });
      for (const e of st.episodes) {
        if (!e.air_date || e.air_date < from || e.air_date > to) continue;
        const item = db.prepare(`SELECT e.id FROM items e JOIN items s ON s.id = e.series_id
                                 WHERE s.tmdb_id = ? AND e.season_number = ? AND e.episode_number = ? AND e.type = 'episode'`).get(w.tmdb_id, e.season, e.episode);
        seen.add(`${w.tmdb_id}:${e.season}:${e.episode}`);
        byDay.get(e.air_date).push({
          kind: 'episode', title: w.title, detail: `S${e.season} E${e.episode}`, episodeTitle: e.title || null,
          state: STATE[e.status] || 'wanted', aired: e.air_date <= isoDay(new Date()), itemId: item?.id || null, wantedId: w.id,
        });
      }
    }
    // Episodes already in the library that aired this week (shows not on the wanted list)
    const eps = db.prepare(`SELECT e.*, s.title AS series_title, s.tmdb_id AS series_tmdb FROM items e JOIN items s ON s.id = e.series_id
                            WHERE e.type = 'episode' AND e.air_date >= ? AND e.air_date <= ?`).all(from, to);
    for (const e of eps) {
      if (seen.has(`${e.series_tmdb}:${e.season_number}:${e.episode_number}`)) continue;
      byDay.get(e.air_date)?.push({ kind: 'episode', title: e.series_title, detail: `S${e.season_number} E${e.episode_number}`, episodeTitle: e.title, state: 'ready', aired: true, itemId: e.id, wantedId: null });
    }
    // Films coming out to watch at home
    for (const w of db.prepare("SELECT * FROM wanted WHERE kind = 'movie' AND release_date >= ? AND release_date <= ?").all(from, to)) {
      const st = wantedStatus(db, w);
      const item = db.prepare("SELECT id FROM items WHERE type = 'movie' AND tmdb_id = ?").get(w.tmdb_id);
      byDay.get(w.release_date).push({ kind: 'movie', title: w.title, detail: 'Out at home', state: STATE[st.status] || 'wanted', aired: w.release_date <= isoDay(new Date()), itemId: item?.id || null, wantedId: w.id });
    }
    const order = { ready: 0, downloading: 1, wanted: 2, skipped: 3 };
    return days.map((date) => ({ date, today: date === isoDay(new Date()), items: byDay.get(date).sort((a, b) => order[a.state] - order[b.state] || a.title.localeCompare(b.title)) }));
  }

  route('GET', '/api/calendar', ({ query }) => {
    const s = query.get('start');
    if (s && !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new HttpError(400, 'start must look like 2026-12-01');
    const start = mondayOf(s ? new Date(`${s}T00:00:00Z`) : new Date());
    return { start: isoDay(start), days: calendar(start) };
  }, 'member');

  /** The widgets at the top of the home page. */
  function widgets() {
    const user = currentUser();
    const withSeries = (i) => {
      const c = card(i);
      if (i.type === 'episode') {
        const s = db.prepare('SELECT * FROM items WHERE id = ?').get(i.series_id);
        c.seriesTitle = s?.title;
        c.seriesId = i.series_id;
        c.episodeTitle = i.title;
        if (!c.still) c.still = imageUrl(s, 'backdrop');
        c.poster = c.poster || imageUrl(s, 'poster');
      }
      return c;
    };
    // Up next: whatever was watched most recently and isn't finished, else the next episode of a show on the go
    const resume = withState(db.prepare(`SELECT i.*, p.position AS pos, p.duration AS dur FROM playstate p JOIN items i ON i.id = p.item_id
                                         WHERE p.user_id = ? AND p.position > 0 AND p.played = 0 ORDER BY p.last_played DESC LIMIT 3`).all(uid()).map(withSeries));
    let upNext = resume[0] || null;
    if (!upNext) {
      const recent = db.prepare(`SELECT e.series_id FROM playstate p JOIN items e ON e.id = p.item_id
                                 WHERE p.user_id = ? AND e.type = 'episode' ORDER BY p.last_played DESC LIMIT 5`).all(uid());
      for (const r of recent) {
        const id = seriesNextUp(r.series_id);
        if (id) { upNext = withState([withSeries(db.prepare('SELECT * FROM items WHERE id = ?').get(id))])[0]; break; }
      }
    }
    if (upNext) {
      const full = db.prepare('SELECT overview, runtime FROM items WHERE id = ?').get(upNext.id);
      upNext.overview = full?.overview || null;
      const st = db.prepare('SELECT position, duration FROM playstate WHERE user_id = ? AND item_id = ?').get(uid(), upNext.id);
      if (st?.duration) upNext.secondsLeft = Math.max(0, Math.round(st.duration - st.position));
    }
    const also = resume.filter((r) => r.id !== upNext?.id).slice(0, 2).map((r) => {
      const st = db.prepare('SELECT position, duration FROM playstate WHERE user_id = ? AND item_id = ?').get(uid(), r.id);
      return { ...r, secondsLeft: st?.duration ? Math.max(0, Math.round(st.duration - st.position)) : null };
    });

    // Time watched over the last 7 days
    const days = Array.from({ length: 7 }, (_, i) => { const d = new Date(); d.setUTCDate(d.getUTCDate() - 6 + i); return isoDay(d); });
    const logged = new Map(db.prepare('SELECT day, seconds FROM watch_days WHERE user_id = ? AND day >= ?').all(uid(), days[0]).map((r) => [r.day, r.seconds]));
    const watched = { total: 0, days: days.map((day) => ({ day, seconds: logged.get(day) || 0 })) };
    watched.total = watched.days.reduce((a, d) => a + d.seconds, 0);

    // Just added: newest films, and shows by their newest episode
    const justAdded = db.prepare(`SELECT * FROM (
        SELECT i.*, i.added_at AS fresh FROM items i WHERE i.type = 'movie'
        UNION ALL
        SELECT s.*, MAX(e.added_at) AS fresh FROM items s JOIN items e ON e.series_id = s.id AND e.type = 'episode' WHERE s.type = 'series' GROUP BY s.id
      ) ORDER BY fresh DESC LIMIT 8`).all().map(card);
    withState(justAdded);

    // Downloads, for admins
    let downloads = null;
    if (user?.role === 'admin') {
      const rows = db.prepare(`SELECT d.*, w.title AS wtitle, g.episode_keys FROM downloads d LEFT JOIN grabs g ON g.id = d.grab_id LEFT JOIN wanted w ON w.id = g.wanted_id
                               WHERE d.status != 'removed' AND d.import_status IN ('waiting','pending','importing') ORDER BY d.progress DESC, d.added_at LIMIT 20`).all();
      downloads = {
        count: rows.length,
        attention: db.prepare("SELECT COUNT(*) AS n FROM downloads WHERE status != 'removed' AND import_status IN ('review','failed','partial')").get().n,
        items: rows.slice(0, 4).map((d) => {
          let label = d.wtitle || d.title;
          const keys = d.episode_keys ? JSON.parse(d.episode_keys) : null;
          if (d.wtitle && keys?.length === 1) label = `${d.wtitle} S${keys[0][0]} E${keys[0][1]}`;
          else if (d.wtitle && keys?.length > 1) label = `${d.wtitle} S${keys[0][0]}, ${keys.length} episodes`;
          return { id: d.id, title: label, progress: d.progress, eta: d.eta, status: d.status, importStatus: d.import_status };
        }),
      };
    }

    return { upNext, also, week: calendar(mondayOf()), watched, justAdded, downloads };
  }

  return { widgets, calendar };
}
