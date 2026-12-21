'use strict';
// vLab Portal: multi-user web portal for FlexClone-based lab copies on vSphere + ONTAP.
process.chdir(__dirname);
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const config = require('./lib/config');
const { db, audit, getSetting, setSetting } = require('./lib/db');
const auth = require('./lib/auth');
const vlab = require('./lib/vlab');
const jobs = require('./lib/jobs');
const builds = require('./lib/builds');
const guac = require('./lib/guac');
const expiry = require('./lib/expiry');

// ---- first start: create an admin with a one-time password ------------------------------
if (!db.prepare('SELECT COUNT(*) n FROM users').get().n) {
  const pw = tempPassword();
  db.prepare(`INSERT INTO users (username, display_name, password_hash, role, max_labs, must_change_password)
    VALUES ('admin', 'Administrator', ?, 'admin', 99, 1)`).run(auth.hashPassword(pw));
  const f = path.join(__dirname, 'data', 'initial-admin-password.txt');
  fs.writeFileSync(f, `username: admin\npassword: ${pw}\n(you will be asked to change it; delete this file afterwards)\n`);
  console.log(`[setup] created user "admin"; one-time password written to ${f}`);
}

function tempPassword() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(14), (b) => alphabet[b % alphabet.length]).join('');
}

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  next();
});
app.use(express.json({ limit: '100kb' }));
app.use(auth.loadUser);

// Cross-site request guard: every state-changing API call must come from our own JS.
app.use('/api', (req, res, next) => {
  if (req.method !== 'GET' && req.get('X-Requested-With') !== 'vlab-portal') {
    return res.status(403).json({ error: 'Bad request origin.' });
  }
  next();
});

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const isAdmin = (req) => req.user && req.user.role === 'admin';
const userGrants = (userId) => db.prepare('SELECT template FROM grants WHERE user_id = ?').all(userId).map((r) => r.template);
const blueprintGrants = (userId) => db.prepare('SELECT blueprint FROM blueprint_grants WHERE user_id = ?').all(userId).map((r) => r.blueprint);
const labRow = (name) => db.prepare('SELECT * FROM labs WHERE name = ?').get(name);
// copies and built labs together; both are in labs from the moment they are asked for
const ownedCount = (userId) => db.prepare('SELECT COUNT(*) n FROM labs WHERE owner_id = ?').get(userId).n;
const overLimit = (req) => (!isAdmin(req) && ownedCount(req.user.id) >= req.user.max_labs
  ? `You already have ${ownedCount(req.user.id)} lab(s); your limit is ${req.user.max_labs}. Delete one first.` : null);

// Without ONTAP (ontap.cluster empty) there is nothing to clone: copies, snapshots, rename, split and
// the catalog are off, and built labs still work.
const cloning = () => !!config.ontap.cluster;
function needsOntap(req, res, next) {
  if (cloning()) return next();
  res.status(409).json({ error: 'Cloning is off: this portal has no ONTAP.' });
}

function canUseLab(req, name) {
  const row = labRow(name);
  return row && (isAdmin(req) || row.owner_id === req.user.id) ? row : null;
}

// ---- session -------------------------------------------------------------------------
app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const key = `${String(username).toLowerCase()}|${req.ip}`;
  if (auth.loginBlocked(key)) return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
  const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || ''));
  if (!u || u.disabled || !auth.verifyPassword(String(password || ''), u.password_hash)) {
    auth.noteFailure(key);
    audit(req, 'login.failed', String(username || '').slice(0, 64));
    return res.status(401).json({ error: 'Wrong username or password.' });
  }
  auth.clearFailures(key);
  db.prepare(`UPDATE users SET last_login_at = datetime('now') WHERE id = ?`).run(u.id);
  auth.createSession(res, u.id, config.secureCookies);
  req.user = u;
  audit(req, 'login', u.username);
  res.json({ ok: true, mustChangePassword: !!u.must_change_password });
});

app.post('/api/logout', (req, res) => { auth.destroySession(req, res); res.json({ ok: true }); });

// Portal name: set by an admin on the Settings page, else config.json's site.name
const defaultSiteName = () => config.site.name || 'vLab Portal';
const siteName = () => getSetting('site.name') || defaultSiteName();

// public: the sign-in page shows the portal name too
app.get('/api/site', (req, res) => res.json({ name: siteName() }));

app.get('/api/me', auth.requireUser, (req, res) => {
  res.json({
    user: { id: req.user.id, username: req.user.username, displayName: req.user.display_name, role: req.user.role,
      maxLabs: req.user.max_labs, mayBuild: builds.available() && (isAdmin(req) || !!req.user.may_build), mustChangePassword: !!req.user.must_change_password },
    site: { name: siteName(), guacamole: guac.enabled(), maxSnapshotsPerLab: config.labs.maxSnapshotsPerLab, cloning: cloning() },
  });
});

