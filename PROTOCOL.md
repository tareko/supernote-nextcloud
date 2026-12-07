# Supernote Private Cloud — Reverse-Engineered Protocol & Nextcloud App Feasibility

> Device serial numbers and deployment-specific hostnames in this document have
> been replaced with placeholders before publication.

Reverse-engineered 2026-08-25 from `supernote/supernote-service:26.06.04` + `supernote/notelib:6.9.3`
(official Docker images) and a live local deployment of the official compose stack.
All findings verified against the running service unless marked [static].

## 1. Stack overview

```
Manta (Chauvet >= 3.25.39, ideally >= 25.12.17)
  │  HTTPS (your reverse proxy terminates TLS)
  ▼
nginx  ──►  supernote-service (Spring Boot 2.x, Java 8, package com.ratta)
  /            port 8080 (web UI + /api)
  /            port 19071 (backend API, same Spring app, separate listener)
  /            port 18072 (socket.io v4 server, 3 namespaces)
  /            port 9888 (Vue 2 web frontend, static)
  ├──► mariadb:10.6  (48 tables, utf8mb4)
  ├──► redis:7       (sessions, valid codes, socket message queues)
  └──► notelib (closed-source C++/Qt TCP server, port 6000, .note→PDF/PNG rendering)
```

Ports the device actually uses: the public one (8080 via proxy, HTTPS) for
everything, plus 18072 for socket.io — in "auto-sync over HTTPS" firmwares the
proxy forwards `/socket.io/*` to 18072, so only 443 is exposed.

## 2. Transport & message envelope

- HTTP POST/GET/PUT, JSON bodies, camelCase keys.
- Response envelope (every endpoint):

```json
{"success": true, "errorCode": null, "errorMsg": null, ...data fields...}
```

  - `errorCode` is a string: `"400"` (validation), `"401"` (auth), `"500"`,
    or `E####` business codes (E0018 account not found, E0101 code expired,
    E0102 bad code, S0016/S0073 token expired).
  - Validation errors come back as 200 with success=false (not 4xx), except
    missing token → 401.
- Auth: header `x-access-token: <JWT>` (name is lowercase, exact).
- CORS: `Access-Control-Allow-Origin: *`, `withCredentials: true` in the web client.
- Nginx adds a `Domain: <host>` response header (web client reads it via XHR).

## 3. Authentication

### 3.1 Password model [VERIFIED — frontend source + live login 2026-08-25]

**Storage:** `u_user.password varchar(32)` = **hex MD5 of the plaintext password**.
(Resolved: the earlier "obfuscated, unknown" was wrong. Proven live: inserted a
user with `password = md5("SnCapture!2026")` and logged in successfully.)

**Transport (web client, `components/Login/login.vue` + `Register.vue`):**
1. Register sends `password = md5(plaintext)` — NOT RSA. Fields:
   `{countryCode, telephone, email, password(md5-hex), userName, version,
   userSource:"0", validCode, validCodeKey}` (validCode* come from
   `GET /api/user/mail/validcode`, key = `<email>_validCode`).
2. Login is a nonce-challenge **locked to a timestamp**:
   a. `POST /api/official/user/query/random/code {account}`
      → `{randomCode, timestamp}`. Server stores the code in Redis under
      key **`{userId}_{account}_{timestamp}`** (userId is `null` pre-login).
   b. client computes `pd = SHA256( md5hex(password) + randomCode )` (hex)
   c. **device** → `POST /api/official/user/account/login/equipment`;
      **web** → `POST /api/official/user/account/login/new`. Body:
      `{account, password:pd, browser, equipment:"1", loginMethod:"1",
      timestamp, language}`.
      **The `timestamp` sent here MUST be the exact `timestamp` from step (a)** —
      it's the nonce-key suffix. Send a fresh client timestamp and the Redis
      lookup misses (`randomCode: null` in logs) → `E0019 Password error` even
      with a correct password. (Verified live: exact ts → success; +7ms → fail.)
   d. → `{success, token(JWT), counts}`
3. The RSA public key (`GET /api/query/email/publickey`) is used ONLY for the
   SMTP *server* password in email-config, not for user passwords. (My earlier
   "login sends RSA blob" was wrong.)

**Login side-effect [verified]:** on first successful login the server seeds the
user's file space — it creates the root row in `f_user_file` with a
deterministic id derived from `user_id` (a `DuplicateKeyException` on retry
means "space already initialized"). It also expects on-disk dirs
`/home/supernote/file/<email>` and `/home/supernote/recycle/recycle_bin/<email>`
(logs `无法删除目录` if missing; create them at install).

**MFA:** login may return `mfaRequired:true, mfaToken` → extra step
`POST /api/official/user/account/login/mfa/verify` (frontend supports it;
private cloud can leave MFA off).

### 3.2 Password storage (impl note for the Nextcloud app)
Replicate exactly: store `hexMD5(plaintext)`, challenge =
`hexSHA256( stored_md5 + nonce )`, nonce issued per attempt with a timestamp.
No RSA in the user-password path. (Alternative: since a single private cloud
has ≤ a handful of users, you may pre-provision users by DB insert — the Manta
only ever logs in, so you never need to implement registration at all.)

