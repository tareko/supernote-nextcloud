'use strict';
/**
 * Delete + recycle bin endpoints, in-process against a temporary DB.
 *   node test/delete_test.js
 * Boots the API router on an ephemeral port (no Nextcloud, no socket.io),
 * seeds an account and a small tree, then exercises: delete_folder_v3 on a
 * file and a folder, file/delete with several ids, recycle list, revert,
 * purge — and that each delete enqueues the DELETEFILE push op.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-delete-'));
process.env.DB_FILE = path.join(tmp, 'test.db');
process.env.ADMIN_TOKEN = 'test-admin';
process.env.JWT_SECRET = 'test-jwt';

const express = require('express');
const store = require('../src/store');
const { router } = require('../src/api');
const push = require('../src/push');

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use(router);
let server;
let base;
let token;

function post(p, body, tok) {
  const h = { 'Content-Type': 'application/json' };
  if (tok) h['x-access-token'] = tok;
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const u = new URL(base + p);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { ...h, 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(b); } catch { return { success: false, raw: b.slice(0, 80) }; } })() }));
    });
    req.on('error', reject); req.write(data); req.end();
  });
}

let failures = 0;
function check(cond, msg) {
  if (cond) console.log(`  ok   ${msg}`); else { failures++; console.log(`  FAIL ${msg}`); }
}

function seed() {
  const email = 'user@example.org';
  store.q.insertAccount.run(email, 'Test User', md5('pw'), 'MACHINE', '1000000', Date.now());
  const userId = store.q.getAccountByEmail.get(email).id;
  // NOTE/Note/{a.note,b.note,Sub/{c.note}}, DOCUMENT/Document/d.pdf
  const folderId = (p) => store.upsertDirTree(userId, p.split('/'));
  const file = (p, bytes) => store.insertFileSafe(store.snowflakeId(), userId, folderId(p.split('/').slice(0, -1).join('/')), p.split('/').pop(), p, 0, bytes.length, md5(bytes), Date.now());
  return {
    userId, email,
    a: file('NOTE/Note/a.note', 'aaa'), b: file('NOTE/Note/b.note', 'bbb'),
    c: file('NOTE/Note/Sub/c.note', 'ccc'), d: file('DOCUMENT/Document/d.pdf', 'dddd'),
    sub: store.q.getByPath.get(userId, 'NOTE/Note/Sub').id,
  };
}

async function login(email) {
  const r = await post('/api/official/user/query/random/code', { account: email });
  const l = await post('/api/official/user/account/login/new', { account: email, password: sha256(md5('pw') + r.json.randomCode), timestamp: r.json.timestamp, equipment: 1, loginMethod: '1' });
  return l.json.token;
}
const listing = async () => (await post('/api/file/2/files/list_folder', { path: '/', recursive: true }, token)).json.entries.filter((e) => e.tag === 'file').map((e) => e.path_display).sort();
const ops = (userId) => store.db.prepare('SELECT payload FROM op WHERE user_id = ?').all(userId).map((r) => JSON.parse(r.payload));

async function main() {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  push.start(server); // socket.io on, so FILE-SYN ops are recorded like in production
  base = `http://127.0.0.1:${server.address().port}`;
  const s = seed();
  token = await login(s.email);
  console.log('delete_folder_v3 (file)');
  let r = await post('/api/file/3/files/delete_folder_v3', { equipmentNo: 'EQ1', id: s.a }, token);
  check(r.json.success && r.json.metadata && r.json.metadata.path_display === 'NOTE/Note/a.note', 'responds with the deleted entry like the vendor service');
  check(!(await listing()).includes('NOTE/Note/a.note'), 'file gone from list_folder');
  check(ops(s.userId).some((p) => p.data.some((d) => d.messageType === 'DELETEFILE' && d.originalName === 'a.note')), 'DELETEFILE push op enqueued');
  r = await post('/api/file/3/files/delete_folder_v3', { equipmentNo: 'EQ1', id: 'nope' }, token);
  check(!r.json.success, 'unknown id -> error (not a silent success)');
  console.log('delete_folder_v3 (folder = tree)');
  r = await post('/api/file/3/files/delete_folder_v3', { equipmentNo: 'EQ1', id: s.sub }, token);
  check(r.json.success, 'folder deleted');
  check(!(await listing()).includes('NOTE/Note/Sub/c.note'), 'folder contents gone too');
  console.log('file/delete (several ids)');
  r = await post('/api/file/delete', { idList: [s.b, s.d], directoryId: null }, token);
  check(r.json.success && r.json.deleted === 2, 'two files deleted');
  check(JSON.stringify(await listing()) === JSON.stringify([]), 'nothing left');
  r = await post('/api/file/delete', { idList: [] }, token);
  check(!r.json.success, 'empty id list -> error like the vendor service');
  console.log('recycle/list/query');
  r = await post('/api/file/recycle/list/query', { pageNo: 1, pageSize: 50 }, token);
  check(r.json.success && r.json.total === 5 && r.json.recycleFileVOList.length === 5, '5 entries (a, b, c, Sub, d)');
  check(r.json.recycleFileVOList.every((x) => x.fileId && x.fileName && x.deleteTime), 'entries carry fileId/fileName/deleteTime');
  check(r.json.recycleFileVOList.every((x) => (x.isFolder === 'Y' || x.isFolder === 'N') && typeof x.updateTime === 'string'), 'isFolder is "Y"/"N" and updateTime a string (vendor VO shape)');
  const subEntry = r.json.recycleFileVOList.find((x) => x.fileName === 'Sub');
  const cEntry = r.json.recycleFileVOList.find((x) => x.fileName === 'c.note');
  console.log('recycle/revert');
  r = await post('/api/file/recycle/revert', { idList: [subEntry.fileId, cEntry.fileId] }, token); // vendor contract: fileIds
  check(r.json.success && r.json.restored === 2, 'folder + its file restored (by fileId, like the official client)');
  const after = await listing();
  check(after.includes('NOTE/Note/Sub/c.note'), 'restored file is listed again');
  check(!store.q.getRecycle.get(s.userId, cEntry.id), 'restored entries left the bin');
  check(store.q.getFile.get(s.userId, cEntry.fileId), 'restored row keeps its original file id');
  console.log('recycle/delete (purge; no storage configured -> best effort)');
  r = await post('/api/file/recycle/delete', { idList: r.json && (await post('/api/file/recycle/list/query', { pageNo: 1, pageSize: 50 }, token)).json.recycleFileVOList.map((x) => x.fileId) }, token);
  check(r.json.success && r.json.purged === 3, 'remaining 3 entries purged');
  check(store.q.countRecycle.get(s.userId).c === 0, 'bin empty');
  console.log('unauthenticated');
  r = await post('/api/file/3/files/delete_folder_v3', { id: s.a }, null);
  check(r.status === 401 || !r.json.success, 'rejected without a token');
  server.close();
  if (push.getIO()) push.getIO().close();
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
