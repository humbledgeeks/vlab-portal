'use strict';
// LabBuilder builds. The portal's container can't run LabBuilder; linux/builder.py does, on the host.
// The portal keeps the queue (the jobs table) and hands over one build at a time:
//   data/build-requests/<build id>.json   written here, picked up by the runner
//   builds/<build id>/                    status and logs, written by the runner, read-only here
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

module.exports = { blueprints, memoryGB, diagramPath, noRoom, available, choosingVlans, startNext, poll, fullLog };
