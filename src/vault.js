import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { db } from './db.js';

// Saved job-site logins, encrypted on this computer with AES-256-GCM under a
// key derived (scrypt) from a passphrase only you know. The key lives in
// memory while the vault is unlocked and is never written to disk. Passwords
// never leave this module except to be typed into the matching site.

db.exec(`
  CREATE TABLE IF NOT EXISTS vault_meta (
    -- params: the scrypt cost used, as JSON; empty means the original cost.
    id INTEGER PRIMARY KEY CHECK (id = 1),
    salt BLOB NOT NULL,
    verifier BLOB NOT NULL,
    params TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    host TEXT NOT NULL UNIQUE,
    secret BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
`);

if (!db.prepare('PRAGMA table_info(vault_meta)').all().some((column) => column.name === 'params')) {
  db.exec("ALTER TABLE vault_meta ADD COLUMN params TEXT NOT NULL DEFAULT ''");
}

const VERIFY_TEXT = 'proofloop-vault-v1';
// New vaults use OWASP's scrypt cost (N=2^17); older vaults keep the cost they were made with.
const SCRYPT = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const LEGACY_SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
let key = null;
let lockTimer = null;
let idleMinutesSetting = 30;

function encrypt(plain, withKey = key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', withKey, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function decrypt(blob, withKey = key) {
  const data = Buffer.from(blob);
  const decipher = createDecipheriv('aes-256-gcm', withKey, data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

/** Normalises a site to the host a login belongs to (no scheme, path or www). */
export function normaliseHost(value) {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('Enter the site, like greenhouse.io or careers.example.com');
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (url.username || url.password) throw new Error('Leave the login out of the site address');
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (!host.includes('.') && host !== 'localhost') throw new Error(`"${raw}" is not a site address`);
  return host;
}

export function vaultStatus() {
  const meta = db.prepare('SELECT id FROM vault_meta WHERE id = 1').get();
  const rows = db.prepare('SELECT id, host, secret, updated_at FROM credentials ORDER BY host').all();
  return {
    initialized: Boolean(meta),
    unlocked: Boolean(key),
    sites: rows.map((row) => {
      let username = null;
      if (key) {
        try { username = maskUsername(JSON.parse(decrypt(row.secret)).username); } catch { username = '(unreadable)'; }
      }
      return { id: row.id, host: row.host, username, updatedAt: row.updated_at };
    }),
  };
}

function maskUsername(value) {
  const text = String(value || '');
  const [name, domain] = text.split('@');
  if (domain) return `${name.slice(0, 2)}${'•'.repeat(Math.max(1, name.length - 2))}@${domain}`;
  return `${text.slice(0, 2)}${'•'.repeat(Math.max(1, text.length - 2))}`;
}

/** Creates the vault on first use, or unlocks it; wrong passphrases are refused. */
export function unlockVault(passphrase, { idleMinutes = 30 } = {}) {
  if (typeof passphrase !== 'string' || passphrase.length < 10) throw Object.assign(new Error('Use a passphrase of at least 10 characters'), { status: 400 });
  const meta = db.prepare('SELECT salt, verifier, params FROM vault_meta WHERE id = 1').get();
  if (!meta) {
    const salt = randomBytes(16);
    const derived = scryptSync(passphrase, salt, 32, SCRYPT);
    db.prepare('INSERT INTO vault_meta (id, salt, verifier, params) VALUES (1, ?, ?, ?)').run(salt, encrypt(VERIFY_TEXT, derived), JSON.stringify(SCRYPT));
    key = derived;
  } else {
    const params = meta.params ? JSON.parse(meta.params) : LEGACY_SCRYPT;
    const derived = scryptSync(passphrase, Buffer.from(meta.salt), 32, params);
    let ok = false;
    try {
      const text = Buffer.from(decrypt(meta.verifier, derived));
      ok = text.length === VERIFY_TEXT.length && timingSafeEqual(text, Buffer.from(VERIFY_TEXT));
    } catch {
      ok = false;
    }
    if (!ok) throw Object.assign(new Error('That passphrase does not unlock your saved logins'), { status: 403 });
    key = derived;
  }
  scheduleLock(idleMinutes);
  return vaultStatus();
}

function scheduleLock(minutes = idleMinutesSetting) {
  idleMinutesSetting = minutes;
  clearTimeout(lockTimer);
  if (minutes > 0) {
    lockTimer = setTimeout(lockVault, minutes * 60000);
    lockTimer.unref?.();
  }
}

export function lockVault() {
  if (key) key.fill(0);
  key = null;
  clearTimeout(lockTimer);
}

function requireUnlocked() {
  if (!key) throw Object.assign(new Error('Unlock your saved logins first'), { status: 423 });
  scheduleLock();
}

export function saveCredential(site, username, password) {
  requireUnlocked();
  const host = normaliseHost(site);
  if (!username || !password) throw Object.assign(new Error('Enter both the username or email and the password'), { status: 400 });
  if (String(username).length > 320 || String(password).length > 1000) throw Object.assign(new Error('That login is too long'), { status: 400 });
  const secret = encrypt(JSON.stringify({ username: String(username), password: String(password) }));
  db.prepare(`INSERT INTO credentials (host, secret) VALUES (?, ?)
    ON CONFLICT(host) DO UPDATE SET secret = excluded.secret, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`).run(host, secret);
  return vaultStatus();
}

export function deleteCredential(id) {
  db.prepare('DELETE FROM credentials WHERE id = ?').run(id);
  return vaultStatus();
}

/** Forgets every saved login and the passphrase, for a forgotten passphrase. */
export function resetVault() {
  lockVault();
  db.exec('DELETE FROM credentials; DELETE FROM vault_meta;');
}

/**
 * The login for a page, only when the page's host is the saved host or a
 * subdomain of it, and only over https (or this computer, for testing).
 */
export function credentialFor(pageUrl) {
  if (!key) return null;
  // Using the vault counts as activity, so it locks only after real idle time.
  scheduleLock();
  let url;
  try { url = new URL(pageUrl); } catch { return null; }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  const rows = db.prepare('SELECT host, secret FROM credentials').all()
    .filter((row) => host === row.host || host.endsWith(`.${row.host}`))
    .sort((a, b) => b.host.length - a.host.length);
  if (!rows.length) return null;
  const { username, password } = JSON.parse(decrypt(rows[0].secret));
  return { host: rows[0].host, username, password };
}