app.post('/api/me/password', auth.requireUser, (req, res) => {
  const { current, next } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!auth.verifyPassword(String(current || ''), u.password_hash)) return res.status(400).json({ error: 'Current password is wrong.' });
  const problem = auth.passwordProblem(next);
  if (problem) return res.status(400).json({ error: problem });
  if (next === current) return res.status(400).json({ error: 'Choose a password different from the current one.' });
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?').run(auth.hashPassword(next), u.id);
  audit(req, 'password.changed', u.username);
  res.json({ ok: true });
});

// ---- inventory views -------------------------------------------------------------------
app.get('/api/inventory', auth.requireUser, (req, res) => {
  const inv = vlab.inventory();
  const admin = isAdmin(req);
  const desc = vlab.descriptions();
  const granted = new Set(admin ? inv.templates.map((t) => t.name) : userGrants(req.user.id));
  const users = new Map(db.prepare('SELECT id, username, display_name FROM users').all().map((u) => [u.id, u]));
  const activeJobs = new Map(db.prepare(`SELECT target, action, id FROM jobs WHERE status IN ('queued','running')`).all().map((j) => [j.target, j]));

  // a template still being made by "Split clone" shows up only once its job has finished
  const splitting = new Set(db.prepare(`SELECT args FROM jobs WHERE action = 'lab-split' AND status IN ('queued','running')`).all()
    .map((j) => JSON.parse(j.args).newName));
  const templates = inv.templates.filter((t) => granted.has(t.name) && !splitting.has(t.name)).map((t) => ({
    name: t.name, description: desc[t.name] || '', hasDiagram: !!vlab.diagramPath(t.name),
    ...(admin ? { status: t.vapp ? t.vapp.status : 'Disabled', sizeGB: t.sizeGB, job: activeJobs.get(t.name) || null,
      gatewayIp: t.vapp ? t.vapp.gatewayIp : null, vms: t.vapp ? (t.vapp.vms || []) : [] } : {}),
  }));

  const instByName = new Map([...inv.instances, ...inv.built].map((i) => [i.name, i]));
  const rows = admin ? db.prepare('SELECT * FROM labs ORDER BY name').all()
    : db.prepare('SELECT * FROM labs WHERE owner_id = ? ORDER BY name').all(req.user.id);
  const lastBuild = db.prepare(`SELECT status FROM jobs WHERE action = 'lab-build' AND target = ? ORDER BY id DESC LIMIT 1`);
  const labs = rows.map((r) => {
    const i = instByName.get(r.name);
    const owner = r.owner_id ? users.get(r.owner_id) : null;
    return {
      name: r.name, template: r.template, description: desc[r.template] || '',
      status: i ? (i.vapp ? i.vapp.status : 'Disabled') : (r.built && !activeJobs.has(r.name) ? 'Incomplete' : 'Provisioning'),
      gatewayIp: i && i.vapp ? i.vapp.gatewayIp : null, vmCount: i && i.vapp ? i.vapp.vmCount : 0,
      vms: i && i.vapp ? (i.vapp.vms || []) : [],
      sizeGB: i ? i.sizeGB : null, hasDiagram: !!builds.diagramPath(r.template),
      built: !!r.built, buildFailed: !!r.built && (lastBuild.get(r.name) || {}).status === 'failed',
      owner: owner ? { id: owner.id, username: owner.username } : null,
      job: activeJobs.get(r.name) || null,
      snapshots: i && !r.built ? snapshotsOf(i) : [],
      expiresAt: r.expires_at, expired: expiry.isExpired(r.name), deleteAt: expiry.deleteAt(r.name),
      extension: { status: r.extension_status, reason: r.extension_reason },
    };
  });

  res.json({
    templates, labs,
    quota: { used: ownedCount(req.user.id), max: admin ? null : req.user.max_labs },
    capacity: inv.capacity, updatedAt: inv.updatedAt, refreshing: inv.refreshing,
    error: admin ? inv.error : (inv.error ? 'Lab status is temporarily unavailable.' : null),
  });
});

app.post('/api/inventory/refresh', auth.requireUser, auth.requireAdmin, (req, res) => {
  vlab.runInventory();
  res.json({ ok: true });
});

app.get('/api/diagram/:template', auth.requireUser, (req, res) => {
  const name = req.params.template;
  const allowed = isAdmin(req) || userGrants(req.user.id).includes(name) || buildable(req).some((b) => b.name === name)
    || db.prepare('SELECT 1 FROM labs WHERE owner_id = ? AND template = ?').get(req.user.id, name);
  const p = allowed && builds.diagramPath(name);
  if (!p) return res.status(404).end();
  res.set('Cache-Control', 'private, no-cache');   // revalidate (ETag) so an uploaded diagram shows at once
  res.sendFile(p);
});

