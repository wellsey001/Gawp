// Sign-in / first-run screens, your account, and managing people.
let h;
export function setup(helpers) { h = helpers; }

/** Full-screen sign-in (or create the admin account on first run). Resolves with the user. */
export function authScreen(state) {
  const { esc, api } = h;
  const first = state.setupNeeded;
  document.body.classList.add('signed-out');
  const root = document.getElementById('auth');
  root.hidden = false;
  root.innerHTML = `<div class="auth-card">
    <img src="/icon.svg" alt="" width="88" height="88" class="auth-logo">
    <h1>${first ? 'Set up Gawp' : 'Gawp'}</h1>
    <p class="muted">${first ? 'Create the admin account. You can add everyone else after.' : 'Sign in to carry on watching.'}</p>
    <form id="auth-form" novalidate>
      <div class="field"><label for="a-user">Username</label><input class="input" id="a-user" autocomplete="username" autocapitalize="none" spellcheck="false" required></div>
      <div class="field"><label for="a-pass">Password</label><input class="input" id="a-pass" type="password" autocomplete="${first ? 'new-password' : 'current-password'}" required>
        ${first ? '<span class="muted small">At least 8 characters</span>' : ''}</div>
      ${first ? '' : '<label class="check"><input type="checkbox" id="a-remember" checked> Keep me signed in</label>'}
      <p class="errors" id="a-err" role="alert"></p>
      <button class="btn primary big-btn" type="submit">${first ? 'Create account' : 'Sign in'}</button>
    </form>
    ${first ? '' : '<p class="muted small auth-help">Forgotten your password? An admin can reset it in Settings, or run <code>node src/cli.js reset-password &lt;username&gt;</code> in the container.</p>'}
  </div>`;
  root.querySelector('#a-user').focus();
  return new Promise((resolve) => {
    root.querySelector('#auth-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type=submit]');
      btn.disabled = true;
      try {
        const r = await api(first ? '/auth/setup' : '/auth/login', {
          method: 'POST',
          body: { username: root.querySelector('#a-user').value.trim(), password: root.querySelector('#a-pass').value, remember: root.querySelector('#a-remember')?.checked ?? true },
        });
        root.hidden = true;
        root.innerHTML = '';
        document.body.classList.remove('signed-out');
        resolve(r.user);
      } catch (err) {
        root.querySelector('#a-err').textContent = err.message;
        btn.disabled = false;
      }
    });
  });
}

export async function signOut() {
  await h.api('/auth/logout', { method: 'POST' }).catch(() => {});
  location.hash = '#/';
  location.reload();
}

export function accountPanel(el, me) {
  const { esc, api } = h;
  el.innerHTML = `<h2>Your account</h2>
    <p>Signed in as <b>${esc(me.username)}</b>${me.role === 'admin' ? ', an admin' : ''}.</p>
    <div class="form-row">
      <div class="field"><label for="pw-cur">Current password</label><input class="input" id="pw-cur" type="password" autocomplete="current-password"></div>
      <div class="field"><label for="pw-new">New password</label><input class="input" id="pw-new" type="password" autocomplete="new-password" placeholder="At least 8 characters"></div>
    </div>
    <div class="form-actions"><button class="btn primary" id="pw-go">Change password</button><button class="btn ghost" id="pw-out">Sign out</button></div>`;
  el.querySelector('#pw-out').addEventListener('click', signOut);
  el.querySelector('#pw-go').addEventListener('click', async () => {
    try {
      await api('/auth/password', { method: 'POST', body: { current: el.querySelector('#pw-cur').value, password: el.querySelector('#pw-new').value } });
      el.querySelector('#pw-cur').value = '';
      el.querySelector('#pw-new').value = '';
      h.toast('Password changed. Other devices have been signed out.');
    } catch (err) { h.toast(err.message, true); }
  });
}

export async function usersPanel(el, me) {
  const { esc, api } = h;
  const users = await api('/users');
  const when = (d) => (d ? new Date(`${d.replace(' ', 'T')}Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'never');
  el.innerHTML = `<h2>People</h2>
    <p>Everyone gets their own watch progress. Members can watch and request films and shows. Admins can also change settings, downloads and libraries.</p>
    <div class="lib-list">${users.map((u) => `<div class="lib">
      <div><b>${esc(u.username)}</b>${u.id === me.id ? ' <span class="muted small">(you)</span>' : ''} <span class="chip">${u.role === 'admin' ? 'Admin' : 'Member'}</span>
        <div class="paths">Last signed in ${when(u.lastLogin)}</div></div>
      <div class="btns">
        ${u.id === me.id ? '' : `<button class="btn" data-role="${u.id}">${u.role === 'admin' ? 'Make member' : 'Make admin'}</button>
        <button class="btn" data-reset="${u.id}">Reset password</button>
        <button class="btn danger ghost" data-del="${u.id}">Remove</button>`}
      </div></div>`).join('')}</div>
    <h3 class="dlg-sub">Add someone</h3>
    <div class="form-row three">
      <div class="field"><label for="nu-name">Username</label><input class="input" id="nu-name" autocapitalize="none" spellcheck="false"></div>
      <div class="field"><label for="nu-pass">Password</label><input class="input" id="nu-pass" type="text" autocomplete="off" placeholder="They can change it later"></div>
      <div class="field"><label for="nu-role">Can</label><select class="input" id="nu-role"><option value="member">Watch and request</option><option value="admin">Do everything (admin)</option></select></div>
    </div>
    <div class="form-actions"><button class="btn primary" id="nu-go">Add person</button></div>`;
  const reload = () => usersPanel(el, me);
  el.querySelector('#nu-go').addEventListener('click', async () => {
    try {
      await api('/users', { method: 'POST', body: { username: el.querySelector('#nu-name').value.trim(), password: el.querySelector('#nu-pass').value, role: el.querySelector('#nu-role').value } });
      h.toast('Added. Tell them their username and password.');
      reload();
    } catch (err) { h.toast(err.message, true); }
  });
  el.querySelectorAll('[data-role]').forEach((b) => b.addEventListener('click', async () => {
    const u = users.find((x) => x.id === Number(b.dataset.role));
    try { await api(`/users/${u.id}`, { method: 'PUT', body: { role: u.role === 'admin' ? 'member' : 'admin' } }); reload(); } catch (err) { h.toast(err.message, true); }
  }));
  el.querySelectorAll('[data-reset]').forEach((b) => b.addEventListener('click', async () => {
    const pw = Array.from(crypto.getRandomValues(new Uint8Array(9)), (x) => 'abcdefghjkmnpqrstuvwxyz23456789'[x % 31]).join('');
    try {
      await api(`/users/${b.dataset.reset}`, { method: 'PUT', body: { password: pw } });
      h.dialog.innerHTML = `<form class="dlg" method="dialog"><div class="dlg-head"><h2>New password</h2></div>
        <div class="dlg-body"><p>Give them this. They’ve been signed out everywhere.</p><p class="big-code"><code>${esc(pw)}</code></p></div>
        <div class="dlg-foot"><button class="btn primary">Done</button></div></form>`;
      h.dialog.showModal();
    } catch (err) { h.toast(err.message, true); }
  }));
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => {
    if (b.dataset.confirm !== '1') { b.dataset.confirm = '1'; b.textContent = 'Click again to remove'; return; }
    try { await api(`/users/${b.dataset.del}`, { method: 'DELETE' }); reload(); } catch (err) { h.toast(err.message, true); }
  }));
}
