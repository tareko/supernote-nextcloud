'use strict';
/**
 * socket.io server — exact wire protocol of the Manta (captured frames).
 *
 * DEVICE -> SERVER:  2            engine.io ping (device-initiated)
 *                    42["ratta_ping"]
 *                    42["ServerMessage","<json>"]     device file ops / notifications
 *                    42N["ClientMessage","Received"]  ack of our pushes (N = packet index)
 *
 * SERVER -> DEVICE:  0{sid,upgrades:[websocket],pingInterval:5000,pingTimeout:25000}
 *                    40           connect on ROOT namespace
 *                    3            engine.io pong (reply to device "2")
 *                    42["ratta_ping","Received"]
 *                    42M["ClientMessage","<json>"]    push: json =
 *                       {code:"200",timestamp, msgType:"FILE-SYN",
 *                        data:[SocketIoMessageTemplate, ...]}
 *
 * Handshake: GET /socket.io/?sign=..&random=..&EIO=3&transport=websocket&type=<eq>&token=<jwt>
 */
const socketio = require('socket.io'); // v2: module itself is the factory
const jwt = require('jsonwebtoken');
const cfg = require('./config');
const store = require('./store');
const { signData } = require('./crypto');

let io = null;

// Pushes to the uploading device itself: the original broadcasts to ALL of the
// user's sockets (the device dedupes by id). Keep that default — set
// EXCLUDE_ORIGIN_EQUIPMENT=1 if real-device testing shows a re-download loop.
const EXCLUDE_ORIGIN = process.env.EXCLUDE_ORIGIN_EQUIPMENT === '1';

/** SocketIoMessageTemplate fields (from original class). */
function tpl(messageType, f = {}) {
  return {
    messageType,
    equipmentNo: f.equipmentNo || null,
    fileType: f.fileType || null,
    id: f.id != null ? f.id : null,
    newId: f.newId != null ? f.newId : null,
    originalName: f.originalName != null ? f.originalName : null,
    newName: f.newName != null ? f.newName : null,
    md5: f.md5 != null ? f.md5 : null,
    size: f.size != null ? f.size : null,
    directoryId: f.directoryId != null ? f.directoryId : null,
    goDirectoryId: f.goDirectoryId != null ? f.goDirectoryId : null,
    originalPath: f.originalPath != null ? f.originalPath : null,
    newPath: f.newPath != null ? f.newPath : null,
    timestamp: f.timestamp || Date.now(),
  };
}

/** Push a FILE-SYN batch to connected sockets of a user (root namespace). */
function pushFileSync(userId, templates, excludeEquipment = null) {
  pushTyped(userId, 'FILE-SYN', templates, excludeEquipment);
}

/** Push a typed message envelope (FILE-SYN / TASK-SYN / DIGEST-SYN). */
function pushTyped(userId, msgType, templates, excludeEquipment = null) {
  if (!io) return;
  const payload = JSON.stringify({
    code: '200',
    timestamp: Date.now(),
    msgType,
    data: templates,
  });
  const room = `user:${userId}`;
  if (EXCLUDE_ORIGIN && excludeEquipment) {
    // broadcast to the room except sockets whose equipmentNo matches
    io.to(room).clients((err, clients) => {
      if (err) return;
      for (const cid of clients) {
        const s = io.sockets.connected[cid];
        if (s && s.handshake.query && s.handshake.query.type === excludeEquipment) continue;
        if (s) s.emit('ClientMessage', payload);
      }
    });
  } else {
    io.to(room).emit('ClientMessage', payload);
  }
  store.q.insertOp.run(userId, msgType, payload, Date.now());
}

function pushFileOp(userId, equipmentNo, op) {
  pushFileSync(userId, [op], equipmentNo);
}

/** Trigger a sync round — device responds with synchronous/start + list_folder. */
function startSync(userId, equipmentNo) {
  pushFileSync(userId, [tpl('STARTSYNC', { equipmentNo: `${equipmentNo}-${equipmentNo}` })]);
}

/** Tell the device to pull a file (it will call download_v3 then GET the url). */
function downloadFile(userId, equipmentNo, file, originalPath) {
  pushFileOp(userId, equipmentNo, tpl('DOWNLOADFILE', {
    equipmentNo: `${equipmentNo}-${equipmentNo}`,
    fileType: 'FILE',
    id: file.id,
    originalName: file.name,
    newName: file.name,
    md5: file.content_hash,
    size: file.size,
    directoryId: file.parent_id,
    originalPath: originalPath || '',
    newPath: file.path,
  }));
}

