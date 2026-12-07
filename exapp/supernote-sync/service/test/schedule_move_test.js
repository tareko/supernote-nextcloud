'use strict';
/**
 * To-do (schedule) groups + tasks and move_v3, in-process against a
 * temporary DB (no Nextcloud, no socket.io):
 *   node test/schedule_move_test.js
 * Uses the exact request bodies the Manta sent to a server lacking these
 * routes (captured 2026-12-07, see PROTOCOL.md §4.2d).
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-sched-'));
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
let server, base, token, userId;
let failures = 0;
const check = (c, m) => { if (c) console.log(`  ok   ${m}`); else { failures++; console.log(`  FAIL ${m}`); } };

function req(method, p, body, tok) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const u = new URL(base + p);
    const h = { 'Content-Type': 'application/json' };
    if (tok) h['x-access-token'] = tok;
    if (data) h['Content-Length'] = Buffer.byteLength(data);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method, headers: h }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { let j; try { j = JSON.parse(b); } catch { j = { raw: b.slice(0, 80) }; } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
const post = (p, body) => req('POST', p, body, token);
const ops = (type) => store.db.prepare('SELECT payload FROM op WHERE user_id = ? AND type = ?').all(userId, type).map((r) => JSON.parse(r.payload));

async function main() {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  push.start(server);
  base = `http://127.0.0.1:${server.address().port}`;
  const email = 'user@example.org';
  store.q.insertAccount.run(email, 'Test User', md5('pw'), 'MACHINE', '1000000', Date.now());
  userId = store.q.getAccountByEmail.get(email).id;
  const folderId = (p) => store.upsertDirTree(userId, p.split('/'));
  const pdf = store.insertFileSafe(store.snowflakeId(), userId, folderId('DOCUMENT/Document/Course Readings'), 'Hunt_Inventing Human Rights.pdf', 'DOCUMENT/Document/Course Readings/Hunt_Inventing Human Rights.pdf', 0, 10, 'hunt-md5', Date.now());
  const sub = store.insertFileSafe(store.snowflakeId(), userId, folderId('NOTE/Note'), 'Sub', 'NOTE/Note/Sub', 1, 0, '', Date.now());
  const inner = store.insertFileSafe(store.snowflakeId(), userId, sub, 'inner.note', 'NOTE/Note/Sub/inner.note', 0, 3, 'inner-md5', Date.now());
  const c = await post('/api/official/user/query/random/code', { account: email });
  const l = await post('/api/official/user/account/login/new', { account: email, password: sha256(md5('pw') + c.json.randomCode), timestamp: c.json.timestamp, equipment: 1, loginMethod: '1' });
  token = l.json.token;

  console.log('schedule/group + schedule/task (the tablet\'s bodies)');
  let r = await post('/api/file/schedule/group', { createTime: 1790620103094, isDeleted: 'N', lastModified: 1790620103094, taskListId: '6fbe71a0319cdcdbcf51c0aa56df2693', title: 'to do', success: false });
  check(r.json.success && r.json.taskListId === '6fbe71a0319cdcdbcf51c0aa56df2693', 'group created with the tablet\'s taskListId');
  r = await post('/api/file/schedule/task', { completedTime: 0, dueTime: 0, isDeleted: 'N', isReminderOn: 'N', lastModified: 1790620095220, planerSort: 0, planerSortTime: 1790620080532, sort: 0, sortCompleted: 0, sortTime: 1790620080532, status: '0', importance: '1', taskId: 't1', taskListId: '6fbe71a0319cdcdbcf51c0aa56df2693', title: 'buy ink', detail: '' });
  check(r.json.success && r.json.taskId === 't1' && r.json.taskListId === '6fbe71a0319cdcdbcf51c0aa56df2693', 'task created');
  r = await req('PUT', '/api/file/schedule/task', { taskId: 't1', status: '1', completedTime: 1790620100000, lastModified: 1790620100000 }, token);
  check(r.json.success, 'task updated (completed)');
  r = await post('/api/file/schedule/group/all', { maxResults: '200' });
  check(r.json.success && r.json.scheduleTaskGroup.length === 1 && r.json.scheduleTaskGroup[0].title === 'to do' && r.json.scheduleTaskGroup[0].isDeleted === 'N', 'group/all lists it');
  r = await post('/api/file/schedule/task/all', { maxResults: '200' });
  const t = r.json.scheduleTask[0];
  check(r.json.success && r.json.scheduleTask.length === 1 && t.taskId === 't1' && t.status === '1' && t.taskListId === '6fbe71a0319cdcdbcf51c0aa56df2693', 'task/all lists it with status 1');
  check(ops('TASK-SYN').length >= 2 && ops('TASK-SYN')[0].data[0].messageType === 'QUERY', 'TASK-SYN QUERY pushes recorded');
  r = await req('DELETE', '/api/file/schedule/task/t1', undefined, token);
  r = await post('/api/file/schedule/task/all', {});
  check(r.json.scheduleTask.length === 0, 'deleted task hidden from task/all');

  console.log('move_v3 (the tablet\'s conflict rename)');
  r = await post('/api/file/3/files/move_v3', { to_path: '/DOCUMENT/Document/Course Readings/Hunt_Inventing Human Rights_CONFLICT_20261206202953122.pdf', equipmentNo: 'SN100D20043110', id: pdf, autorename: false });
  check(r.json.success && r.json.entriesVO && r.json.entriesVO.path_display === 'DOCUMENT/Document/Course Readings/Hunt_Inventing Human Rights_CONFLICT_20261206202953122.pdf', 'file renamed to the CONFLICT name');
  check(ops('FILE-SYN').some((p) => p.data.some((d) => d.messageType === 'ADDFILE' && d.id === pdf)), 'ADDFILE push recorded for the moved file');
  r = await post('/api/file/3/files/move_v3', { to_path: '/DOCUMENT/Document/Course Readings/Hunt_Inventing Human Rights_CONFLICT_20261206202953122.pdf', equipmentNo: 'SN100D20043110', id: inner, autorename: false });
  check(!r.json.success, 'target taken + autorename=false -> error');
  r = await post('/api/file/3/files/move_v3', { to_path: '/DOCUMENT/Document/Course Readings/Hunt_Inventing Human Rights_CONFLICT_20261206202953122.pdf', equipmentNo: 'SN100D20043110', id: inner, autorename: true });
  check(r.json.success && r.json.entriesVO.path_display.endsWith('_CONFLICT_20261206202953122 (1).pdf'), 'autorename -> "(1)" before the destination extension');
  r = await post('/api/file/3/files/move_v3', { to_path: '/NOTE/Note/Sub', equipmentNo: 'SN100D20043110', id: sub, autorename: false });
  check(r.json.success, 'same path is a no-op success');
  r = await post('/api/file/3/files/move_v3', { to_path: '/NOTE/Note/Moved', equipmentNo: 'SN100D20043110', id: sub, autorename: false });
  check(r.json.success && store.q.getByPath.get(userId, 'NOTE/Note/Moved') && store.q.getByPath.get(userId, 'NOTE/Note/Moved') !== undefined, 'folder moved');
  check(store.q.getByPath.get(userId, 'NOTE/Note/Sub/inner.note') === undefined, 'old child path gone');
  r = await post('/api/file/3/files/move_v3', { to_path: '/x', equipmentNo: 'SN100D20043110', id: 'nope', autorename: false });
  check(!r.json.success, 'unknown id -> error');
  console.log('path sanitising + tenant scoping');
  const other = store.insertFileSafe(store.snowflakeId(), userId, folderId('NOTE/Note'), 'z.note', 'NOTE/Note/z.note', 0, 1, 'z', Date.now());
  r = await post('/api/file/3/files/move_v3', { to_path: '/NOTE/Note/../../escape.note', equipmentNo: 'SN100D20043110', id: other, autorename: false });
  check(!r.json.success && store.q.getFile.get(userId, other).path === 'NOTE/Note/z.note', '".." in to_path refused, file untouched');
  r = await post('/api/file/3/files/move_v3', { to_path: '//NOTE/Note/./ok//name.note/', equipmentNo: 'SN100D20043110', id: other, autorename: false });
  check(r.json.success && r.json.entriesVO.path_display === 'NOTE/Note/ok/name.note', 'redundant slashes and "." segments normalised');
  // another account must not be able to overwrite our task / group by id
  store.q.insertAccount.run('eve@example.org', 'Eve', md5('pw'), 'MACHINE2', '1000000', Date.now());
  const eveId = store.q.getAccountByEmail.get('eve@example.org').id;
  const c2 = await post('/api/official/user/query/random/code', { account: 'eve@example.org' });
  const l2 = await post('/api/official/user/account/login/new', { account: 'eve@example.org', password: sha256(md5('pw') + c2.json.randomCode), timestamp: c2.json.timestamp, equipment: 1, loginMethod: '1' });
  const eveToken = l2.json.token;
  r = await req('POST', '/api/file/schedule/task', { taskId: 't1', taskListId: '', title: 'hijacked' }, eveToken);
  check(!r.json.success, 'task id owned by another account -> refused');
  r = await req('POST', '/api/file/schedule/group', { taskListId: '6fbe71a0319cdcdbcf51c0aa56df2693', title: 'hijacked' }, eveToken);
  check(!r.json.success, 'group id owned by another account -> refused');
  r = await req('POST', '/api/file/schedule/task', { taskId: 'eve-1', taskListId: '', title: 'eve own' }, eveToken);
  check(r.json.success && r.json.taskId === 'eve-1', 'own ids still work');
  r = await post('/api/file/schedule/task/all', {});
  check(r.json.scheduleTask.every((x) => x.taskId !== 'eve-1'), 'other account\'s task not visible');
  check(store.q.getTaskAny.get('t1').title === 'buy ink', 'our task title untouched');

  server.close();
  if (push.getIO()) push.getIO().close();
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
