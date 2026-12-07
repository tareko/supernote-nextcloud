'use strict';
/**
 * Supernote Manta Private Cloud REST API.
 * Every route replicates the original service's wire format (captured from the
 * real Manta; see PROTOCOL.md §4). Response envelope:
 *   { success, errorCode, errorMsg, ...fields }   (flat, no "data" wrapper)
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const cfg = require('./config');
const { md5, sha256Hex, signData, generateSignature, uuid, now } = require('./crypto');
const store = require('./store');
const webdav = require('./webdav');
const push = require('./push');

// Streaming upload: land the multipart file on disk, hash while writing,
// then stream to NC. No full-file buffering in the heap.
const tmpDir = path.join(os.tmpdir(), 'supernote-sync-uploads');
fs.mkdirSync(tmpDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: tmpDir,
    filename: (req, file, cb) => cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${file.originalname.replace(/[/\0]/g, '_')}`),
  }),
  limits: { fileSize: 4 * 1024 * 1024 * 1024 },
});

const router = express.Router();
router.use(express.json({ limit: '50mb' }));

// Minimal access log (method, path without query, status, duration). Query
// strings are dropped: signed URLs carry tokens/signatures. Set QUIET=1 to
// silence it.
const SENSITIVE_KEY = /^(password|pass|passwordmd5|password_md5|token|x-access-token|accesstoken|refreshtoken|sign|random|code|secret|authorization|apikey|api_key)$/i;

/** Deep-copy a body with credential-bearing keys replaced by "***". */
function maskValue(v, depth = 0) {
  if (depth > 5) return '***';
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => maskValue(x, depth + 1));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) out[k] = SENSITIVE_KEY.test(k) ? '***' : maskValue(val, depth + 1);
    return out;
  }
  return v;
}

/** JSON for logs with credentials masked (never throws, bounded length). */
function maskBody(body, max = 220) {
  if (!body || typeof body !== 'object') return '';
  try { return JSON.stringify(maskValue(body)).slice(0, max); } catch { return ''; }
}

if (!process.env.QUIET) {
  router.use((req, res, next) => {
    const t0 = Date.now();
    res.on('finish', () => {
      const path = String(req.originalUrl || req.url).split('?')[0];
      const body = req.method === 'POST' && /\/(login|summary|schedule|move|delete|recycle)/.test(path)
        ? ' ' + maskBody(req.body) : '';
      console.log(`[access] ${req.method} ${path} ${res.statusCode} ${Date.now() - t0}ms${body}`);
    });
    next();
  });
}

const OK = (extra = {}) => ({ success: true, errorCode: null, errorMsg: null, ...extra });
const ERR = (errorCode, errorMsg, extra = {}) => ({ success: false, errorCode, errorMsg, ...extra });

