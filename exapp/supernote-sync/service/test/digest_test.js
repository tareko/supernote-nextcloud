'use strict';
/** Digests (summaries) + the "digest"/"to-do" socket polls, in-process:
 *   node test/digest_test.js
 * Bodies follow the vendor AddSummaryDTO / UpdateSummaryDTO. */
const path = require('path'), fs = require('fs'), os = require('os'), http = require('http'), crypto = require('crypto');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-digest-'));
process.env.DB_FILE = path.join(tmp, 'test.db'); process.env.ADMIN_TOKEN = 't'; process.env.JWT_SECRET = 't';
const express = require('express'); const store = require('../src/store'); const { router } = require('../src/api'); const push = require('../src/push');
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex'), sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const app = express(); app.use(express.json({ limit: '50mb' })); app.use(router);
let server, base, token, userId, failures = 0;
const check = (c, m) => { if (c) console.log(`  ok   ${m}`); else { failures++; console.log(`  FAIL ${m}`); } };
function req(method, p, body, tok) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body); const u = new URL(base + p);
    const h = { 'Content-Type': 'application/json' }; if (tok) h['x-access-token'] = tok; if (data) h['Content-Length'] = Buffer.byteLength(data);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method, headers: h }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { let j; try { j = JSON.parse(b); } catch { j = { raw: b.slice(0, 80) }; } resolve({ status: res.statusCode, json: j }); }); });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
