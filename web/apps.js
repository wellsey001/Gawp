// Settings → Apps: connect Findroid, Swiftfin, Infuse and the Jellyfin TV apps, and see which devices are signed in.
let h;
export function setup(helpers) { h = helpers; }

const ago = (s) => {
  if (!s) return 'never';
  const mins = Math.round((Date.now() - Date.parse(`${s.replace(' ', 'T')}Z`)) / 60000);
  if (mins < 2) return 'just now';
  if (mins < 60) return `${mins} minutes ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} hours ago`;
  return `${Math.round(mins / 1440)} days ago`;
};

export async function appsPanel(el, me) {
  const { api, esc, toast } = h;
  const s = await api('/apps');
  const admin = me.role === 'admin';
  const address = s.address || location.origin;
  el.innerHTML = `<h2>Apps</h2>
    <p>Gawp speaks the same language as Jellyfin, so Jellyfin apps work with it: Findroid on Android, Swiftfin and Infuse on iPhone and Apple TV, and Jellyfin for Android TV or Fire TV. Films, TV, progress and favourites all sync.</p>
    ${s.enabled ? '' : '<p class="warn small">App connections are turned off, so apps can’t sign in.</p>'}
    <ol class="steps">
      <li>Install one of those apps and choose to add a <b>Jellyfin</b> server.</li>
      <li>Type this address: <span class="addr"><code id="ap-addr">${esc(address)}</code><button class="btn ghost small" id="ap-copy" type="button">Copy</button></span></li>
      <li>Sign in with your Gawp username and password.</li>
    </ol>
    <p class="muted small">Apps on the same Wi-Fi may find Gawp by themselves. Away from home, use the address you reach Gawp’s web page on.</p>

    <h3>Signed-in devices</h3>
    <div class="dev-list">${s.devices.map((d) => `<div class="dev">
      <div><b>${esc(d.client || 'App')}</b> on ${esc(d.device || 'a device')}${admin ? ` <span class="muted small">· ${esc(d.user)}</span>` : ''}
        <div class="muted small">Last used ${ago(d.lastUsed)}${d.version ? `, version ${esc(d.version)}` : ''}${d.ip ? `, from ${esc(d.ip)}` : ''}</div></div>
      <button class="btn danger ghost" data-revoke="${d.id}">Sign out</button></div>`).join('') || '<p class="muted" style="margin:0">No apps signed in yet.</p>'}</div>

    ${admin ? `<h3>Connection</h3>
    <div class="form-row">
      <div class="field"><label for="ap-name">Server name shown in apps</label><input class="input" id="ap-name" value="${esc(s.serverName)}" maxlength="60"></div>
      <div class="field"><label for="ap-url">Address apps should use</label><input class="input mono" id="ap-url" value="${esc(s.address || '')}" placeholder="${esc(location.origin)}">
        <span class="muted small">Told to apps that find Gawp on your network. Needed when Gawp runs in Docker’s bridge mode.</span></div>
    </div>
    <label class="check" style="margin-top:14px"><input type="checkbox" id="ap-on" ${s.enabled ? 'checked' : ''}> Let Jellyfin apps connect</label>
    ${s.unhandled.length ? `<details class="hw-help"><summary>Requests from apps that Gawp doesn’t support (${s.unhandled.length})</summary>
      <p class="muted small">Useful if an app misbehaves. Gawp leaves out music, live TV and a few admin screens.</p>
      <ul class="errors">${s.unhandled.map((u) => `<li><code>${esc(u.method)} ${esc(u.path)}</code>${u.client ? ` from ${esc(u.client)}` : ''}</li>`).join('')}</ul></details>` : ''}
    <div class="form-actions"><button class="btn primary" id="ap-save">Save</button></div>` : ''}`;

  el.querySelector('#ap-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(address); toast('Address copied'); } catch { toast('Couldn’t copy. Select the address and copy it yourself.', true); }
  });
  el.querySelectorAll('[data-revoke]').forEach((b) => b.addEventListener('click', async () => {
    try {
      await api(`/apps/devices/${b.dataset.revoke}`, { method: 'DELETE' });
      toast('Signed out. The app will ask for the password again.');
      appsPanel(el, me);
    } catch (err) { toast(err.message, true); }
  }));
  el.querySelector('#ap-save')?.addEventListener('click', async () => {
    try {
      await api('/apps', { method: 'PUT', body: { serverName: el.querySelector('#ap-name').value, address: el.querySelector('#ap-url').value, enabled: el.querySelector('#ap-on').checked } });
      toast('Saved');
      appsPanel(el, me);
    } catch (err) { toast(err.message, true); }
  });
}