### 3.3 Tokens (JWT)
- HS256, **hardcoded secret in the image** [static, extracted]:
  `supernota1hK52bgkf9N7PQ5E3KDqKeCIT719a6kh04eSTSBLv7e9tPtw2L8S6pEDMy7lAIv2CYjg5Ncy7ep5zDS7hH9CDAZnLieo66g7F8iZmClK9a1xEEPewXLhkM4KTKI7pz2Lkl7Cds4MpClNvNCVHPbfWKNyiFSGUztbnmqDWgNAinPBNamwDUQpT8RwCO1wc9vYTTQsmXm8ByioHC3QkRMZtHZnIWWCkIWECPzSJGOowNliAavzVCMsKadYnsH322n`
- Claims: `userId`, `aud`, `iat`/`createTime`, `exp`, plus `equipmentNo`
  when the login is for a device (TokenService.createToken(equipmentNo,
  equipment, userId, timestamp)).
- Tokens are also mirrored into Redis (revocation/cache).
- Socket.io connections authenticate with the same JWT (handshake auth) plus a
  per-message HMAC-SHA256 signature:
  secret `K+5xFzxbnB1iSZWqmu3Etw==` (HmacSHA256 over the message payload,
  verified by `SignVerifierSocketIO`).

### 3.4 Account lifecycle
```
GET  /api/base/pic/code                      CAPTCHA png (returned as image)
POST /api/user/mail/validcode   {email, language}            → {validCodeKey}
     (sends email via configured SMTP; code format e.g. "NS5771", 5-min TTL)
POST /api/user/check/validcode  {validCodeKey, validCode, email, language}
POST /api/user/register         {email, password(RSA-b64), userName, validCode, validCodeKey, language, busCode:"DFQS"}
POST /api/official/user/account/login/new  {account, password(RSA-b64), loginMethod:1, equipment:1, browser, language, busCode}
     → {success, token, userName, avatarsUrl, isBind, isBindEquipment, mfaRequired, mfaToken, ...}
POST /api/user/query        (with token)  → profile
POST /api/user/logout       (with token)
```
`busCode` is the constant `"DFQS"` in the web client.
MFA (TOTP, `U_MfaController`) and phone/SMS variants exist but are
optional paths; a private cloud can rely on email+password only.
Admin-only: `GET/PUT /api/user/register/restriction`,
`GET/PUT /api/system/log/level`, mail config endpoints below.

### 3.5 Mail config (admin, pre-registration)
```
GET  /api/query/email/config
GET  /api/query/email/publickey            (RSA key for the SMTP password too)
POST /api/save/email/config  {smtpServer, port, username, password(RSA-b64), encryption, testEmail, language}
POST /api/send/email/test    {to, + same fields}
```
SMTP password stored AES-encrypted at rest (query returns ciphertext).
Known bug: if you ever save a password < 16 chars the stored ciphertext
breaks on decrypt ("Input byte[] should at least have 2 bytes for base64")
and the config becomes unusable until you TRUNCATE u_email_config.

## 4. Device (Manta) API — the sync protocol

Device endpoints live under `/api/file` (backend port 19071, exposed through
the proxy as `/api/...`). Every controller method signature is
`(DTO, Long userId, String channel, String equipmentNo)` — userId from the
JWT, `channel` and `equipmentNo` from query string (seen in bytecode:
`channel`, `equipmentno`, `equipmentNo`).

### 4.1 Registration / binding
```
POST /api/terminal/user/activateEquipment  {equipmentNo, ...}
POST /api/terminal/user/bindEquipment      {tab, equipmentNo, account, name, totalCapacity}
POST /api/terminal/user/unlink...          (E_EquipmentController: /terminal/equipment/unlink)
POST /api/equipment/bind/status            (auth)
```
DB: `e_equipment` (equipment_number, firmware_version, model),
`e_user_equipment` (binding user↔device), `e_equipment_authorize`
(authorization token with random, status N=authorizing/Y=done/Z=timeout —
this is the one-time device↔account linking).

### 4.2 Sync cycle — actual Manta sequence [CAPTURED from the real device, cleartext]

The following is the literal request sequence the Manta (Supernote A5 X2 Manta,
firmware `version:202407`, `equipmentNo: SN00000000000`) sent over the public
HTTP URL, captured in cleartext through the TLS box. This supersedes the earlier
bytecode inferences. Every request carries a `version:"202407"` field.

**Bootstrap + login (re-run on each app launch / reconnect):**
```
POST /api/file/query/server                          (first contact, server meta)
POST /api/terminal/equipment/unlink      {equipmentNo, version}
POST /api/official/user/check/exists/server {email, version}
POST /api/official/user/query/random/code {account, version}   → {randomCode, timestamp}
POST /api/official/user/account/login/equipment
     {account, equipment:3, equipmentNo, loginMethod:"2",
      password:<64-hex>, timestamp:<EXACT ts from random/code>, version}
     → {success, token(JWT), ...}
```
`equipment:3` = the Manta device type; `loginMethod:"2"` = password.

