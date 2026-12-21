'use strict';
// LabBuilder builds. The portal's container can't run LabBuilder; linux/builder.py does, on the host.
// The portal keeps the queue (the jobs table) and hands over one build at a time:
//   data/build-requests/<build id>.json   written here, picked up by the runner
//   builds/<build id>/                    status and logs, written by the runner, read-only here
// Custom blueprints go the same way, to the runner's second service:
//   data/blueprint-requests/<id>.json  ->  builds/blueprint-results/<id>.json
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { db } = require('./db');
const vlab = require('./vlab');

const requestsDir = path.join(config.root, 'data', 'build-requests');
const buildsDir = path.join(config.root, 'builds');
const MAX_LOG = 200000;

// the blueprints LabBuilder has, with their VMs and why one can't be built (listed by the runner)
function blueprints() {
  try { return JSON.parse(fs.readFileSync(path.join(buildsDir, 'blueprints.json'), 'utf8')); } catch { return []; }
}
const memoryGB = (blueprint) => Math.ceil(blueprint.vms.reduce((sum, vm) => sum + vm.memMB, 0) / 1024);

// a blueprint's diagram: the one in the catalog for a lab of that name, else LabBuilder's own
function diagramPath(name) {
  if (!vlab.isLabName(name)) return null;
  const own = path.join(buildsDir, 'diagrams', `${name}.png`);
  return vlab.diagramPath(name) || (fs.existsSync(own) ? own : null);
}

// Why the cluster has no room for this blueprint now, or null. Counts the builds that wait or run as well:
// their VMs are not (all) using memory yet.
function noRoom(blueprint) {
  const c = vlab.inventory().capacity;
  if (!c) return 'The free memory and storage are not known yet. Try again in a minute.';
  const all = new Map(blueprints().map((b) => [b.name, memoryGB(b)]));
  const ahead = db.prepare(`SELECT args FROM jobs WHERE action = 'lab-build' AND status IN ('queued','running')`).all()
    .reduce((sum, j) => sum + (all.get(JSON.parse(j.args).blueprint) || 0), 0);
  const free = Math.floor(c.memTotalGB - c.memUsedGB - ahead);
  const need = memoryGB(blueprint);
  if (need > free) return `Not enough memory for this lab: it needs ${need} GB and ${Math.max(free, 0)} GB is free.`;
  if (c.diskFreeGB < c.diskTotalGB / 10) return 'Less than 10% of the lab storage is free. Delete a lab first.';
  return null;
}

// the runner writes this file when it starts; without it there is no LabBuilder to build with
const available = () => fs.existsSync(path.join(buildsDir, 'runner.json'));

// what a custom lab can be made of now, and its sizes (linux/composer.py); null without a runner for it
function composerOptions() {
  try { return JSON.parse(fs.readFileSync(path.join(buildsDir, 'composer.json'), 'utf8')); } catch { return null; }
}
// Has the runner save or delete a custom blueprint. Resolves to { ok } or { error }, once the list of blueprints is up to date.
async function changeBlueprint(request) {
  const dir = path.join(config.root, 'data', 'blueprint-requests');
  const id = crypto.randomBytes(8).toString('hex');
  const file = path.join(dir, `${id}.json`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(request));
  fs.renameSync(`${file}.tmp`, file);
  for (let i = 0; i < 240; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try { return JSON.parse(fs.readFileSync(path.join(buildsDir, 'blueprint-results', `${id}.json`), 'utf8')); } catch { /* not yet */ }
  }
  fs.rmSync(file, { force: true });
  return { error: 'LabBuilder did not answer within a minute. Look at the list of blueprints in a moment to see if the change was made.' };
}
// a build reads its blueprint at every step, so it must not change meanwhile
const building = (name) => db.prepare(`SELECT args FROM jobs WHERE action = 'lab-build' AND status IN ('queued','running')`).all()
  .some((j) => JSON.parse(j.args).blueprint === name);

const requestFile = (id) => path.join(requestsDir, `${id}.json`);
const buildId = (job) => `${job.id}-${JSON.parse(job.args).build}`;   // job ids restart when the database is reset
const runningJob = () => db.prepare(`SELECT * FROM jobs WHERE action = 'lab-build' AND status = 'running'`).get();

function readStatus(id) {
  try { return JSON.parse(fs.readFileSync(path.join(buildsDir, id, 'status.json'), 'utf8')); } catch { return null; }
}
function readTail(id, name) {
  let fd;
  try { fd = fs.openSync(path.join(buildsDir, id, name), 'r'); } catch { return ''; }
  try {
    const { size } = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(size, MAX_LOG));
    fs.readSync(fd, buf, 0, buf.length, size - buf.length);
    return buf.toString('utf8');
  } finally { fs.closeSync(fd); }
}
// all of LabBuilder's output; it can contain passwords, so for admins only
const fullLog = (job) => readTail(buildId(job), 'full.log');

// True while a build may still be choosing VLANs for its networks (up to the end of "make prep").
function choosingVlans() {
  const job = runningJob();
  if (!job) return false;
  const st = readStatus(buildId(job));
  return !st || (st.state === 'running' && ['check', 'prep'].includes(st.step));
}

// Hands the oldest queued build to the runner.
function startNext() {
  if (runningJob()) return;
  const job = db.prepare(`SELECT * FROM jobs WHERE action = 'lab-build' AND status = 'queued' ORDER BY id LIMIT 1`).get();
  if (!job) return;
  const { blueprint, lab } = JSON.parse(job.args);
  const file = requestFile(buildId(job));
  db.prepare(`UPDATE jobs SET status = 'running', started_at = datetime('now') WHERE id = ?`).run(job.id);
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ blueprint, lab }));
  fs.renameSync(`${file}.tmp`, file);
}

// Copies the runner's progress into the running build's job. Returns { job, ok } once it has ended.
function poll() {
  const job = runningJob();
  if (!job) return null;
  const id = buildId(job);
  const st = readStatus(id);
  if (!st && fs.existsSync(requestFile(id))) return null;   // not picked up yet
  const log = st ? readTail(id, 'progress.log') : '[the build request was lost; nothing was built]\n';
  if (log !== job.log) db.prepare('UPDATE jobs SET log = ? WHERE id = ?').run(log, job.id);
  if (st && st.state === 'running') return null;
  const ok = !!st && st.state === 'succeeded';
  db.prepare(`UPDATE jobs SET status = ?, finished_at = datetime('now') WHERE id = ?`).run(ok ? 'succeeded' : 'failed', job.id);
  return { job, ok };
}

module.exports = { blueprints, composerOptions, changeBlueprint, building, memoryGB, diagramPath, noRoom, available, choosingVlans, startNext, poll, fullLog };
