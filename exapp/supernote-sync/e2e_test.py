#!/usr/bin/env python3
"""End-to-end test: replay the full Manta sync sequence against the
Nextcloud-backed protocol service (gateway on :80).

  health -> random/code -> login/equipment -> user/query
  -> list_folder -> upload/apply -> OSS upload -> upload/finish
  -> list_folder (verify) -> download_v3 -> GET download URL
  -> socket.io handshake + connect + ratta_ping ack
  -> sync end
"""
import hashlib, json, os, socket, struct, sys, time, urllib.request, urllib.parse, uuid

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:80"
EMAIL = sys.argv[2] if len(sys.argv) > 2 else "device@example.com"
PASS = sys.argv[3] if len(sys.argv) > 3 else "SnCapture!2026"
EQUIP = "TESTEQUIP0001"
SIGN_SECRET = b"K+5xFzxbnB1iSZWqmu3Etw=="

def post(path, body, token=None, raw=None):
    h = {"Content-Type": "application/json", "version": "202407"}
    if token:
        h["x-access-token"] = token
    data = raw if raw is not None else json.dumps(body).encode()
    if raw is not None:
        h.pop("Content-Type", None)
    req = urllib.request.Request(BASE + path, data=data, headers=h, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")

def get(path, token=None, raw_out=False):
    url = path if path.startswith("http") else BASE + path
    h = {"version": "202407"}
    if token:
        h["x-access-token"] = token
    req = urllib.request.Request(url, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            data = r.read()
            return r.status, data if raw_out else data.decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        data = e.read()
        return e.code, data if raw_out else data.decode("utf-8", "replace")

def jload(s):
    try:
        return json.loads(s)
    except Exception:
        return {"_raw": s[:200]}

PASS_COUNT = 0
FAIL_COUNT = 0
def check(name, cond, detail=""):
    global PASS_COUNT, FAIL_COUNT
    mark = "PASS" if cond else "FAIL"
    if cond:
        PASS_COUNT += 1
    else:
        FAIL_COUNT += 1
    print(f"  [{mark}] {name}  {detail[:120]}")
    return cond

# ---- 1. health (through gateway -> service) ----
print("== 1. health via gateway ==")
s, b = get("/healthz")
check("healthz", s == 200 and "ok" in b, b[:80])

# create a dedicated test account (admin API)
import urllib.request as _ur
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "")
def admin(path, body=None):
    h = {"X-Admin-Token": ADMIN_TOKEN, "Content-Type": "application/json"}
    data = json.dumps(body).encode() if body is not None else b""
    req = _ur.Request(BASE + path, data=data, headers=h, method="POST" if body is not None else "GET")
    try:
        with _ur.urlopen(req, timeout=10) as r:
            return r.status, r.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()
s, b = admin("/admin/accounts", {"email": "e2e@test.local", "password": "E2eTest!2026", "name": "E2E"})
j = jload(b)
check("admin create account", j.get("success") is True, b[:100])
EMAIL = "e2e@test.local"
PASS = "E2eTest!2026"

# ---- 2. login ----
print("== 2. login sequence ==")
s, b = post("/api/official/user/query/random/code", {"account": EMAIL, "version": "202407"})
j = jload(b)
check("random/code", j.get("success") and j.get("randomCode") and j.get("timestamp"), b[:100])
rc, ts = j.get("randomCode"), j.get("timestamp")
md5pass = hashlib.md5(PASS.encode()).hexdigest()
pd = hashlib.sha256((md5pass + rc).encode()).hexdigest()
s, b = post("/api/official/user/account/login/equipment",
            {"account": EMAIL, "password": pd, "timestamp": ts,
             "equipment": "3", "loginMethod": "2", "browser": "Manta",
             "equipmentNo": EQUIP, "language": "en", "version": "202407"})
j = jload(b)
check("login", j.get("success") and j.get("token"), b[:100])
tok = j.get("token")

# wrong password must fail
s, b = post("/api/official/user/query/random/code", {"account": EMAIL})
j = jload(b); rc2, ts2 = j.get("randomCode"), j.get("timestamp")
bad = hashlib.sha256((hashlib.md5(b"WRONG").hexdigest() + rc2).encode()).hexdigest()
s, b = post("/api/official/user/account/login/equipment",
            {"account": EMAIL, "password": bad, "timestamp": ts2, "equipment": "3",
             "loginMethod": "2", "browser": "Manta", "equipmentNo": EQUIP, "language": "en"})
check("wrong password rejected", jload(b).get("success") is False, b[:80])

# timestamp lock: fresh nonce ts, but send a DIFFERENT ts in login
s, b = post("/api/official/user/query/random/code", {"account": EMAIL})
j = jload(b); rc3 = j.get("randomCode")
pd3 = hashlib.sha256((md5pass + rc3).encode()).hexdigest()
s, b = post("/api/official/user/account/login/equipment",
            {"account": EMAIL, "password": pd3, "timestamp": int(j.get("timestamp")) + 1,
             "equipment": "3", "loginMethod": "2", "browser": "Manta", "equipmentNo": EQUIP, "language": "en"})
check("timestamp lock enforced", jload(b).get("success") is False, b[:80])

# ---- 3. user query ----
print("== 3. user query ==")
s, b = post("/api/user/query", {}, tok)
j = jload(b)
check("user/query", j.get("success") and j.get("email") == EMAIL, b[:100])

# ---- 4. upload round trip ----
print("== 4. upload round trip ==")
note_bytes = b"noteSN_FILE_VER_20260016" + b"X" * 4096
fname = f"e2e_test_{int(time.time())}.note"
fpath = f"NOTE/Note/{fname}"
s, b = post(f"/api/file/3/files/upload/apply?channel=manta",
            {"path": fpath, "fileName": fname, "equipmentNo": EQUIP, "size": len(note_bytes)}, tok)
j = jload(b)
check("upload/apply", j.get("success") and "fullUploadUrl" in json.dumps(j), b[:150])
full_url = j.get("fullUploadUrl")
# fullUploadUrl is relative or absolute with signed query
if full_url.startswith("/"):
    full_url = BASE + full_url
# multipart POST the file
boundary = uuid.uuid4().hex
mp = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{fname}\"\r\n"
      f"Content-Type: application/octet-stream\r\n\r\n").encode() + note_bytes + f"\r\n--{boundary}--\r\n".encode()