**Post-login bind + poll (authenticated, `x-access-token`):**
```
POST /api/terminal/user/bindEquipment
     {account, equipmentNo, flag:"1",
      label:["DOCUMENT/Document","NOTE/Note","NOTE/MyStyle","EXPORT","SCREENSHOT","INBOX"],
      name:"Supernote A5 X2 Manta", totalCapacity:"25319424", version}
POST /api/user/query                     (no body) → user profile (325B)
POST /api/file/query/summary/group  {page:0,size:0}
POST /api/file/query/summary/hash   {page:0,size:0}
POST /api/file/schedule/group/all   {maxResults:"200"}
POST /api/file/schedule/task/all    {maxResults:"200"}
```

**File sync (the core):**
```
POST /api/file/2/files/synchronous/start  {equipmentNo}
POST /api/file/2/files/list_folder
     {path:"/", recursive:true, equipmentNo}      ← full tree pull
POST /api/file/2/users/get_space_usage    {equipmentNo, version}
POST /api/file/3/files/query/by/path
     {path:"/NOTE/Note/<name>.note", equipmentNo}  ← per-file detail
POST /api/file/3/files/upload/apply
     {path, fileName, equipmentNo, size}            ← upload begin (V3 path!)
POST /api/file/2/files/synchronous/end    {equipmentNo, flag:"N"}
```

Key corrections vs the static analysis:
- **Upload is V3:** `/api/file/3/files/upload/apply` (and finish) — not the V2
  `/api/file/terminal/upload/*` I inferred. `list_folder` with `recursive:true`
  is how the device pulls the tree.
- **There is no separate `synchronous/compare` REST endpoint** (it 404s). The
  tree comes via `list_folder`; the diff/ops ride the socket.io channel.
- The device does start→work→end in a tight loop, repeating on each sync cycle.

**REST endpoints confirmed working (verified paths, F_FileLocalController base
`/api/file`):**
```
POST /api/file/2/files/synchronous/start   {equipmentNo}
     → {success:true, equipmentNo, synType:true}
POST /api/file/2/files/synchronous/end     {equipmentNo, flag}
     → {success:true, equipmentNo}
POST /api/file/2/users/get_space_usage     {equipmentNo}
     → {success:true, used:0, allocationVO:{tag:"individual",
        allocated:26096959488}, equipmentNo}
POST /api/file/capacity/query              {}
     → {success:true, usedCapacity:0, totalCapacity:26096959488}
POST /api/file/2/files/list_folder         {path, recursive, equipmentNo}
POST /api/3/files/query/by/path            {path, equipmentNo}
POST /api/3/files/upload/apply|finish      {path, fileName, size, ...}
POST /api/equipment/bind/status            {} → {success:true, bindStatus:false}
```

### 4.2b Firmware sync variants — discovered live against the real device (2026-09-22)

After deploying the service in production (Nextcloud 34 + companion container
behind a dedicated gateway host), the first real device sync (same Manta,
`SN00000000000`, firmware `202407`) exercised three endpoints that never
appeared in the original captures or bytecode and were silently answered by the
catch-all. Their absence produced the exact user-visible errors
**"digest sync failed"** and **"private cloud sync failed"** on the tablet —
both cleared once these were implemented:

**1. `POST /api/file/3/files/query_v3`** `{equipmentNo, id}`
Device queries a file by *server-side snowflake id* (the `880...` ids its
local DB still carries from the ORIGINAL vendor cloud). Response contract
(inferred from the `query/by/path_v3` sibling, verified accepted by firmware):
```json
{"success":true, ..., "equipmentNo":"SN...", "entriesVO":{...} | null}
```
`entriesVO` shape = the same VO as `query/by/path_v3`
(`tag/id/name/path_display/content_hash/size/lastUpdateTime/parent_path`).
**`entriesVO: null` for an unknown id is valid and means "server doesn't know
this file" → the device then uploads it.** This is the migration mechanism:
a fresh server (new id space) returns null for every legacy id and the
device re-pushes the full tree. Confirmed: first sync after cutover
re-uploaded all 22 items without user interaction.

**2. `POST /api/file/upload/apply/summary`** `{fileName:"<md5>.mark", ...}`
Upload-initiation for `.mark` sidecar files (annotation layers, one per
document; the `<md5>` is of the parent document content). Response contract =
**identical to `/api/file/3/files/upload/apply`** (bucketName/innerName/
authorization/fullUploadUrl/partUploadUrl/xAmzDate); the device then PUTs the
multipart body to `fullUploadUrl` exactly as for normal uploads. Implemented
as a route alias of upload/apply — accepted by firmware as-is.

**3. `POST /api/file/2/files/create_folder_v2`** `{path, autorename, equipmentNo}`
Sent (twice, back-to-back) before uploading into a folder that may not exist
server-side. Response contract (modeled on `query/by/path_v3`; verified
accepted): `{"success":true, ..., "entriesVO":{folder VO}}`. Must be
idempotent — the duplicate call on an existing folder must return the VO
(matched by path), not an error.

