'use strict';
const http = require('http');
const express = require('express');
const cfg = require('./config');
const store = require('./store');
const { router } = require('./api');
const push = require('./push');
const webdav = require('./webdav');

// Per-account WebDAV mode: resolve the account row (with NC mapping) by email.
webdav.setAccountResolver((email) => store.q.getAccountByEmail.get(email) || null);

// Ensure the default account exists (Manta already has credentials for it).
function ensureDefaultAccount() {
  const email = process.env.DEFAULT_ACCOUNT_EMAIL || '';
  const name = process.env.DEFAULT_ACCOUNT_NAME || '';
  if (!email) return; // nothing to seed unless the admin asks for it
  const crypto = require('crypto');
  const { md5 } = require('./crypto');
  // If we know the MD5 stored by the original server, reuse it EXACTLY:
  // the device hashes sha256(md5(plaintext)+nonce), so the stored hash must
  // match what the device's password produces — we may not know the plaintext.
  // No credentials are baked in: supply DEFAULT_ACCOUNT_PASS_MD5 (preferred, so
  // the device's existing password keeps working) or DEFAULT_ACCOUNT_PASS.
  const stored = process.env.DEFAULT_ACCOUNT_PASS_MD5
    || (process.env.DEFAULT_ACCOUNT_PASS ? md5(process.env.DEFAULT_ACCOUNT_PASS) : '');
  if (!stored) {
    console.warn(`[init] DEFAULT_ACCOUNT_EMAIL set but no password given — not seeding ${email}`);
    return;
  }
  const existing = store.q.getAccountByEmail.get(email);
  if (existing) {
    if (existing.password !== stored) {
      store.db.prepare('UPDATE account SET password = ? WHERE id = ?').run(stored, existing.id);
      console.log(`[init] refreshed password hash for ${email}`);
    }
    return;
  }
  const uniqueMachineId = process.env.DEFAULT_UNIQUE_MACHINE_ID
    || crypto.randomBytes(16).toString('base64url').replace(/[^a-zA-Z0-9]/g, '').slice(0, 32);
  store.q.insertAccount.run(email, name, stored, uniqueMachineId, String(cfg.allocated), Date.now());
  console.log(`[init] seeded default account ${email}`);
}

function warnOnInsecureConfig() {
  const problems = [];
  if (!cfg.adminToken) problems.push('ADMIN_TOKEN unset: /admin API is DISABLED');
  else if (cfg.adminToken.length < 16) problems.push('ADMIN_TOKEN is short: use at least 16 random chars before exposing beyond localhost');
  if (!cfg.nc.pass) problems.push('NC_STORAGE_PASSWORD unset: storage writes will fail');
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET === 'supernote-nc-jwt-dev') {
    problems.push('JWT_SECRET is default/unset');
  }
  for (const p of problems) console.warn(`[config] ${p}`);
}

function main() {
  // fail fast: without a JWT secret every device request would 401
  if (!cfg.jwtSecret) {
    console.error('[fatal] JWT_SECRET is required (generate one with: openssl rand -hex 32)');
    process.exit(1);
  }
  ensureDefaultAccount();
  warnOnInsecureConfig();

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    // CORS (device is a native app; web tests may call cross-origin)
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST, PUT, GET, OPTIONS, DELETE');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, x-access-token, channel, equipmentno, version, language');
    res.setHeader('Access-Control-Max-Age', '3600');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.get('/healthz', (req, res) => res.json({ ok: true, uptime: process.uptime() }));
  app.use(router);

  const server = http.createServer(app);
  push.start(server);

  server.listen(cfg.port, '0.0.0.0', async () => {
    console.log(`[supernote-sync] REST + socket.io listening on :${cfg.port}`);
    console.log(`[supernote-sync] Nextcloud storage: ${cfg.nc.url} (user ${cfg.nc.user})`);
    if (cfg.publicBaseUrl) console.log(`[supernote-sync] public base URL: ${cfg.publicBaseUrl}`);
    try {
      await webdav.ensureRoot();
      console.log(`[supernote-sync] NC Supernote/ root ready`);
    } catch (e) {
      console.error(`[supernote-sync] NC storage NOT ready: ${e.message}`);
    }
  });

  // graceful shutdown: close sockets before exiting
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      console.log(`[supernote-sync] ${sig}, shutting down`);
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    });
  }
}

main();