function deleteFile(userId, equipmentNo, file) {
  pushFileOp(userId, equipmentNo, tpl('DELETEFILE', {
    equipmentNo: `${equipmentNo}-${equipmentNo}`,
    fileType: 'FILE',
    id: file.id,
    originalName: file.name,
    originalPath: file.path,
  }));
}

/** To-do change → TASK-SYN {messageType:"QUERY", taskListId, taskId} (as the vendor service). */
function taskChanged(userId, equipmentNo, taskListId, taskId) {
  pushTyped(userId, 'TASK-SYN', [tpl('QUERY', { taskListId: taskListId || '', taskId: taskId || '' })], equipmentNo);
}

function noteEquipmentBind(userId, equipmentNo) {
  setTimeout(() => startSync(userId, equipmentNo), 500);
}

function start(httpServer) {
  io = socketio(httpServer, {
    path: '/socket.io/',
    perMessageDeflate: false,
    pingInterval: cfg.pingIntervalMs,   // 5000 (matches original open frame)
    pingTimeout: cfg.pingTimeoutMs,     // 25000 (matches original open frame)
  });

  // socket.io v2: single (root) namespace, no middleware — auth in 'connection'.
  io.on('connection', (socket) => {
    let userId = null, equipmentNo = null;
    try {
      const q = socket.handshake.query || {};
      const token = q.token;
      if (!token) throw new Error('no token');
      const payload = jwt.verify(token, cfg.jwtSecret);
      const random = String(q.random || '');
      const sign = String(q.sign || '');
      // sign is a device-computed HMAC we could not fully crack; the original
      // validates it but a private cloud need not lock devices out — warn only.
      if (sign && random && signData(random) !== sign) {
        console.warn(`[socket] sign mismatch (accepted): random=${random} sign=${sign}`);
      }
      userId = payload.userId;
      equipmentNo = q.type || payload.equipmentNo || null;
    } catch (e) {
      console.warn(`[socket] handshake rejected: ${e.message}`);
      try { socket.disconnect(true); } catch {}
      return;
    }

    socket.join(`user:${userId}`);
    console.log(`[socket] device connected user=${userId} eq=${equipmentNo}`);

    // ratta_ping keepalive: device emits "ratta_ping"; we reply with
    // "ratta_ping","Received" (captured server frames), and also push one
    // per pingInterval so the device's timer never expires.
    socket.on('ratta_ping', () => socket.emit('ratta_ping', 'Received'));
    const t = setInterval(() => {
      try { socket.emit('ratta_ping', 'Received'); } catch {}
    }, cfg.pingIntervalMs);

    // Device -> server file ops / notifications.
    // Vendor polls: the device emits "to-do" / "digest" and the server answers
    // 42["to-do","{…TASK-SYN…}"] / 42["digest","{…DIGEST-SYN…}"] with the
    // pending ops for this user (none → an empty data list).
    const pendingOps = (type, since) => store.db.prepare(
      'SELECT payload FROM op WHERE user_id = ? AND type = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 50').all(userId, type, since)
      .map((r) => JSON.parse(r.payload)).reverse();
    let digestCursor = Date.now();
    socket.on('digest', () => {
      const msgs = pendingOps('DIGEST-SYN', digestCursor);
      digestCursor = Date.now();
      socket.emit('digest', JSON.stringify(msgs.length ? msgs[msgs.length - 1] : { code: '200', timestamp: Date.now(), msgType: 'DIGEST-SYN', data: [] }));
    });
    let todoCursor = Date.now();
    socket.on('to-do', () => {
      const msgs = pendingOps('TASK-SYN', todoCursor);
      todoCursor = Date.now();
      socket.emit('to-do', JSON.stringify(msgs.length ? msgs[msgs.length - 1] : { code: '200', timestamp: Date.now(), msgType: 'TASK-SYN', data: [] }));
    });

    socket.on('ServerMessage', (msg) => {
      let m = msg;
      try { m = typeof msg === 'string' ? JSON.parse(msg) : msg; } catch {}
      console.log(`[socket] device msg eq=${equipmentNo}: ${JSON.stringify(m).slice(0, 400)}`);
      try {
        handleDeviceMessage(userId, equipmentNo, m);
      } catch (e) {
        console.error(`[socket] message handling failed: ${e.message}`);
      }
    });

    // Ack our pushes (device echoes ["ClientMessage","Received"]).
    socket.on('ClientMessage', (msg) => {
      console.log(`[socket] device ack eq=${equipmentNo}: ${String(msg).slice(0, 200)}`);
    });

    // Kick a sync round shortly after (re)connect — original does the same,
    // which is what makes the device reconcile on wake.
    setTimeout(() => { try { startSync(userId, equipmentNo); } catch {} }, 2000);

    socket.on('disconnect', (r) => {
      clearInterval(t);
      console.log(`[socket] device left eq=${equipmentNo} (${r})`);
    });
    socket.on('error', (e) => console.warn(`[socket] error eq=${equipmentNo}: ${e.message}`));
  });

  return io;
}