**Device-side ordering observed (single sync round):**
```
socket.io connect (sign handshake, mismatch accepted — see 4.3)
query_v3 × N            (digest comparison of every known id)
create_folder_v2        (target dirs)
upload/apply/summary    (per .mark)
upload/apply + oss PUT  (file bodies)
```

**Account/password behavior confirmed live:**
- The nonce login (`random/code` → SHA256(md5+code) → `login/equipment`)
  round-trips correctly against a stored MD5; timestamp must be the exact
  value returned by `random/code` (re-verified).
- The device retains **no recoverable password** — if lost, resetting the
  stored MD5 server-side (admin API `POST /admin/accounts/:id/password`)
  and re-typing the new password on the tablet is the only path.
- A device previously bound to the vendor cloud carries its old
  `uniqueMachineId` + account; both transfer unchanged to a replacement
  server.

**Ops notes for any reimplementation (hard-won):**
- PHP `Request::getHost()` and `OCP\Settings\ISection` do not exist in
  Nextcloud 34 (`getServerHost()` / `IIconSection` with `getIcon()`).
- `appinfo/routes.php` MUST wrap definitions in a `'routes'` key (a bare
  array registers nothing, silently — every route 404s).
- JSON POST bodies bind to *individual* controller parameters, not an
  `array $data` param.
- OCS endpoints return XML unless the client sends `Accept: application/json`.
- fpm `opcache.revalidate_freq=60` is per-worker: deploys appear
  inconsistent across workers for up to minutes; `kill -USR2 <fpm master>`
  flushes all workers at once.
- Repeated bogus-auth probes against a fail2ban-protected NC host will ban
  the source IP (including your own).

See `exapp/supernote-sync/src/api.js` for the reference implementations of
all three endpoints.

### 4.2c Delete + recycle bin — implemented (2026-12-07)

Until now every unimplemented route answered `{"success":true}` from the
catch-all, so deletes silently no-op'd: the official desktop client's
"Delete" did nothing against this server, and the Linux client's false
"cloud conflict" copies could not be removed. `exapp/supernote-sync/service`
now implements the vendor's delete surface (contracts from
`desktop/ANALYSIS.md` / `ENDPOINTS.md`, `F_FileLocalController`):

```
POST /api/file/3/files/delete_folder_v3 {equipmentNo, id}
     → file or folder (with its whole tree) moved to the `recycle` table;
       one DELETEFILE FILE-SYN op pushed per file; replies
       {success, equipmentNo, metadata:{tag,id,name,path_display}}
POST /api/file/delete {idList:[...], directoryId}   → many ids (idempotent)
POST /api/file/recycle/list/query {pageNo, pageSize}
     → {total, pageNo, recycleFileVOList:[{id, fileId, fileName, path,
        isFolder:"Y"|"N", size, contentHash, deleteTime, updateTime}]}
POST /api/file/recycle/revert {idList:[fileIds]}     → restore (same ids)
POST /api/file/recycle/delete {idList:[fileIds]}     → purge (WebDAV delete, best effort)
```
`revert`/`delete` accept the **fileIds** the listing carries (what the
official client sends) as well as bin row ids. Deleted content stays in
Nextcloud storage until purged, so a revert is metadata-only. Test:
`cd exapp/supernote-sync/service && node test/delete_test.js` (in-process,
temporary DB, no Nextcloud needed); the Linux client's own calls are
exercised by `cargo run -p sncloud --example recycle_probe -- <path>`.

### 4.2d To-do writes + move_v3 — implemented (2026-12-07), from the live log

The tablet's "private cloud sync failed" (second occurrence) was read
straight off the service log after a sync attempt: three routes it calls
were answered by the catch-all —

