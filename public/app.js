'use strict';
/* vLab Portal front end. No framework: h() builds DOM nodes (text is always set via textContent). */

// ---------- tiny DOM helpers ----------
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;   // CSSOM, allowed by our CSP (style attributes are not)
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}
const $ = (sel) => document.querySelector(sel);
const view = () => $('#view');
// replaceChildren() would print null/false as text; drop them (views pass optional blocks)
const render = (...nodes) => view().replaceChildren(...nodes.flat().filter((x) => x != null && x !== false));

function toast(msg, bad) {
  const t = h('div', { class: 'toast' + (bad ? ' bad' : '') }, msg);
  $('#toasts').append(t);
  setTimeout(() => t.remove(), bad ? 7000 : 4000);
}

// ---------- API ----------
async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'vlab-portal' },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (res.status === 401 && !opts.allow401) { state.me = null; go('#/login'); throw new Error('Please sign in.'); }
  if (res.status === 403 && data && data.mustChangePassword) { go('#/account'); throw new Error(data.error); }
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data;
}

// ---------- state & routing ----------
const state = { me: null, inv: null, timers: [] };
const isAdmin = () => state.me && state.me.user.role === 'admin';

function go(hash) { if (location.hash !== hash) location.hash = hash; else route(); }
// Views register their auto-refresh with every(). A soft refresh re-runs the view function,
// so every() must not add another timer then (otherwise timers double on each refresh).
function every(ms, fn) { if (state.softRefreshing !== state.navId) state.timers.push(setInterval(fn, ms)); }
function clearTimers() { state.timers.forEach(clearInterval); state.timers = []; }