/** Wrap async handlers so rejections reach the error middleware. */
const asyncH = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Constant-time hex digest compare. */
function safeEqualHex(a, b) {
  const A = Buffer.from(String(a || ''), 'utf8');
  const B = Buffer.from(String(b || ''), 'utf8');
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

// ---------- auth middleware (x-access-token JWT) ----------
function auth(req, res, next) {
  const tok = req.get('x-access-token');
  if (!tok) return res.status(401).json(ERR('401', 'Unauthorized'));
  try {
    req.user = jwt.verify(tok, cfg.jwtSecret);
    next();
  } catch {
    res.status(401).json(ERR('401', 'Unauthorized'));
  }
}

function schemeOf(req) {
  return (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
}
function hostOf(req) {
  return req.get('x-forwarded-host') || req.get('host') || 'localhost';
}
/**
 * Base URL for device-visible URLs (upload/download). Order:
 *   1. PUBLIC_BASE_URL env (explicit, survives port changes)
 *   2. request headers (original behavior: scheme + host, standard port only)
 */
function baseOf(req) {
  if (cfg.publicBaseUrl) return cfg.publicBaseUrl.replace(/\/+$/, '');
  const h = hostOf(req).replace(/:\d+$/, ''); // strip non-standard port (original omits it)
  return `${schemeOf(req)}://${h}`;
}

function nonceKey(email, timestamp) {
  return `null_${email}_${timestamp}`;
}

// ---------- login lockout (MAX_ERR_COUNTS advertised to device) ----------
function loginAllowed(email) {
  const row = store.q.getLoginFail.get(email);
  if (!row) return true;
  // lockout resets after 15 min of quiet
  if (Date.now() - row.last_fail > 15 * 60 * 1000) return true;
  return row.count < cfg.maxErrCounts;
}
function recordLoginFail(email) { store.q.bumpLoginFail.run(email, Date.now()); }
function clearLoginFails(email) { store.q.clearLoginFail.run(email); }

// ---------- shared login (challenge-response, one-time nonce) ----------
function loginCommon(req, res, { equipment = '1', loginMethod = '1' } = {}) {
  const { account, password, timestamp } = req.body || {};
  const email = String(account || '').trim().toLowerCase();
  const acc = store.q.getAccountByEmail.get(email);
  if (!acc) { res.json(ERR('E0002', 'Account does not exist')); return null; }
  if (acc.is_normal !== 'Y') { res.json(ERR('E0003', 'Account disabled')); return null; }
  if (!loginAllowed(email)) { res.json(ERR('E0020', 'Too many failed attempts, try later')); return null; }

  const nonceRow = store.q.getNonce.get(nonceKey(acc.email, String(timestamp)));
  // device sends sha256(md5(plaintext) + randomCode) — nonce is one-time
  const ok = nonceRow && password && safeEqualHex(sha256Hex(acc.password + nonceRow.code), password);
  if (!ok) {
    recordLoginFail(email);
    console.warn(`[login] password mismatch for ${acc.email} (nonce=${nonceRow ? 'hit' : 'miss'})`);
    res.json(ERR('E0019', 'Password error')); return null;
  }
  store.q.delNonce.run(nonceKey(acc.email, String(timestamp)));
  clearLoginFails(email);
  store.q.setLastLogin.run(now(), acc.id);

  const { equipmentNo } = req.body || {};
  const token = jwt.sign(
    { userId: acc.id, email: acc.email, equipmentNo: equipmentNo || null, equipment, loginMethod },
    cfg.jwtSecret, { expiresIn: cfg.jwtTtlSec });

  return {
    token,
    counts: '0',
    userName: acc.user_name,
    avatarsUrl: null,
    lastUpdateTime: new Date(acc.last_login_at || acc.created_at).toISOString(),
    isBind: 'Y',
    isBindEquipment: store.q.getEquipment.get(equipmentNo || '') ? 'Y' : 'N',
    soldOutCount: 0,
    mfaRequired: null,
    mfaToken: null,
  };
}

// ============================================================
// OFFICIAL (pre-auth) endpoints
// ============================================================

router.post('/api/official/system/base/param', (req, res) => {
  res.json(OK({
    paramList: [
      { serial: '01', name: 'COPY_MAX', value: '1000' },
      { serial: '01', name: 'DOWNLOAD_MAX_NUMBER', value: '50' },
      { serial: '01', name: 'EMAIL_CODE_TIME', value: '5,5' },
      { serial: '01', name: 'FILE_MAX', value: '1073741824' },
      { serial: '30', name: 'FILE_TYPE', value: 'otf,ttf,mark,note,read,epub,zz,tar.gz,ttc,eot,snstk,snbak,webp,spd,cbz,fb2,xps,dfont,woff,gz,apk,ppt,tif,tga,psd,jpeg,bmp,gif,png,jpg,doc,txt,rar,zip,xlsx,docx,pptx,rtf,chm,pdf,xls' },
      { serial: '01', name: 'MAX_ERR_COUNTS', value: String(cfg.maxErrCounts) },
      { serial: '01', name: 'UPLOAD_MAX', value: '500' },
    ].map(p => ({ id: null, valueCn: null, opUser: null, opTime: null, remark: null, ...p })),
    random: 'SN100',
  }));
});

router.get('/api/file/query/server', (req, res) => res.json(OK()));

router.post('/api/terminal/equipment/unlink', (req, res) => res.json(OK()));

router.post('/api/official/user/check/exists/server', (req, res) => {
  const acc = store.q.getAccountByEmail.get((req.body || {}).email || '');
  if (!acc) return res.json(OK({ exists: 'N' }));
  res.json(OK({
    exists: 'Y',
    dms: 'ALL',
    userId: acc.id,
    uniqueMachineId: acc.unique_machine_id,
  }));
});

router.post('/api/official/user/query/random/code', (req, res) => {
  const account = String((req.body || {}).account || '').trim().toLowerCase();
  if (!account) return res.json(ERR('E0001', 'account required'));
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += chars[crypto.randomInt(0, chars.length)];
  const ts = now();
  store.q.setNonce.run(nonceKey(account, ts), code, ts);
  store.q.pruneNonce.run(ts - cfg.nonceTtlSec * 1000);
  // CRITICAL: device must echo this exact timestamp back in the login call.
  res.json(OK({ randomCode: code, timestamp: ts }));
});

router.post('/api/official/user/account/login/equipment', (req, res) => {
  const body = loginCommon(req, res, { equipment: '3', loginMethod: '2' });
  if (body) res.json(OK(body));
});

// web login (same challenge, equipment:"1", loginMethod:"1")
router.post('/api/official/user/account/login/new', (req, res) => {
  const body = loginCommon(req, res, { equipment: '1', loginMethod: '1' });
  if (body) res.json(OK(body));
});

// ============================================================
// USER
// ============================================================

router.post('/api/user/query', auth, (req, res) => {
  const acc = store.db.prepare('SELECT * FROM account WHERE id = ?').get(req.user.userId);
  if (!acc) return res.status(401).json(ERR('401', 'Unauthorized'));
  res.json(OK({
    address: null, avatarsUrl: null, birthday: '', education: null,
    email: acc.email, hobby: null, job: null, personalSign: null, telephone: null,
    countryCode: null, sex: '1', totalCapacity: null, userName: acc.user_name,
    fileServer: null, userId: acc.id, isNormal: 'Y',
  }));
});

// ============================================================
// TERMINAL (equipment bind)
// ============================================================

router.post('/api/terminal/user/bindEquipment', auth, (req, res) => {
  const { equipmentNo, name, label, flag, totalCapacity } = req.body || {};
  if (!equipmentNo) return res.json(ERR('E0001', 'equipmentNo required'));
  store.q.upsertEquipment.run(
    equipmentNo, req.user.userId, name || null,
    JSON.stringify(label || []), flag || '1', totalCapacity || null, now());
  push.noteEquipmentBind(req.user.userId, equipmentNo);
  res.json(OK());
});

// ============================================================
// FILES
// ============================================================

router.post('/api/file/2/files/synchronous/start', auth, (req, res) => {
  res.json(OK({ equipmentNo: req.body.equipmentNo, synType: true }));
});

router.post('/api/file/2/files/synchronous/end', auth, (req, res) => {
  // flag Y/N indicates whether the device finished the sync round
  res.json(OK({ equipmentNo: req.body.equipmentNo, flag: req.body.flag }));
});

router.post('/api/file/2/files/list_folder', auth, (req, res) => {
  const { path: p, recursive, equipmentNo } = req.body || {};
  const entries = store.listEntries(req.user.userId, { path: p, recursive: !!recursive });
  res.json(OK({
    equipmentNo: equipmentNo || null,
    entries,
  }));
});

// query a single file/folder by path -> { entriesVO: entry }
router.post('/api/file/3/files/query/by/path_v3', auth, (req, res) => {
  const { path: p, equipmentNo } = req.body || {};
  const clean = String(p || '').replace(/^\//, '').replace(/\/$/, '');
  const entries = store.listEntries(req.user.userId, { path: p, recursive: true });
  // entries for an exact file path: return that one; for a folder: children
  const exact = entries.find(e => e.path_display === clean);
  const target = exact || (entries[0] || null);
  res.json(OK({
    equipmentNo: equipmentNo || null,
    entriesVO: target ? { ...target, parent_path: target.tag === 'file' ? null : target.parent_path } : null,
  }));
});

// query a single file/folder by id -> { entriesVO } (unknown id -> null so
// the device decides to re-upload)
router.post('/api/file/3/files/query_v3', auth, (req, res) => {
  const { id, equipmentNo } = req.body || {};
  const f = id ? store.q.getFile.get(req.user.userId, String(id)) : null;
  let entriesVO = null;
  if (f) {
    entriesVO = {
      tag: f.is_folder ? 'folder' : 'file',
      id: f.id,
      name: f.name,
      path_display: f.path,
      content_hash: f.content_hash,
      size: f.size,
      lastUpdateTime: f.last_update_time || null,
      parent_path: f.path.includes('/') ? '/' + f.path.slice(0, f.path.lastIndexOf('/')) : '',
      _downloadable: !f.is_folder,
    };
  }
  res.json(OK({ equipmentNo: equipmentNo || null, entriesVO }));
});

// create folder (idempotent): ensure the tree exists, return the folder VO
router.post('/api/file/2/files/create_folder_v2', auth, (req, res) => {
  const { path: p, equipmentNo } = req.body || {};
  const clean = String(p || '').replace(/^\//, '').replace(/\/$/, '');
  if (!clean) return res.json(ERR('E0001', 'path required'));
  store.upsertDirTree(req.user.userId, clean.split('/'));
  const row = store.q.getByPath.get(req.user.userId, clean);
  res.json(OK({
    equipmentNo: equipmentNo || null,
    entriesVO: row ? {
      tag: 'folder',
      id: row.id,
      name: row.name,
      path_display: row.path,
      content_hash: '',
      size: 0,
      lastUpdateTime: row.last_update_time || null,
      parent_path: row.path.includes('/') ? '/' + row.path.slice(0, row.path.lastIndexOf('/')) : '',
      _downloadable: false,
    } : null,
  }));
});

// summary/hash -> empty list (device digests; we don't persist yet)
// Change-detection list the tablet reconciles against: EVERY live digest
// must be in it — an empty list is read as "deleted on the cloud" and the
// tablet removes its local digests (this happened once: 2026-12-07).
router.post('/api/file/query/summary/hash', auth, (req, res) => {
  const uid = req.user.userId;
  const all = store.q.listSummaries.all(uid, 100000, 0);
  const page = Math.max(1, num(req.body?.page, 1));
  const size = Math.max(0, num(req.body?.size, 0));
  const slice = size ? all.slice((page - 1) * size, page * size) : all;
  res.json(OK({
    totalRecords: all.length,
    totalPages: size ? Math.max(1, Math.ceil(all.length / size)) : 1,
    currentPage: page, pageSize: size,
    summaryInfoVOList: slice.map((r) => ({
      id: r.id, userId: String(r.user_id),
      md5Hash: crypto.createHash('md5').update(String(r.content || '')).digest('hex'),
      handwriteMd5: r.handwrite_md5 || '', commentHandwriteName: r.comment_handwrite_name || '',
      lastModifiedTime: r.last_modified_time, metadataMap: {},
    })),
  }));
});

// schedule/group/all -> empty
// ---- to-do (schedule) groups + tasks -------------------------------------
// Contract = com.ratta's ScheduleTaskGroupDTO / ScheduleTaskDTO (camelCase
// "Y"/"N" flags). Writes are upserts keyed by taskListId / taskId, exactly
// what the tablet sends when it syncs its to-do lists.
function groupVO(g) {
  return {
    taskListId: g.task_list_id, title: g.title, createTime: g.create_time, lastModified: g.last_modified,
    isDeleted: g.is_deleted, userId: String(g.user_id), taskListType: 0,
  };
}
function taskVO(t) {
  return {
    taskId: t.task_id, taskListId: t.task_list_id, title: t.title, detail: t.detail, createTime: t.create_time,
    lastModified: t.last_modified, recurrence: t.recurrence, isReminderOn: t.is_reminder_on, status: t.status,
    importance: t.importance, dueTime: t.due_time, completedTime: t.completed_time, links: t.links,
    isDeleted: t.is_deleted, sort: t.sort, sortCompleted: t.sort_completed, planerSort: t.planer_sort,
    planerSortTime: t.planer_sort_time, sortTime: t.sort_time, allSort: t.all_sort, allSortCompleted: t.all_sort_completed,
  };
}
const num = (v, d = 0) => (v === undefined || v === null || v === '' ? d : (parseInt(v, 10) || 0));
const flag = (v, d = 'N') => (v === undefined || v === null || v === '' ? d : String(v));

router.post('/api/file/schedule/group/all', auth, (req, res) => {
  const groups = store.q.listGroups.all(req.user.userId).map(groupVO);
  res.json(OK({ pageToken: null, scheduleTaskGroup: groups }));
});

function writeGroup(req, res) {
  const b = req.body || {};
  const userId = req.user.userId;
  const now = Date.now();
  const taskListId = String(b.taskListId || b.task_list_id || store.snowflakeId());
  const existing = store.q.getGroup.get(userId, taskListId);
  const foreign = store.q.getGroupAny.get(taskListId);
  if (foreign && foreign.user_id !== userId) return res.json(ERR('E0403', 'taskListId belongs to another account'));
  const title = String(b.title ?? (existing ? existing.title : ''));
  if (!title) return res.json(ERR('E0001', 'title required'));
  store.q.upsertGroup.run(taskListId, userId, title, num(b.createTime, existing ? existing.create_time : now),
    num(b.lastModified, now), flag(b.isDeleted, existing ? existing.is_deleted : 'N'));
  push.taskChanged(userId, b.equipmentNo || null, taskListId, null);
  res.json(OK({ taskListId, taskListType: 0 }));
}
router.post('/api/file/schedule/group', auth, writeGroup);
router.put('/api/file/schedule/group', auth, writeGroup);
router.delete('/api/file/schedule/group/:id', auth, (req, res) => {
  store.q.deleteGroup.run(Date.now(), req.user.userId, req.params.id);
  push.taskChanged(req.user.userId, null, req.params.id, null);
  res.json(OK({ taskListId: req.params.id }));
});

function writeTask(req, res) {
  const b = req.body || {};
  const userId = req.user.userId;
  const now = Date.now();
  const taskId = String(b.taskId || b.task_id || store.snowflakeId());
  const existing = store.q.getTask.get(userId, taskId);
  const foreign = store.q.getTaskAny.get(taskId);
  if (foreign && foreign.user_id !== userId) return res.json(ERR('E0403', 'taskId belongs to another account'));
  const title = String(b.title ?? (existing ? existing.title : ''));
  if (!title) return res.json(ERR('E0001', 'title required'));
  const taskListId = String(b.taskListId || b.task_list_id || (existing ? existing.task_list_id : ''));
  store.q.upsertTask.run(
    taskId, userId, taskListId, title, String(b.detail ?? (existing ? existing.detail : '')),
    num(b.createTime, existing ? existing.create_time : now), num(b.lastModified, now),
    flag(b.recurrence, existing ? existing.recurrence : 'none'), flag(b.isReminderOn, existing ? existing.is_reminder_on : 'N'),
    flag(b.status, existing ? existing.status : '0'), flag(b.importance, existing ? existing.importance : '1'),
    num(b.dueTime), num(b.completedTime), String(b.links ?? (existing ? existing.links : '')),
    flag(b.isDeleted, existing ? existing.is_deleted : 'N'),
    num(b.sort), num(b.sortCompleted), num(b.planerSort), num(b.planerSortTime), num(b.sortTime), num(b.allSort), num(b.allSortCompleted),
  );
  push.taskChanged(userId, b.equipmentNo || null, taskListId, taskId);
  res.json(OK({ taskId, taskListId }));
}
router.post('/api/file/schedule/task', auth, writeTask);
router.put('/api/file/schedule/task', auth, writeTask);
router.delete('/api/file/schedule/task/:id', auth, (req, res) => {
  const t = store.q.getTask.get(req.user.userId, req.params.id);
  store.q.deleteTask.run(Date.now(), req.user.userId, req.params.id);
  push.taskChanged(req.user.userId, null, t ? t.task_list_id : '', req.params.id);
  res.json(OK({ taskId: req.params.id }));
});

router.post('/api/file/2/users/get_space_usage', auth, (req, res) => {
  res.json(OK({
    used: store.usedBytes(req.user.userId),
    allocationVO: { tag: 'individual', allocated: cfg.allocated },
    equipmentNo: req.body.equipmentNo,
  }));
});

// ---- download_v3: issue signed GET url ----
router.post('/api/file/3/files/download_v3', auth, (req, res) => {
  const { id, equipmentNo } = req.body || {};
  const f = store.q.getFile.get(req.user.userId, String(id));
  if (!f) return res.json(ERR('E0321', 'This file does not exist', { equipmentNo, id: null, url: null }));
  const ts = now();
  const nonce = uuid();
  const b64path = Buffer.from('/' + f.path, 'utf8').toString('base64');
  const sig = generateSignature(b64path, ts, nonce, 1); // pathId=1 (as original)
  store.q.putSignedUrl.run(nonce, req.user.userId, f.path, 'download', now());
  const url = `${baseOf(req)}/api/oss/download?path=${b64path}&signature=${sig}&timestamp=${ts}&nonce=${nonce}&pathId=1`;
  res.json(OK({
    equipmentNo, id: f.id, url, name: f.name,
    path_display: f.path, content_hash: f.content_hash, size: f.size,
    isPdf: /\.pdf$/i.test(f.name), isNote: /\.note$/i.test(f.name),
    _downloadable: true,
  }));
});

// ---- upload/apply: issue signed PUT url ----
function resolveUploadPath(p, fileName) {
  const parts = String(p || '').split('/').filter(Boolean);
  // Two Manta styles (both observed):
  //  a) path = full file path  (no fileName, or fileName == last segment)
  //  b) path = directory (trailing '/' or just the folder), fileName separate
  if (fileName) {
    const leaf = fileName;
    const dirParts = parts.filter(x => x !== leaf);
    return dirParts.concat(leaf).join('/');
  }
  if (parts.length && !String(p).endsWith('/')) return parts.join('/');
  // directory-only: final leaf comes from the multipart form on upload
  return parts.join('/') + '/';
}

function uploadApply(req, res) {
  const { path: p, fileName, equipmentNo } = req.body || {};
  const relPath = resolveUploadPath(p, fileName);
  if (!relPath || relPath === '/') return res.json(ERR('E0001', 'path required'));
  const ts = now();
  const nonce = uuid();
  const b64path = Buffer.from('/' + relPath, 'utf8').toString('base64');
  const sig = generateSignature(b64path, ts, nonce, 1);
  store.q.putSignedUrl.run(nonce, req.user.userId, relPath, 'upload', now());
  const q = `signature=${sig}&timestamp=${ts}&nonce=${nonce}&path=${b64path}`;
  const bucket = fileName || (relPath.endsWith('/') ? null : relPath.split('/').pop());
  res.json(OK({
    equipmentNo,
    bucketName: bucket,
    innerName: bucket,
    authorization: sig,
    fullUploadUrl: `${baseOf(req)}/api/oss/upload?${q}`,
    partUploadUrl: `${baseOf(req)}/api/oss/upload/part?${q}`,
    xAmzDate: String(ts),
  }));
}

router.post('/api/file/3/files/upload/apply', auth, uploadApply);
// .mark summary uploads use the same contract (observed from device firmware)
router.post('/api/file/upload/apply/summary', auth, uploadApply);

// ---- OSS-style upload/download (signature verified, no auth header) ----
function verifyOss(req) {
  const { signature, timestamp, nonce, path: b64path, pathId } = req.query || {};
  if (!signature || !timestamp || !nonce || !b64path) return null;
  let rel;
  try { rel = Buffer.from(String(b64path), 'base64').toString('utf8').replace(/^\//, ''); }
  catch { return null; }
  // freshness window: 15 min
  if (Math.abs(Date.now() - parseInt(timestamp, 10)) > 15 * 60 * 1000) return null;
  const expect = generateSignature(String(b64path), String(timestamp), String(nonce), pathId || '1');
  if (!safeEqualHex(expect, signature)) return null;
  const reg = store.q.getSignedUrl.get(String(nonce));
  return { rel, ts: timestamp, nonce: String(nonce), userId: reg ? reg.user_id : null };
}

function withFilename(v, filename) {
  if (v.rel.endsWith('/')) return v.rel + (filename || 'unnamed');
  return v.rel;
}

/** Clean a filename for use in a quoted header (no quotes / CTLs). */
function headerSafeName(name) {
  return String(name || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
}

function ossOwner(v) {
  return v.userId ? store.db.prepare('SELECT * FROM account WHERE id = ?').get(v.userId) : null;
}

// Stream to NC, hashing + remembering the md5 so upload/finish never
// re-downloads the file.
async function streamToNC(acc, rel, tmpFile) {
  const stat = await fs.promises.stat(tmpFile).catch(() => null);
  const size = stat ? stat.size : 0;
  const hashP = new Promise((resolve, reject) => {
    const h = crypto.createHash('md5');
    const s = fs.createReadStream(tmpFile);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
  const [md5hex] = await Promise.all([
    hashP,
    webdav.putStream(acc.email, rel, fs.createReadStream(tmpFile), size),
  ]);
  store.q.putPendingUpload.run(acc.id, rel, md5hex, size, now());
  return { md5hex, size };
}

function ossUploadHandler(keepTemp) {
  return asyncH(async (req, res) => {
    const v = verifyOss(req);
    if (!v) return res.status(403).json(ERR('E0403', 'signature invalid or expired'));
    const acc = ossOwner(v);
    if (!acc) return res.status(403).json(ERR('E0403', 'path not owned'));
    if (!req.file) return res.status(400).json(ERR('E0001', 'multipart file field required'));
    const rel = withFilename(v, req.file.originalname);
    const tmpFile = req.file.path;
    try {
      const { md5hex, size } = await streamToNC(acc, rel, tmpFile);
      res.json(OK({ etag: '"' + sha256Hex(rel) + '"', contentHash: md5hex, size }));
    } catch (e) {
      console.error(`[oss-upload] ${rel}: ${e.message}`);
      res.status(500).json(ERR('E0500', 'upload failed'));
    } finally {
      if (!keepTemp) fs.promises.unlink(tmpFile).catch(() => {});
    }
  });
}

router.post('/api/oss/upload', upload.single('file'), ossUploadHandler(false));
// original's part-upload endpoint — accept whole file in one part (Manta uses
// fullUploadUrl for notes; kept for compatibility)
router.post('/api/oss/upload/part', upload.single('file'), ossUploadHandler(false));

router.get('/api/oss/download', asyncH(async (req, res) => {
  const v = verifyOss(req);
  if (!v) return res.status(403).json(ERR('E0403', 'signature invalid or expired'));
  const acc = ossOwner(v);
  if (!acc) return res.status(403).json(ERR('E0403', 'path not owned'));
  const { status, stream } = await webdav.getStream(acc.email, v.rel);
  if (status === 404) return res.status(404).json(ERR('E0404', 'not found'));
  if (status !== 200) {
    stream && stream.destroy && stream.destroy();
    return res.status(502).json(ERR('E0502', 'storage error'));
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${headerSafeName(v.rel.split('/').pop())}"`);
  stream.pipe(res);
  stream.on('error', () => res.destroy());
}));

// ---- upload/finish: persist the file row; md5 from the pending cache ----
// The Manta uses the V3 path (observed); V2 kept for older firmware.
function uploadFinish(req, res) {
  const { path: p, fileName, equipmentNo, size } = req.body || {};
  const parts = String(p || '').split('/').filter(Boolean);
  const leaf = fileName || parts[parts.length - 1];
  const relPath = resolveUploadPath(p, fileName).replace(/\/$/, '');
  if (!relPath) return res.json(ERR('E0001', 'path required'));
  const userId = req.user.userId;
  let row = store.q.getByPath.get(userId, relPath);
  const pending = store.q.getPendingUpload.get(userId, relPath);

  if (!row) {
    const parentId = store.upsertDirTree(userId, parts.slice(0, -1));
    const hash = (pending && pending.md5) || '';
    const sz = (pending && pending.size) || size || 0;
    const id = store.insertFileSafe(store.snowflakeId(), userId, parentId, leaf, relPath, 0, sz, hash, Date.now());
    push.downloadFile(userId, equipmentNo || null,
      { id, name: leaf, content_hash: hash, size: sz, parent_id: parentId, path: relPath },
      parts.slice(0, -1).join('/') + (parts.length > 1 ? '/' : ''));
    row = { id, size: sz, content_hash: hash };
  } else if (pending && pending.md5 && pending.md5 !== row.content_hash) {
    // re-upload of an existing file: update metadata
    store.db.prepare('UPDATE file SET size=?, content_hash=?, last_update_time=? WHERE user_id=? AND id=?')
      .run(pending.size, pending.md5, Date.now(), userId, row.id);
    row = { ...row, size: pending.size, content_hash: pending.md5 };
  }
  res.json(OK({
    equipmentNo,
    id: row.id,
    fileName: leaf,
    path: relPath,
    size: row.size,
    contentHash: row.content_hash,
  }));
}

router.post('/api/file/2/files/upload/finish', auth, uploadFinish);
router.post('/api/file/3/files/upload/finish', auth, uploadFinish);

// ============================================================
// MISC (polled by device; return empty success)
// ============================================================

router.post('/api/file/query/summary/group', auth, (req, res) => {
  const groups = store.q.listSummaries.all(req.user.userId, 100000, 0).filter((r) => r.is_summary_group === 'Y');
  summaryPage(req, res, groups);
});
function writeSummaryGroup(req, res) {
  const b = req.body || {};
  const uid = req.user.userId;
  // same ownership guard as /add/summary: an id from another account must not
  // reach the ON CONFLICT(id) upsert below
  const foreign = b.id ? store.q.getSummaryAny.get(String(b.id)) : null;
  if (foreign && foreign.user_id !== uid) return res.json(ERR('E0403', 'id belongs to another account'));
  const unique = String(b.uniqueIdentifier || b.id || store.snowflakeId());
  const existing = store.q.getSummaryByUnique.get(uid, unique) || (b.id ? store.q.getSummary.get(uid, String(b.id)) : null);
  const r = storeSummary(uid, { ...b, uniqueIdentifier: unique, name: b.name ?? b.title ?? '', isSummaryGroup: 'Y' }, existing);
  res.json(OK({ equipmentNo: b.equipmentNo || null, id: r.id, uniqueIdentifier: r.unique_identifier }));
}
router.post('/api/file/add/summary/group', auth, writeSummaryGroup);
router.put('/api/file/update/summary/group', auth, (req, res) => {
  const existing = store.q.getSummary.get(req.user.userId, String(req.body?.id));
  if (!existing) return res.json(ERR('E0404', `no such group: ${req.body?.id}`));
  storeSummary(req.user.userId, { ...req.body, isSummaryGroup: 'Y' }, existing);
  res.json(OK({ id: existing.id }));
});
router.delete('/api/file/delete/summary/group', auth, (req, res) => {
  store.q.deleteSummary.run(Date.now(), req.user.userId, String(req.body?.id || ''));
  res.json(OK({ id: req.body?.id }));
});
// Handwriting comments: the digest's .mark bytes, through the same signed
// URL scheme as download_v3 (the tablet restores a digest with this).
router.post('/api/file/download/summary', auth, (req, res) => {
  const { equipmentNo } = req.body || {};
  const r = findSummary(req.user.userId, { id: req.body?.id, uniqueIdentifier: req.body?.uniqueIdentifier });
  const f = r ? (r.file_id ? store.q.getFile.get(req.user.userId, r.file_id) : null)
      || (r.comment_handwrite_name ? store.q.getByPath.get(req.user.userId, r.comment_handwrite_name) : null) : null;
  if (!f) return res.json(ERR('E0404', 'no file for this summary', { equipmentNo, id: null, url: null }));
  const ts = now();
  const nonce = uuid();
  const b64path = Buffer.from('/' + f.path, 'utf8').toString('base64');
  const sig = generateSignature(b64path, ts, nonce, 1);
  store.q.putSignedUrl.run(nonce, req.user.userId, f.path, 'download', now());
  const url = `${baseOf(req)}/api/oss/download?path=${b64path}&signature=${sig}&timestamp=${ts}&nonce=${nonce}&pathId=1`;
  res.json(OK({
    equipmentNo, id: f.id, summaryId: r.id, url, name: f.name,
    path_display: f.path, content_hash: f.content_hash, size: f.size,
    isPdf: false, isNote: false, _downloadable: true,
  }));
});

router.post('/api/file/schedule/task/all', auth, (req, res) => {
  const tasks = store.q.listTasks.all(req.user.userId).map(taskVO);
  res.json(OK({ nextPageToken: null, nextSyncToken: now(), scheduleTask: tasks }));
});

// ============================================================
// ADMIN (NC app / occ glue) — create & inspect accounts
// Guarded by ADMIN_TOKEN (env). The Nextcloud app uses this to provision a
// Manta account when an NC user enables Supernote sync.
// ============================================================

function adminAuth(req, res, next) {
  const t = req.get('x-admin-token');
  const want = cfg.adminToken;
  if (!want || !safeEqualHex(t || '', want)) return res.status(401).json(ERR('401', 'admin token required'));
  next();
}

router.post('/admin/accounts', adminAuth, (req, res) => {
  const { email, password, name } = req.body || {};
  if (!email || !password) return res.json(ERR('E0001', 'email + password required'));
  const existing = store.q.getAccountByEmail.get(email);
  if (existing) return res.json(OK({ created: false, userId: existing.id }));
  const info = store.q.insertAccount.run(
    String(email).toLowerCase(), name || email.split('@')[0], md5(password),
    crypto.randomBytes(16).toString('base64url').replace(/[^a-zA-Z0-9]/g, '').slice(0, 27),
    String(cfg.allocated), now());
  res.json(OK({ created: true, userId: info.lastInsertRowid }));
});

router.get('/admin/accounts', adminAuth, (req, res) => {
  const rows = store.db.prepare('SELECT id, email, user_name, is_normal, nc_user, nc_path, created_at FROM account').all();
  res.json(OK({ accounts: rows }));
});

// ---- per-account NC mapping ("write as the user" mode) ----
// The NC app calls this over the internal network with the ADMIN_TOKEN after
// minting an app password for the user. ncPass arrives plaintext over the
// (authenticated) internal hop and is stored AES-GCM encrypted.
router.post('/admin/accounts/:id/mapping', adminAuth, (req, res) => {
  const { ncUser, ncPass, ncPath } = req.body || {};
  if (!ncUser || !ncPass) return res.json(ERR('E0001', 'ncUser + ncPass required'));
  const acc = store.db.prepare('SELECT * FROM account WHERE id = ?').get(req.params.id);
  if (!acc) return res.json(ERR('E0018', 'account not found'));
  // one device account per NC user (unique index also enforces this)
  const clash = store.q.getAccountByNcUser.get(String(ncUser));
  if (clash && clash.id !== acc.id) return res.json(ERR('E0002', `nc user already mapped to ${clash.email}`));
  let enc;
  try { enc = require('./crypto').encSecret(ncPass); }
  catch (e) { return res.json(ERR('E0003', e.message)); }
  store.q.setAccountMapping.run(String(ncUser), enc, (ncPath || 'Supernote').replace(/^\/|\/$/g, ''), acc.id);
  webdav.dropMappedClient(String(ncUser));
  res.json(OK({ id: acc.id, ncUser: String(ncUser), ncPath: ncPath || 'Supernote' }));
});

// create-or-map in one step (used by the personal settings flow): finds the
// account by email (creating it with the given device password) and maps it.
router.post('/admin/accounts/link', adminAuth, (req, res) => {
  const { email, password, name, ncUser, ncPass, ncPath } = req.body || {};
  if (!email || !password || !ncUser || !ncPass) {
    return res.json(ERR('E0001', 'email + password + ncUser + ncPass required'));
  }
  const { md5, encSecret } = require('./crypto');
  let acc = store.q.getAccountByEmail.get(email);
  if (!acc) {
    store.q.insertAccount.run(
      String(email).toLowerCase(), name || String(email).split('@')[0], md5(password),
      require('./crypto').uuid().replace(/[^a-zA-Z0-9]/g, '').slice(0, 27),
      String(cfg.allocated), now());
    acc = store.q.getAccountByEmail.get(email);
  } else {
    store.db.prepare('UPDATE account SET password = ? WHERE id = ?').run(md5(password), acc.id);
  }
  const clash = store.q.getAccountByNcUser.get(String(ncUser));
  if (clash && clash.id !== acc.id) return res.json(ERR('E0002', `nc user already mapped to ${clash.email}`));
  let enc;
  try { enc = encSecret(ncPass); }
  catch (e) { return res.json(ERR('E0003', e.message)); }
  store.q.setAccountMapping.run(String(ncUser), enc, (ncPath || 'Supernote').replace(/^\/|\/$/g, ''), acc.id);
  webdav.dropMappedClient(String(ncUser));
  res.json(OK({ id: acc.id, email: acc.email, ncUser: String(ncUser), ncPath: ncPath || 'Supernote' }));
});

router.post('/admin/accounts/:id/unmap', adminAuth, (req, res) => {
  const acc = store.db.prepare('SELECT * FROM account WHERE id = ?').get(req.params.id);
  if (!acc) return res.json(ERR('E0018', 'account not found'));
  store.q.clearAccountMapping.run(acc.nc_user);
  if (acc.nc_user) webdav.dropMappedClient(acc.nc_user);
  res.json(OK({ id: acc.id }));
});

router.post('/admin/accounts/:id/password', adminAuth, (req, res) => {
  const { password } = req.body || {};
  if (!password) return res.json(ERR('E0001', 'password required'));
  store.db.prepare('UPDATE account SET password = ? WHERE id = ?').run(md5(password), req.params.id);
  res.json(OK());
});

// ---- add/summary: the Manta registers a (new) file with its recognized-text
// summary after uploading content. Finalize: match the uploaded blob in
// pending_upload by name and create the file row so list_folder/query_v3 see
// it on subsequent syncs.
// ---- digests ("summaries"): keywords / titles / stars / handwriting comments
// Contract = com.ratta's AddSummaryDTO / UpdateSummaryDTO / SummaryVO.
const SUMMARY_COLS = ['fileId', 'name', 'uniqueIdentifier', 'parentUniqueIdentifier', 'content', 'sourcePath', 'dataSource',
  'sourceType', 'isSummaryGroup', 'description', 'tags', 'metadata', 'commentStr', 'commentHandwriteName', 'handwriteInnerName',
  'handwriteMD5', 'creationTime', 'lastModifiedTime', 'createTime', 'updateTime', 'author'];
function tabletUniqueIdentifier(r) {
  if (!String(r.unique_identifier || '').startsWith('auto:')) return r.unique_identifier;
  try {
    let m = r.metadata ? JSON.parse(r.metadata) : null;
    while (typeof m === 'string') m = JSON.parse(m);
    return (m && m.unique_identifier) ? String(m.unique_identifier) : r.unique_identifier;
  } catch { return r.unique_identifier; }
}
function summaryVO(r) {
  // Types mirror the vendor's SummaryDO as the tablet's Gson model expects
  // them: Long ids, Date fields as epoch-millis numbers (a numeric STRING
  // fails Gson's Date adapter and the whole response is rejected).
  const numOrNull = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; };
  return {
    id: numOrNull(r.id), fileId: numOrNull(r.file_id), name: r.name, userId: numOrNull(r.user_id),
    uniqueIdentifier: tabletUniqueIdentifier(r), parentUniqueIdentifier: r.parent_unique_identifier,
    content: r.content, sourcePath: r.source_path, dataSource: r.data_source, sourceType: r.source_type,
    isSummaryGroup: r.is_summary_group, description: r.description, tags: r.tags,
    md5Hash: r.md5_hash || crypto.createHash('md5').update(String(r.content || '')).digest('hex'),
    metadata: r.metadata,
    commentStr: r.comment_str, commentHandwriteName: r.comment_handwrite_name, handwriteInnerName: r.handwrite_inner_name,
    // the tablet matches digests by the handwriting .mark's md5: a hex string, never a number
    handwriteMD5: r.handwrite_md5 || '',
    creationTime: numOrNull(r.creation_time), lastModifiedTime: numOrNull(r.last_modified_time),
    createTime: numOrNull(r.create_time), updateTime: numOrNull(r.update_time),
    author: r.author, isDeleted: r.is_deleted,
  };
}
/** Insert or update a digest entity from a camelCase body (REST DTO or socket op). */
function storeSummary(userId, b, existing) {
  const now = Date.now();
  const id = existing ? existing.id : String(b.id || store.snowflakeId());
  // The tablet's AddSummaryDTO carries no uniqueIdentifier: derive a stable
  // one from the fields that identify the digest across re-syncs.
  const autoKey = 'auto:' + crypto.createHash('sha1').update([
    b.sourcePath ?? (existing ? existing.source_path : ''),
    b.commentHandwriteName ?? (existing ? existing.comment_handwrite_name : ''),
    b.creationTime ?? (existing ? existing.creation_time : ''),
    b.content ?? (existing ? existing.content : ''),
  ].map((x) => String(x)).join('\u0001')).digest('hex').slice(0, 32);
  const unique = String(b.uniqueIdentifier || b.id || (existing ? existing.unique_identifier : '') || autoKey);
  const createTime = num(b.createTime, existing ? existing.creation_time : now);
  const row = [
    id, userId, b.fileId ?? (existing ? existing.file_id : null), String(b.name ?? (existing ? existing.name : '')),
    unique, String(b.parentUniqueIdentifier ?? (existing ? existing.parent_unique_identifier : '')),
    String(b.content ?? (existing ? existing.content : '')), String(b.sourcePath ?? (existing ? existing.source_path : '')),
    String(b.dataSource ?? (existing ? existing.data_source : '')),
    b.sourceType === undefined || b.sourceType === null || b.sourceType === '' ? (existing ? existing.source_type : null) : Number(b.sourceType),
    flag(b.isSummaryGroup, existing ? existing.is_summary_group : 'N'), String(b.description ?? (existing ? existing.description : '')),
    String(b.tags ?? (existing ? existing.tags : '')), typeof b.metadata === 'string' ? b.metadata : JSON.stringify(b.metadata ?? (existing ? existing.metadata : '')),
    String(b.commentStr ?? (existing ? existing.comment_str : '')), String(b.commentHandwriteName ?? (existing ? existing.comment_handwrite_name : '')),
    String(b.handwriteInnerName ?? (existing ? existing.handwrite_inner_name : '')), String(b.handwriteMD5 ?? (existing ? existing.handwrite_md5 : '')),
    String(b.md5Hash ?? (existing ? existing.md5_hash : '')),
    num(b.creationTime, createTime), num(b.lastModifiedTime, now),
    String(b.createTime ?? (existing ? existing.create_time : String(now))), String(now),
    String(b.author ?? (existing ? existing.author : '')), flag(b.isDeleted, 'N'),
  ];
  store.q.upsertSummary.run(...row);
  return store.q.getSummary.get(userId, id);
}
/** Resolve the entity a write refers to: id, uniqueIdentifier, the comment's .mark name, or the derived key. */
function findSummary(uid, b) {
  if (b.id) { const r = store.q.getSummary.get(uid, String(b.id)); if (r) return r; }
  if (b.uniqueIdentifier) { const r = store.q.getSummaryByUnique.get(uid, String(b.uniqueIdentifier)); if (r) return r; }
  if (b.commentHandwriteName) {
    const r = store.db.prepare("SELECT * FROM summary WHERE user_id = ? AND comment_handwrite_name = ? AND is_deleted = 'N' ORDER BY last_modified_time DESC LIMIT 1").get(uid, String(b.commentHandwriteName));
    if (r) return r;
  }
  const key = 'auto:' + crypto.createHash('sha1').update([b.sourcePath || '', b.commentHandwriteName || '', String(b.creationTime ?? ''), String(b.content ?? '')].join('\u0001')).digest('hex').slice(0, 32);
  return store.q.getSummaryByUnique.get(uid, key) || null;
}

/** Digest op from the device's socket channel (DIGEST-SYN data items). */
function applyDigestOp(userId, equipmentNo, op) {
  const t = String(op.messageType || '').toUpperCase();
  const existing = findSummary(userId, op);
  if (t === 'DELETE') {
    if (existing) { store.q.deleteSummary.run(Date.now(), userId, existing.id); push.pushTyped(userId, 'DIGEST-SYN', [{ ...op, id: existing.id }], equipmentNo); }
    return;
  }
  if (t !== 'ADD' && t !== 'UPDATE' && t !== 'MODIFY') return;
  const r = storeSummary(userId, op, existing);
  if (r) push.pushTyped(userId, 'DIGEST-SYN', [{ ...op, id: r.id, uniqueIdentifier: r.unique_identifier }], equipmentNo);
}

router.post('/api/file/add/summary', auth, (req, res) => {
  const b = req.body || {};
  const { commentHandwriteName, handwriteInnerName, fileName, path: p, equipmentNo } = b;
  const uid = req.user.userId;
  // (1) the digest entity, when the body carries digest fields
  let id = null;
  if (b.uniqueIdentifier || b.content !== undefined || b.parentUniqueIdentifier) {
    const foreign = b.id ? store.q.getSummaryAny.get(String(b.id)) : null;
    if (foreign && foreign.user_id !== uid) return res.json(ERR('E0403', 'id belongs to another account'));
    const existing = findSummary(uid, b);
    const r = storeSummary(uid, b, existing);
    id = r ? r.id : null;
    push.pushTyped(uid, 'DIGEST-SYN', [{ messageType: existing ? 'UPDATE' : 'ADD', id, uniqueIdentifier: r ? r.unique_identifier : '' }], equipmentNo || null);
  }
  // (2) the handwriting-comment blob (.mark) the tablet uploaded just before
  const name = fileName || commentHandwriteName || handwriteInnerName || null;
  let entriesVO = null;
  if (name) {
    const pend = store.db.prepare('SELECT * FROM pending_upload WHERE user_id = ? AND rel_path LIKE ? ORDER BY created_at DESC LIMIT 1')
      .get(uid, '%/' + name) || store.q.getPendingUpload.get(uid, name);
    let rel = p ? resolveUploadPath(p, fileName) : null;
    if (!rel && pend) rel = pend.rel_path;
    if (!rel) rel = name;
    const clean = String(rel).replace(/^\/+/, '').replace(/\/+$/, '');
    store.upsertDirTree(uid, clean.split('/').slice(0, -1));
    const existing = store.q.getByPath.get(uid, clean);
    const ts = num(b.creationTime, now());
    let fileId;
    if (existing) {
      store.q.touchFile.run(pend ? pend.size : existing.size, pend ? pend.md5 : existing.content_hash, ts, 0, uid, existing.id);
      fileId = existing.id;
    } else {
      fileId = store.insertFileSafe(store.snowflakeId(), uid, null, clean.split('/').pop(), clean, 0, pend ? pend.size : 0, pend ? pend.md5 : '', ts);
    }
    entriesVO = { id: fileId, path_display: clean };
    if (id) {
      const r = store.q.getSummary.get(uid, id);
      if (r && !r.file_id) storeSummary(uid, { fileId }, r);
    }
  }
  const r = id ? store.q.getSummary.get(uid, id) : null;
  res.json(OK({ equipmentNo: equipmentNo || null, id, entriesVO: entriesVO || (r ? summaryVO(r) : null) }));
});

router.put('/api/file/update/summary', auth, (req, res) => {
  const b = req.body || {};
  const uid = req.user.userId;
  const existing = findSummary(uid, b);
  if (!existing) return res.json(ERR('E0404', `no such summary: ${b.id}`));
  const r = storeSummary(uid, b, existing);
  push.pushTyped(uid, 'DIGEST-SYN', [{ messageType: 'UPDATE', id: r.id, uniqueIdentifier: r.unique_identifier }], b.equipmentNo || null);
  res.json(OK({ equipmentNo: b.equipmentNo || null, id: r.id }));
});

router.delete('/api/file/delete/summary', auth, (req, res) => {
  const b = req.body || {};
  const { equipmentNo } = b;
  const uid = req.user.userId;
  // resolve by id, uniqueIdentifier, the .mark name or the derived auto key —
  // delete DTOs are as id-poor as the add DTO
  const existing = findSummary(uid, b);
  if (!existing) return res.json(ERR('E0404', `no such summary: ${b.id || b.uniqueIdentifier || b.commentHandwriteName || ''}`));
  store.q.deleteSummary.run(Date.now(), uid, existing.id);
  push.pushTyped(uid, 'DIGEST-SYN', [{ messageType: 'DELETE', id: existing.id, uniqueIdentifier: existing.unique_identifier }], equipmentNo || null);
  res.json(OK({ equipmentNo: equipmentNo || null, id: existing.id }));
});

function summaryPage(req, res, rows) {
  const page = Math.max(1, num(req.body?.page, 1));
  const size = Math.max(0, num(req.body?.size, 0));
  const totalRecords = rows.length;
  const totalPages = size ? Math.max(1, Math.ceil(totalRecords / size)) : 1;
  const slice = size ? rows.slice((page - 1) * size, page * size) : rows;
  res.json(OK({ totalRecords, totalPages, currentPage: page, pageSize: size, summaryDOList: slice.map(summaryVO), summaryInfoVOList: [] }));
}
router.post('/api/file/query/summary', auth, (req, res) => {
  const uid = req.user.userId;
  const parent = req.body?.parentUniqueIdentifier;
  const all = store.q.listSummaries.all(uid, 100000, 0)
    .filter((r) => r.is_summary_group !== 'Y')                       // groups: query/summary/group
    .filter((r) => !parent || r.parent_unique_identifier === String(parent));
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  const rows = ids.length ? all.filter((r) => ids.includes(r.id)) : all;
  summaryPage(req, res, rows);
});
router.post('/api/file/query/summary/id', auth, (req, res) => {
  const uid = req.user.userId;
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String) : [];
  const rows = ids.map((i) => store.q.getSummary.get(uid, i)).filter(Boolean);
  summaryPage(req, res, rows);
});
router.get('/api/file/query/summary/tag', auth, (req, res) => {
  res.json(OK({ summaryTagDOList: store.q.listTags.all(req.user.userId).map((t) => ({ id: t.id, name: t.name })) }));
});
router.post('/api/file/add/summary/tag', auth, (req, res) => {
  const id = store.snowflakeId();
  store.q.upsertTag.run(id, req.user.userId, String(req.body?.name || ''));
  res.json(OK({ id }));
});
router.put('/api/file/update/summary/tag', auth, (req, res) => {
  store.q.upsertTag.run(String(req.body?.id), req.user.userId, String(req.body?.name || ''));
  res.json(OK({ id: req.body?.id }));
});
router.delete('/api/file/delete/summary/tag', auth, (req, res) => {
  store.q.deleteTag.run(req.user.userId, String(req.body?.id || ''));
  res.json(OK({ id: req.body?.id }));
});

// catch-all for any other /api/* the device probes: success envelope.
// LOUD log so the first real-device sync tells us exactly what's unimplemented.
// ---- move_v3: rename / move a file or folder --------------------------------
// POST /api/file/3/files/move_v3 {id, to_path:"/A/B/new.ext", autorename, equipmentNo}
// The tablet uses this for its conflict resolution ("*_CONFLICT_<stamp>*").
router.post('/api/file/3/files/move_v3', auth, asyncH(async (req, res) => {
  const { id, to_path: toPath, autorename, equipmentNo } = req.body || {};
  const userId = req.user.userId;
  const f = id ? store.q.getFile.get(userId, String(id)) : null;
  if (!f) return res.json(ERR('E0404', `no such file: ${id}`));
  // normalise: strip leading/trailing slashes, drop "." segments, refuse
  // "..", empty or backslash segments (a path must stay inside the account)
  const rawSegs = String(toPath || '').split('/').map((x) => x.trim()).filter((x) => x && x !== '.');
  if (rawSegs.some((x) => x === '..' || x.includes('\\'))) return res.json(ERR('E0001', 'invalid to_path'));
  const dest = rawSegs.join('/');
  if (!dest) return res.json(ERR('E0001', 'to_path required'));
  if (dest === f.path) return res.json(OK({ equipmentNo: equipmentNo || null, entriesVO: entryVO(store.q.getFile.get(userId, f.id)) }));
  const parts = dest.split('/');
  let finalPath = dest;
  const taken = (p) => store.q.getByPath.get(userId, p);
  if (taken(dest)) {
    if (!autorename) return res.json(ERR('E0409', `target exists: ${dest}`));
    const m = parts[parts.length - 1].match(/(\.[^.]+)$/);
    const ext = m ? m[1] : '';
    const stem = parts[parts.length - 1].slice(0, parts[parts.length - 1].length - ext.length);
    for (let n = 1; n < 1000; n++) {
      const cand = [...parts.slice(0, -1), `${stem} (${n})${ext}`].join('/');
      if (!taken(cand)) { finalPath = cand; break; }
    }
  }
  const parentId = finalPath.includes('/') ? store.upsertDirTree(userId, finalPath.split('/').slice(0, -1)) : null;
  const newLeaf = finalPath.split('/').pop();
  const ts = Date.now();
  const rows = f.is_folder ? store.q.listByPrefix.all(userId, f.path, store.likeEscape(f.path) + '/%') : [f];
  for (const r of rows) {
    const np = finalPath + r.path.slice(f.path.length);
    const nl = np.split('/').pop();
    const pid = np.includes('/') ? store.upsertDirTree(userId, np.split('/').slice(0, -1)) : null;
    store.db.prepare('UPDATE file SET path=?, name=?, parent_id=?, last_update_time=? WHERE user_id=? AND id=?').run(np, nl, pid, r.is_folder ? r.last_update_time : ts, userId, r.id);
    if (!r.is_folder) {
      // storage must follow the metadata (downloads resolve by path)
      try { await webdav.move(req.user.email, r.path, np); }
      catch (e) { console.warn(`[move] storage move failed ${r.path} -> ${np}: ${e.message}`); }
      push.pushFileSync(userId, [push.tpl('ADDFILE', { equipmentNo: `${equipmentNo || ''}-${equipmentNo || ''}`, fileType: 'FILE', id: r.id, originalName: nl, newName: nl, originalPath: finalPath.slice(0, finalPath.lastIndexOf('/') + 1), newPath: finalPath.slice(0, finalPath.lastIndexOf('/') + 1), md5: r.content_hash, size: r.size })], equipmentNo || null);
    }
  }
  console.log(`[move] ${f.path} -> ${finalPath} by ${req.user.email}`);
  const moved = store.db.prepare('SELECT * FROM file WHERE user_id = ? AND id = ?').get(userId, f.id);
  res.json(OK({ equipmentNo: equipmentNo || null, entriesVO: entryVO(moved) }));
}));

// ---- delete + recycle bin -------------------------------------------------
// The vendor service moves deleted files to a per-user recycle bin (restorable
// until purged) and pushes DELETEFILE to the user's other devices. Contract
// mirrors com.ratta's F_FileLocalController (see desktop/ANALYSIS.md):
//   POST /api/file/3/files/delete_folder_v3 {equipmentNo, id}            file OR folder (tree)
//   POST /api/file/delete {idList:[...], directoryId}                     many ids
//   POST /api/file/recycle/list/query {pageNo, pageSize, order, sequence}  -> recycleFileVOList
//   POST /api/file/recycle/revert {idList:[...]}                           restore
//   POST /api/file/recycle/delete {idList:[...]}                           purge (storage too)
/** The vendor's file VO (as in query_v3 / list_folder). */
function entryVO(f) {
  return f ? {
    tag: f.is_folder ? 'folder' : 'file', id: f.id, name: f.name, path_display: f.path,
    content_hash: f.content_hash, size: f.size, lastUpdateTime: f.last_update_time || null,
    parent_path: f.path.includes('/') ? '/' + f.path.slice(0, f.path.lastIndexOf('/')) : '',
    _downloadable: !f.is_folder,
  } : null;
}

function fileRowOr404(userId, id) {
  const f = id ? store.q.getFile.get(userId, String(id)) : null;
  return f || null;
}

/** Move a file row (and, for folders, everything below it) to the recycle bin. */
function recycleRow(userId, f, now, equipmentNo, pushed) {
  // a folder goes with everything below it; listByPrefix matches the folder's
  // own path as well, so it is in `rows` exactly once
  const rows = f.is_folder
    ? store.q.listByPrefix.all(userId, f.path, store.likeEscape(f.path) + '/%')
    : [f];
  for (const r of rows) {
    store.q.deleteFile.run(userId, r.id);
    store.q.insertRecycle.run(userId, r.id, r.parent_id, r.name, r.path, r.is_folder ? 1 : 0,
      r.size || 0, r.content_hash || '', r.last_update_time || now, now);
    if (!r.is_folder && !pushed.has(r.id)) {
      pushed.add(r.id);
      push.deleteFile(userId, equipmentNo || null, r);
    }
  }
  return rows.length;
}

router.post('/api/file/3/files/delete_folder_v3', auth, (req, res) => {
  const { equipmentNo, id } = req.body || {};
  const userId = req.user.userId;
  const f = fileRowOr404(userId, id);
  if (!f) return res.json(ERR('E0404', `no such file: ${id}`));
  const n = recycleRow(userId, f, Date.now(), equipmentNo, new Set());
  console.log(`[delete] ${f.path} (${n} row(s)) by ${req.user.email || userId}`);
  res.json(OK({
    equipmentNo: equipmentNo || null,
    metadata: { tag: f.is_folder ? 'folder' : 'file', id: f.id, name: f.name, path_display: f.path },
  }));
});

router.post('/api/file/delete', auth, (req, res) => {
  const { idList, directoryId, equipmentNo } = req.body || {};
  const ids = Array.isArray(idList) ? idList : (idList ? [idList] : []);
  if (!ids.length) return res.json(ERR('E0001', 'File ID list cannot be empty.'));
  const userId = req.user.userId;
  const now = Date.now();
  const pushed = new Set();
  let n = 0;
  for (const id of ids) {
    const f = fileRowOr404(userId, id);
    if (!f) continue; // already gone: idempotent
    n += recycleRow(userId, f, now, equipmentNo, pushed);
  }
  res.json(OK({ deleted: n, directoryId: directoryId || null }));
});

router.post('/api/file/recycle/list/query', auth, (req, res) => {
  const { pageNo = 1, pageSize = 50 } = req.body || {};
  const userId = req.user.userId;
  const size = Math.max(1, Math.min(parseInt(pageSize, 10) || 50, 500));
  const off = (Math.max(1, parseInt(pageNo, 10) || 1) - 1) * size;
  const rows = store.q.listRecycle.all(userId, size, off);
  res.json(OK({
    total: store.q.countRecycle.get(userId).c,
    pageNo: parseInt(pageNo, 10) || 1,
    recycleFileVOList: rows.map(r => ({
      id: r.id,
      fileId: r.file_id,
      fileName: r.name,
      path: r.path,
      isFolder: r.is_folder ? 'Y' : 'N',   // vendor VO uses "Y"/"N"
      size: r.size,
      contentHash: r.content_hash,
      deleteTime: r.deleted_at,
      updateTime: String(r.deleted_at),       // vendor VO: string ms
    })),
  }));
});

router.post('/api/file/recycle/revert', auth, (req, res) => {
  const { idList } = req.body || {};
  const ids = Array.isArray(idList) ? idList : (idList ? [idList] : []);
  const userId = req.user.userId;
  const now = Date.now();
  let restored = 0;
  // parents first (folders before their contents), oldest first
  const rows = ids.map(id => store.q.getRecycle.get(userId, id) || store.q.getRecycleByFileId.get(userId, String(id))).filter(Boolean)
    .sort((a, b) => (b.is_folder - a.is_folder) || (a.deleted_at - b.deleted_at));
  for (const r of rows) {
    if (store.q.getByPath.get(userId, r.path)) { // something already lives there
      store.q.deleteRecycle.run(userId, r.id);
      continue;
    }
    const parentId = r.path.includes('/') ? store.upsertDirTree(userId, r.path.split('/').slice(0, -1)) : null;
    store.insertFileSafe(r.file_id, userId, parentId, r.name, r.path, r.is_folder ? 1 : 0, r.size, r.content_hash, r.last_update_time || now);
    store.q.deleteRecycle.run(userId, r.id);
    restored++;
  }
  res.json(OK({ restored }));
});

router.post('/api/file/recycle/delete', auth, asyncH(async (req, res) => {
  const { idList } = req.body || {};
  const ids = Array.isArray(idList) ? idList : (idList ? [idList] : []);
  const userId = req.user.userId;
  let purged = 0;
  for (const id of ids) {
    const r = store.q.getRecycle.get(userId, id) || store.q.getRecycleByFileId.get(userId, String(id));
    if (!r) continue;
    // contents first when a folder is purged
    const rows = r.is_folder
      ? [r, ...store.q.listRecycle.all(userId, 10000, 0).filter(x => x.path.startsWith(r.path + '/'))]
      : [r];
    for (const x of rows) {
      if (!x.is_folder) {
        try { await webdav.del(req.user.email, x.path); }
        catch (e) { console.warn(`[recycle] storage delete failed for ${x.path}: ${e.message}`); }
      }
      store.q.deleteRecycle.run(userId, x.id);
      purged++;
    }
  }
  res.json(OK({ purged }));
}));

router.use('/api', (req, res) => {
  const safePath = String(req.originalUrl || req.url).split('?')[0];
  console.warn(`[unimplemented] ${req.method} ${safePath} -> OK({}) (body ${maskBody(req.body, 200)})`);
  res.json(OK({}));
});

// express error middleware: log + uniform 500 (never hang)
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  console.error(`[error] ${req.method} ${req.originalUrl}:`, err.message);
  if (res.headersSent) return res.destroy();
  res.status(500).json(ERR('E0500', 'internal error'));
});

module.exports = { router, auth, baseOf, applyDigestOp, summaryVO };