```
[unimplemented] POST /api/file/3/files/move_v3  {id, to_path:"/…/X_CONFLICT_<stamp>.pdf", autorename:false, equipmentNo}
[unimplemented] POST /api/file/schedule/group   {taskListId, title, createTime, lastModified, isDeleted, …}
[unimplemented] POST /api/file/schedule/task    {taskId, taskListId, title, status, importance, dueTime, completedTime,
                                                 isReminderOn, isDeleted, sort*, planerSort*, lastModified, …}
```
`move_v3` is the tablet's conflict resolution (it renames the cloud copy
to `*_CONFLICT_<stamp>*` before uploading its own). All three are now
implemented, plus `PUT`/`DELETE` on the to-do routes, real `group/all` /
`task/all` listings (tables `task_group`, `task`), `TASK-SYN {QUERY}`
pushes on every change, and WebDAV `MOVE` so storage follows a rename
(downloads resolve by path). Hardening from review: `to_path` is sanitised
(no `..`, no backslashes, redundant segments dropped) and the to-do upserts
refuse ids owned by another account. Tests: `node test/schedule_move_test.js`
(27 checks, uses the tablet's exact bodies), `node test/delete_test.js`.

Note on the gateway: right after a container restart some requests reached
the service with a **doubled** path (`/api/api/file/…`) and fell into the
catch-all — transient (only during the ~7 min after the restart, from one
client), consistent with the ExApp proxy re-registering; the tablet's own
requests arrived with the correct path.

### 4.2e Digests ("summaries") + the digest / to-do socket polls — implemented (2026-12-07)

With files and to-dos flowing, the tablet's next error was **"Digest sync
failed"**. Nothing showed up as `[unimplemented]`: the service had the
`summary` REST routes but (a) no handler for the device's socket poll
`42["digest"]` (the vendor server answers `42["digest","{…DIGEST-SYN…}"]`;
same for `42["to-do"]`), and (b) `add/summary` only registered the
handwriting `.mark` blob — it never stored the digest entity nor returned
its `id`. Now implemented, contracts = `AddSummaryDTO` / `UpdateSummaryDTO`
/ `SummaryVO`:

```
POST  /api/file/add/summary          digest entity (upsert by id|uniqueIdentifier) AND the .mark blob
PUT  /api/file/update/summary        {id, …fields}
DELETE /api/file/delete/summary      {id}                       (soft delete)
POST  /api/file/query/summary        {page,size,parentUniqueIdentifier,ids} → SummaryPage (summaryDOList; groups excluded)
POST  /api/file/query/summary/id     {ids}
POST  /api/file/query/summary/group  groups (summaries with isSummaryGroup "Y")
POST  /api/file/{add,update}/summary/group, DELETE /api/file/delete/summary/group
GET   /api/file/query/summary/tag → {summaryTagDOList}; add/update/delete summary/tag
socket: "digest" / "to-do" polls answered with the pending DIGEST-SYN / TASK-SYN
        envelope (empty data when nothing is pending); device DIGEST-SYN ops
        (ADD/UPDATE/DELETE with the entity fields) applied via `applyDigestOp`.
```
Tables `summary` (+ unique index on (user_id, unique_identifier)),
`summary_tag`. Tests: `node test/digest_test.js` (REST + the two socket
polls over a real websocket); the Linux client's own calls:
`cargo run -p sncloud --example digest_probe`.

### 4.3 socket.io layer — verified against the REAL Manta (cleartext pcap, 2026-08-25)

Server library is **netty-socketio (corundum) 2.0.3**. It serves BOTH engine.io v3
(socket.io v2.x) and v4, but **the Manta connects with EIO=3 (socket.io v2.x wire
protocol)** — this is what the real device sent, captured in cleartext:

```
GET /socket.io/?sign=<hmac>&random=<ms>&EIO=3&transport=websocket
    &type=<equipmentNo>&token=<JWT>   HTTP/1.1
    Upgrade: websocket
→ 101 Switching Protocols          (captured: resp_001_0.txt, 964B of frames)
```

**Auth is in the query string, NOT the socket handshake `40` packet** (verified):
- `token`  = the login JWT (same `x-access-token`)
- `sign`   = HmacSHA256 (base64) over the message, secret `K+5xFzxbnB1iSZWqmu3Etw==`
  (verified by `SignVerifierSocketIO`)
- `random` = client timestamp (ms) — pairs with `sign` for replay protection
- `type`   = the `equipmentNo` (e.g. `SN00000000000`)
- transport is websocket (Manta upgrades straight to WS; no long-poll first)

**Namespace = ROOT.** The Manta uses the root namespace (no `/ns`). Connecting to
`/`, `/_fileSocket_`, `/_todoSocket_` is rejected `Invalid namespace` (verified live).
So `/_fileSocket_`, `/_todoSocket_`, `/_digestSocket_` (+ prefixes `_file`,`_todo`,
`_digest`) are **Redis channel/key prefixes for routing, not socket.io namespaces**.
A reimplementation connects to root and carries those strings in payloads/Redis keys.

**Two socket servers** (both root-namespace, separate Netty pipelines):
```
18072 (socket.port)       file sync socket — the one the Manta connects to
18073 (socket.task.port)  task/todo/digest socket
```
Official nginx forwards only `/socket.io/`→18072; that's all the device needs.

**Keep-alive (verified in captured frames):** server pushes an event `ratta_ping`
and the client acks; raw frame seen: `32["ratta_ping","Received"]` (socket.io v2.x:
`3`=ACK, `2`=event → event-ack carrying `["ratta_ping","Received"]`). Engine-level
ping is EIO=3 `2`→`3` (pingInterval 5000, pingTimeout 25000 per `0{...}` open).

**socket.io v2.x (EIO=3) packet types** (what the Manta speaks — differs from v4):
```
0=CONNECT   1=DISCONNECT   2=EVENT   3=ACK   4=ERROR
```
(v4, which my probes also exercised, is 40/41/42/44/45 — the server accepts both,
but target the v2.x numbering to match the device.)

Event names (SocketIoConstant constant pool — exact; these are the socket.io
**event names** on the root namespace, further typed by `msgType` in the payload):
```
file socket (18072):  ADDFILE, ADDFOLDER, MODIFYFILE, MODIFYFOLDER, DELETEFILE,
                      DELETEFOLDER, COPYFILE, COPYFOLDER, MOVEFILE, MOVEFOLDER,
                      WAITING, STARTSYNC, QUERY, SORT
                      ("ADDFILE" is internally aliased "DOWNLOADFILE")
task/digest (18073):  EVENT_TODO, ADD_DIGEST, UPDATE_DIGEST, DELETE_DIGEST
keep-alive:           EVENT_RATTA_PING ("ratta_ping")
server/client role:   EVENT_FILE_SERVER, EVENT_FILE_CLIENT
msg types:            FILE-SYN, TASK-SYN, DIGEST-SYN
handshake framing:    ServerMessage / ClientMessage; "Received" ack constant
```
NOTE: sending a `42[<name>]` event to the live server with a dummy token produced no
ack or event — handlers validate the JWT/HMAC before acting (see §3.3). The exact
event→handler mapping must be confirmed from a real Manta session (see capture plan).
- Envelope: `{code, msg, timestamp, msgType: "FILE-SYN"|"TASK-SYN"|"DIGEST-SYN", data:[...]}`
  (SocketMessageData / SocketTaskMessageData / SocketDigestMessageData).
- File event payload (SocketIoMessageTemplate):
  `messageType, equipmentNo, fileType(FILE|FOLDE), id, newId, originalName,
   newName, md5, size, directoryId, goDirectoryId, originalPath, newPath, timestamp`
- Digest event payload (DigestMessageTemplate): messageType, dataType,
  equipmentNo, summaryGroupId, summaryId, fileId, name, userId,
  uniqueIdentifier, parentUniqueIdentifier, content, sourcePath, dataSource,
  sourceType, isSummaryGroup, description, tags, md5Hash, metadata,
  commentStr, commentHandwriteName, handwriteInnerName, handwriteMD5,
  creationTime, lastModifiedTime, isDeleted, createTime, updateTime.
- Direction model: server→client push for "file server" events
  (EVENT_FILE_SERVER) and client→server for EVENT_FILE_CLIENT; the web UI
  subscribes to the same namespaces to live-update.
- **Push mechanism [VERIFIED from service log, live Manta]:** on a sync event the
  server builds a `SocketIoMessageTemplate` and writes it into a **Redis queue**
  keyed by channel, then pushes to the connected socket on the next heartbeat:
  ```
  channel/fileChannelId = {userId}_fileSocket_{equipmentNo}_{random}
  fileUuid (queue key)  = {md5-of-userId}_{userId}_{equipmentNo}_file
  e.g. 1_fileSocket_SN00000000000_1787653659641
       -6680039658275254340_1_SN00000000000_file
  ```
  So the socket "channel" string IS the Redis key (this is where `_fileSocket_`
  lives). Offline messages persist in Redis (`SocketIOMessageRedisTemplate`
  `status/timestamp/data`) and are flushed on reconnect. A reimplementation must
  replicate: queue-per-device in Redis + heartbeat flush + reconnect catch-up.
- Keep-alive: `ratta_ping` event; handshake `ServerMessage`/`ClientMessage`
  framing; `Received` ack; `nextSyncToken` with timeout (`NextSyncToken timeout`
  error exists server-side).

### 4.4 Download URL construction [CRITICAL gotcha — verified by reproduction]

`POST /api/file/3/files/download_v3 {id, type:0}` → `{id, url, name,
path_display, content_hash, size, isPdf, isNote, isNewNote}` where
`url = {scheme}://{host}/api/oss/download?path=<b64(path_display)>&
signature=<64hex>&timestamp&nonce&pathId=1`.

- **host** = the request's `Host` header (so it is whatever address the
  device connected through — IP:port or domain).
