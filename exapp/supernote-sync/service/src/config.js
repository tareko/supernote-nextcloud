'use strict';
const path = require('path');

const cfg = {
  port: parseInt(process.env.PORT || '19080', 10),

  // --- Supernote protocol signing (from com.ratta.util.SignVerifier bytecode) ---
  // HMAC key used for socket signData + upload/download URL signatures.
  secretKey: process.env.SIGN_SECRET || 'K+5xFzxbnB1iSZWqmu3Etw==',
  // JWT signing secret — REQUIRED (no default). Generate with: openssl rand -hex 32
  jwtSecret: process.env.JWT_SECRET || '',
  jwtTtlSec: parseInt(process.env.JWT_TTL || String(7 * 24 * 3600), 10),

  // Explicit device-visible base URL (recommended in production; must be the
  // port the MANTA reaches, i.e. standard port with no suffix). Falls back to
  // deriving from request headers (original behavior) when unset.
  publicBaseUrl: process.env.PUBLIC_BASE_URL || '',

  // --- Storage: Nextcloud via WebDAV ---
  nc: {
    url: process.env.NC_URL || 'http://127.0.0.1:30080/remote.php/dav/files',
    user: process.env.NC_USER || 'supernote',
    pass: process.env.NC_STORAGE_PASSWORD || '',
  },

  // --- Local state (accounts, files, ops) ---
  dbFile: process.env.DB_FILE || path.join(__dirname, '..', 'data', 'supernote.db'),

  // --- Sync tuning (match original) ---
  pingIntervalMs: 5000,
  pingTimeoutMs: 25000,   // matches the captured original open frame
  nonceTtlSec: 300,
  maxErrCounts: parseInt(process.env.MAX_ERR_COUNTS || '6', 10),

  // Admin API token (required non-default in production; startup warns)
  adminToken: process.env.ADMIN_TOKEN || '',

  // Total capacity advertised to the device (24 GiB, as original default)
  allocated: 25927090176,
};

module.exports = cfg;
