'use strict';
/**
 * Minimal streaming WebDAV client for Nextcloud storage.
 *
 * Storage model (two modes per device account):
 *  - SHARED (fallback): the service account (NC_USER / NC_STORAGE_PASSWORD)
 *    holds every account's files under {NC_URL}/{NC_USER}/Supernote/{email}/...
 *  - MAPPED ("write as the user"): the account row carries nc_user +
 *    nc_pass_enc (an NC app password) + nc_path; files go directly into
 *    {NC_URL}/{nc_user}/{nc_path}/... — the user's own space.
 *
 * Performance notes:
 * - keep-alive agent (one TCP connection pool, not per-request)
 * - PUT/GET stream (no full-file buffering in the service)
 * - verified directory paths are cached per tenant (no re-MKCOL per upload)
 */
const http = require('http');
const https = require('https');
const axios = require('axios');
const cfg = require('./config');

const agent = new (/^https:/i.test(cfg.nc.url) ? https : http).Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 16,
});

/** Account resolver injected at startup (store + crypto) to avoid a cycle. */
let resolveAccount = null;
function setAccountResolver(fn) { resolveAccount = fn; }

const sharedClient = axios.create({
  baseURL: `${cfg.nc.url}/${encodeURIComponent(cfg.nc.user)}/Supernote`,
  auth: { username: cfg.nc.user, password: cfg.nc.pass },
  maxRedirects: 5,
  validateStatus: () => true,
  timeout: 120000,
  httpAgent: agent,
  httpsAgent: /^https:/i.test(cfg.nc.url) ? agent : undefined,
  maxBodyLength: Infinity,
  maxContentLength: Infinity,
});

const mappedClients = new Map(); // nc_user -> axios instance

function mappedClient(ncUser, ncPass) {
  let c = mappedClients.get(ncUser);
  if (c) return c;
  c = axios.create({
    baseURL: `${cfg.nc.url}/${encodeURIComponent(ncUser)}`,
    auth: { username: ncUser, password: ncPass },
    maxRedirects: 5,
    validateStatus: () => true,
    timeout: 120000,
    httpAgent: agent,
    httpsAgent: /^https:/i.test(cfg.nc.url) ? agent : undefined,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });
  mappedClients.set(ncUser, c);
  return c;
}

function dropMappedClient(ncUser) { mappedClients.delete(ncUser); }

/**
 * Context for a device account: { http, root, markerUser, rootPath } where
 * root = raw path inside the client's baseURL space, e.g.
 *   shared: root = 'alice@x.org'  (under .../Supernote)
 *   mapped: root = nc_path ('Supernote' default) directly in the user's space
 */
function ctxFor(email) {
  const acc = resolveAccount ? resolveAccount(String(email).toLowerCase()) : null;
  if (acc && acc.nc_user && acc.nc_pass_enc) {
    const pass = require('./crypto').decSecret(acc.nc_pass_enc);
    if (pass) {
      return {
        http: mappedClient(acc.nc_user, pass),
        root: (acc.nc_path || 'Supernote').replace(/^\/|\/$/g, ''),
        mapped: true, ncUser: acc.nc_user,
      };
    }
    console.warn(`[webdav] mapping for ${email}: unreadable credential, falling back to shared storage`);
  }
  return { http: sharedClient, root: String(email).toLowerCase(), mapped: false, ncUser: cfg.nc.user };
}