- **scheme** = the request header **`X-Forwarded-Proto`**. If that header is
  absent the URL comes back **`null://...`** and the Manta's HTTP client
  rejects it → "Private Cloud Sync Failed". The upstream nginx MUST set
  `proxy_set_header X-Forwarded-Proto http|https` on the /api location.
- **port** is NOT included — the device fetches the URL on the standard
  port implied by the scheme (80/443). So the box must actually answer on
  port 80 (and/or 443), not just on a custom port. This is why the official
  box puts the server behind 80/443.
- The `/api/oss/download` handler verifies `signature = HMAC` over the
  path/timestamp/nonce (SignVerifier), decrypts the base64 `path`, and
  streams the file from disk (`LocalFileUtil`). Upload is the mirror:
  `upload/apply` → POST multipart to `/api/oss/upload?signature...` →
  `upload/finish`.
- Round trip verified end-to-end with the REAL Manta on 2026-08-25: 3 clean sync
  cycles; upload leg (upload/apply → POST /api/oss/upload → upload/finish) pushed
  5 device files (incl. a 183 KB .note) onto disk; download leg (download_v3 →
  GET /api/oss/download) pulled the 4 server-uploaded files back to the device.
  `f_file_action` op-log accumulated 17 A/D/U entries (cross-device convergence).