// ---- user actions on catalog and labs ---------------------------------------------------
app.post('/api/catalog/:template/provision', auth.requireUser, needsOntap, (req, res) => {
  const t = req.params.template;
  const inv = vlab.inventory();
  if (!vlab.isLabName(t) || !inv.templates.some((x) => x.name === t)) return res.status(404).json({ error: 'No such catalog lab.' });
  if (!isAdmin(req) && !userGrants(req.user.id).includes(t)) return res.status(403).json({ error: 'You do not have access to this lab.' });
  const over = overLimit(req);
  if (over) return res.status(409).json({ error: over });
  const name = vlab.nextInstanceName(t);
  db.prepare('INSERT INTO labs (name, template, owner_id) VALUES (?,?,?)').run(name, t, req.user.id);
  expiry.updateClocks();
  try {
    const id = jobs.enqueue(req.user.id, 'provision', name, { lab: name, template: t });
    audit(req, 'lab.provision', name, { template: t, job: id });
    res.json({ ok: true, name, jobId: id });
  } catch (e) {
    db.prepare('DELETE FROM labs WHERE name = ?').run(name);
    res.status(e.status || 500).json({ error: e.message });
  }
});

app.post('/api/labs/:name/:action', auth.requireUser, (req, res, next) => {
  const { name, action } = req.params;
  if (!['start', 'stop', 'kill', 'destroy'].includes(action)) return next();   // e.g. /snapshots has its own route
  if (!vlab.isLabName(name) || !canUseLab(req, name)) return res.status(404).json({ error: 'No such lab.' });
  // a built lab can be destroyed even when little of it exists (its build failed early)
  const destroyBuilt = action === 'destroy' && !!labRow(name).built;
  if (!destroyBuilt && !vlab.findLab(name)) return res.status(409).json({ error: 'This lab is not ready yet.' });
  if (action === 'start' && expiry.isExpired(name)) return res.status(409).json({ error: 'This lab has expired. It can be started again once an extension is approved.' });
  try {
    const id = jobs.enqueue(req.user.id, destroyBuilt ? 'destroy-built' : action, name, { lab: name });
    audit(req, `lab.${action}`, name, { job: id });
    res.json({ ok: true, jobId: id });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---- more time for a lab that expires: the owner asks, an admin decides -------------------
const beingDeleted = (name) => !!db.prepare(`SELECT 1 FROM jobs WHERE target = ? AND action IN ('destroy','destroy-built') AND status IN ('queued','running')`).get(name);

app.post('/api/labs/:name/extension', auth.requireUser, (req, res) => {
  const { name } = req.params;
  const row = vlab.isLabName(name) && canUseLab(req, name);
  if (!row) return res.status(404).json({ error: 'No such lab.' });
  if (!row.expires_at) return res.status(409).json({ error: 'This lab does not expire.' });
  if (row.extension_status === 'pending') return res.status(409).json({ error: 'An extension has already been requested for this lab.' });
  if (beingDeleted(name)) return res.status(409).json({ error: 'This lab is being deleted.' });
  const reason = String((req.body || {}).reason || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 300);
  if (!reason) return res.status(400).json({ error: 'Say why you need the lab for longer.' });
  db.prepare(`UPDATE labs SET extension_status = 'pending', extension_reason = ? WHERE name = ?`).run(reason, name);
  audit(req, 'lab.extension-request', name, { reason });
  res.json({ ok: true });
});

app.put('/api/labs/:name/extension', auth.requireUser, auth.requireAdmin, (req, res) => {
  const { name } = req.params;
  const { approve, days } = req.body || {};
  const row = labRow(name);
  if (!row) return res.status(404).json({ error: 'No such lab.' });
  if (row.extension_status !== 'pending') return res.status(409).json({ error: 'No extension is requested for this lab.' });
  if (typeof approve !== 'boolean') return res.status(400).json({ error: 'Approve or decline the request.' });
  if (approve && !(Number.isInteger(days) && days >= 1 && days <= 365)) return res.status(400).json({ error: 'Extend a lab by 1 to 365 days.' });
  if (approve && beingDeleted(name)) return res.status(409).json({ error: 'This lab is being deleted.' });
  if (approve) expiry.extend(name, days);
  else db.prepare(`UPDATE labs SET extension_status = 'declined' WHERE name = ?`).run(name);
  audit(req, approve ? 'lab.extension-approve' : 'lab.extension-decline', name, { reason: row.extension_reason, ...(approve ? { days } : {}) });
  res.json({ ok: true, expiresAt: labRow(name).expires_at });
});

app.get('/api/labs/:name/connect', auth.requireUser, (req, res) => {
  const { name } = req.params;
  const row = vlab.isLabName(name) && canUseLab(req, name);
  if (!row) return res.status(404).json({ error: 'No such lab.' });
  if (!guac.enabled()) return res.status(503).json({ error: 'Remote desktop is not configured yet.' });
  const inst = vlab.findLab(name);
  sendConnectUrl(req, res, inst, name, row.template);
});

// Guacamole link to a running lab (copy or template) through its gateway's WAN address.
function sendConnectUrl(req, res, inst, name, template) {
  if (!inst || !inst.vapp || inst.vapp.status !== 'Started') return res.status(409).json({ error: 'Start the lab first.' });
  if (!inst.vapp.gatewayIp) return res.status(409).json({ error: 'The lab gateway has no address yet. Try again in a minute.' });
  const url = guac.connectUrl({
    username: req.user.username, connectionName: name, hostname: inst.vapp.gatewayIp,
    rdp: vlab.rdpCredentials(name, template),   // the lab's own .conf, else its template's
  });
  audit(req, 'lab.connect', name);
  res.json({ url });
}

// ---- lab snapshots (per lab copy, on its FlexClone volume) ------------------------------
// The clone's inherited base snapshot is the "original" (state when the copy was made);
// portal snapshots are named vlab_<UTC timestamp> and carry the user's label as the ONTAP comment.
function snapshotsOf(inst) {
  return (inst.snapshots || []).map((s) => ({
    name: s.name, created: s.created, label: s.name === inst.baseSnapshot ? 'Original (as deployed)' : (s.comment || ''),
    sizeMB: s.sizeMB, original: s.name === inst.baseSnapshot,
  })).sort((a, b) => (a.original ? -1 : b.original ? 1 : String(b.created).localeCompare(String(a.created))));
}

function labForSnapshots(req, res) {
  const { name } = req.params;
  if (!vlab.isLabName(name) || !canUseLab(req, name)) { res.status(404).json({ error: 'No such lab.' }); return null; }
  if (labRow(name).built) { res.status(409).json({ error: 'This works for lab copies only, not for built labs.' }); return null; }
  const inst = vlab.inventory().instances.find((i) => i.name === name);
  if (!inst) { res.status(409).json({ error: 'This lab is not ready yet.' }); return null; }
  return inst;
}

app.post('/api/labs/:name/snapshots', auth.requireUser, needsOntap, (req, res) => {
  const inst = labForSnapshots(req, res); if (!inst) return;
  const own = snapshotsOf(inst).filter((s) => !s.original).length;
  if (own >= config.labs.maxSnapshotsPerLab) {
    return res.status(409).json({ error: `This lab already has ${config.labs.maxSnapshotsPerLab} snapshots, the limit. Delete one first.` });
  }
  const label = String((req.body || {}).label || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 120);
  const snapshot = 'vlab_' + new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  try {
    const id = jobs.enqueue(req.user.id, 'lab-snapshot', inst.name, { lab: inst.name, snapshot, label: label || 'Snapshot', maxSnapshots: config.labs.maxSnapshotsPerLab });
    audit(req, 'lab.snapshot', inst.name, { snapshot, label, job: id });
    res.json({ ok: true, jobId: id, snapshot });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.post('/api/labs/:name/snapshots/:snap/restore', auth.requireUser, needsOntap, (req, res) => {
  const inst = labForSnapshots(req, res); if (!inst) return;
  const snap = snapshotsOf(inst).find((s) => s.name === req.params.snap);
  if (!snap) return res.status(404).json({ error: 'No such snapshot.' });
  try {
    const former = (labRow(inst.name) || {}).former_names || '';
    const id = jobs.enqueue(req.user.id, 'lab-restore', inst.name, { lab: inst.name, template: inst.parent, snapshot: snap.name, former });
    audit(req, 'lab.restore', inst.name, { snapshot: snap.name, original: snap.original, job: id });
    res.json({ ok: true, jobId: id });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.delete('/api/labs/:name/snapshots/:snap', auth.requireUser, needsOntap, (req, res) => {
  const inst = labForSnapshots(req, res); if (!inst) return;
  const snap = snapshotsOf(inst).find((s) => s.name === req.params.snap);
  if (!snap) return res.status(404).json({ error: 'No such snapshot.' });
  if (snap.original) return res.status(400).json({ error: 'The original snapshot cannot be deleted.' });
  try {
    const id = jobs.enqueue(req.user.id, 'lab-snapdelete', inst.name, { lab: inst.name, snapshot: snap.name });
    audit(req, 'lab.snapshot-delete', inst.name, { snapshot: snap.name, job: id });
    res.json({ ok: true, jobId: id });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// ---- jobs --------------------------------------------------------------------------------
// a user's own jobs, and what the portal itself did to their labs (expired labs)
const OWN_JOBS = '(j.user_id = ? OR (j.user_id IS NULL AND j.target IN (SELECT name FROM labs WHERE owner_id = ?)))';

app.get('/api/jobs', auth.requireUser, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
  const target = typeof req.query.target === 'string' ? req.query.target : null;
  const hours = Math.min(parseInt(req.query.hours, 10) || 0, 24 * 365);
  const where = []; const args = [];
  if (!isAdmin(req)) { where.push(OWN_JOBS); args.push(req.user.id, req.user.id); }
  if (target) { where.push('j.target = ?'); args.push(target); }
  // ?hours=N: jobs from the last N hours, plus any still queued or running
  if (hours) { where.push(`(j.created_at >= datetime('now', ?) OR j.status IN ('queued','running'))`); args.push(`-${hours} hours`); }
  const rows = db.prepare(`SELECT j.id, j.action, j.target, j.status, j.created_at, j.started_at, j.finished_at, u.username
    FROM jobs j LEFT JOIN users u ON u.id = j.user_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY j.id DESC LIMIT ${limit}`).all(...args);
  res.json(rows);
});

app.get('/api/jobs/:id', auth.requireUser, (req, res) => {
  const j = db.prepare(`SELECT j.*, u.username FROM jobs j LEFT JOIN users u ON u.id = j.user_id WHERE j.id = ? ${isAdmin(req) ? '' : `AND ${OWN_JOBS}`}`)
    .get(parseInt(req.params.id, 10) || 0, ...(isAdmin(req) ? [] : [req.user.id, req.user.id]));
  if (!j) return res.status(404).json({ error: 'No such job.' });
  // rename / split: the job page links to the lab or template it produced
  try { const p = JSON.parse(j.args || '{}'); if (p.newName) j.newName = p.newName; } catch { /* old job */ }
  if (j.action === 'lab-build' && isAdmin(req)) j.log += builds.fullLog(j);   // others see the progress only
  delete j.args;
  res.json(j);
});

// ---- LabBuilder blueprints -----------------------------------------------------------------
// The blueprints someone may build: all for an admin; for a user the granted ones, once an admin
// has turned on "may build" for them.
function buildable(req) {
  if (!builds.available()) return [];
  const all = builds.blueprints();
  if (isAdmin(req)) return all;
  if (!req.user.may_build) return [];
  const granted = new Set(blueprintGrants(req.user.id));
  return all.filter((b) => granted.has(b.name));
}

app.get('/api/blueprints', auth.requireUser, (req, res) => {
  const desc = vlab.descriptions();
  res.json({
    available: builds.available(),
    quota: { used: ownedCount(req.user.id), max: isAdmin(req) ? null : req.user.max_labs },
    blueprints: buildable(req).map((b) => ({
      name: b.name, description: desc[b.name] || '', hasDiagram: !!builds.diagramPath(b.name),
      vms: b.vms.map((vm) => ({ name: vm.name, type: vm.type })), memoryGB: builds.memoryGB(b),
      problem: b.problem && !isAdmin(req) ? "This lab can't be built right now. Ask an administrator." : b.problem,
      ...(isAdmin(req) && b.custom ? { custom: b.custom } : {}),
    })),
  });
});

// Custom labs: blueprints an admin puts together in the portal. The runner checks what they ask for.
app.get('/api/composer', auth.requireUser, auth.requireAdmin, (req, res) => {
  const options = builds.composerOptions();
  if (!options) return res.status(503).json({ error: 'LabBuilder is not set up for custom labs on this portal.' });
  res.json(options);
});
const changing = new Set();   // blueprints being saved or deleted: not to be built meanwhile
// name: the blueprint to change, or the new one's name; newName: what it is called afterwards
async function changeBlueprint(req, res, name, request, action, newName = name) {
  if (!builds.composerOptions()) return res.status(503).json({ error: 'LabBuilder is not set up for custom labs on this portal.' });
  if (builds.building(name)) return res.status(409).json({ error: `A lab is being built from ${name}. Try again when it's done.` });
  const names = [...new Set([name, newName])];
  const busy = names.find((n) => changing.has(n));
  if (busy) return res.status(409).json({ error: `${busy} is already being changed.` });
  names.forEach((n) => changing.add(n));
  let r;
  try { r = await builds.changeBlueprint(request); } finally { names.forEach((n) => changing.delete(n)); }
  if (r.error) return res.status(409).json({ error: r.error });
  // a new blueprint must be granted, also when an earlier one had the same name
  if (!request.replace || newName !== name) db.prepare('DELETE FROM blueprint_grants WHERE blueprint = ?').run(newName);
  if (newName !== name) {   // its grants, and the labs built from it, go along
    db.prepare('UPDATE blueprint_grants SET blueprint = ? WHERE blueprint = ?').run(newName, name);
    db.prepare('UPDATE labs SET template = ? WHERE template = ? AND built = 1').run(newName, name);
  }
  audit(req, action, name, newName !== name ? { newName } : {});
  res.json({ ok: true });
}
app.post('/api/custom-blueprints', auth.requireUser, auth.requireAdmin, (req, res) => {
  const { spec, replace } = req.body || {};
  const name = spec && typeof spec.name === 'string' ? spec.name : '';
  const old = typeof replace === 'string' ? replace : null;
  return changeBlueprint(req, res, old ?? name, { action: 'save', spec, replace: old },
    old === null ? 'blueprint.create' : old === name ? 'blueprint.edit' : 'blueprint.rename', name);
});
app.delete('/api/custom-blueprints/:name', auth.requireUser, auth.requireAdmin, (req, res) =>
  changeBlueprint(req, res, req.params.name, { action: 'delete', name: req.params.name }, 'blueprint.delete'));

app.post('/api/builds', auth.requireUser, (req, res) => {
  const { blueprint } = req.body || {};
  if (!builds.available()) return res.status(503).json({ error: 'LabBuilder is not set up for this portal.' });
  const b = buildable(req).find((x) => x.name === blueprint);
  if (!b) return res.status(403).json({ error: 'There is no such blueprint, or you do not have access to it.' });
  if (b.problem) return res.status(409).json({ error: isAdmin(req) ? b.problem : "This lab can't be built right now. Ask an administrator." });
  if (changing.has(blueprint)) return res.status(409).json({ error: 'This blueprint is being changed. Try again in a moment.' });
  const refused = overLimit(req) || builds.noRoom(b);
  if (refused) return res.status(409).json({ error: refused });
  const lab = vlab.nextBuildName(blueprint, req.user.username);
  const build = crypto.randomBytes(4).toString('hex');
  db.prepare('INSERT INTO labs (name, template, owner_id, built) VALUES (?,?,?,1)').run(lab, blueprint, req.user.id);
  expiry.updateClocks();
  const id = jobs.enqueue(req.user.id, 'lab-build', lab, { blueprint, lab, build });
  audit(req, 'lab.build', lab, { blueprint, job: id });
  res.json({ ok: true, name: lab, jobId: id });
});

// ---- admin: portal settings ----------------------------------------------------------------
app.get('/api/settings', auth.requireUser, auth.requireAdmin, (req, res) => {
  res.json({ siteName: siteName(), defaultSiteName: defaultSiteName() });
});

app.put('/api/settings', auth.requireUser, auth.requireAdmin, (req, res) => {
  const name = String((req.body || {}).siteName ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (name.length > 60) return res.status(400).json({ error: 'Keep the portal name to 60 characters or fewer.' });
  const before = siteName();
  setSetting('site.name', name === defaultSiteName() ? '' : name);   // blank or the default = use config.json
  audit(req, 'settings.siteName', null, { from: before, to: siteName() });
  res.json({ siteName: siteName() });
});

// ---- admin: catalog maintenance -----------------------------------------------------------
app.get('/api/catalog/:template/connect', auth.requireUser, auth.requireAdmin, needsOntap, (req, res) => {
  const t = req.params.template;
  if (!guac.enabled()) return res.status(503).json({ error: 'Remote desktop is not configured yet.' });
  const inst = vlab.isLabName(t) && vlab.inventory().templates.find((x) => x.name === t);
  if (!inst) return res.status(404).json({ error: 'No such catalog lab.' });
  sendConnectUrl(req, res, inst, t, t);
});

// UI action -> engine action for catalog templates
const TEMPLATE_ACTIONS = { enable: 'template-enable', disable: 'template-disable', snapshot: 'template-master', start: 'start', stop: 'stop', kill: 'kill' };
app.post('/api/catalog/:template/:action', auth.requireUser, auth.requireAdmin, needsOntap, (req, res) => {
  const { template: t, action } = req.params;
  if (!Object.hasOwn(TEMPLATE_ACTIONS, action)) return res.status(404).json({ error: 'Unknown action.' });
  if (!vlab.isLabName(t) || !vlab.inventory().templates.some((x) => x.name === t)) return res.status(404).json({ error: 'No such catalog lab.' });
  try {
    const id = jobs.enqueue(req.user.id, TEMPLATE_ACTIONS[action], t, { lab: t });
    audit(req, `template.${action}`, t, { job: id });
    res.json({ ok: true, jobId: id });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.put('/api/catalog/:template/diagram', auth.requireUser, auth.requireAdmin,
  express.raw({ type: ['image/png', 'image/jpeg'], limit: '10mb' }), (req, res) => {
    const t = req.params.template;
    if (!vlab.isLabName(t) || !vlab.inventory().templates.some((x) => x.name === t)) return res.status(404).json({ error: 'No such catalog lab.' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Choose a PNG or JPEG image.' });
    try { vlab.setDiagram(t, req.body); } catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
    audit(req, 'template.diagram', t, { bytes: req.body.length });
    res.json({ ok: true });
  });

app.put('/api/catalog/:template/description', auth.requireUser, auth.requireAdmin, (req, res) => {
  const t = req.params.template;
  if (!vlab.isLabName(t)) return res.status(400).json({ error: 'Bad name.' });
  vlab.setDescription(t, String((req.body || {}).description || ''));
  audit(req, 'template.describe', t);
  res.json({ ok: true });
});

// ---- admin: users, grants, ownership, audit ------------------------------------------------
const USERNAME = /^[A-Za-z0-9][A-Za-z0-9._-]{1,31}$/;

app.get('/api/users', auth.requireUser, auth.requireAdmin, (req, res) => {
  const users = db.prepare(`SELECT id, username, display_name, role, max_labs, may_build, disabled, must_change_password,
    created_at, last_login_at, (SELECT COUNT(*) FROM labs l WHERE l.owner_id = users.id) AS labs FROM users ORDER BY username`).all();
  const grants = db.prepare('SELECT user_id, template FROM grants').all();
  const blueprints = db.prepare('SELECT user_id, blueprint FROM blueprint_grants').all();
  for (const u of users) {
    u.grants = grants.filter((g) => g.user_id === u.id).map((g) => g.template);
    u.blueprints = blueprints.filter((g) => g.user_id === u.id).map((g) => g.blueprint);
  }
  res.json(users);
});

app.post('/api/users', auth.requireUser, auth.requireAdmin, (req, res) => {
  const b = req.body || {};
  if (!USERNAME.test(String(b.username || ''))) return res.status(400).json({ error: 'Username: 2-32 letters, digits, dot, dash or underscore.' });
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(b.username)) return res.status(409).json({ error: 'That username is taken.' });
  const pw = tempPassword();
  const role = b.role === 'admin' ? 'admin' : 'user';
  const maxLabs = Math.max(0, Math.min(parseInt(b.maxLabs ?? 5, 10) || 0, 50));
  const mayBuild = b.mayBuild ? 1 : 0;
  const info = db.prepare(`INSERT INTO users (username, display_name, password_hash, role, max_labs, may_build, must_change_password)
    VALUES (?,?,?,?,?,?,1)`).run(b.username, String(b.displayName || '').slice(0, 80), auth.hashPassword(pw), role, maxLabs, mayBuild);
  audit(req, 'user.create', b.username, { role, maxLabs, mayBuild });
  res.json({ id: Number(info.lastInsertRowid), temporaryPassword: pw });
});

app.patch('/api/users/:id', auth.requireUser, auth.requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return res.status(404).json({ error: 'No such user.' });
  const b = req.body || {};
  if (id === req.user.id && (b.role === 'user' || b.disabled)) return res.status(400).json({ error: 'You cannot demote or disable yourself.' });
  const next = {
    display_name: b.displayName !== undefined ? String(b.displayName).slice(0, 80) : u.display_name,
    role: b.role === 'admin' || b.role === 'user' ? b.role : u.role,
    max_labs: b.maxLabs !== undefined ? Math.max(0, Math.min(parseInt(b.maxLabs, 10) || 0, 50)) : u.max_labs,
    may_build: b.mayBuild !== undefined ? (b.mayBuild ? 1 : 0) : u.may_build,
    disabled: b.disabled !== undefined ? (b.disabled ? 1 : 0) : u.disabled,
  };
  db.prepare('UPDATE users SET display_name=?, role=?, max_labs=?, may_build=?, disabled=? WHERE id=?')
    .run(next.display_name, next.role, next.max_labs, next.may_build, next.disabled, id);
  expiry.updateClocks();   // the role may have changed
  if (next.disabled) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  audit(req, 'user.update', u.username, next);
  res.json({ ok: true });
});

app.post('/api/users/:id/reset-password', auth.requireUser, auth.requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return res.status(404).json({ error: 'No such user.' });
  const pw = tempPassword();
  db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(auth.hashPassword(pw), id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  audit(req, 'user.reset-password', u.username);
  res.json({ temporaryPassword: pw });
});

app.put('/api/users/:id/grants', auth.requireUser, auth.requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return res.status(404).json({ error: 'No such user.' });
  const names = (x) => (Array.isArray(x) ? x.filter(vlab.isLabName) : []);
  const list = names((req.body || {}).templates);
  const blueprints = names((req.body || {}).blueprints);
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM grants WHERE user_id = ?').run(id);
    const ins = db.prepare('INSERT OR IGNORE INTO grants (user_id, template) VALUES (?,?)');
    for (const t of list) ins.run(id, t);
    db.prepare('DELETE FROM blueprint_grants WHERE user_id = ?').run(id);
    const insBlueprint = db.prepare('INSERT OR IGNORE INTO blueprint_grants (user_id, blueprint) VALUES (?,?)');
    for (const t of blueprints) insBlueprint.run(id, t);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  audit(req, 'user.grants', u.username, { catalog: list, blueprints });
  res.json({ ok: true });
});

app.delete('/api/users/:id', auth.requireUser, auth.requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (id === req.user.id) return res.status(400).json({ error: 'You cannot delete yourself.' });
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!u) return res.status(404).json({ error: 'No such user.' });
  db.prepare('DELETE FROM users WHERE id = ?').run(id);   // their labs fall back to the admin pool
  expiry.updateClocks();
  audit(req, 'user.delete', u.username);
  res.json({ ok: true });
});

app.put('/api/labs/:name/owner', auth.requireUser, auth.requireAdmin, (req, res) => {
  const { name } = req.params;
  if (!labRow(name)) return res.status(404).json({ error: 'No such lab.' });
  const uid = req.body && req.body.userId ? parseInt(req.body.userId, 10) : null;
  const target = uid ? db.prepare('SELECT username FROM users WHERE id = ?').get(uid) : null;
  if (uid && !target) return res.status(404).json({ error: 'No such user.' });
  if (beingDeleted(name)) return res.status(409).json({ error: 'This lab is being deleted.' });
  if (uid !== labRow(name).owner_id) {
    db.prepare('UPDATE labs SET owner_id = ? WHERE name = ?').run(uid, name);
    expiry.restartClock(name);
  }
  audit(req, 'lab.assign', name, { owner: target ? target.username : null });
  res.json({ ok: true });
});

// ---- admin: rename a lab copy, or split it off into a new catalog template ------------------
// Names are matched by prefix when networks are reconnected or cleaned up, so a new name may not
// be the start of another lab's name, nor start with a lab copy's name. (The engine checks again.)
function newNameProblem(newName, current) {
  if (!vlab.isLabName(newName)) return 'Use lab_ followed by letters, digits, dot, dash or underscore (up to 64 characters).';
  if (newName === current) return 'That is already its name.';
  if (/^lab_b\d+_/.test(newName)) return 'Names like lab_b1001_… are kept for labs that the portal builds.';
  const inv = vlab.inventory();
  const copies = new Set([...inv.instances.map((i) => i.name), ...db.prepare('SELECT name FROM labs').all().map((r) => r.name)]);
  const all = new Set([...copies, ...inv.templates.map((t) => t.name)]);
  for (const n of all) {
    if (n === newName) return `${newName} already exists.`;
    if (n.startsWith(newName)) return `${newName} is the start of the existing lab ${n}; choose another name.`;
    if (copies.has(n) && newName.startsWith(n)) return `${newName} starts with the name of the lab copy ${n}; choose another name.`;
  }
  if (db.prepare(`SELECT 1 FROM jobs WHERE action IN ('lab-rename','lab-split') AND status IN ('queued','running') AND args LIKE ?`)
    .get(`%"newName":"${newName}"%`)) return `${newName} is already being created.`;
  return null;
}

app.post('/api/labs/:name/rename', auth.requireUser, auth.requireAdmin, needsOntap, (req, res) => {
  const inst = labForSnapshots(req, res); if (!inst) return;
  const newName = String((req.body || {}).newName || '').trim();
  const problem = newNameProblem(newName, inst.name);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const id = jobs.enqueue(req.user.id, 'lab-rename', inst.name, { lab: inst.name, newName });
    audit(req, 'lab.rename', inst.name, { newName, job: id });
    res.json({ ok: true, jobId: id });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.post('/api/labs/:name/split', auth.requireUser, auth.requireAdmin, needsOntap, (req, res) => {
  const inst = labForSnapshots(req, res); if (!inst) return;
  const newName = String((req.body || {}).newName || '').trim();
  const problem = newNameProblem(newName, inst.name);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const id = jobs.enqueue(req.user.id, 'lab-split', inst.name, { lab: inst.name, newName });
    audit(req, 'lab.split', inst.name, { newName, job: id });
    res.json({ ok: true, jobId: id });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

app.get('/api/audit', auth.requireUser, auth.requireAdmin, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 200, 1000);
  res.json(db.prepare(`SELECT * FROM audit ORDER BY id DESC LIMIT ${limit}`).all());
});

// ---- static front end ---------------------------------------------------------------------
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));
app.use((req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

jobs.setOnFinished((job, ok) => {
  if (ok && job.action === 'lab-split') {
    try {
      const p = JSON.parse(job.args);
      const src = labRow(p.lab);
      if (src) vlab.adoptTemplateFiles(p.newName, src.template, p.lab);
    } catch (e) { console.error('[split] could not copy catalog files:', e.message); }
  }
  vlab.runInventory();
});
vlab.setOnUpdated(expiry.sweep);
expiry.updateClocks();   // labs from before there were expiry dates get 30 days from now
vlab.startPolling();
app.listen(config.port, () => console.log(`[portal] listening on http://0.0.0.0:${config.port} (vSphere ${config.vcenter.server || config.vcenter.esxiHost}, ${cloning() ? `ONTAP ${config.ontap.cluster}/${config.ontap.svm}` : 'no ONTAP: cloning off'})`));