const routes = [
  [/^#\/login$/, viewLogin, true],
  [/^#\/?$/, viewDashboard],
  [/^#\/catalog$/, viewCatalog],
  [/^#\/catalog\/([\w.-]+)$/, viewTemplate, false, true],
  [/^#\/blueprints$/, viewBlueprints],
  [/^#\/blueprints\/new$/, () => viewComposer(), false, true],
  [/^#\/blueprints\/edit\/([\w.-]+)$/, viewComposer, false, true],
  [/^#\/labs$/, viewLabs],
  [/^#\/labs\/([\w.-]+)$/, viewLab],
  [/^#\/jobs$/, viewJobs],
  [/^#\/jobs\/(\d+)$/, viewJob],
  [/^#\/account$/, viewAccount],
  [/^#\/admin\/users$/, viewUsers, false, true],
  [/^#\/admin\/audit$/, viewAudit, false, true],
  [/^#\/admin\/settings$/, viewSettings, false, true],
];

async function route() {
  clearTimers();
  state.navId = (state.navId || 0) + 1;
  state.softRefreshing = null;
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());
  const hash = location.hash || '#/';
  if (!state.me && hash !== '#/login') {
    try { state.me = await api('/api/me', { allow401: true }); } catch (e) { if (!state.me) return go('#/login'); }
  }
  renderChrome(hash);
  if (state.me && state.me.user.mustChangePassword && hash !== '#/account' && hash !== '#/login') return go('#/account');
  for (const [re, fn, open, adminOnly] of routes) {
    const m = re.exec(hash);
    if (!m) continue;
    if (!open && !state.me) return go('#/login');
    if (adminOnly && !isAdmin()) return go('#/');
    render(h('div', { class: 'muted' }, 'Loading…'));
    try { await fn(...m.slice(1)); } catch (e) { render(errorBox(e.message)); }
    return;
  }
  go('#/');
}
window.addEventListener('hashchange', route);
window.addEventListener('DOMContentLoaded', () => {
  $('#logout').addEventListener('click', async () => {
    try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
    state.me = null; go('#/login');
  });
  route();
});

function renderChrome(hash) {
  const bar = $('#topbar');
  if (!state.me || hash === '#/login') { bar.hidden = true; return; }
  bar.hidden = false;
  const site = state.me.site.name;
  $('#site-name').textContent = site;
  document.title = site;
  $('#who-name').textContent = state.me.user.displayName || state.me.user.username;
  const links = [['#/', 'Dashboard'], ['#/labs', 'My labs'], ...(state.me.site.cloning ? [['#/catalog', 'Catalog']] : []), ...(state.me.user.mayBuild ? [['#/blueprints', 'Blueprints']] : []), ['#/jobs', 'Activity']];
  if (isAdmin()) links.push(['#/admin/users', 'Users'], ['#/admin/audit', 'Audit log'], ['#/admin/settings', 'Settings']);
  if (state.me.user.mustChangePassword) links.length = 0;
  $('#nav').replaceChildren(...links.map(([href, label]) => {
    const active = href === '#/' ? (hash === '#/' || hash === '') : hash.startsWith(href);
    return h('a', { href, class: active ? 'active' : '' }, label);
  }));
}

function errorBox(msg) { return h('div', { class: 'notice bad' }, msg); }
function pageHead(title, subtitle, ...tools) {
  return h('div', { class: 'page-head' },
    h('div', {}, h('h1', {}, title), subtitle ? h('p', {}, subtitle) : null),
    h('div', { class: 'toolbar' }, ...tools));
}

// ---------- formatting ----------
function statusPill(status, job) {
  if (job) return h('span', { class: 'pill warn busy' }, jobLabel(job.action) + '…');
  const map = { Started: ['ok', 'Running'], Stopped: ['idle', 'Stopped'], Disabled: ['idle', 'Not imported'], Provisioning: ['warn busy', 'Provisioning'], Incomplete: ['bad', 'Incomplete'] };
  const [cls, label] = map[status] || ['warn', status || 'Unknown'];
  return h('span', { class: 'pill ' + cls }, label);
}
const JOB_LABELS = { 'lab-build': 'Building', provision: 'Provisioning', start: 'Starting', stop: 'Shutting down', kill: 'Powering off', destroy: 'Destroying', 'destroy-built': 'Destroying',
  'lab-snapshot': 'Taking snapshot', 'lab-restore': 'Restoring', 'lab-snapdelete': 'Deleting snapshot',
  'lab-rename': 'Renaming', 'lab-split': 'Split cloning',
  'template-enable': 'Enabling', 'template-disable': 'Disabling', 'template-master': 'Snapshotting template' };
const jobLabel = (a) => JOB_LABELS[a] || a;
function jobPill(status) {
  const cls = { succeeded: 'ok', failed: 'bad', running: 'warn busy', queued: 'idle' }[status] || 'idle';
  return h('span', { class: 'pill ' + cls }, status);
}
function when(sqlTime) {
  if (!sqlTime) return '';
  const d = new Date(sqlTime.replace(' ', 'T') + 'Z');
  const s = (Date.now() - d) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return d.toLocaleString();
}
const dayOf = (sqlTime) => new Date(sqlTime.replace(' ', 'T') + 'Z').toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
function daysLeft(sqlTime) {
  const n = Math.ceil((new Date(sqlTime.replace(' ', 'T') + 'Z') - Date.now()) / 86400000);
  return n <= 0 ? 'today' : n === 1 ? 'within a day' : `in ${n} days`;
}
function diagram(template, hasDiagram) {
  return hasDiagram
    ? h('img', { src: `/api/diagram/${encodeURIComponent(template)}`, alt: `${template} topology`, loading: 'lazy' })
    : h('span', { class: 'placeholder' }, 'No diagram');
}

// ---------- dialogs ----------
function dialog(title, body, buttons) {
  const d = h('dialog', {},
    h('div', { class: 'd-head' }, h('h2', {}, title)),
    h('div', { class: 'd-body' }, body),
    h('div', { class: 'd-foot' }, ...buttons));
  d.addEventListener('close', () => d.remove());
  document.body.append(d);
  d.showModal();
  return d;
}
function confirmBox(title, message, okLabel, danger, typeToConfirm) {
  return new Promise((resolve) => {
    const input = typeToConfirm ? h('input', { type: 'text', autocomplete: 'off', placeholder: typeToConfirm }) : null;
    const ok = h('button', { class: 'btn ' + (danger ? 'danger solid' : 'primary'), disabled: !!typeToConfirm }, okLabel);
    if (input) input.addEventListener('input', () => { ok.disabled = input.value.trim() !== typeToConfirm; });
    const body = h('div', {}, h('p', {}, message),
      input ? h('label', { class: 'field' }, h('span', {}, `Type ${typeToConfirm} to confirm`), input) : null);
    const d = dialog(title, body, [h('button', { class: 'btn', onclick: () => { d.close(); resolve(false); } }, 'Cancel'), ok]);
    ok.addEventListener('click', () => { d.close(); resolve(true); });
    d.addEventListener('cancel', () => resolve(false));
  });
}
function showSecret(title, username, pw) {
  const d = dialog(title, h('div', {},
    h('p', {}, `Give this one-time password to `, h('b', {}, username), `. They must change it when they first sign in. It won't be shown again.`),
    h('div', { class: 'secret' }, pw)),
  [h('button', { class: 'btn', onclick: () => navigator.clipboard && navigator.clipboard.writeText(pw).then(() => toast('Copied')) }, 'Copy'),
    h('button', { class: 'btn primary', onclick: () => d.close() }, 'Done')]);
}

// ---------- shared lab actions ----------
async function labAction(lab, action) {
  const words = { start: ['Start', `Power on all VMs in ${lab.name}?`],
    stop: ['Shut down', `Ask every VM in ${lab.name} to shut down its guest OS?`],
    kill: ['Power off', `Hard power-off every VM in ${lab.name}? Unsaved work inside the lab is lost.`],
    destroy: ['Destroy', `Permanently delete ${lab.name}: its VMs, networks and storage. This cannot be undone.`] }[action];
  const danger = action === 'kill' || action === 'destroy';
  if (!await confirmBox(`${words[0]} lab`, words[1], words[0], danger, action === 'destroy' ? lab.name : null)) return;
  try {
    const r = await api(`/api/labs/${encodeURIComponent(lab.name)}/${action}`, { method: 'POST' });
    toast(`${words[0]} queued (job #${r.jobId})`);
    route();
  } catch (e) { toast(e.message, true); }
}
async function connect(lab, isTemplate) {
  // open the tab synchronously (popup blockers), then point it at Guacamole
  const win = window.open('', '_blank');
  try {
    const { url } = await api(`/api/${isTemplate ? 'catalog' : 'labs'}/${encodeURIComponent(lab.name)}/connect`);
    if (win) { win.opener = null; win.location = url; } else location.href = url;
  } catch (e) { if (win) win.close(); toast(e.message, true); }
}
function connectButton(lab, compact, isTemplate) {
  return h('button', { class: 'btn primary' + (compact ? ' small' : ''), disabled: !!lab.job || !state.me.site.guacamole || !lab.gatewayIp,
    title: !state.me.site.guacamole ? 'Remote desktop not configured' : (!lab.gatewayIp ? 'Gateway has no address yet' : 'Open the lab desktop'),
    onclick: () => connect(lab, isTemplate) }, 'Connect');
}
function labButtons(lab, compact) {
  const cls = 'btn' + (compact ? ' small' : '');
  const busy = !!lab.job || lab.status === 'Provisioning';
  const running = lab.status === 'Started';
  return [
    running ? connectButton(lab, compact, false) : null,
    !running && lab.status !== 'Incomplete' ? h('button', { class: cls, disabled: busy || lab.expired, title: lab.expired ? 'This lab has expired' : null, onclick: () => labAction(lab, 'start') }, 'Start') : null,
    running ? h('button', { class: cls, disabled: busy, onclick: () => labAction(lab, 'stop') }, 'Shut down') : null,
    running ? h('button', { class: cls + ' danger', disabled: busy, onclick: () => labAction(lab, 'kill') }, 'Power off') : null,
    compact ? h('a', { class: cls, href: `#/labs/${encodeURIComponent(lab.name)}` }, lab.built ? 'Open' : 'Snapshots') : null,
    h('button', { class: cls + ' danger', disabled: busy, onclick: () => labAction(lab, 'destroy') }, 'Destroy'),
  ];
}

async function loadInventory() { state.inv = await api('/api/inventory'); return state.inv; }
function inventoryNotice(inv) {
  if (inv.error) return h('div', { class: 'notice' }, inv.error);
  if (!inv.updatedAt) return h('div', { class: 'notice' }, 'Reading lab status from vCenter and ONTAP… this takes about 30 seconds after the portal starts.');
  return null;
}

// ---------- views ----------
async function viewLogin() {
  const siteLine = h('p', {}, 'Lab Portal');
  api('/api/site', { allow401: true }).then((s) => { siteLine.textContent = s.name; document.title = s.name; }).catch(() => {});
  const user = h('input', { type: 'text', autocomplete: 'username', required: true, autofocus: true });
  const pass = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const err = h('div', { class: 'error-text' });
  const btn = h('button', { class: 'btn primary', type: 'submit', style: 'width:100%' }, 'Sign in');
  const form = h('form', { class: 'card auth-card' },
    h('h1', {}, 'Sign in'), siteLine,
    h('label', { class: 'field' }, h('span', {}, 'Username'), user),
    h('label', { class: 'field' }, h('span', {}, 'Password'), pass),
    err, btn);
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); btn.disabled = true; err.textContent = '';
    try {
      const r = await api('/api/login', { method: 'POST', body: { username: user.value.trim(), password: pass.value }, allow401: true });
      state.me = await api('/api/me', { allow401: true }).catch(() => null);
      go(r.mustChangePassword ? '#/account' : '#/');
    } catch (e) { err.textContent = e.message; btn.disabled = false; pass.select(); }
  });
  render(h('div', { class: 'auth-wrap' }, form));
}

async function viewDashboard() {
  const inv = await loadInventory();
  const c = inv.capacity;
  const running = inv.labs.filter((l) => l.status === 'Started').length;
  const meter = (used, total) => {
    const pct = total ? Math.round((used / total) * 100) : 0;
    return h('div', { class: 'meter' + (pct > 90 ? ' full' : pct > 75 ? ' hot' : '') }, h('i', { style: `width:${pct}%` }));
  };
  const tile = (label, value, sub, m) => h('div', { class: 'card tile' }, h('div', { class: 'label' }, label), h('div', { class: 'value' }, value), sub ? h('div', { class: 'sub' }, sub) : null, m || null);
  const tiles = [
    tile(isAdmin() ? 'All labs' : 'Your labs', String(inv.labs.length), inv.quota.max != null ? `limit ${inv.quota.max}` : 'all users'),
    tile('Running now', String(running), `${inv.labs.length - running} stopped`),
  ];
  if (c) {
    tiles.push(
      tile('Cluster memory', `${Math.round(c.memUsedGB)} / ${Math.round(c.memTotalGB)} GB`, null, meter(c.memUsedGB, c.memTotalGB)),
      tile('Cluster CPU', `${Math.round(c.cpuUsedMhz / 1000)} / ${Math.round(c.cpuTotalMhz / 1000)} GHz`, null, meter(c.cpuUsedMhz, c.cpuTotalMhz)),
      tile('Lab storage', `${Math.round((c.diskTotalGB - c.diskFreeGB) / 1024)} / ${Math.round(c.diskTotalGB / 1024)} TB`, null, meter(c.diskTotalGB - c.diskFreeGB, c.diskTotalGB)));
  }
  const jobs = await api('/api/jobs?hours=8&limit=50');
  render(
    pageHead(`Welcome, ${state.me.user.displayName || state.me.user.username}`, inv.updatedAt ? `Status updated ${when(inv.updatedAt.replace('T', ' ').replace(/\..*/, ''))}` : null,
      getLab('Browse catalog')),
    inventoryNotice(inv),
    h('div', { class: 'tiles' }, tiles),
    extensionRequests(inv.labs),
    h('div', { class: 'section' }, h('h2', {}, isAdmin() ? 'All labs' : 'Your labs'),
      inv.labs.length ? labsTable(inv.labs.slice(0, 8), true)
        : h('div', { class: 'card empty' }, h('h2', {}, 'No labs yet'), state.me.site.cloning ? h('p', {}, 'Pick one from the catalog to get your own copy.') : null,
          getLab('Open catalog'))),
    h('div', { class: 'section' }, h('h2', {}, 'Recent activity (last 8 hours)'),
      jobsTable(jobs, h('span', {}, 'Nothing in the last 8 hours. ', h('a', { href: '#/jobs' }, 'See all activity')))));
  every(15000, () => { if (location.hash === '#/' || location.hash === '') softRefresh(viewDashboard); });
}

// re-render without flashing "Loading…" and without stealing focus from open dialogs
async function softRefresh(fn) {
  if (document.querySelector('dialog[open]') || state.softRefreshing || document.hidden) return;
  const y = window.scrollY;
  const keep = Array.from(view().childNodes);
  state.softRefreshing = state.navId;   // marks "this page is refreshing itself"
  try { await fn(); window.scrollTo(0, y); } catch { view().replaceChildren(...keep); }
  finally { state.softRefreshing = null; }
}

function labsTable(labs, compact) {
  if (!labs.length) return h('div', { class: 'card empty' }, 'No labs.');
  const admin = isAdmin();
  return h('div', { class: 'card table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Lab'), h('th', {}, 'Status'), h('th', {}, 'Gateway'), admin ? h('th', {}, 'Owner') : null, h('th', { class: 'right' }, ''))),
    h('tbody', {}, labs.map((l) => h('tr', {},
      h('td', {}, h('a', { class: 'lab-name', href: `#/labs/${encodeURIComponent(l.name)}` }, l.name), h('div', { class: 'lab-sub' }, l.description || l.template)),
      h('td', {}, statusPill(l.status, l.job), buildFailedNote(l), expiryNote(l), l.job ? h('div', {}, h('a', { class: 'lab-sub', href: `#/jobs/${l.job.id}` }, 'view progress')) : null),
      h('td', { class: 'mono' }, l.gatewayIp || '—'),
      admin ? h('td', {}, compact ? (l.owner ? l.owner.username : h('span', { class: 'muted' }, 'unassigned')) : ownerSelect(l)) : null,
      h('td', {}, h('div', { class: 'actions' }, labButtons(l, true), admin && !compact && !l.built ? labMenu(l) : null)))))));
}

// a lab whose build stopped part-way can be missing VMs or settings
const buildFailedNote = (lab) => (lab.buildFailed ? h('div', { class: 'lab-sub' }, 'the build failed; this lab is incomplete') : null);

// users' labs expire: when, and what happens then
function expiryNote(lab) {
  if (!lab.expiresAt) return null;
  const pending = lab.extension.status === 'pending';
  return h('div', { class: lab.expired ? 'error-text' : 'lab-sub' },
    !lab.expired ? `expires ${daysLeft(lab.expiresAt)}`
      : pending ? 'expired' : `expired${lab.deleteAt ? `; will be deleted ${daysLeft(lab.deleteAt)}` : ''}`,
    pending ? '; more time requested' : lab.extension.status === 'declined' ? '; more time was declined' : null);
}

function requestExtension(lab) {
  const reason = h('textarea', { maxlength: 300, placeholder: 'e.g. The customer demo moved to next month' });
  const d = dialog(`More time for ${lab.name}`, h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'Why do you need this lab for longer?'), reason),
    h('p', { class: 'muted' }, 'An administrator decides. The lab is not deleted while your request is waiting.')), [
    h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'),
    h('button', { class: 'btn primary', onclick: async () => {
      try { await api(`/api/labs/${encodeURIComponent(lab.name)}/extension`, { method: 'POST', body: { reason: reason.value } }); d.close(); toast('Request sent'); route(); }
      catch (e) { toast(e.message, true); }
    } }, 'Send request')]);
  reason.focus();
}

// admin: approve or decline a request for more time
function decideExtension(lab) {
  const days = h('input', { type: 'number', min: 1, max: 365, value: 30 });
  const send = async (approve) => {
    try {
      const r = await api(`/api/labs/${encodeURIComponent(lab.name)}/extension`, { method: 'PUT', body: { approve, days: Number(days.value) } });
      d.close(); toast(approve ? `${lab.name} now expires ${dayOf(r.expiresAt)}` : 'Request declined'); route();
    } catch (e) { toast(e.message, true); }
  };
  const d = dialog(`More time for ${lab.name}`, h('div', {},
    h('p', {}, h('b', {}, lab.owner.username), ` asks: ${lab.extension.reason}`),
    h('p', { class: 'muted' }, lab.expired ? `It expired on ${dayOf(lab.expiresAt)}.` : `It expires on ${dayOf(lab.expiresAt)}.`,
      lab.expired && lab.deleteAt ? ` If you decline, it is deleted ${daysLeft(lab.deleteAt)}.` : ''),
    h('label', { class: 'field' }, h('span', {}, 'Extend by (days)'), days)), [
    h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'),
    h('button', { class: 'btn danger', onclick: () => send(false) }, 'Decline'),
    h('button', { class: 'btn primary', onclick: () => send(true) }, 'Approve')]);
}

// admin: requests for more time that wait for a decision
function extensionRequests(labs) {
  const waiting = isAdmin() ? labs.filter((l) => l.extension.status === 'pending') : [];
  return waiting.length ? h('div', { class: 'section', style: 'margin-bottom:24px' }, h('h2', {}, 'Requests for more time'),
    h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Lab'), h('th', {}, 'User'), h('th', {}, 'Reason'), h('th', {}, ''))),
      h('tbody', {}, waiting.map((l) => h('tr', {},
        h('td', {}, h('a', { class: 'lab-name', href: `#/labs/${encodeURIComponent(l.name)}` }, l.name), expiryNote(l)),
        h('td', {}, l.owner.username), h('td', {}, l.extension.reason),
        h('td', {}, h('div', { class: 'actions' }, h('button', { class: 'btn small primary', onclick: () => decideExtension(l) }, 'Decide…'))))))))) : null;
}

// admin: Manage menu for a lab copy (My labs and the lab page)
function labMenu(lab) {
  const sel = h('select', { style: 'width:auto', disabled: !!lab.job || lab.status === 'Provisioning', onchange: () => {
    const action = sel.value; sel.value = '';
    if (action === 'rename') renameLab(lab);
    if (action === 'split') splitLab(lab);
  } },
  h('option', { value: '' }, 'Manage…'),
  h('option', { value: 'rename' }, 'Rename…'),
  h('option', { value: 'split' }, 'Split clone to new template…'));
  return sel;
}

// a lab_ name field with live checking of the allowed characters
function nameField(label, value) {
  const input = h('input', { type: 'text', value, maxlength: 64, autocomplete: 'off', spellcheck: 'false' });
  const hint = h('div', { class: 'lab-sub' });
  const check = () => {
    const ok = /^lab_[A-Za-z0-9][A-Za-z0-9_.-]{0,60}$/.test(input.value.trim());
    hint.textContent = ok ? '' : 'Start with lab_, then letters, digits, dot, dash or underscore.';
    return ok;
  };
  input.addEventListener('input', check);
  return { input, check, el: h('label', { class: 'field' }, h('span', {}, label), input, hint) };
}

function renameLab(lab) {
  const f = nameField('New name', lab.name);
  const submit = async () => {
    if (!f.check()) return;
    try {
      const r = await api(`/api/labs/${encodeURIComponent(lab.name)}/rename`, { method: 'POST', body: { newName: f.input.value.trim() } });
      d.close(); toast(`Rename queued (job #${r.jobId})`); go(`#/jobs/${r.jobId}`);
    } catch (e) { toast(e.message, true); }
  };
  const d = dialog(`Rename ${lab.name}`, h('div', {}, f.el,
    h('div', { class: 'notice' }, 'The lab is powered off first and stays off afterwards. Its volume, vApp, networks and VMs are renamed in ONTAP and vCenter; it takes a few minutes.'),
    h('p', { class: 'muted' }, 'The owner, snapshots and Reset to original are kept.')),
  [h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: submit }, 'Rename')]);
  f.input.focus(); f.input.select();
}

function splitLab(lab) {
  const f = nameField('Name of the new template', `${lab.template}_v2`);
  const submit = async () => {
    if (!f.check()) return;
    try {
      const r = await api(`/api/labs/${encodeURIComponent(lab.name)}/split`, { method: 'POST', body: { newName: f.input.value.trim() } });
      d.close(); toast(`Split clone queued (job #${r.jobId})`); go(`#/jobs/${r.jobId}`);
    } catch (e) { toast(e.message, true); }
  };
  const d = dialog(`Split clone ${lab.name}`, h('div', {}, f.el,
    h('p', {}, `Makes an independent copy of ${lab.name} in ONTAP (FlexClone, then split) and adds it to the Catalog as a new template, with its own vApp, networks and master snapshot. ${lab.name} itself is not changed.`),
    lab.status === 'Started' ? h('div', { class: 'notice' }, 'The lab is running, so the copy is crash-consistent, like pulling the power plug. For a clean template, shut the lab down first.') : null,
    h('p', { class: 'muted' }, `The split copies every block the lab shares with ${lab.template}, so it needs that much free space (checked before it starts) and can take a while. The template starts with ${lab.template}'s description, diagram and RDP login; users need access granted on the Users page.`)),
  [h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: submit }, 'Split clone')]);
  f.input.focus(); f.input.select();
}