- .note on-disk format: binary container, magic header `noteSN_FILE_VER_` +
  8-hex version (device was `20260016`), then a `<MOD...` block. Treated as an
  opaque blob by the file layer (only md5/size matter for sync); notelib
  (§4.5) renders it to PDF for previews.

### 4.5 Sync semantics (from DB + code)
- Files identified by id; content by **MD5**; `f_user_file.terminal_file_edit_time`
  (bigint ms) tracks device-side mtime.
- `f_file_action` = append-only op log (A/D/U/R with path + new path + md5) —
  this is what makes cross-device convergence work.
- `f_file_his_sync` = per-device last-sync snapshot (file, dir, md5, sync_time,
  terminal_file_edit_time) → the compare step in `SynchronousUtil`.
- Deleted files → `sndata/recycle/` on disk + `f_recycle_file`.
- Storage layout on disk: `supernote_data/account/Supernote/{Document,EXPORT,INBOX,MyStyle,Note,SCREENSHOT}`
  + `supernote_data/digest`; physical name is `inner_name` ("ufile storage name",
  opaque server-chosen).
- One sync at a time per user ("A device is currently synchronizing...").
- Capacity: `f_capacity` per user (total/used).

### 4.5 notelib (note rendering sidecar)
- Closed-source C++/Qt6 binary (`/data/noteServer/noteServer`, NOT stripped,
  655 MB of libs), TCP listen port 6000 (env DEF_PORTNO_P), plus
  UPLOAD/DOWNLOAD work dirs.
- Protocol: text/JSON-ish messages with `busCode` (e.g. "DFQS"), `flag`
  (1 = produce PDF+mark merge), download URLs for .note/.mark/.pdf inputs,
  page count; server (Spring app) POSTs tasks, notelib curls the files,
  renders, uploads result (CurlHttpPost/CurlHttpDownload symbols).
- Tasks: producePDFbyNoteFile, producePNGbyNoteFile, producePDFbyMarkAndPdf,
  saveNotePagePic, checkNoteFileStatus, getNoteTotalPageNum.
- **You cannot rebuild this** from the binary; for a Nextcloud app you either
  (a) keep running Supernote's notelib image as a sidecar and speak its TCP
  protocol to it, or (b) drop .note rendering (sync .note files opaquely,
  render only for PDFs). Option (a) is feasible — the Spring app is the only
  speaker and its message format is visible in the Spring code, but it is the
  biggest single chunk of work.

## 5. Data model (48 tables, groups)

- `u_*` users/accounts: u_user (email, password[32], file_server,
  account_status), u_email_config, u_login_record, u_sensitive_record,
  u_data_migration_record, u_commonly_area (geo login stats).
- `e_*` devices: e_equipment, e_user_equipment, e_equipment_authorize,
  e_equipment_log, e_equipment_manual, e_equipment_warranty.
- `f_*` files: f_user_file, f_file_action, f_file_his_sync,
  f_file_server_change, f_recycle_file, f_share_record, f_sync_record,
  f_capacity, f_file_convert, f_terminal_file_convert, f_terminal_share_file.
- `t_*` summaries/digests & scheduled tasks: t_summary, t_summary_tag,
  t_schedule_task(+group/sort/recur), t_machine_id.
- `b_*` platform: b_dictionary (error code dict), b_reference (runtime params:
  EMAIL_CODE_TIME=5,5; FILE_TYPE whitelist; FILE_MAX; UPLOAD_MAX;
  MAX_ERR_COUNTS=6 ...), b_resource/b_role (admin RBAC), b_schedule_task,
  b_schedule_log.
- `s_*` logs.

Runtime parameters are served at
`POST /api/official/system/base/param` → paramList (verified live):
```
COPY_MAX=1000, DOWNLOAD_MAX_NUMBER=50, EMAIL_CODE_TIME=5,5,
FILE_MAX=1073741824, FILE_TYPE=otf,ttf,mark,note,read,epub,zz,tar.gz,ttc,
  eot,snstk,snbak,webp,spd,cbz,fb2,xps,dfont,woff,gz,apk,ppt,tif,tga,psd,
  jpeg,bmp,gif,png,jpg,doc,txt,rar,zip,xlsx,docx,pptx,rtf,chm,pdf,xls,
MAX_ERR_COUNTS=6, UPLOAD_MAX=500
```

## 6. Feasibility: Nextcloud app as the Supernote private cloud