/**
 * Handle device-originated FILE-SYN ops. The device reports what it did
 * locally (created/edited/deleted) so the server can persist + broadcast.
 * Shape: {code, timestamp, msgType:"FILE-SYN", data:[{messageType:"MODIFYFILE"|...}]}
 */
/** Device → server digest op (ADD/UPDATE/DELETE with the entity fields). */
function onDeviceDigestOp(userId, equipmentNo, op) {
  const api = require('./api');
  if (typeof api.applyDigestOp === 'function') api.applyDigestOp(userId, equipmentNo, op);
}

/** Device → server to-do op (QUERY/SORT are notifications; writes went via REST). */
function onDeviceTaskOp(userId, equipmentNo, op) {
  if (op.messageType === 'QUERY' || op.messageType === 'SORT') {
    // the device asks for the current state of a list/task: nothing to store
    return;
  }
}

function handleDeviceMessage(userId, equipmentNo, m) {
  if (!m || !Array.isArray(m.data)) return;
  for (const op of m.data) {
    try {
      onDeviceOp(userId, equipmentNo, op, m.msgType);
    } catch (e) {
      console.error('[socket] op failed:', e.message);
    }
  }
}

function onDeviceOp(userId, equipmentNo, op, msgType) {
  const mt = op.messageType;
  if (msgType === 'DIGEST-SYN') { onDeviceDigestOp(userId, equipmentNo, op); return; }
  if (msgType === 'TASK-SYN') { onDeviceTaskOp(userId, equipmentNo, op); return; }
  if (mt === 'STARTSYNC' || mt === 'QUERY' || mt === 'SORT' || mt === 'WAITING') return;
  if (mt === 'ADDFILE' || mt === 'MODIFYFILE' || mt === 'COPYFILE' || mt === 'MOVEFILE') {
    // file bytes already uploaded via /api/oss/upload; the op carries the metadata
    if (op.id && op.newPath) {
      const row = store.q.getFile.get(userId, String(op.id));
      if (row && row.path !== op.newPath) {
        store.db.prepare('UPDATE file SET path=?, parent_id=?, name=?, last_update_time=? WHERE id=?')
          .run(op.newPath, op.directoryId || row.parent_id, op.newName || op.name || row.name, op.timestamp, row.id);
      }
    }
    pushFileOp(userId, equipmentNo, op); // echo to other devices of the same user
  } else if (mt === 'DELETEFILE' || mt === 'DELETEFOLDE') {
    if (op.id) {
      const row = store.q.getFile.get(userId, String(op.id));
      if (row) {
        store.q.deleteFile.run(userId, row.id);
        store.db.prepare('DELETE FROM file WHERE user_id=? AND (path = ? OR path LIKE ? ESCAPE \'\\\')')
          .run(userId, row.path, store.likeEscape(row.path) + '/%');
        const acc = store.db.prepare('SELECT * FROM account WHERE id = ?').get(userId);
        if (acc) require('./webdav').del(acc.email, row.path).catch(() => {});
      }
    }
    pushFileOp(userId, equipmentNo, op);
  }
}

function getIO() { return io; }

module.exports = {
  taskChanged, pushTyped,
  start, getIO, tpl,
  pushFileSync, pushFileOp, startSync, downloadFile, deleteFile, noteEquipmentBind,
};