let usersCache = null;
function ownerSelect(lab) {
  const sel = h('select', { style: 'min-width:140px', onchange: async () => {
    try {
      await api(`/api/labs/${encodeURIComponent(lab.name)}/owner`, { method: 'PUT', body: { userId: sel.value ? Number(sel.value) : null } });
      toast(`${lab.name} assigned to ${sel.value ? sel.selectedOptions[0].textContent : 'nobody'}`);
      route();   // its expiry date changes with the owner
    } catch (e) { toast(e.message, true); }
  } }, h('option', { value: '' }, '— unassigned —'),
  (usersCache || []).map((u) => h('option', { value: u.id }, u.username)));
  sel.value = lab.owner ? String(lab.owner.id) : '';
  return sel;
}

async function viewCatalog() {
  const inv = await loadInventory();
  const admin = isAdmin();
  const quotaFull = inv.quota.max != null && inv.quota.used >= inv.quota.max;
  const cards = inv.templates.map((t) => {
    const busy = !!t.job;
    const foot = [h('button', { class: 'btn primary', disabled: quotaFull || (admin && t.status === 'Disabled'),
      title: quotaFull ? `You're at your limit of ${inv.quota.max} lab(s)` : '', onclick: () => provision(t) }, 'Provision')];
    if (admin && t.status === 'Started') foot.push(connectButton(t, true, true));
    if (admin) foot.push(templateMenu(t));
    return h('div', { class: 'card lab-card' },
      h('div', { class: 'thumb' }, diagram(t.name, t.hasDiagram)),
      h('div', { class: 'body' },
        h('div', { class: 'title' }, admin ? h('a', { class: 'lab-name', href: `#/catalog/${encodeURIComponent(t.name)}` }, t.name) : h('span', {}, t.name),
          admin ? statusPill(t.status, t.job) : null),
        h('div', { class: 'desc' }, t.description || 'No description yet.'),
        admin && busy ? h('a', { class: 'lab-sub', href: `#/jobs/${t.job.id}` }, 'view progress') : null),
      h('div', { class: 'foot' }, foot));
  });
  render(
    pageHead('Catalog', admin ? 'Lab templates. Users only see the ones you grant them.'
      : `Labs you can launch. You are using ${inv.quota.used} of ${inv.quota.max} lab slot(s).`,
    admin ? h('button', { class: 'btn', onclick: async () => { await api('/api/inventory/refresh', { method: 'POST' }); toast('Refreshing status…'); } }, 'Refresh status') : null),
    inventoryNotice(inv),
    cards.length ? h('div', { class: 'grid' }, cards)
      : h('div', { class: 'card empty' }, h('h2', {}, 'Nothing here yet'), h('p', {}, admin ? 'No lab templates were found on ONTAP.' : 'Ask an administrator to give you access to a lab.')));
}