### What the app must implement
| # | Component | Effort | Notes |
|---|-----------|--------|-------|
| 1 | REST API, exact paths & envelope | M | ~40 endpoints; copy the envelope + error codes (Manta shows errorMsg text). All under your app's public base URL. |
| 2 | Auth: RSA pubkey endpoint, password hash parity, JWT (same HS256 secret or your own — your own is fine, **as long as login works end-to-end**) | M | Manta only cares that login returns a token it can use; the JWT secret need not match Supernote's, but claims (userId, equipmentNo) must match what the endpoints expect. Simplest: reuse their secret so captured tokens stay valid. |
| 3 | Device binding + socket.io sync (3 namespaces, event names, envelope, HMAC) | L | socket.io v4 PHP/JS; message queue for offline catch-up; ratta_ping keepalive. This is the heart of it. |
| 4 | File store with MD5 + op log + per-device his_sync | M | Map to Nextcloud storage: files on disk with your `inner_name` layout; metadata in app tables (port the f_* schema 1:1 into the app's own DB tables — do NOT try to shoehorn into OC files table; the action-log sync model needs its own tables). |
| 5 | Upload/download with the apply/ftp/finish + download/url flow | S-M | presigned URLs pointing at the app. |
| 6 | notelib sidecar for .note→PDF/PNG | L | run Supernote's notelib image next to Nextcloud, implement the Spring→noteServer TCP bridge (busCode/flag/URLs). Or ship without it (Manta can still sync .note files; only server-side rendering/export is lost — check whether the Manta renders locally; it does for on-device reading, so loss is limited to web-viewing & share images). |
| 7 | Web UI (optional but strongly advised) | L | The official Vue UI is GPL-ish-licensed proprietary code — don't lift it. A minimal React/Vue file browser + login takes days. |
| 8 | Admin: mail config (RSA-enc password), register restriction, log level | S | |

### Why it's a real project and not a plugin
- It's a full backend service with its own state machine (op-log based
  multi-device sync), not a Nextcloud "provider". The app would be ~70%
  standalone microservice that happens to be installed/deployed via a
  Nextcloud app for SSO (OC user auth) and file access.
- Honest architecture recommendation: **Nextcloud app = thin front-end
  (login as OC user → mint Supernote-protocol JWT, WebDAV↔bridge, admin UI)**
  **+ a companion service (the protocol server)**. If you want, the companion
  can be a container; the app handles provisioning, TLS, users, and rendering
  the web file manager.
- Total realistic effort for a working single-user private cloud on
  existing hardware: **3–6 weeks part-time** (REST+auth+binding+REST sync
  first → Manta usable; socket.io live events + notelib after).
- Risks:
  * Firmware-to-firmware drift: Supernote ships new Chauvet versions; the
    protocol may gain fields (e.g. 25.12.17 added HTTPS auto-sync). Mitigation:
    keep the official stack running as an oracle and diff.
  * Password-hash parity for login (item 2). If you can't reproduce their
    exact hash of the RSA-decrypted password, logins from the Manta will fail.
    Empirical shortcut: run the official `supernote-service` login once to
    seed the hash into your DB (user registers on the oracle, you copy
    u_user row) — for a single-user setup this sidesteps hash reverse-engineering
    entirely. **Recommended.**
  * Obfuscated bytecode makes some internals (exact hash composition,
    nextSyncToken algorithm) only inferable; all of them are observable by
    capturing a real Manta↔server session (tcpdump/HTTP proxy) — plan a
    capture against your Manta before finalizing the sync comparator.

### Immediate next step (cheap & de-risking)
Point your Manta at a local run of the **official** stack (already running in
this workspace: `~/workspace/supernote/reverse/pc`, ports 19072/18072/19071),
do one full sync, and capture the traffic (mitmproxy + CA on the device, or
tcpdump if plaintext LAN). That gives you ground-truth request bodies for every
endpoint in §4 plus the exact socket.io frames — turning all [static] items
into verified ones before writing a single line of the Nextcloud app.

## 7. Artifacts in this workspace
- `reverse/svc/` — extracted image contents (nginx.conf, cloud/ Vue source, supernote-service.jar)
- `reverse/svc/jar/BOOT-INF/classes/com/ratta/**` — decompiled-able class files
- `reverse/supernotedb.sql` — official schema (48 tables)
- `reverse/schema_summary.json` — parsed schema
- `reverse/controllers.json` — controller → route map
- `reverse/notebook-x/noteServer` — notelib binary (unstripped)
- `reverse/pc/` — running official stack (docker compose)
- `reverse/smtp_sink.py` — SMTP sink used for the mail capture
- `exapp/supernote-sync/` — the working reimplementation:
  - `service/` (Node.js): full device-facing protocol server backed by
    Nextcloud WebDAV; per-account "write as the user" mapping with
    AES-GCM-encrypted app passwords; sqlite state in `supernote-sync-data`
    volume. Deployed in production as image `supernote-sync:1.1.0` behind
    `<gateway-host>` (device gateway, `/api` + `/socket.io` → service).
  - `app/` (PHP, NC 28–34): admin + personal settings panels; personal OCS
    API (`/ocs/v2.php/apps/supernote_sync/api/v1/personal`) mints
    filesystem-scoped app tokens and links device accounts to NC users.
  - `PROTOCOL.md` §4.2b documents the three endpoints discovered only via
    live production traffic (2026-09-22).
- Production deployment (example): NC fpm + host nginx;
  vhost `<gateway-host>` (Let's Encrypt) → `127.0.0.1:19080`; service on the
  `nextcloud` docker network (`http://supernote-sync:19080` for the app's
  status fetch). Credentials (JWT_SECRET,
  ADMIN_TOKEN, NC_STORAGE_PASSWORD, CRED_KEY) belong in the container
  environment — never in the repository.