req = urllib.request.Request(full_url, data=mp,
                             headers={"Content-Type": f"multipart/form-data; boundary={boundary}"},
                             method="POST")
with urllib.request.urlopen(req, timeout=60) as r:
    check("OSS upload", r.status in (200, 201), f"status={r.status}")
s, b = post(f"/api/file/3/files/upload/finish?channel=manta",
            {"path": fpath, "fileName": fname, "equipmentNo": EQUIP, "size": len(note_bytes)}, tok)
j = jload(b)
check("upload/finish", j.get("success"), b[:120])
md5_expected = hashlib.md5(note_bytes).hexdigest()
check("finish md5 matches", j.get("contentHash") == md5_expected, f"got {j.get('contentHash')}")

# ---- 5. list folder ----
print("== 5. list folder ==")
s, b = post(f"/api/file/2/files/list_folder?channel=manta",
            {"path": "NOTE/Note", "recursive": False, "equipmentNo": EQUIP}, tok)
j = jload(b)
files = j.get("entries") or j.get("files") or j.get("fileList") or []
names = [f.get("name") or f.get("fileName") for f in files]
check("list_folder sees note", fname in names, str(names)[:150])

# ---- 6. download ----
print("== 6. download ==")
# find the id from list_folder
fid = next((f.get("id") for f in files if (f.get("name") or f.get("fileName")) == fname), None)
s, b = post(f"/api/file/3/files/download_v3?channel=manta",
            {"id": fid, "equipmentNo": EQUIP}, tok)
j = jload(b)
dl = j.get("url")
check("download_v3 url", bool(dl), b[:150])
if dl and dl.startswith("/"):
    dl = BASE + dl
s, data = get(dl, raw_out=True)
check("download bytes", s == 200 and data == note_bytes, f"status={s} len={len(data)}")