async function provision(t) {
  if (!await confirmBox('Provision', `Create your own copy of ${t.name}? It's ready to start in a few minutes.`, 'Provision')) return;
  try {
    const r = await api(`/api/catalog/${encodeURIComponent(t.name)}/provision`, { method: 'POST' });
    toast(`Creating ${r.name}…`);
    go(`#/jobs/${r.jobId}`);
  } catch (e) { toast(e.message, true); }
}

// ---------- blueprints: labs LabBuilder can build from scratch ----------
const VM_TYPES = { pfsense: 'pfSense firewall', dc: 'Windows domain controller', winservers: 'Windows', vcenter: 'vCenter', esx: 'ESXi', nestedesx: 'ESXi',
  centos: 'Linux', ubuntu: 'Ubuntu', proxmox: 'Proxmox', xcpng: 'XCP-ng', hvm: 'HPE VM Essentials', nutanix: 'Nutanix', vsims: 'ONTAP simulator',
  ontapselecteval: 'ONTAP Select', storagegrid: 'StorageGRID', aiqum: 'Unified Manager', ovf: 'Appliance' };

async function viewBlueprints() {
  const { blueprints, quota, available } = await api('/api/blueprints');
  const full = quota.max != null && quota.used >= quota.max;
  // the ones that can be built first
  const cards = [...blueprints].sort((a, b) => !!a.problem - !!b.problem).map((b) => ({ name: b.name, text: `${b.name} ${b.description} ${b.vms.map((vm) => vm.name).join(' ')}`.toLowerCase(),
    el: h('div', { class: 'card lab-card' },
      h('div', { class: 'thumb' }, diagram(b.name, b.hasDiagram)),
      h('div', { class: 'body' },
        h('div', { class: 'title' }, h('span', {}, b.name), b.custom ? h('span', { class: 'pill idle' }, 'Custom') : null),
        h('div', { class: 'desc' }, b.description || 'No description yet.'),
        h('details', { class: 'lab-sub' }, h('summary', {}, `${b.vms.length} VMs · ${b.memoryGB} GB memory`),
          h('ul', {}, b.vms.map((vm) => h('li', {}, `${vm.name}: ${VM_TYPES[vm.type] || vm.type}`)))),
        b.problem ? h('div', { class: 'error-text' }, b.problem) : null),
      h('div', { class: 'foot' }, h('button', { class: 'btn primary', disabled: full || !!b.problem,
        title: full ? `You're at your limit of ${quota.max} lab(s)` : '', onclick: () => buildLab(b) }, 'Build'),
        b.custom ? [h('a', { class: 'btn', href: `#/blueprints/edit/${b.name}` }, 'Edit'),
          h('button', { class: 'btn danger', onclick: () => deleteBlueprint(b) }, 'Delete')] : null)) }));
  const search = h('input', { type: 'text', placeholder: 'Find a blueprint or VM', 'aria-label': 'Find a blueprint or VM', style: 'max-width:260px', oninput: () => {
    for (const c of cards) c.el.hidden = !c.text.includes(search.value.trim().toLowerCase());
  } });
  render(
    pageHead('Blueprints', isAdmin() ? 'Labs that LabBuilder builds from scratch. Users only see the ones you grant them.'
      : `Labs you can have built from scratch. You are using ${quota.used} of ${quota.max} lab slot(s).`, cards.length > 6 ? search : null,
      isAdmin() && available ? h('a', { class: 'btn primary', href: '#/blueprints/new' }, 'New custom lab') : null),
    cards.length ? h('div', { class: 'grid' }, cards.map((c) => c.el))
      : h('div', { class: 'card empty' }, h('h2', {}, 'Nothing here yet'), h('p', {}, !available ? 'LabBuilder is not set up for this portal.'
        : isAdmin() ? 'No blueprints were found in LabBuilder.' : 'Ask an administrator to give you access to a blueprint.')));
}

async function deleteBlueprint(b) {
  if (!await confirmBox('Delete custom lab', `Delete the blueprint ${b.name}? Nobody can build it any more. Labs already built from it stay.`, 'Delete', true)) return;
  try { await api(`/api/custom-blueprints/${b.name}`, { method: 'DELETE' }); toast(`Deleted ${b.name}`); route(); }
  catch (e) { toast(e.message, true); }
}

