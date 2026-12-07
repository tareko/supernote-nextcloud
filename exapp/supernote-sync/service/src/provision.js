'use strict';
/**
 * Credential bridge between the Supernote account (password stored as hex
 * MD5 in our DB) and Nextcloud storage (WebDAV basic auth, needs the
 * plaintext app password).
 *
 * Model: the Nextcloud user + app password are set up by the admin / NC app
 * (see app/ — the "Supernote" settings page writes them). The device logs in
 * with that SAME password: our DB stores md5(plaintext), Nextcloud stores its
 * own hash of the plaintext. We never need the plaintext at login time, but we
 * DO need to be able to reach the user's files via WebDAV — so the service is
 * configured with the app password (env NC_PASS per deployment, or per-user
 * map) and verifies connectivity on first login.
 */
const webdav = require('./webdav');
const cfg = require('./config');

/**
 * Verify WebDAV access works for an account. Returns {ok, usedBytes} or
 * {ok:false, reason}. Non-fatal on failure: the device can still log in and
 * sync metadata; file transfers will fail with a clear error.
 */
async function verifyAccess(email) {
  try {
    const items = await webdav.listAll(email);
    return { ok: true, files: items.length };
  } catch (e) {
    console.warn(`[webdav] access check failed for ${email}: ${e.message}`);
    return { ok: false, reason: e.message };
  }
}

module.exports = { verifyAccess };