# ---- 7. socket.io ----
print("== 7. socket.io v3 handshake ==")
from urllib.parse import urlparse
pu = urlparse(BASE)
host, port = pu.hostname, pu.port or 80
random_code = "abc123"
sign = "fakesignature"
s = socket.create_connection((host, port), timeout=10)
req_line = (f"GET /socket.io/?EIO=3&transport=websocket&token={urllib.parse.quote(tok or '')}"
            f"&random={random_code}&sign={sign}&type=file HTTP/1.1\r\n"
            f"Host: {host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            f"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n")
s.sendall(req_line.encode())
resp = b""
while b"\r\n\r\n" not in resp:
    chunk = s.recv(4096)
    if not chunk:
        break
    resp += chunk
head = resp.decode("latin-1")
check("ws 101 upgrade", "101" in head.split("\r\n")[0], head.split("\r\n")[0])
# allow the server to flush the open (0{...}) + connect (40) frames
time.sleep(1.0)
try:
    resp2 = s.recv(65536)
    if resp2:
        resp += resp2
except socket.timeout:
    pass
# read first two frames: 0{...} (open) and 40 (connect)
buf = resp.split(b"\r\n\r\n", 1)[1]
def read_ws(s, buf):
    frames = []
    while True:
        if len(buf) < 2:
            break
        b0, b1 = buf[0], buf[1]
        fin = b0 & 0x80
        opcode = b0 & 0x0F
        masked = b1 & 0x80
        ln = b1 & 0x7F
        idx = 2
        if ln == 126:
            if len(buf) < 4:
                break
            ln = struct.unpack(">H", buf[2:4])[0]; idx = 4
        elif ln == 127:
            if len(buf) < 10:
                break
            ln = struct.unpack(">Q", buf[2:10])[0]; idx = 10
        if masked:
            if len(buf) < idx + 4 + ln:
                break
            mask = buf[idx:idx+4]; idx += 4
        else:
            mask = None
        if len(buf) < idx + ln:
            break
        payload = buf[idx:idx+ln]
        if mask:
            payload = bytes(c ^ mask[i % 4] for i, c in enumerate(payload))
        buf = buf[idx+ln:]
        frames.append((opcode, payload))
    return frames, buf
frames, buf = read_ws(s, buf)
texts = [f[1].decode("utf-8", "replace") for f in frames if f[0] == 1]
print("   server frames:", texts[:4])
check("engine.io open", any(t.startswith("0") and "sid" in t for t in texts))
check("namespace connect", any(t.startswith("40") for t in texts))
# send engine ping (2) + ratta_ping, expect pong (3) + ratta ack
# client->server websocket frames MUST be masked (RFC 6455)
def ws_send(sock, payload: str):
    data = payload.encode()
    mask = b"\x01\x02\x03\x04"
    masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
    if len(data) < 126:
        hdr = bytes([0x81, 0x80 | len(data)])
    else:
        hdr = bytes([0x81, 0x80 | 126]) + struct.pack(">H", len(data))
    sock.sendall(hdr + mask + masked)
ws_send(s, "2")
time.sleep(0.5)
ws_send(s, '42["ratta_ping"]')
time.sleep(1.0)
resp2 = s.recv(65536)
frames2, _ = read_ws(s, resp2.split(b"\r\n\r\n", 1)[1] if b"\r\n\r\n" in resp2 else resp2)
texts2 = [f[1].decode("utf-8", "replace") for f in frames2 if f[0] == 1]
print("   after ping:", texts2[:4])
check("pong to engine ping", any(t == "3" for t in texts2))
check("ratta_ping ack", any(t.startswith("42") and "ratta_ping" in t for t in texts2))
s.close()

# ---- 8. sync end ----
print("== 8. sync cycle bookends ==")
s, b = post(f"/api/file/2/synchronous/start?channel=manta", {"equipmentNo": EQUIP}, tok)
check("synchronous/start", jload(b).get("success") is True, b[:80])
s, b = post(f"/api/file/2/synchronous/end?channel=manta", {"equipmentNo": EQUIP}, tok)
check("synchronous/end", jload(b).get("success") is True, b[:80])

print()
print(f"RESULT: {PASS_COUNT} passed, {FAIL_COUNT} failed")
sys.exit(0 if FAIL_COUNT == 0 else 1)