// admin: put a lab together from parts. It is saved as a blueprint (the runner checks it, see linux/composer.py).
async function viewComposer(name) {
  const [opts, { blueprints }, inv] = await Promise.all([api('/api/composer'), api('/api/blueprints'), api('/api/inventory')]);
  const normal = (sizes) => Object.fromEntries(Object.entries(sizes).map(([k, v]) => [k, v[1]]));
  let spec = { name: 'lab_', net2: false, dc: { version: opts.windows[0][0] }, jump: { version: opts.windows[0][0], ...normal(opts.jumpSizes) }, objects: [] };
  if (name) {
    const b = blueprints.find((x) => x.name === name && x.custom);
    if (!b) { render(errorBox('Custom lab not found.')); return; }
    spec = structuredClone(b.custom);
  }
  const version = (o, versions, host) => {
    if (!versions.some(([v]) => v === o.version)) o.version = '';   // its installer is gone
    const sel = h('select', { 'aria-label': `Version of ${host}`, onchange: () => { o.version = sel.value; } },
      o.version ? null : h('option', { value: '' }, 'Pick a version'), versions.map(([v, l]) => h('option', { value: v }, l)));
    sel.value = o.version;
    return sel;
  };
  const size = (o, key, sizes, host, label) => sizes[key] ? h('input', { type: 'number', min: sizes[key][0], max: sizes[key][2], value: o[key], 'aria-label': `${label} of ${host}`,
    oninput: (e) => { o[key] = e.target.valueAsNumber; total(); } }) : h('span', { class: 'muted' }, '—');
  const flag = (o, key, label, host) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!o[key], 'aria-label': `${label}: ${host}`, onchange: (e) => { o[key] = e.target.checked; } }), label);
  const row = (what, nameCell, o, versions, sizes, host, extra, remove) => h('tr', {}, h('td', {}, what), h('td', {}, nameCell),
    h('td', {}, versions ? version(o, versions, host) : h('span', { class: 'muted' }, '—')),
    h('td', {}, size(o, 'memoryGB', sizes, host, 'Memory')), h('td', {}, size(o, 'cpus', sizes, host, 'CPUs')), h('td', {}, size(o, 'diskGB', sizes, host, 'Disk')),
    h('td', {}, extra), h('td', {}, remove));
  const rows = h('tbody'), sum = h('p', { class: 'muted' }), problem = h('div', { class: 'error-text', role: 'alert' });
  const total = () => {
    const need = opts.fixedGB + [spec.jump, ...spec.objects].reduce((n, o) => n + (o.memoryGB || (o.type && opts.types[o.type].fixedGB) || 0), 0);
    const c = inv.capacity;
    sum.textContent = `${3 + spec.objects.length} VMs, ${need} GB memory.${c ? ` ${Math.max(Math.floor(c.memTotalGB - c.memUsedGB), 0)} GB is free now.` : ''}`;
  };
  const draw = () => {
    rows.replaceChildren(
      row('Firewall (pfSense)', 'gateway', {}, null, {}, 'gateway', 'Always included'),
      row('Domain controller', 'dc01', spec.dc, opts.windows, {}, 'dc01', 'Always included'),
      row('Jump server', 'jump01', spec.jump, opts.windows, opts.jumpSizes, 'jump01', 'Always included'),
      ...spec.objects.map((o) => {
        const t = opts.types[o.type];
        return row(t.label, h('input', { type: 'text', value: o.name, maxlength: 15, spellcheck: 'false', autocomplete: 'off', 'aria-label': `Name of ${t.label}`, oninput: (e) => { o.name = e.target.value.trim(); } }),
          o, t.versions, t.sizes, o.name,
          [o.type === 'windows' ? flag(o, 'joinDomain', 'Join the domain', o.name) : null,
            spec.net2 && ['windows', 'linux', 'esx'].includes(o.type) ? flag(o, 'net2', 'Second network', o.name) : null],
          h('button', { class: 'btn small', 'aria-label': `Remove ${o.name}`, onclick: () => { spec.objects.splice(spec.objects.indexOf(o), 1); draw(); } }, 'Remove'));
      }));
    adds.replaceChildren(...Object.entries(opts.types).map(([type, t]) => {
      const full = spec.objects.filter((o) => o.type === type).length >= t.max;
      return h('button', { class: 'btn', disabled: full || !t.versions.length, title: !t.versions.length ? 'No installer for this in LabBuilder' : full ? `${t.max} at most` : '', onclick: () => {
        let n = 1;
        while (spec.objects.some((o) => o.name === t.name + n)) n++;
        spec.objects.push({ type, name: t.name + n, version: t.versions[0][0], ...normal(t.sizes), ...(type === 'windows' ? { joinDomain: true } : {}) });
        draw();
      } }, `+ ${t.label}`);
    }));
    total();
  };
  const adds = h('div', { class: 'toolbar' });
  const nameInput = h('input', { type: 'text', value: spec.name, maxlength: 28, spellcheck: 'false', autocomplete: 'off', oninput: () => { spec.name = nameInput.value.trim(); } });
  const save = h('button', { class: 'btn primary', onclick: async () => {
    problem.textContent = ''; save.disabled = true; save.textContent = 'Saving…';
    try {
      await api('/api/custom-blueprints', { method: 'POST', body: { spec, replace: name || null } });
      toast(`Saved ${spec.name}`); go('#/blueprints');
    } catch (e) { problem.textContent = e.message; save.disabled = false; save.textContent = 'Save'; }
  } }, 'Save');
  draw();
  render(
    pageHead(name ? `Edit ${name}` : 'New custom lab', 'It is saved as a blueprint that only admins see, until you grant it to a user.'
      + (name ? ' Labs already built from it do not change. If you rename it, the users you granted it to keep it.' : '')),
    h('div', { class: 'card pad' },
      h('label', { class: 'field', style: 'max-width:340px' }, h('span', {}, 'Blueprint name'), nameInput,
        h('span', { class: 'muted' }, 'lab_ and up to 24 small letters, digits or underscores')),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: spec.net2, onchange: (e) => { spec.net2 = e.target.checked; draw(); } }), 'Add a second network (192.168.10.0/24)')),
    h('div', { class: 'section card table-wrap' }, h('table', { class: 'composer' }, h('thead', {}, h('tr', {}, ['Object', 'Name', 'Version', 'Memory (GB)', 'CPUs', 'Disk (GB)', 'Options', ''].map((x) => h('th', {}, x)))), rows)),
    h('div', { class: 'section' }, h('h2', {}, 'Add an object'), adds, sum, problem,
      h('div', { class: 'toolbar' }, save, h('a', { class: 'btn', href: '#/blueprints' }, 'Cancel'))));
}

async function buildLab(b) {
  if (!await confirmBox('Build lab', `Build your own ${b.name} from scratch? Installing its ${b.vms.length} VMs can take hours. One lab is built at a time, so it may have to wait.`, 'Build')) return;
  try {
    const r = await api('/api/builds', { method: 'POST', body: { blueprint: b.name } });
    toast(`Building ${r.name}…`);
    go(`#/jobs/${r.jobId}`);
  } catch (e) { toast(e.message, true); }
}

function templateMenu(t) {
  const sel = h('select', { style: 'width:auto;flex:1', disabled: !!t.job, onchange: async () => {
    const action = sel.value; sel.value = '';
    if (action === 'describe') return editDescription(t);
    if (action === 'diagram') return uploadDiagram(t);
    const text = { enable: 'Register the template VMs in vCenter (as a vApp) so the template can be started, edited and copied.',
      disable: 'Remove the template vApp from vCenter. The ONTAP volume, its snapshots and port groups are kept; Enable brings it back.',
      snapshot: "Take a new 'master' snapshot (the previous one is kept, renamed). New copies start from this point; existing copies are not affected.",
      start: 'Power on the template VMs, e.g. to edit the template.', stop: 'Shut down the template VMs.', kill: 'Hard power-off the template VMs.' }[action];
    if (!await confirmBox(`${sel.querySelector(`option[value=${action}]`).textContent}: ${t.name}`, text, 'Run', ['disable', 'kill'].includes(action))) return;
    try { const r = await api(`/api/catalog/${encodeURIComponent(t.name)}/${action}`, { method: 'POST' }); toast(`Queued job #${r.jobId}`); route(); }
    catch (e) { toast(e.message, true); }
  } },
  h('option', { value: '' }, 'Manage…'),
  [['describe', 'Edit description'], ['diagram', t.hasDiagram ? 'Replace diagram' : 'Upload diagram'], ['snapshot', 'New master snapshot'], ['enable', 'Enable (import)'], ['disable', 'Disable'],
    ['start', 'Start template'], ['stop', 'Shut down template'], ['kill', 'Power off template']]
    .map(([v, l]) => h('option', { value: v }, l)));
  return sel;
}

