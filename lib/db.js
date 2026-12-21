'use strict';
// SQLite storage (node:sqlite, built into Node 24). One file: data/portal.db
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'portal.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin','user')),
  max_labs      INTEGER NOT NULL DEFAULT 1,
  disabled      INTEGER NOT NULL DEFAULT 0,
  must_change_password INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash  TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at  INTEGER NOT NULL
);

-- which catalog templates a user may provision copies of
CREATE TABLE IF NOT EXISTS grants (
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  template  TEXT NOT NULL,
  PRIMARY KEY (user_id, template)
);

-- lab copies (FlexClone instances) and who owns them; owner NULL = admin pool
CREATE TABLE IF NOT EXISTS labs (
  name        TEXT PRIMARY KEY,
  template    TEXT NOT NULL,
  owner_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS jobs (
  id          INTEGER PRIMARY KEY,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action      TEXT NOT NULL,
  target      TEXT NOT NULL,
  args        TEXT NOT NULL DEFAULT '[]',     -- JSON array passed to the script
  status      TEXT NOT NULL DEFAULT 'queued',  -- queued|running|succeeded|failed
  log         TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  started_at  TEXT,
  finished_at TEXT
);

-- settings changed from the admin UI; they override config.json
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id        INTEGER PRIMARY KEY,
  at        TEXT NOT NULL DEFAULT (datetime('now')),
  user_id   INTEGER,
  username  TEXT,
  ip        TEXT,
  action    TEXT NOT NULL,
  target    TEXT,
  detail    TEXT
);
`);

// added later: earlier names of a renamed lab copy, comma-separated (restoring an older
// snapshot reconnects networks that still carry one of these names)
try { db.exec(`ALTER TABLE labs ADD COLUMN former_names TEXT NOT NULL DEFAULT ''`); } catch { /* already there */ }

// added later: labs built with LabBuilder (built = 1; template is then the blueprint's name), and who may build what
try { db.exec('ALTER TABLE labs ADD COLUMN built INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
try { db.exec('ALTER TABLE users ADD COLUMN may_build INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
db.exec(`CREATE TABLE IF NOT EXISTS blueprint_grants (
  user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blueprint TEXT NOT NULL,
  PRIMARY KEY (user_id, blueprint)
)`);

// added later: labs of users expire (lib/expiry.js). expired_at = when the portal noticed;
// extension_status = '', 'pending' or 'declined'
for (const c of ['expires_at TEXT', 'expired_at TEXT', `extension_status TEXT NOT NULL DEFAULT ''`, `extension_reason TEXT NOT NULL DEFAULT ''`]) {
  try { db.exec(`ALTER TABLE labs ADD COLUMN ${c}`); } catch { /* already there */ }
}

// Jobs left running when the portal stopped can never finish; mark them. LabBuilder builds run on the
// host and carry on without the portal, so they are picked up again instead (lib/builds.js).
db.prepare(`UPDATE jobs SET status='failed', finished_at=datetime('now'),
  log = log || '\n[portal restarted while this job was running; check the lab state]'
  WHERE status IN ('queued','running') AND action <> 'lab-build'`).run();

function audit(req, action, target = null, detail = null) {
  const u = req && req.user;
  db.prepare('INSERT INTO audit (user_id, username, ip, action, target, detail) VALUES (?,?,?,?,?,?)')
    .run(u ? u.id : null, u ? u.username : null, req ? req.ip : null, action, target,
      detail == null ? null : (typeof detail === 'string' ? detail : JSON.stringify(detail)));
}

function getSetting(key) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? r.value : null;
}
// null or '' removes the override (back to config.json)
function setSetting(key, value) {
  if (value == null || value === '') db.prepare('DELETE FROM settings WHERE key = ?').run(key);
  else db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

module.exports = { db, audit, getSetting, setSetting };
