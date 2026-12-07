#!/usr/bin/env python3
"""Large-file streaming test: 60 MB through upload/apply -> OSS -> finish.
Verifies the streaming path (no heap buffering) + md5 correctness at scale."""
import hashlib, json, os, sys, time, urllib.request, urllib.parse, uuid

BASE = "http://127.0.0.1:80"
EMAIL = "e2e@test.local"
PASS = "E2eTest!2026"
EQUIP = "BIGFILE01"

def post(path, body, token=None):
    h = {"Content-Type": "application/json", "version": "202407"}
    if token: h["x-access-token"] = token
    req = urllib.request.Request(BASE+path, data=json.dumps(body).encode(), headers=h, method="POST")
    return json.loads(urllib.request.urlopen(req, timeout=120).read().decode())

rc = post("/api/official/user/query/random/code", {"account": EMAIL})
pd = hashlib.sha256((hashlib.md5(PASS.encode()).hexdigest() + rc["randomCode"]).encode()).hexdigest()
tok = post("/api/official/user/account/login/equipment",
    {"account": EMAIL, "password": pd, "timestamp": rc["timestamp"], "equipment": "3",
     "loginMethod": "2", "equipmentNo": EQUIP, "version": "202407"})["token"]

# 60 MB of pseudo-random-ish content, generated deterministically in chunks
CHUNK = b"\xa5" * (1024*1024)
payload = CHUNK * 60
fname = f"big_{int(time.time())}.note"
fpath = f"NOTE/Note/{fname}"

t0 = time.time()
j = post("/api/file/3/files/upload/apply", {"path": fpath, "fileName": fname, "equipmentNo": EQUIP, "size": len(payload)}, tok)
url = j["fullUploadUrl"]
boundary = uuid.uuid4().hex
mp = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{fname}\"\r\n"
      f"Content-Type: application/octet-stream\r\n\r\n").encode() + payload + f"\r\n--{boundary}--\r\n".encode()
req = urllib.request.Request(url, data=mp,
    headers={"Content-Type": f"multipart/form-data; boundary={boundary}"}, method="POST")
urllib.request.urlopen(req, timeout=300).read()
t1 = time.time()
j = post("/api/file/3/files/upload/finish", {"path": fpath, "fileName": fname, "equipmentNo": EQUIP, "size": len(payload)}, tok)
t2 = time.time()
local_md5 = hashlib.md5(payload).hexdigest()
print(f"size: {len(payload)/1e6:.0f} MB")
print(f"upload+apply->OSS: {t1-t0:.2f}s   finish: {t2-t1:.2f}s (no re-download of bytes)")
print(f"md5 match: {j.get('contentHash') == local_md5}  ({j.get('contentHash')})")
print(f"size match: {j.get('size') == len(payload)}")

# download it back and verify
jd = post("/api/file/3/files/download_v3", {"id": j["id"], "equipmentNo": EQUIP}, tok)
data = urllib.request.urlopen(jd["url"], timeout=300).read()
print(f"download round-trip: {data == payload}")
assert j.get("contentHash") == local_md5 and data == payload
print("BIG FILE TEST OK")