// admin: one catalog template, its state and the VMs inside it
async function viewTemplate(name) {
  const inv = await loadInventory();
  const t = inv.templates.find((x) => x.name === name);
  if (!t) { render(errorBox('Template not found.')); return; }
  const jobs = await api(`/api/jobs?target=${encodeURIComponent(name)}&limit=20`);
  const running = t.status === 'Started';
  render(
    pageHead(t.name, t.description || 'Catalog template', running ? connectButton(t, false, true) : null, templateMenu(t)),
    inventoryNotice(inv),
    h('div', { class: 'tiles' },
      h('div', { class: 'card tile' }, h('div', { class: 'label' }, 'Status'), h('div', { style: 'margin-top:8px' }, statusPill(t.status, t.job))),
      h('div', { class: 'card tile' }, h('div', { class: 'label' }, 'Gateway (WAN)'), h('div', { class: 'value mono', style: 'font-size:20px' }, t.gatewayIp || '—')),
      h('div', { class: 'card tile' }, h('div', { class: 'label' }, 'Virtual machines'), h('div', { class: 'value' }, String(t.vms.length))),
      h('div', { class: 'card tile' }, h('div', { class: 'label' }, 'Volume size'), h('div', { class: 'value' }, t.sizeGB != null ? `${t.sizeGB} GB` : '—'))),
    vmSection(t.vms, t.status === 'Disabled' ? 'This template is not enabled in vCenter. Use Manage → Enable to import its VMs.' : 'No VMs found.'),
    t.hasDiagram ? h('div', { class: 'section card', style: 'overflow:hidden' }, h('img', { src: `/api/diagram/${encodeURIComponent(t.name)}`, alt: 'Lab topology', style: 'width:100%;display:block' })) : null,
    h('div', { class: 'section' }, h('h2', {}, 'History'), jobsTable(jobs)));
  every(10000, () => { if (location.hash === `#/catalog/${encodeURIComponent(name)}` || location.hash === `#/catalog/${name}`) softRefresh(() => viewTemplate(name)); });
}

// the VMs inside a template or lab copy, with their power state, address and size
function vmSection(vms, emptyText) {
  return h('div', { class: 'section' }, h('h2', {}, 'Virtual machines'),
    vms.length ? h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'VM'), h('th', {}, 'Power'), h('th', {}, 'IP address'), h('th', {}, 'Size'))),
      h('tbody', {}, vms.map((vm) => h('tr', {},
        h('td', {}, h('div', { class: 'lab-name' }, vm.name), vm.os ? h('div', { class: 'lab-sub' }, vm.os) : null),
        h('td', {}, statusPill(vm.power === 'PoweredOn' ? 'Started' : 'Stopped')),
        h('td', { class: 'mono' }, vm.ip || '—'),
        h('td', {}, `${vm.cpu} vCPU · ${vm.memGB} GB`))))))
      : h('div', { class: 'card empty' }, h('p', {}, emptyText)));
}

function uploadDiagram(t) {
  const file = h('input', { type: 'file', accept: 'image/png,image/jpeg' });
  const d = dialog(`Diagram: ${t.name}`, h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'PNG or JPEG, up to 10 MB'), file),
    h('p', { class: 'muted' }, t.hasDiagram ? 'This replaces the current diagram. ' : '', 'It shows on the catalog card and on every copy of this lab.')), [
    h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'),
    h('button', { class: 'btn primary', onclick: async () => {
      const f = file.files[0];
      if (!f) return toast('Choose an image first.', true);
      if (f.size > 10 * 1024 * 1024) return toast('That image is larger than 10 MB.', true);
      try {
        const res = await fetch(`/api/catalog/${encodeURIComponent(t.name)}/diagram`, { method: 'PUT', credentials: 'same-origin',
          headers: { 'Content-Type': f.type === 'image/png' ? 'image/png' : 'image/jpeg', 'X-Requested-With': 'vlab-portal' }, body: f });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
        d.close(); toast('Diagram saved'); route();
      } catch (e) { toast(e.message, true); }
    } }, 'Upload')]);
}

function editDescription(t) {
  const ta = h('textarea', { maxlength: 300 }, t.description || '');
  const d = dialog(`Description: ${t.name}`, h('label', { class: 'field' }, h('span', {}, 'Shown on the catalog card'), ta), [
    h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'),
    h('button', { class: 'btn primary', onclick: async () => {
      try { await api(`/api/catalog/${encodeURIComponent(t.name)}/description`, { method: 'PUT', body: { description: ta.value } }); d.close(); toast('Saved'); route(); }
      catch (e) { toast(e.message, true); }
    } }, 'Save')]);
}

// Where a user gets a lab: the catalog, or without ONTAP (no copies) the blueprints, if they may build
function getLab(label) {
  if (state.me.site.cloning) return h('a', { class: 'btn primary', href: '#/catalog' }, label);
  return state.me.user.mayBuild ? h('a', { class: 'btn primary', href: '#/blueprints' }, 'Build a lab') : null;
}

async function viewLabs() {
  if (isAdmin()) usersCache = await api('/api/users');
  const inv = await loadInventory();
  render(
    pageHead('My labs',
      isAdmin() ? 'Every copy and every built lab. Assign an owner to hand a lab to a user.' : `${inv.quota.used} of ${inv.quota.max} lab slot(s) used.`,
      getLab('Get another lab')),
    inventoryNotice(inv),
    extensionRequests(inv.labs),
    inv.labs.length ? labsTable(inv.labs, false)
      : h('div', { class: 'card empty' }, h('h2', {}, 'No labs yet'), getLab('Open catalog')));
  every(15000, () => { if (location.hash === '#/labs') softRefresh(viewLabs); });
}

async function viewLab(name) {
  const inv = await loadInventory();
  const lab = inv.labs.find((l) => l.name === name);
  if (!lab) { render(errorBox('Lab not found, or you do not have access to it.')); return; }
  const jobs = await api(`/api/jobs?target=${encodeURIComponent(name)}&limit=20`);
  render(
    pageHead(lab.name, lab.description || `${lab.built ? 'Built from' : 'Copy of'} ${lab.template}`, ...labButtons(lab, false), isAdmin() && !lab.built ? labMenu(lab) : null),
    inventoryNotice(inv),
    h('div', { class: 'tiles' },
      h('div', { class: 'card tile' }, h('div', { class: 'label' }, 'Status'), h('div', { style: 'margin-top:8px' }, statusPill(lab.status, lab.job)), buildFailedNote(lab)),
      h('div', { class: 'card tile' }, h('div', { class: 'label' }, 'Gateway (WAN)'), h('div', { class: 'value mono', style: 'font-size:20px' }, lab.gatewayIp || '—')),
      h('div', { class: 'card tile' }, h('div', { class: 'label' }, 'Virtual machines'), h('div', { class: 'value' }, String(lab.vmCount || 0))),
      h('div', { class: 'card tile' }, h('div', { class: 'label' }, lab.built ? 'Blueprint' : 'Template'), h('div', { class: 'value', style: 'font-size:18px' }, lab.template),
        isAdmin() ? h('div', { class: 'sub' }, lab.owner ? `owner: ${lab.owner.username}` : 'unassigned') : null),
      lab.expiresAt ? h('div', { class: 'card tile' }, h('div', { class: 'label' }, lab.expired ? 'Expired' : 'Expires'), h('div', { class: 'value', style: 'font-size:18px' }, dayOf(lab.expiresAt)), expiryNote(lab),
        lab.extension.status !== 'pending' ? (isAdmin() ? null : h('button', { class: 'btn small', style: 'margin-top:8px', onclick: () => requestExtension(lab) }, 'Request more time'))
          : isAdmin() ? h('button', { class: 'btn small primary', style: 'margin-top:8px', onclick: () => decideExtension(lab) }, 'Decide…') : null) : null),
    vmSection(lab.vms || [], lab.status === 'Provisioning' ? 'The VMs appear once provisioning finishes.' : 'No VMs found.'),
    lab.built ? null : snapshotsSection(lab),
    lab.hasDiagram ? h('div', { class: 'section card', style: 'overflow:hidden' }, h('img', { src: `/api/diagram/${encodeURIComponent(lab.template)}`, alt: 'Lab topology', style: 'width:100%;display:block' })) : null,
    h('div', { class: 'section' }, h('h2', {}, 'History'), jobsTable(jobs)));
  every(10000, () => { if (location.hash === `#/labs/${encodeURIComponent(name)}` || location.hash === `#/labs/${name}`) softRefresh(() => viewLab(name)); });
}

