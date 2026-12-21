'use strict';
// Users' labs (copies and built labs) last 30 days. Then the portal powers them off and they can't be
// started; 7 days later it deletes them, unless the user has asked for more time. Labs that belong to
// an admin, or to nobody, never expire.
const { db, audit } = require('./db');
const vlab = require('./vlab');
const jobs = require('./jobs');

const USERS = `(SELECT id FROM users WHERE role = 'user')`;
const CLEAR = `expires_at = NULL, expired_at = NULL, extension_status = '', extension_reason = ''`;

// Gives every user's lab an expiry date and takes it away from the others. Call after anything that
// adds a lab or changes who owns it or the owner's role.
function updateClocks() {
  db.exec(`UPDATE labs SET ${CLEAR} WHERE expires_at IS NOT NULL AND (owner_id IS NULL OR owner_id NOT IN ${USERS})`);
  db.exec(`UPDATE labs SET expires_at = datetime('now', '+30 days') WHERE expires_at IS NULL AND owner_id IN ${USERS}`);
}

// a lab that changes hands starts again with 30 days (or without an expiry date)
function restartClock(name) {
  db.prepare(`UPDATE labs SET ${CLEAR} WHERE name = ?`).run(name);
  updateClocks();
}

const isExpired = (name) => !!db.prepare(`SELECT 1 FROM labs WHERE name = ? AND expires_at <= datetime('now')`).get(name);

// The 7 days count from when the portal noticed (expired_at), not from the expiry date: a wrong clock or
// a portal that was off for weeks can't get a lab deleted without warning.
const DELETE_AT = `datetime(expired_at, '+7 days')`;
const deleteAt = (name) => db.prepare(`SELECT ${DELETE_AT} at FROM labs WHERE name = ?`).get(name).at;

function extend(name, days) {
  db.prepare(`UPDATE labs SET expires_at = datetime(max(expires_at, datetime('now')), ?), expired_at = NULL,
    extension_status = '', extension_reason = '' WHERE name = ?`).run(`+${days} days`, name);
}

// Queues a job in the portal's own name (no user). One that failed is tried again a day later.
function auto(action, lab) {
  if (jobs.busy(lab) || db.prepare(`SELECT 1 FROM jobs WHERE target = ? AND action = ? AND user_id IS NULL
    AND created_at > datetime('now', '-1 day')`).get(lab, action)) return;
  const job = jobs.enqueue(null, action, lab, { lab });
  audit(null, action === 'kill' ? 'lab.expired-kill' : 'lab.expired-destroy', lab, { job });
}

// Runs after each inventory, so it acts on what vCenter and ONTAP have now.
function sweep() {
  updateClocks();
  db.exec(`UPDATE labs SET expired_at = NULL WHERE expires_at > datetime('now')`);
  db.exec(`UPDATE labs SET expired_at = datetime('now') WHERE expired_at IS NULL AND expires_at <= datetime('now')`);
  for (const l of db.prepare(`SELECT *, ${DELETE_AT} <= datetime('now') AS due FROM labs WHERE expired_at IS NOT NULL`).all()) {
    const found = vlab.findLab(l.name);
    if (l.due && l.extension_status !== 'pending') {
      if (l.built) auto('destroy-built', l.name);
      else if (found) auto('destroy', l.name);
    } else if (found && found.vapp && found.vapp.status === 'Started') auto('kill', l.name);
  }
}

module.exports = { updateClocks, restartClock, isExpired, deleteAt, extend, sweep };