/** Encode a slash-separated path: one encodeURIComponent per segment. */
function enc(p) {
  return p.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

/** Raw (unencoded) full path relative to the client baseURL. */
function tenantPath(email, relPath) {
  const ctx = ctxFor(email);
  return relPath ? `${ctx.root}/${relPath}` : ctx.root;
}

// ---- verified-directory cache: Set of raw full paths known to exist ----
// Keys are prefixed with the owning user so mapped/shared paths never collide.
const dirCache = new Set();

async function mkdirs(email, full, { skipCache = false } = {}) {
  const ctx = ctxFor(email);
  const segs = full.split('/').filter(Boolean);
  let cur = '';
  for (const s of segs) {
    cur += (cur ? '/' : '') + s;
    const key = ctx.ncUser + '\u0000' + cur;
    if (!skipCache && dirCache.has(key)) continue;
    const r = await ctx.http.request({ method: 'MKCOL', url: '/' + enc(cur) });
    if (r.status >= 500) throw new Error(`MKCOL ${cur} -> ${r.status}`);
    // 201 created / 405 exists / other 4xx (e.g. race) — treat as present
    dirCache.add(key);
  }
}

async function ensureRoot() {
  const r = await sharedClient.request({ method: 'MKCOL', url: '/' });
  // 201 created, 405 exists, anything else = fatal
  if (r.status >= 400 && r.status !== 405) {
    throw new Error(`MKCOL Supernote root -> ${r.status}`);
  }
  dirCache.add(cfg.nc.user + '\u0000');
}

/** PUT a stream (or Buffer) — returns etag if provided. */
async function putStream(email, relPath, bodyStream, contentLength) {
  const ctx = ctxFor(email);
  const full = tenantPath(email, relPath);
  const i = full.lastIndexOf('/');
  if (i > 0) {
    const dir = full.slice(0, i);
    const key = ctx.ncUser + '\u0000' + dir;
    if (!dirCache.has(key)) await mkdirs(email, dir);
  }
  const headers = { 'Content-Type': 'application/octet-stream' };
  if (contentLength != null) headers['Content-Length'] = contentLength;
  const r = await ctx.http.request({
    method: 'PUT', url: '/' + enc(full), data: bodyStream, headers,
  });
  if (![201, 204].includes(r.status)) {
    dirCache.delete(ctx.ncUser + '\u0000' + full.slice(0, full.lastIndexOf('/'))); // cache may be stale
    throw new Error(`PUT ${full} -> ${r.status} ${r.data ? String(r.data).slice(0, 120) : ''}`);
  }
  return r.headers && r.headers.etag;
}

/** Convenience: PUT a Buffer. */
async function put(email, relPath, buf) {
  return putStream(email, relPath, buf, buf.length);
}

/** GET as a stream: returns { stream, status } — caller pipes/consumes. */
async function getStream(email, relPath) {
  const ctx = ctxFor(email);
  const full = tenantPath(email, relPath);
  const r = await ctx.http.request({
    method: 'GET', url: '/' + enc(full), responseType: 'stream',
  });
  return { status: r.status, stream: r.data };
}

/** Convenience: GET fully buffered (small files / hashing). */
async function get(email, relPath) {
  const { status, stream } = await getStream(email, relPath);
  if (status === 404) return null;
  if (status !== 200) throw new Error(`GET ${tenantPath(email, relPath)} -> ${status}`);
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return Buffer.concat(chunks);
}

async function del(email, relPath) {
  const ctx = ctxFor(email);
  const f = tenantPath(email, relPath);
  const r = await ctx.http.request({ method: 'DELETE', url: '/' + enc(f) });
  if (r.status !== 404 && r.status >= 400) {
    throw new Error(`DELETE ${f} -> ${r.status}`);
  }
  dirCache.delete(ctx.ncUser + '\u0000' + f.slice(0, f.lastIndexOf('/')));
}

/** MOVE a stored object (server-side rename/move). 404 is tolerated. */
async function move(email, from, to) {
  const ctx = ctxFor(email);
  const src = tenantPath(email, from);
  const dst = tenantPath(email, to);
  await mkdirs(email, dst.slice(0, dst.lastIndexOf('/')));
  // RFC 4918 Destination: percent-encoded absolute path rooted at the DAV
  // base. It must include the baseURL path (/remote.php/dav/files/<user>) —
  // a bare "/<path>" is rejected by Sabre as outside /remote.php/dav/.
  const basePath = (() => {
    try { return new URL(ctx.http.defaults.baseURL).pathname.replace(/\/$/, ''); }
    catch { return ''; }
  })();
  const destination = (basePath === '/' ? '' : basePath) + '/' + enc(dst);
  const r = await ctx.http.request({
    method: 'MOVE', url: '/' + enc(src),
    headers: { Destination: destination, Overwrite: 'F' },
  });
  if (r.status !== 404 && r.status >= 400) {
    throw new Error(`MOVE ${src} -> ${dst}: ${r.status}`);
  }
  return r.status;
}

async function listAll(email) {
  const ctx = ctxFor(email);
  const root = enc(ctx.root);
  const body = `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:"><D:prop>
  <D:resourcetype/><D:getcontentlength/><D:getlastmodified/>
</D:prop></D:propfind>`;
  const r = await ctx.http.request({
    method: 'PROPFIND', url: '/' + root, headers: { Depth: 'infinity' }, data: body,
  });
  if (r.status === 404) return [];
  if (r.status !== 207) throw new Error(`PROPFIND -> ${r.status}`);
  const xml = typeof r.data === 'string' ? r.data : r.data.toString('utf8');
  const items = [];
  const re = /<(?:[Dd])?:?response>([\s\S]*?)<\/(?:[Dd])?:?response>/g;
  let m;
  const marker = `/${encodeURIComponent(ctx.ncUser)}/${root}/`;
  while ((m = re.exec(xml))) {
    const block = m[1];
    const href = (block.match(/<(?:[Dd])?:?href>([\s\S]*?)<\/(?:[Dd])?:?href>/) || [])[1];
    if (!href) continue;
    const isDir = /<(?:[Dd])?:?collection\s*\/?>/.test(block);
    const size = (block.match(/<(?:[Dd])?:?getcontentlength>(\d+)<\/(?:[Dd])?:?getcontentlength>/) || [])[1];
    const lm = (block.match(/<(?:[Dd])?:?getlastmodified>([\s\S]*?)<\/(?:[Dd])?:?getlastmodified>/) || [])[1];
    let p = decodeURIComponent(href);
    const ai = p.indexOf(marker);
    p = ai >= 0 ? p.slice(ai + marker.length) : p;
    p = p.replace(/^\//, '').replace(/\/$/, '');
    if (p === '') continue;
    items.push({
      path: p, isDir,
      size: size ? parseInt(size, 10) : 0,
      mtimeMs: lm ? Date.parse(lm) : 0,
    });
  }
  return items;
}

module.exports = {
  put, putStream, get, getStream, del, move, listAll, ensureRoot,
  setAccountResolver, dropMappedClient,
};