// ---------- lab snapshots ----------
function snapshotsSection(lab) {
  const max = state.me.site.maxSnapshotsPerLab;
  const own = lab.snapshots.filter((x) => !x.original);
  const busy = !!lab.job || lab.status === 'Provisioning';
  const take = h('button', { class: 'btn primary small', disabled: busy || own.length >= max,
    title: own.length >= max ? `Limit of ${max} reached; delete one first` : '', onclick: () => takeSnapshot(lab) }, 'Take snapshot');
  const rows = lab.snapshots.map((x) => h('tr', {},
    h('td', {}, h('div', { class: 'lab-name' }, x.label || 'Snapshot'), h('div', { class: 'lab-sub mono' }, x.name)),
    h('td', { class: 'muted' }, x.created ? new Date(x.created).toLocaleString() : ''),
    h('td', {}, h('div', { class: 'actions' },
      h('button', { class: 'btn small', disabled: busy, onclick: () => restoreSnapshot(lab, x) }, x.original ? 'Reset to original' : 'Restore'),
      x.original ? null : h('button', { class: 'btn small danger', disabled: busy, onclick: () => deleteSnapshot(lab, x) }, 'Delete')))));
  return h('div', { class: 'section' },
    h('div', { class: 'page-head', style: 'margin-bottom:12px' },
      h('div', {}, h('h2', { style: 'margin:0' }, 'Snapshots'),
        h('p', { class: 'muted', style: 'margin:2px 0 0' }, `Save this lab's state and roll back to it. ${own.length} of ${max} used; the original is always kept.`)),
      take),
    h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Snapshot'), h('th', {}, 'Taken'), h('th', {}, ''))),
      h('tbody', {}, rows))));
}

async function takeSnapshot(lab) {
  const label = h('input', { type: 'text', maxlength: 120, placeholder: 'e.g. Before upgrading ONTAP' });
  const running = lab.status === 'Started';
  const go_ = async () => {
    try {
      const r = await api(`/api/labs/${encodeURIComponent(lab.name)}/snapshots`, { method: 'POST', body: { label: label.value } });
      d.close(); toast(`Snapshot queued (job #${r.jobId})`); route();
    } catch (e) { toast(e.message, true); }
  };
  const d = dialog(`Snapshot ${lab.name}`, h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'Name for this snapshot'), label),
    running ? h('div', { class: 'notice' }, "The lab is running. The snapshot is taken instantly but is crash-consistent, like pulling the power plug. For a clean snapshot, shut the lab down first.") : null,
    h('p', { class: 'muted' }, 'Only this lab copy is affected. The catalog template and other people\'s labs are not touched.')),
  [h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: go_ }, 'Take snapshot')]);
  label.focus();
}

async function restoreSnapshot(lab, snap) {
  const newer = lab.snapshots.filter((x) => !x.original && x.created > snap.created).length;
  const msg = (snap.original
    ? `Reset ${lab.name} to exactly how it was when it was created. Everything changed since then is lost.`
    : `Roll ${lab.name} back to "${snap.label || snap.name}". Everything changed since then is lost.`)
    + ' The lab is powered off first and stays off afterwards.'
    + (newer ? ` ${newer} newer snapshot(s) will be deleted too (ONTAP removes snapshots taken after the one you restore).` : '');
  if (!await confirmBox(snap.original ? 'Reset to original' : 'Restore snapshot', msg, snap.original ? 'Reset lab' : 'Restore', true, lab.name)) return;
  try {
    const r = await api(`/api/labs/${encodeURIComponent(lab.name)}/snapshots/${encodeURIComponent(snap.name)}/restore`, { method: 'POST' });
    toast('Restore queued'); go(`#/jobs/${r.jobId}`);
  } catch (e) { toast(e.message, true); }
}

async function deleteSnapshot(lab, snap) {
  if (!await confirmBox('Delete snapshot', `Delete "${snap.label || snap.name}" from ${lab.name}? The lab itself is not changed.`, 'Delete', true)) return;
  try {
    await api(`/api/labs/${encodeURIComponent(lab.name)}/snapshots/${encodeURIComponent(snap.name)}`, { method: 'DELETE' });
    toast('Delete queued'); route();
  } catch (e) { toast(e.message, true); }
}

function jobsTable(jobs, emptyText) {
  if (!jobs.length) return h('div', { class: 'card empty' }, emptyText || 'Nothing yet.');
  return h('div', { class: 'card table-wrap' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Action'), h('th', {}, 'Lab'), h('th', {}, 'Status'), isAdmin() ? h('th', {}, 'By') : null, h('th', {}, 'When'))),
    h('tbody', {}, jobs.map((j) => h('tr', {},
      h('td', {}, h('a', { href: `#/jobs/${j.id}` }, `#${j.id}`)),
      h('td', {}, jobLabel(j.action)),
      h('td', { class: 'mono' }, j.target),
      h('td', {}, jobPill(j.status)),
      isAdmin() ? h('td', {}, j.username || 'portal') : null,
      h('td', { class: 'muted' }, when(j.created_at)))))));
}

async function viewJobs() {
  const jobs = await api('/api/jobs?limit=100');
  render(pageHead('Activity', isAdmin() ? 'Every build, provisioning and power job.' : 'Your build, provisioning and power jobs.'), jobsTable(jobs));
  every(10000, () => { if (location.hash === '#/jobs') softRefresh(viewJobs); });
}

async function viewJob(id) {
  const pre = h('pre', { class: 'log' });
  const head = h('div');
  // admins also see template jobs; those link to the template page, not a lab copy
  const templates = isAdmin() ? new Set((await loadInventory()).templates.map((t) => t.name)) : new Set();
  const refresh = async () => {
    const j = await api(`/api/jobs/${id}`);
    head.replaceChildren(pageHead(`${jobLabel(j.action)} · ${j.target}`,
      `Job #${j.id}${j.username ? ` by ${j.username}` : ''} · started ${when(j.started_at || j.created_at)}`,
      jobPill(j.status), templates.has(j.target)
        ? h('a', { class: 'btn', href: `#/catalog/${encodeURIComponent(j.target)}` }, 'Open template')
        : h('a', { class: 'btn', href: `#/labs/${encodeURIComponent(j.target)}` }, 'Open lab'),
      // a finished rename / split links to what it produced
      j.status === 'succeeded' && j.newName ? h('a', { class: 'btn primary', href: j.action === 'lab-split'
        ? `#/catalog/${encodeURIComponent(j.newName)}` : `#/labs/${encodeURIComponent(j.newName)}` },
      j.action === 'lab-split' ? 'Open new template' : 'Open renamed lab') : null));
    const atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 20;
    pre.textContent = j.log || '(waiting to start…)';
    if (atBottom) pre.scrollTop = pre.scrollHeight;
    return j.status === 'queued' || j.status === 'running';
  };
  const live = await refresh();
  render(head, h('div', { class: 'card' }, h('div', { class: 'card pad', style: 'border:0;box-shadow:none' }, h('b', {}, 'Output')), pre));
  pre.scrollTop = pre.scrollHeight;
  if (live) every(2000, async () => { if (location.hash === `#/jobs/${id}` && !(await refresh())) clearTimers(); });
}

async function viewAccount() {
  const must = state.me.user.mustChangePassword;
  const cur = h('input', { type: 'password', autocomplete: 'current-password' });
  const n1 = h('input', { type: 'password', autocomplete: 'new-password' });
  const n2 = h('input', { type: 'password', autocomplete: 'new-password' });
  const err = h('div', { class: 'error-text' });
  const form = h('form', { class: 'card auth-card' },
    h('h1', {}, must ? 'Choose a new password' : 'Change password'),
    h('p', {}, must ? 'You signed in with a temporary password. Pick your own to continue.' : `Signed in as ${state.me.user.username}.`),
    h('label', { class: 'field' }, h('span', {}, must ? 'Temporary password' : 'Current password'), cur),
    h('label', { class: 'field' }, h('span', {}, 'New password (10+ characters)'), n1),
    h('label', { class: 'field' }, h('span', {}, 'New password again'), n2),
    err, h('button', { class: 'btn primary', type: 'submit', style: 'width:100%' }, 'Save password'));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault(); err.textContent = '';
    if (n1.value !== n2.value) { err.textContent = "The new passwords don't match."; return; }
    try {
      await api('/api/me/password', { method: 'POST', body: { current: cur.value, next: n1.value } });
      state.me = await api('/api/me');
      toast('Password changed');
      go('#/');
    } catch (e) { err.textContent = e.message; }
  });
  render(h('div', { class: 'auth-wrap' }, form));
}