const post = (p, b) => req('POST', p, b, token), get = (p) => req('GET', p, undefined, token), put = (p, b) => req('PUT', p, b, token), del = (p, b) => req('DELETE', p, b, token);
const digestBody = (uniq, extra = {}) => ({ uniqueIdentifier: uniq, parentUniqueIdentifier: '', content: 'keyword: human rights', sourcePath: 'NOTE/Note/a.note', dataSource: 'NOTE', sourceType: 0, tags: '', metadata: '', commentStr: '', author: 'dorotea', lastModifiedTime: Date.now(), ...extra });
async function main() {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); }); push.start(server);
  base = `http://127.0.0.1:${server.address().port}`;
  const email = 'dorotea@example.org'; store.q.insertAccount.run(email, 'D', md5('pw'), 'M', '1', Date.now()); userId = store.q.getAccountByEmail.get(email).id;
  const c = await post('/api/official/user/query/random/code', { account: email });
  token = (await post('/api/official/user/account/login/new', { account: email, password: sha256(md5('pw') + c.json.randomCode), timestamp: c.json.timestamp, equipment: 1, loginMethod: '1' })).json.token;
  console.log('add / query / update / delete');
  let r = await post('/api/file/add/summary', digestBody('u1'));
  check(r.json.success && r.json.id, `add → id (${r.json.id})`);
  const id1 = r.json.id;
  r = await post('/api/file/add/summary', digestBody('u1', { content: 'keyword: updated', commentHandwriteName: 'abc.mark', fileName: 'abc.mark' }));
  check(r.json.success && r.json.id === id1, 're-add with the same uniqueIdentifier updates in place');
  r = await post('/api/file/add/summary', digestBody('u2', { parentUniqueIdentifier: 'u1', name: 'title' }));
  check(r.json.success && r.json.id && r.json.id !== id1, 'second digest added');
  r = await post('/api/file/query/summary', { page: 1, size: 10 });
  check(r.json.success && r.json.totalRecords === 2 && r.json.summaryDOList.length === 2, 'query/summary lists both');
  check(r.json.summaryDOList.every((x) => x.uniqueIdentifier && x.isSummaryGroup === 'N' && x.content), 'SummaryVO fields present');
  check(r.json.summaryDOList.every((x) => typeof x.id === 'number' && typeof x.createTime === 'number' && typeof x.updateTime === 'number' && typeof x.userId === 'number'), 'vendor JSON types: Long ids, Date fields as epoch numbers (Gson-safe for the tablet)');
  check(r.json.summaryDOList.every((x) => /^[0-9a-f]{32}$/.test(x.md5Hash) && typeof x.handwriteMD5 === 'string'), 'md5Hash present; handwriteMD5 is a hex string');
  r = await post('/api/file/query/summary', { page: 1, size: 10, parentUniqueIdentifier: 'u1' });
  check(r.json.totalRecords === 1 && r.json.summaryDOList[0].uniqueIdentifier === 'u2', 'parent filter');
  r = await post('/api/file/query/summary/id', { ids: [id1] });
  check(r.json.totalRecords === 1 && r.json.summaryDOList[0].content === 'keyword: updated', 'query by id reflects the update');
  r = await post('/api/file/query/summary/hash', { page: 0, size: 0 });
  check(r.json.success && r.json.totalRecords === 2 && r.json.summaryInfoVOList.length === 2, 'hash query lists EVERY live digest (an empty list makes the tablet delete its own)');
  check(r.json.summaryInfoVOList.every((x) => x.id && x.md5Hash && x.lastModifiedTime), 'hash entries carry id/md5Hash/lastModifiedTime');
  r = await post('/api/file/query/summary/hash', { page: 1, size: 1 });
  check(r.json.summaryInfoVOList.length === 1 && r.json.totalRecords === 2 && r.json.totalPages === 2, 'hash query honours paging without hiding records from totalRecords');
  r = await put('/api/file/update/summary', { id: id1, content: 'keyword: via PUT', lastModifiedTime: Date.now() });
  check(r.json.success && store.q.getSummary.get(userId, id1).content === 'keyword: via PUT', 'PUT update');
  r = await get('/api/file/query/summary/tag'); check(r.json.success && Array.isArray(r.json.summaryTagDOList), 'tags list (GET)');
  r = await post('/api/file/add/summary/tag', { name: 'important' }); const tagId = r.json.id;
  r = await get('/api/file/query/summary/tag'); check(r.json.summaryTagDOList.length === 1 && r.json.summaryTagDOList[0].name === 'important', 'tag added + listed');
  r = await post('/api/file/add/summary/group', { uniqueIdentifier: 'g1', name: 'Readings' }); const gid = r.json.id;
  r = await post('/api/file/query/summary/group', { page: 1, size: 10 });
  check(r.json.totalRecords === 1 && r.json.summaryDOList[0].isSummaryGroup === 'Y', 'group added + listed');
  r = await del('/api/file/delete/summary', { id: id1 });
  r = await post('/api/file/query/summary', { page: 1, size: 10 });
  check(r.json.totalRecords === 1, 'deleted digest hidden');
  console.log('the tablet\'s shape: no uniqueIdentifier (comment .mark + recognised text)');
  const tab = (name, content, t) => ({ commentHandwriteName: name, commentStr: '', content, creationTime: t, handwriteInnerName: name, lastModifiedTime: t, sourcePath: 'DOCUMENT/Document/Readings.pdf', dataSource: 'NOTE' });
  r = await post('/api/file/add/summary', tab('abc.mark', 'first pass of the text', 1788813239087));
  check(r.json.success && r.json.id, `stored without uniqueIdentifier → id ${r.json.id}`);
  const tid = r.json.id;
  r = await post('/api/file/add/summary', tab('abc.mark', 'first pass of the text', 1788813239087));
  check(r.json.success && r.json.id === tid, 're-sync of the same comment updates the same row (no duplicate)');
  r = await post('/api/file/add/summary', tab('abc.mark', 'recognised better the second time', 1788813239087));
  check(r.json.id === tid && store.q.getSummary.get(userId, tid).content === 'recognised better the second time', 'same .mark, new content → updated in place');
  r = await post('/api/file/add/summary', tab('def.mark', 'another comment', 1788813239111));
  check(r.json.id && r.json.id !== tid, 'a different .mark → a new row');
  r = await post('/api/file/add/summary', { content: 'keyword: no file at all', sourcePath: 'NOTE/Note/x.note', dataSource: 'NOTE', creationTime: 5 });
  check(r.json.success && r.json.id, 'plain digest without any file stored too');
  r = await post('/api/file/query/summary', { page: 1, size: 50 });
  check(r.json.totalRecords === 4, 'all of them listed (1 from before + 3 new)');
  console.log('download/summary (handwriting comment bytes)');
  if (!store.q.getByPath.get(userId, 'abc.mark')) store.insertFileSafe(store.snowflakeId(), userId, null, 'abc.mark', 'abc.mark', 0, 1234, 'mark-md5', Date.now()); // add/summary registered it already
  store.db.prepare('UPDATE file SET content_hash = ?, size = ? WHERE user_id = ? AND path = ?').run('mark-md5', 1234, userId, 'abc.mark');
  r = await post('/api/file/download/summary', { id: tid, equipmentNo: 'EQ' });
  check(r.json.success && r.json.url && r.json.id && r.json.url.includes('/api/oss/download?path='), 'signed download URL for the comment\'s .mark');
  r = await post('/api/file/download/summary', { id: 'nope' });
  check(!r.json.success, 'unknown digest -> E0404 with url:null');
  console.log('socket: device ops + polls');
  require('../src/api').applyDigestOp(userId, 'EQ', { messageType: 'ADD', uniqueIdentifier: 'u9', content: 'from socket', sourcePath: 'NOTE/Note/b.note' });
  check(store.q.getSummaryByUnique.get(userId, 'u9'), 'socket ADD op stored');
  require('../src/api').applyDigestOp(userId, 'EQ', { messageType: 'DELETE', uniqueIdentifier: 'u9' });
  check(store.q.getSummaryByUnique.get(userId, 'u9').is_deleted === 'Y', 'socket DELETE op applied');
  const Socket = require('socket.io-client');
  await new Promise((resolve) => {
    const sock = Socket(base, { transports: ['websocket'], query: { token, type: 'LINUX' + Date.now(), random: String(Date.now()), sign: 'x' } });
    const got = {};
    sock.on('digest', (m) => { got.digest = JSON.parse(m); if (got.todo) finish(); });
    sock.on('to-do', (m) => { got.todo = JSON.parse(m); if (got.digest) finish(); });
    const t = setTimeout(finish, 2000);
    function finish() { clearTimeout(t); sock.close(); resolve(got); }
    sock.on('connect', () => { sock.emit('digest'); sock.emit('to-do'); });
  }).then((got) => {
    check(got && got.digest && got.digest.msgType === 'DIGEST-SYN' && Array.isArray(got.digest.data), '"digest" poll answered with a DIGEST-SYN envelope');
    check(got && got.todo && got.todo.msgType === 'TASK-SYN', '"to-do" poll answered with a TASK-SYN envelope');
  });
  server.close(); if (push.getIO()) push.getIO().close();
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(2); });
