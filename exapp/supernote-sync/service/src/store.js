'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const cfg = require('./config');

fs.mkdirSync(path.dirname(cfg.dbFile), { recursive: true });
const db = new Database(cfg.dbFile);
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS account (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  user_name     TEXT NOT NULL,
  password      TEXT NOT NULL,              -- hex md5(plaintext)
  unique_machine_id TEXT NOT NULL,
  total_capacity  TEXT,
  is_normal     TEXT NOT NULL DEFAULT 'Y',
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER
);
CREATE TABLE IF NOT EXISTS file (
  id            TEXT PRIMARY KEY,           -- 18-19 digit snowflake-ish string
  user_id       INTEGER NOT NULL,
  parent_id     TEXT,                        -- NULL = root
  name          TEXT NOT NULL,               -- leaf name
  path          TEXT NOT NULL,               -- 'NOTE/Note/foo.note' (no leading slash)
  is_folder     INTEGER NOT NULL DEFAULT 0,
  size          INTEGER NOT NULL DEFAULT 0,
  content_hash  TEXT NOT NULL DEFAULT '',     -- md5 of content
  last_update_time INTEGER NOT NULL,
  UNIQUE(user_id, path)
);
CREATE INDEX IF NOT EXISTS idx_file_user ON file(user_id);
CREATE INDEX IF NOT EXISTS idx_file_user_path ON file(user_id, path);
CREATE TABLE IF NOT EXISTS op (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  type          TEXT NOT NULL,               -- ADDFILE/ADDFOLDE/DELETEFILE/...
  payload       TEXT NOT NULL,               -- json SocketIoMessageTemplate
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS nonce (
  key           TEXT PRIMARY KEY,            -- 'null_{email}_{timestamp}'
  code          TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_upload (
  user_id       INTEGER NOT NULL,
  rel_path      TEXT NOT NULL,
  md5           TEXT NOT NULL DEFAULT '',
  size          INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (user_id, rel_path)
);
CREATE TABLE IF NOT EXISTS recycle (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  file_id       TEXT NOT NULL,
  parent_id     TEXT,
  name          TEXT NOT NULL,
  path          TEXT NOT NULL,
  is_folder     INTEGER NOT NULL DEFAULT 0,
  size          INTEGER NOT NULL DEFAULT 0,
  content_hash  TEXT NOT NULL DEFAULT '',
  last_update_time INTEGER NOT NULL,
  deleted_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_group (
  task_list_id TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL,
  title        TEXT NOT NULL,
  create_time  INTEGER NOT NULL,
  last_modified INTEGER NOT NULL,
  is_deleted   TEXT NOT NULL DEFAULT 'N'
);
CREATE TABLE IF NOT EXISTS task (
  task_id        TEXT PRIMARY KEY,
  user_id        INTEGER NOT NULL,
  task_list_id   TEXT NOT NULL,
  title          TEXT NOT NULL,
  detail         TEXT NOT NULL DEFAULT '',
  create_time    INTEGER NOT NULL,
  last_modified  INTEGER NOT NULL,
  recurrence     TEXT NOT NULL DEFAULT 'none',
  is_reminder_on TEXT NOT NULL DEFAULT 'N',
  status         TEXT NOT NULL DEFAULT '0',
  importance     TEXT NOT NULL DEFAULT '1',
  due_time       INTEGER NOT NULL DEFAULT 0,
  completed_time INTEGER NOT NULL DEFAULT 0,
  links          TEXT NOT NULL DEFAULT '',
  is_deleted     TEXT NOT NULL DEFAULT 'N',
  sort           INTEGER NOT NULL DEFAULT 0,
  sort_completed INTEGER NOT NULL DEFAULT 0,
  planer_sort    INTEGER NOT NULL DEFAULT 0,
  planer_sort_time INTEGER NOT NULL DEFAULT 0,
  sort_time      INTEGER NOT NULL DEFAULT 0,
  all_sort       INTEGER NOT NULL DEFAULT 0,
  all_sort_completed INTEGER NOT NULL DEFAULT 0
);
-- Digest ("summary") entities: keywords/titles/stars/handwriting comments
-- the tablet extracts from notes; groups are summaries with is_summary_group.
CREATE TABLE IF NOT EXISTS summary (
  id                       TEXT PRIMARY KEY,
  user_id                  INTEGER NOT NULL,
  file_id                  TEXT,
  name                     TEXT NOT NULL DEFAULT '',
  unique_identifier        TEXT NOT NULL,
  parent_unique_identifier TEXT NOT NULL DEFAULT '',
  content                  TEXT NOT NULL DEFAULT '',
  source_path              TEXT NOT NULL DEFAULT '',
  data_source              TEXT NOT NULL DEFAULT '',
  source_type              INTEGER,
  is_summary_group         TEXT NOT NULL DEFAULT 'N',
  description              TEXT NOT NULL DEFAULT '',
  tags                     TEXT NOT NULL DEFAULT '',
  metadata                 TEXT NOT NULL DEFAULT '',
  comment_str              TEXT NOT NULL DEFAULT '',
  comment_handwrite_name   TEXT NOT NULL DEFAULT '',
  handwrite_inner_name     TEXT NOT NULL DEFAULT '',
  handwrite_md5            TEXT NOT NULL DEFAULT '',
  md5_hash                 TEXT NOT NULL DEFAULT '',
  creation_time            INTEGER NOT NULL DEFAULT 0,
  last_modified_time       INTEGER NOT NULL DEFAULT 0,
  create_time              TEXT NOT NULL DEFAULT '',
  update_time              TEXT NOT NULL DEFAULT '',
  author                   TEXT NOT NULL DEFAULT '',
  is_deleted               TEXT NOT NULL DEFAULT 'N'
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_summary_unique ON summary(user_id, unique_identifier);
CREATE TABLE IF NOT EXISTS summary_tag (
  id        TEXT PRIMARY KEY,
  user_id   INTEGER NOT NULL,
  name      TEXT NOT NULL,
  is_deleted TEXT NOT NULL DEFAULT 'N'
);
CREATE TABLE IF NOT EXISTS login_fail (
  email         TEXT PRIMARY KEY,
  count         INTEGER NOT NULL,
  last_fail     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS signed_url (
  nonce         TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL,
  rel_path      TEXT NOT NULL,
  kind          TEXT NOT NULL,               -- 'upload' | 'download'
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS equipment (
  equipment_no  TEXT PRIMARY KEY,
  user_id       INTEGER,
  name          TEXT,
  labels        TEXT,                         -- json array
  flag          TEXT,
  total_capacity TEXT,
  last_seen     INTEGER
);
`);

// Per-account Nextcloud mapping ("write as the user" mode): nc_pass_enc is
// AES-256-GCM(CRED_KEY) of the NC app password. When set, that account's
// files go to {nc_user}'s {nc_path} instead of the shared storage account.
for (const col of ['nc_user TEXT', 'nc_pass_enc TEXT', 'nc_path TEXT']) {
  try { db.exec(`ALTER TABLE account ADD COLUMN ${col}`); }
  catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_account_nc_user ON account(nc_user) WHERE nc_user IS NOT NULL;');
try { db.exec('ALTER TABLE summary ADD COLUMN md5_hash TEXT NOT NULL DEFAULT ""'); } catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }

// ---- helpers ----
function snowflakeId() {
  // 18-19 digit unique string, monotonically-ish increasing (original uses
  // ~8.8e17 values). NOTE: * 2048, not << 11 (JS shift is 32-bit).
  const ts = Date.now() - 1752411600000; // epoch ~ 2025-07
  const rand = crypto.randomInt(0, 2048);
  return String(ts * 2048 + rand);
}

/** Insert a file row, retrying on the (very unlikely) id collision. */
function insertFileSafe(id, userId, parentId, name, p, isFolder, size, hash, ts) {
  for (let i = 0; i < 5; i++) {
    try {
      q.insertFile.run(id, userId, parentId, name, p, isFolder, size, hash, ts);
      return id;
    } catch (e) {
      if (!/UNIQUE/.test(String(e.message))) throw e;
      id = snowflakeId();
    }
  }
  throw new Error('snowflake collision: could not insert file row');
}

const q = {
  getAccountByEmail: db.prepare('SELECT * FROM account WHERE email = ? COLLATE NOCASE'),
  insertAccount: db.prepare(
    'INSERT INTO account (email, user_name, password, unique_machine_id, total_capacity, created_at) VALUES (?,?,?,?,?,?)'),
  setLastLogin: db.prepare('UPDATE account SET last_login_at = ? WHERE id = ?'),

  getFile: db.prepare('SELECT * FROM file WHERE user_id = ? AND id = ?'),
  getByPath: db.prepare('SELECT * FROM file WHERE user_id = ? AND path = ?'),
  insertFile: db.prepare(
    'INSERT INTO file (id,user_id,parent_id,name,path,is_folder,size,content_hash,last_update_time) VALUES (?,?,?,?,?,?,?,?,?)'),
  deleteFile: db.prepare('DELETE FROM file WHERE user_id = ? AND id = ?'),
  deleteTree: db.prepare('DELETE FROM file WHERE user_id = ? AND (path = ? OR path LIKE ? ESCAPE \'\\\')'),
  touchFile: db.prepare(
    'UPDATE file SET size=?, content_hash=?, last_update_time=?, is_folder=? WHERE user_id=? AND id=?'),
  listByUser: db.prepare('SELECT * FROM file WHERE user_id = ?'),
  listByPrefix: db.prepare(
    `SELECT * FROM file WHERE user_id = ? AND (path = ? OR path LIKE ? ESCAPE '\\')`),
  usedBytesStmt: db.prepare(
    'SELECT COALESCE(SUM(size), 0) AS c FROM file WHERE user_id = ? AND is_folder = 0'),

  // recycle bin (vendor "Recycle Bin": deleted files stay restorable until purged)
  insertRecycle: db.prepare(
    'INSERT INTO recycle (user_id,file_id,parent_id,name,path,is_folder,size,content_hash,last_update_time,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?)'),
  listRecycle: db.prepare(
    'SELECT * FROM recycle WHERE user_id = ? ORDER BY deleted_at DESC LIMIT ? OFFSET ?'),
  countRecycle: db.prepare('SELECT COUNT(*) AS c FROM recycle WHERE user_id = ?'),
  getRecycle: db.prepare('SELECT * FROM recycle WHERE user_id = ? AND id = ?'),
  getRecycleByFileId: db.prepare('SELECT * FROM recycle WHERE user_id = ? AND file_id = ?'),
  deleteRecycle: db.prepare('DELETE FROM recycle WHERE user_id = ? AND id = ?'),
  // to-do (schedule) groups + tasks
  upsertGroup: db.prepare(
    `INSERT INTO task_group (task_list_id,user_id,title,create_time,last_modified,is_deleted) VALUES (?,?,?,?,?,?)
     ON CONFLICT(task_list_id) DO UPDATE SET title=excluded.title, last_modified=excluded.last_modified, is_deleted=excluded.is_deleted`),
  listGroups: db.prepare("SELECT * FROM task_group WHERE user_id = ? AND is_deleted = 'N' ORDER BY last_modified"),
  getGroup: db.prepare('SELECT * FROM task_group WHERE user_id = ? AND task_list_id = ?'),
  getGroupAny: db.prepare('SELECT * FROM task_group WHERE task_list_id = ?'),
  deleteGroup: db.prepare("UPDATE task_group SET is_deleted = 'Y', last_modified = ? WHERE user_id = ? AND task_list_id = ?"),
  upsertTask: db.prepare(
    `INSERT INTO task (task_id,user_id,task_list_id,title,detail,create_time,last_modified,recurrence,is_reminder_on,status,importance,due_time,completed_time,links,is_deleted,sort,sort_completed,planer_sort,planer_sort_time,sort_time,all_sort,all_sort_completed)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(task_id) DO UPDATE SET task_list_id=excluded.task_list_id, title=excluded.title, detail=excluded.detail, last_modified=excluded.last_modified,
       recurrence=excluded.recurrence, is_reminder_on=excluded.is_reminder_on, status=excluded.status, importance=excluded.importance,
       due_time=excluded.due_time, completed_time=excluded.completed_time, links=excluded.links, is_deleted=excluded.is_deleted,
       sort=excluded.sort, sort_completed=excluded.sort_completed, planer_sort=excluded.planer_sort, planer_sort_time=excluded.planer_sort_time,
       sort_time=excluded.sort_time, all_sort=excluded.all_sort, all_sort_completed=excluded.all_sort_completed`),
  listTasks: db.prepare("SELECT * FROM task WHERE user_id = ? AND is_deleted = 'N' ORDER BY last_modified DESC"),
  getTask: db.prepare('SELECT * FROM task WHERE user_id = ? AND task_id = ?'),
  getTaskAny: db.prepare('SELECT * FROM task WHERE task_id = ?'),
  deleteTask: db.prepare("UPDATE task SET is_deleted = 'Y', last_modified = ? WHERE user_id = ? AND task_id = ?"),
  // digests
  upsertSummary: db.prepare(
    `INSERT INTO summary (id,user_id,file_id,name,unique_identifier,parent_unique_identifier,content,source_path,data_source,source_type,
       is_summary_group,description,tags,metadata,comment_str,comment_handwrite_name,handwrite_inner_name,handwrite_md5,md5_hash,
       creation_time,last_modified_time,create_time,update_time,author,is_deleted)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET file_id=excluded.file_id, name=excluded.name, parent_unique_identifier=excluded.parent_unique_identifier,
       content=excluded.content, source_path=excluded.source_path, data_source=excluded.data_source, source_type=excluded.source_type,
       description=excluded.description, tags=excluded.tags, metadata=excluded.metadata, comment_str=excluded.comment_str,
       comment_handwrite_name=excluded.comment_handwrite_name, handwrite_inner_name=excluded.handwrite_inner_name,
       handwrite_md5=excluded.handwrite_md5, md5_hash=excluded.md5_hash, last_modified_time=excluded.last_modified_time, update_time=excluded.update_time,
       author=excluded.author, is_deleted=excluded.is_deleted`),
  getSummary: db.prepare('SELECT * FROM summary WHERE user_id = ? AND id = ?'),
  getSummaryAny: db.prepare('SELECT * FROM summary WHERE id = ?'),
  getSummaryByUnique: db.prepare("SELECT * FROM summary WHERE user_id = ? AND unique_identifier = ?"),
  listSummaries: db.prepare("SELECT * FROM summary WHERE user_id = ? AND is_deleted = 'N' ORDER BY last_modified_time DESC LIMIT ? OFFSET ?"),
  countSummaries: db.prepare("SELECT COUNT(*) AS c FROM summary WHERE user_id = ? AND is_deleted = 'N'"),
  deleteSummary: db.prepare("UPDATE summary SET is_deleted = 'Y', last_modified_time = ? WHERE user_id = ? AND id = ?"),
  listTags: db.prepare("SELECT * FROM summary_tag WHERE user_id = ? AND is_deleted = 'N' ORDER BY name"),
  getTag: db.prepare('SELECT * FROM summary_tag WHERE user_id = ? AND id = ?'),
  upsertTag: db.prepare("INSERT INTO summary_tag (id,user_id,name) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name"),
  deleteTag: db.prepare("UPDATE summary_tag SET is_deleted = 'Y' WHERE user_id = ? AND id = ?"),
  insertOp: db.prepare('INSERT INTO op (user_id, type, payload, created_at) VALUES (?,?,?,?)'),
  pruneOps: db.prepare('DELETE FROM op WHERE created_at < ?'),

  setNonce: db.prepare('INSERT OR REPLACE INTO nonce (key, code, created_at) VALUES (?,?,?)'),
  getNonce: db.prepare('SELECT code FROM nonce WHERE key = ?'),
  delNonce: db.prepare('DELETE FROM nonce WHERE key = ?'),
  pruneNonce: db.prepare('DELETE FROM nonce WHERE created_at < ?'),

  putPendingUpload: db.prepare(
    'INSERT OR REPLACE INTO pending_upload (user_id, rel_path, md5, size, created_at) VALUES (?,?,?,?,?)'),
  getPendingUpload: db.prepare('SELECT * FROM pending_upload WHERE user_id = ? AND rel_path = ?'),
  prunePendingUpload: db.prepare('DELETE FROM pending_upload WHERE created_at < ?'),

  bumpLoginFail: db.prepare(`
    INSERT INTO login_fail (email, count, last_fail) VALUES (?, 1, ?)
    ON CONFLICT(email) DO UPDATE SET count = count + 1, last_fail = excluded.last_fail`),
  getLoginFail: db.prepare('SELECT * FROM login_fail WHERE email = ?'),
  clearLoginFail: db.prepare('DELETE FROM login_fail WHERE email = ?'),

  putSignedUrl: db.prepare('INSERT OR REPLACE INTO signed_url (nonce, user_id, rel_path, kind, created_at) VALUES (?,?,?,?,?)'),
  getSignedUrl: db.prepare('SELECT * FROM signed_url WHERE nonce = ?'),
  pruneSignedUrl: db.prepare('DELETE FROM signed_url WHERE created_at < ?'),

  upsertEquipment: db.prepare(`
    INSERT INTO equipment (equipment_no, user_id, name, labels, flag, total_capacity, last_seen)
    VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(equipment_no) DO UPDATE SET
      user_id=excluded.user_id, name=excluded.name, labels=excluded.labels,
      flag=excluded.flag, total_capacity=excluded.total_capacity, last_seen=excluded.last_seen`),
  getEquipment: db.prepare('SELECT * FROM equipment WHERE equipment_no = ?'),

  setAccountMapping: db.prepare(
    'UPDATE account SET nc_user = ?, nc_pass_enc = ?, nc_path = ? WHERE id = ?'),
  getAccountByNcUser: db.prepare('SELECT * FROM account WHERE nc_user = ?'),
  clearAccountMapping: db.prepare('UPDATE account SET nc_user = NULL, nc_pass_enc = NULL, nc_path = NULL WHERE nc_user = ?'),
};

function upsertDirTree(userId, pathParts) {
  // ensure every ancestor folder exists; returns id of deepest folder
  let parentId = null;
  let cur = '';
  let lastId = null;
  for (const part of pathParts) {
    if (!part) continue;
    cur += (cur ? '/' : '') + part;
    let row = q.getByPath.get(userId, cur);
    if (row) { parentId = row.id; lastId = row.id; continue; }
    const id = insertFileSafe(snowflakeId(), userId, parentId, part, cur, 1, 0, '', Date.now());
    parentId = id; lastId = id;
  }
  return lastId;
}

/** Escape a literal for LIKE ... ESCAPE '\'. */
function likeEscape(s) {
  return s.replace(/[\\%_]/g, (m) => '\\' + m);
}

function listEntries(userId, { path: p = '/', recursive = false } = {}) {
  const root = String(p || '/').replace(/^\//, '').replace(/\/$/, '');
  let rows;
  if (!root) {
    rows = q.listByUser.all(userId);
  } else {
    rows = q.listByPrefix.all(userId, root, likeEscape(root) + '/%');
  }
  const entries = [];
  const seen = new Set();
  for (const f of rows) {
    const pp = f.path;
    if (recursive === false) {
      let rest = pp.slice(root.length);
      if (rest.startsWith('/')) rest = rest.slice(1);
      if (pp === root) rest = '';
      const depth = rest ? rest.split('/').length : 0;
      if (depth > 1) continue; // only direct children (or the root itself if asked for)
    }
    if (seen.has(pp)) continue;
    seen.add(pp);
    const parentPath = pp.includes('/') ? '/' + pp.slice(0, pp.lastIndexOf('/')) : '';
    entries.push({
      tag: f.is_folder ? 'folder' : 'file',
      id: f.id,
      name: f.name,
      path_display: pp,
      content_hash: f.content_hash,
      size: f.size,
      lastUpdateTime: f.last_update_time || null,
      parent_path: parentPath,
      _downloadable: true,
    });
  }
  // sort folders first, then by name (matches device expectations)
  entries.sort((a, b) =>
    (a.tag === b.tag ? a.path_display.localeCompare(b.path_display) : (a.tag === 'folder' ? -1 : 1)));
  return entries;
}

function usedBytes(userId) {
  return q.usedBytesStmt.get(userId).c;
}

module.exports = {
  db, q, snowflakeId, insertFileSafe, upsertDirTree, listEntries, usedBytes, likeEscape,
};