async function viewUsers() {
  const [users, inv, bp] = await Promise.all([api('/api/users'), loadInventory(), api('/api/blueprints')]);
  const templates = inv.templates.map((t) => t.name);
  const blueprints = bp.blueprints.filter((b) => !b.problem).map((b) => b.name);
  render(
    pageHead('Users', 'Create accounts, choose which labs each person can copy or build, and how many they may have.',
      h('button', { class: 'btn primary', onclick: () => editUser(null, templates, blueprints) }, 'New user')),
    h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'User'), h('th', {}, 'Role'), h('th', {}, 'Labs'), h('th', {}, 'Access'), h('th', {}, 'Last sign-in'), h('th', {}, ''))),
      h('tbody', {}, users.map((u) => h('tr', {},
        h('td', {}, h('div', { class: 'lab-name' }, u.username), h('div', { class: 'lab-sub' }, u.display_name || '')),
        h('td', {}, u.disabled ? h('span', { class: 'pill bad' }, 'disabled') : h('span', { class: 'pill ' + (u.role === 'admin' ? 'warn' : 'idle') }, u.role)),
        h('td', {}, u.role === 'admin' ? `${u.labs}` : `${u.labs} / ${u.max_labs}`),
        h('td', { class: 'lab-sub' }, u.role === 'admin' ? 'everything' : [h('div', {}, u.grants.length ? u.grants.join(', ') : 'none'),
          u.may_build ? h('div', {}, `May build: ${u.blueprints.length ? u.blueprints.join(', ') : 'nothing chosen yet'}`) : null]),
        h('td', { class: 'muted' }, u.last_login_at ? when(u.last_login_at) : (u.must_change_password ? 'never (temp password)' : 'never')),
        h('td', {}, h('div', { class: 'actions' }, h('button', { class: 'btn small', onclick: () => editUser(u, templates, blueprints) }, 'Edit')))))))));
}

function editUser(u, templates, blueprints) {
  const isNew = !u;
  const username = h('input', { type: 'text', value: u ? u.username : '', disabled: !isNew, autocomplete: 'off' });
  const display = h('input', { type: 'text', value: u ? u.display_name : '' });
  const role = h('select', {}, h('option', { value: 'user' }, 'User'), h('option', { value: 'admin' }, 'Admin'));
  role.value = u ? u.role : 'user';
  const maxLabs = h('input', { type: 'number', min: 0, max: 50, value: u ? u.max_labs : 5 });
  const disabled = h('input', { type: 'checkbox', checked: u && u.disabled });
  const checkList = (title, names, chosen) => {
    const boxes = names.map((t) => h('input', { type: 'checkbox', value: t, checked: chosen.includes(t) }));
    const list = h('div', { class: 'grants' }, boxes.map((b) => h('label', { class: 'check' }, b, h('span', { class: 'mono' }, b.value))));
    return { picked: () => boxes.filter((b) => b.checked).map((b) => b.value),
      field: h('div', { class: 'field' }, h('span', { style: 'display:block;font-size:13px;font-weight:600;color:var(--muted);margin-bottom:5px' }, title), list) };
  };
  const copies = checkList('Catalog labs this user can launch', templates, u ? u.grants : []);
  // keep a granted blueprint in the list while it can't be built (e.g. a missing ISO), or saving would drop it
  const granted = u ? u.blueprints : [];
  const builds = checkList('Blueprints this user can build', [...new Set([...blueprints, ...granted])].sort(), granted);
  const mayBuild = h('input', { type: 'checkbox', checked: u && u.may_build });
  const mayBuildField = h('label', { class: 'check' }, mayBuild, h('span', {}, 'May build labs from blueprints'));
  const syncRole = () => {
    copies.field.hidden = mayBuildField.hidden = role.value === 'admin';
    builds.field.hidden = role.value === 'admin' || !mayBuild.checked;
  };
  role.addEventListener('change', syncRole); mayBuild.addEventListener('change', syncRole); syncRole();

  const body = h('div', {},
    h('label', { class: 'field' }, h('span', {}, 'Username'), username),
    h('label', { class: 'field' }, h('span', {}, 'Full name'), display),
    h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:12px' },
      h('label', { class: 'field' }, h('span', {}, 'Role'), role),
      h('label', { class: 'field' }, h('span', {}, 'Max labs (copies and builds)'), maxLabs)),
    copies.field, mayBuildField, builds.field,
    !isNew ? h('label', { class: 'check' }, disabled, h('span', {}, 'Account disabled (cannot sign in)')) : null);

  const save = async () => {
    try {
      let id = u && u.id;
      if (isNew) {
        const r = await api('/api/users', { method: 'POST', body: { username: username.value.trim(), displayName: display.value, role: role.value, maxLabs: maxLabs.value, mayBuild: mayBuild.checked } });
        id = r.id;
        await api(`/api/users/${id}/grants`, { method: 'PUT', body: { templates: copies.picked(), blueprints: builds.picked() } });
        d.close(); showSecret('User created', username.value.trim(), r.temporaryPassword);
      } else {
        await api(`/api/users/${id}`, { method: 'PATCH', body: { displayName: display.value, role: role.value, maxLabs: maxLabs.value, mayBuild: mayBuild.checked, disabled: disabled.checked } });
        await api(`/api/users/${id}/grants`, { method: 'PUT', body: { templates: copies.picked(), blueprints: builds.picked() } });
        d.close(); toast('Saved');
      }
      viewUsers();
    } catch (e) { toast(e.message, true); }
  };
  const buttons = [];
  if (!isNew) {
    buttons.push(h('button', { class: 'btn danger', style: 'margin-right:auto', onclick: async () => {
      d.close();
      if (!await confirmBox('Delete user', `Delete ${u.username}? Their labs stay and become unassigned.`, 'Delete', true, u.username)) return;
      try { await api(`/api/users/${u.id}`, { method: 'DELETE' }); toast('User deleted'); viewUsers(); } catch (e) { toast(e.message, true); }
    } }, 'Delete'));
    buttons.push(h('button', { class: 'btn', onclick: async () => {
      d.close();
      if (!await confirmBox('Reset password', `Give ${u.username} a new temporary password? Their current sessions are signed out.`, 'Reset')) return;
      try { const r = await api(`/api/users/${u.id}/reset-password`, { method: 'POST' }); showSecret('Password reset', u.username, r.temporaryPassword); viewUsers(); }
      catch (e) { toast(e.message, true); }
    } }, 'Reset password'));
  }
  buttons.push(h('button', { class: 'btn', onclick: () => d.close() }, 'Cancel'), h('button', { class: 'btn primary', onclick: save }, isNew ? 'Create user' : 'Save'));
  const d = dialog(isNew ? 'New user' : `Edit ${u.username}`, body, buttons);
}

async function viewSettings() {
  const cfg = await api('/api/settings');
  const name = h('input', { type: 'text', maxlength: 60, value: cfg.siteName, placeholder: cfg.defaultSiteName });
  const form = h('form', { class: 'card pad', style: 'max-width:560px' },
    h('label', { class: 'field' }, h('span', {}, 'Portal name'), name),
    h('p', { class: 'muted' }, `Shown in the top-left corner, the browser tab and the sign-in page. Leave it blank to use the name from config.json (${cfg.defaultSiteName}).`),
    h('button', { class: 'btn primary', type: 'submit' }, 'Save'));
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      const r = await api('/api/settings', { method: 'PUT', body: { siteName: name.value } });
      state.me.site.name = r.siteName; name.value = r.siteName;
      renderChrome(location.hash); toast('Saved');
    } catch (e) { toast(e.message, true); }
  });
  render(pageHead('Settings', 'Portal-wide settings. Changes apply immediately for everyone.'), form);
}

async function viewAudit() {
  const rows = await api('/api/audit?limit=300');
  render(pageHead('Audit log', 'Sign-ins and every change made through the portal.'),
    h('div', { class: 'card table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'User'), h('th', {}, 'Action'), h('th', {}, 'Target'), h('th', {}, 'From'), h('th', {}, 'Detail'))),
      h('tbody', {}, rows.map((r) => h('tr', {},
        h('td', { class: 'muted', style: 'white-space:nowrap' }, new Date(r.at.replace(' ', 'T') + 'Z').toLocaleString()),
        h('td', {}, r.username || '—'),
        h('td', {}, h('span', { class: 'pill ' + (r.action.includes('failed') ? 'bad' : 'idle') }, r.action)),
        h('td', { class: 'mono' }, r.target || ''),
        h('td', { class: 'mono muted' }, (r.ip || '').replace('::ffff:', '')),
        h('td', { class: 'lab-sub mono' }, r.detail || '')))))));
}
