'use strict';
const crypto = require('crypto');
const cfg = require('./config');

const md5 = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');
const sha256Hex = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * Socket upload/download URL signature:
 *   signData(data) = base64(HMAC-SHA256(secretKey, data)) with all non-alphanumerics
 *   stripped. (com.ratta.util.SignVerifier.signData bytecode.)
 */
function signData(data) {
  const mac = crypto.createHmac('sha256', cfg.secretKey).update(data, 'utf8').digest();
  return mac.toString('base64').replace(/[^a-zA-Z0-9]/g, '');
}

/**
 * generateSignature(data, timestamp, nonce, id) = sha256Hex(data + timestamp + nonce + id + secretKey)
 * Used to sign upload/download URLs (pathId = numeric file id).
 */
function generateSignature(data, timestamp, nonce, id) {
  return sha256Hex(`${data}${timestamp}${nonce}${id}${cfg.secretKey}`);
}

/**
 * generateDownloadSignature(data, timestamp, nonce) = sha256Hex(data + timestamp + nonce + secretKey)
 */
function generateDownloadSignature(data, timestamp, nonce) {
  return sha256Hex(`${data}${timestamp}${nonce}${cfg.secretKey}`);
}

const uuid = () => crypto.randomUUID();
const now = () => Date.now();

/**
 * AES-256-GCM encryption for stored per-account NC app passwords.
 * Key: hex-encoded 32 bytes from env CRED_KEY. If unset, mapping credentials
 * are refused (fail closed rather than storing plaintext).
 */
function credCipher() {
  const k = process.env.CRED_KEY || '';
  if (!/^[0-9a-f]{64}$/i.test(k)) return null;
  return crypto.createCipheriv === null ? null : Buffer.from(k, 'hex');
}

function encSecret(plaintext) {
  const key = credCipher();
  if (!key) throw new Error('CRED_KEY not configured (64 hex chars required)');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(String(plaintext), 'utf8'), c.final()]);
  const tag = c.getAuthTag();
  return iv.toString('base64') + ':' + tag.toString('base64') + ':' + ct.toString('base64');
}

function decSecret(blob) {
  if (!blob) return null;
  const key = credCipher();
  if (!key) throw new Error('CRED_KEY not configured');
  const [ivB, tagB, ctB] = String(blob).split(':');
  if (!ivB || !tagB || !ctB) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB, 'base64'));
    d.setAuthTag(Buffer.from(tagB, 'base64'));
    return Buffer.concat([d.update(Buffer.from(ctB, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null; // wrong key or tampered
  }
}

module.exports = { md5, sha256Hex, signData, generateSignature, generateDownloadSignature, uuid, now, encSecret, decSecret };
