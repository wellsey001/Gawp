// Leaderboard, achievements and the activity feed.
let h;
export function setup(helpers) { h = helpers; }

const ICONS = {
  sofa: '<path d="M4 11V8a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3v3"/><path d="M2 13a2 2 0 0 1 4 0v2h12v-2a2 2 0 0 1 4 0v5H2z"/><path d="M5 18v2M19 18v2"/>',
  eye: '<rect x="3" y="6" width="7" height="7" rx="1.5"/><rect x="14" y="6" width="7" height="7" rx="1.5"/><path d="M10 9.5h4M8 18c2 1.5 6 1.5 8 0"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  tv: '<rect x="2.5" y="6.5" width="19" height="13" rx="3"/><path d="m8 2.5 4 4 4-4"/>',
  stack: '<rect x="4" y="9" width="16" height="11" rx="2"/><path d="M6 6h12M8 3h8"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  flame: '<path d="M12 22c4 0 7-2.7 7-6.5 0-4.5-4-6.5-5-11-2.5 2-3.5 4.5-3 7-1.5-.5-2.5-2-2.5-3.5C6 10 5 12.5 5 15.5 5 19.3 8 22 12 22Z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  check: '<path d="m4 12.5 4.5 4.5L20 6"/><path d="m4 7 3 3"/>',
  box: '<path d="M3 7.5 12 3l9 4.5v9L12 21l-9-4.5z"/><path d="M3 7.5 12 12l9-4.5M12 12v9"/>',
  hourglass: '<path d="M6 3h12M6 21h12M7 3c0 5 10 5 10 9s-10 4-10 9M17 3c0 5-10 5-10 9s10 4 10 9"/>',
  rewind: '<path d="M11 6 4 12l7 6zM20 6l-7 6 7 6z"/>',
  ghost: '<path d="M5 21V10a7 7 0 0 1 14 0v11l-2.5-2-2.5 2-2-2-2 2-2.5-2z"/><circle cx="9.5" cy="10.5" r=".8"/><circle cx="14.5" cy="10.5" r=".8"/>',
  smile: '<circle cx="12" cy="12" r="9"/><path d="M8 14c1.2 1.6 2.5 2.3 4 2.3s2.8-.7 4-2.3M9 9.5h.01M15 9.5h.01"/>',
  heart: '<path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z"/>',
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M4 19V5M8 7h7"/>',
  star: '<path d="m12 3 2.7 5.6 6.1.8-4.4 4.3 1 6.1L12 17l-5.4 2.8 1-6.1-4.4-4.3 6.1-.8z"/>',
  trophy: '<path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H4a3 3 0 0 0 4 4M16 6h4a3 3 0 0 1-4 4M12 13v4M8 21h8M9 17h6"/>',
};
const svg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ICONS.star}</svg>`;
export const trophyIcon = ICONS.trophy;

const hm = (secs) => { const m = Math.round((secs || 0) / 60); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60 ? `${m % 60}m` : ''}`.trim(); };
const ago = (s) => {
  const d = new Date(`${s.replace(' ', 'T')}Z`);
  const mins = Math.round((Date.now() - d) / 60000);
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h ago`;
  if (mins < 7 * 24 * 60) return d.toLocaleDateString('en-GB', { weekday: 'long' });
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
};
const AVATAR = ['#FF5A36', '#3A4BE0', '#FFC93C', '#D9DEFF', '#2E8B4E', '#FFE1D8'];
const avatar = (p, size = 44) => {
  const bg = AVATAR[(p.id || 0) % AVATAR.length];
  const dark = ['#3A4BE0', '#2E8B4E'].includes(bg);
  return `<span class="avatar" style="width:${size}px;height:${size}px;background:${bg};color:${dark ? '#fff' : '#1B1F3B'};font-size:${Math.round(size * 0.42)}px" aria-hidden="true">${h.esc((p.name || p.who || '?').slice(0, 1).toUpperCase())}</span>`;
};
const TIER_CLASS = { Bronze: 't0', Silver: 't1', Gold: 't2', Platinum: 't3' };
export const badgeTile = (b, size = 52) => `<span class="badge-tile ${b.tier === -1 ? 'locked' : TIER_CLASS[b.tierName] || 'one'}" style="width:${size}px;height:${size}px" aria-hidden="true">${svg(b.icon)}</span>`;

const feedLine = (f) => {
  const { esc } = h;
  if (f.kind === 'badge') return `unlocked <b>${esc(f.title)}</b>${f.tierName ? ` (${esc(f.tierName)})` : ''}`;
  if (f.kind === 'episodes') return f.count > 1 ? `binged <b>${f.count} episodes</b> of ${link(f)}` : `watched ${link(f)} ${esc(f.detail)}`;
  return `finished ${link(f)}`;
};
const link = (f) => (f.itemId ? `<a href="#/item/${f.itemId}">${h.esc(f.title)}</a>` : `<b>${h.esc(f.title)}</b>`);

function feedList(items) {
  if (!items.length) return '<p class="muted" style="margin:0">Nothing yet. Finish a film or an episode and it’ll show up here.</p>';
  return `<ul class="feed">${items.map((f) => `<li>
    ${f.kind === 'badge' ? `<span class="badge-tile ${TIER_CLASS[f.tierName] || 'one'}" style="width:40px;height:40px" aria-hidden="true">${svg(f.icon)}</span>` : avatar({ id: f.userId, name: f.who }, 40)}
    <div><span><b>${h.esc(f.who)}</b> ${feedLine(f)}</span><span class="small muted">${ago(f.at)}</span></div>
  </li>`).join('')}</ul>`;
}

const PERIOD_LABEL = { week: 'This week', month: 'This month', all: 'All time' };

export async function leaderboardPage(params) {
  const { app, api, esc } = h;
  const period = PERIOD_LABEL[params.get('period')] ? params.get('period') : 'week';
  const [b, feed, mine] = await Promise.all([api(`/leaderboard?period=${period}`), api('/feed?limit=30'), api('/achievements')]);
  const top = Math.max(1, ...b.people.map((p) => p.seconds));
  const nextUp = mine.badges.filter((x) => x.next && x.progress < 1).sort((x, y) => y.progress - x.progress).slice(0, 3);
  app.innerHTML = `<div class="page">
    <div class="page-head"><h1 class="page-title">Leaderboard</h1>
      <div class="segmented" role="group" aria-label="Period">${Object.entries(PERIOD_LABEL).map(([k, l]) => `<button data-p="${k}" aria-pressed="${period === k}">${l}</button>`).join('')}</div></div>
    ${mine.user.hidden ? '<div class="banner" style="margin:0 0 16px">You’re hidden from everyone else’s leaderboard and feed. <a href="#/settings">Change</a></div>' : ''}
    <div class="widgets">
      <section class="w big dark span-8" aria-label="Rankings">
        <div class="w-head"><h2>${PERIOD_LABEL[period]}</h2><span class="small" style="color:#C9CDE6">Hours watched</span></div>
        ${b.people.length ? `<ol class="ranks">${b.people.map((p) => `<li${p.you ? ' class="you"' : ''}>
          <span class="rank">${p.rank}</span>
          ${avatar(p, 46)}
          <div class="rank-body">
            <div class="rank-top"><a href="#/achievements?user=${p.id}"><b>${esc(p.name)}</b></a>${p.you ? '<span class="you-tag">You</span>' : ''}<span class="rank-hours">${hm(p.seconds)}</span></div>
            <div class="bar"><span style="width:${Math.round((p.seconds / top) * 100)}%"></span></div>
            <div class="rank-meta">${[`${p.films} film${p.films === 1 ? '' : 's'}`, `${p.episodes} episode${p.episodes === 1 ? '' : 's'}`, p.streak > 1 ? `${p.streak}-day streak` : null, `${p.badges} badge${p.badges === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}</div>
          </div>
          <span class="rank-badges">${p.latest.map((x) => `<span title="${esc(x.name)}${x.tierName ? ` (${esc(x.tierName)})` : ''}">${badgeTile({ ...x, tier: 0 }, 30)}</span>`).join('')}</span>
        </li>`).join('')}</ol>` : '<p style="color:#C9CDE6">Nobody’s on the board yet.</p>'}
      </section>
      <section class="w tomato span-4" aria-label="Your badges">
        <span style="font-weight:700">Your badges</span>
        <div class="big-num">${mine.earned} of ${mine.total}</div>
        ${nextUp.length ? `<span class="small" style="font-weight:700;margin-top:6px">Closest next</span>
          <div class="next-badges">${nextUp.map((x) => `<div class="nb">${badgeTile(x, 36)}<div><b>${esc(x.name)}</b><div class="bar"><span style="width:${Math.round(x.progress * 100)}%"></span></div><span class="small">${x.value} of ${x.next} ${esc(x.unit)}</span></div></div>`).join('')}</div>` : ''}
        <a class="btn dark" href="#/achievements" style="margin-top:auto">All badges</a>
      </section>
      <section class="w big span-12" aria-label="What everyone’s been watching">
        <div class="w-head"><h2>What everyone’s been watching</h2></div>
        ${feedList(feed.items)}
      </section>
    </div>
  </div>`;
  app.querySelectorAll('[data-p]').forEach((btn) => btn.addEventListener('click', () => { location.hash = `#/leaderboard${btn.dataset.p === 'week' ? '' : `?period=${btn.dataset.p}`}`; }));
}

export async function achievementsPage(params) {
  const { app, api, esc } = h;
  const user = params.get('user');
  const a = await api(`/achievements${user ? `?user=${user}` : ''}`);
  const earned = a.badges.filter((b) => b.tier >= 0);
  const locked = a.badges.filter((b) => b.tier < 0);
  const card = (b) => `<div class="badge-card${b.tier < 0 ? ' locked' : ''}">
    ${badgeTile(b, 56)}
    <div class="badge-text">
      <span class="badge-name"><b>${esc(b.name)}</b>${b.tierName ? `<span class="tier ${TIER_CLASS[b.tierName]}">${esc(b.tierName)}</span>` : ''}</span>
      <span class="small muted">${esc(b.about)}</span>
      ${b.tiers.length > 1 ? `<span class="dots" aria-label="${b.tier + 1} of ${b.tiers.length} levels">${b.tiers.map((t, i) => `<i class="${i <= b.tier ? 'on' : ''}" title="${t} ${esc(b.unit)}"></i>`).join('')}</span>` : ''}
      ${b.next ? `<div class="bar" style="margin-top:6px"><span style="width:${Math.round(b.progress * 100)}%"></span></div><span class="small muted">${b.value} of ${b.next} ${esc(b.unit)}</span>`
        : `<span class="small" style="font-weight:700">Done${b.unlockedAt ? `, ${new Date(`${b.unlockedAt.replace(' ', 'T')}Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}</span>`}
    </div>
  </div>`;
  app.innerHTML = `<div class="page">
    <a class="crumbs" href="#/leaderboard">‹ Leaderboard</a>
    <div class="widgets">
      <section class="w big dark span-12 who-head">
        ${avatar({ id: a.user.id, name: a.user.name }, 72)}
        <div><h1 class="page-title" style="color:#fff">${a.user.you ? 'Your badges' : `${esc(a.user.name)}’s badges`}</h1>
          <span style="color:#C9CDE6">${a.earned} of ${a.total} earned</span></div>
        <div class="who-stats">
          <div><b>${a.stats.hours}</b><span>hours</span></div><div><b>${a.stats.films}</b><span>films</span></div>
          <div><b>${a.stats.episodes}</b><span>episodes</span></div><div><b>${a.stats.streak}</b><span>day streak</span></div>
        </div>
      </section>
      ${earned.length ? `<section class="w big span-12"><h2 style="margin-bottom:14px">Earned</h2><div class="badge-grid">${earned.map(card).join('')}</div></section>` : ''}
      <section class="w big span-12"><h2 style="margin-bottom:14px">${earned.length ? 'Still to get' : 'To get'}</h2><div class="badge-grid">${locked.map(card).join('') || '<p class="muted">Every badge earned. Blimey.</p>'}</div></section>
    </div>
  </div>`;
}

/** The leaderboard strip on the home page. */
export async function homeBoard() {
  const { esc, api } = h;
  const [b, feed] = await Promise.all([api('/leaderboard?period=week'), api('/feed?limit=4')]);
  if (!b.people.some((p) => p.seconds || p.films || p.episodes) && !feed.items.length) return '';
  return `<section class="w span-7" aria-label="This week's leaderboard">
      <div class="w-head"><h2>This week’s leaderboard</h2><a href="#/leaderboard">See all</a></div>
      <ol class="ranks mini">${b.people.slice(0, 4).map((p) => `<li${p.you ? ' class="you"' : ''}><span class="rank">${p.rank}</span>${avatar(p, 36)}
        <div class="rank-body"><div class="rank-top"><b>${esc(p.name)}</b><span class="rank-hours">${hm(p.seconds)}</span></div></div></li>`).join('')}</ol>
    </section>
    <section class="w lav span-5" aria-label="Latest">
      <div class="w-head"><h2>Latest</h2><a href="#/leaderboard">Everyone</a></div>
      ${feedList(feed.items)}
    </section>`;
}

/** Show a toast for any badge unlocked since last time. */
let checking = false;
export async function checkUnlocks() {
  if (checking || document.body.classList.contains('playing')) return;
  checking = true;
  try {
    const fresh = await h.api('/achievements/new');
    for (const [i, b] of fresh.entries()) setTimeout(() => h.toast(`Badge unlocked: ${b.name}${b.tierName ? ` (${b.tierName})` : ''}`), i * 3600);
  } catch { /* offline */ }
  checking = false;
}

/** The "show me on the leaderboard" switch in your account. */
export async function leaderboardToggle(el) {
  const { api } = h;
  const a = await api('/achievements');
  el.innerHTML = `<h3>Leaderboard</h3>
    <label class="check"><input type="checkbox" id="lb-show" ${a.user.hidden ? '' : 'checked'}> Show me on the leaderboard and in “What everyone’s been watching”</label>
    <p class="small muted" style="margin:8px 0 0">When this is off, nobody else sees what you watch. You still earn badges.</p>`;
  el.querySelector('#lb-show').addEventListener('change', async (e) => {
    try { await api('/me/leaderboard', { method: 'PUT', body: { hidden: !e.target.checked } }); h.toast(e.target.checked ? 'You’re on the leaderboard' : 'You’re hidden from the leaderboard'); }
    catch (err) { h.toast(err.message, true); }
  });
}
