import { afterAll, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const directory = mkdtempSync(path.join(tmpdir(), 'proofloop-vault-'));
process.env.DATA_DIRECTORY = directory;
const vault = await import('../src/vault.js');
const { db } = await import('../src/db.js');
const passphrase = 'correct horse battery staple';

afterAll(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

test('creates, locks and unlocks the vault; a wrong passphrase is refused', () => {
  assert.deepEqual(vault.vaultStatus(), { initialized: false, unlocked: false, sites: [] });
  assert.throws(() => vault.unlockVault('short'), /at least 10 characters/);
  assert.equal(vault.unlockVault(passphrase).unlocked, true);
  vault.lockVault();
  assert.throws(() => vault.saveCredential('example.com', 'a', 'b'), /Unlock/);
  assert.throws(() => vault.unlockVault('not the passphrase'), /does not unlock/);
  assert.equal(vault.unlockVault(passphrase).unlocked, true);
});

test('stores logins encrypted and never in plain text', () => {
  vault.saveCredential('https://www.Careers.Example.com/login', 'ada@example.com', 'Sup3r-secret-pw!');
  const status = vault.vaultStatus();
  assert.deepEqual(status.sites.map((site) => [site.host, site.username]), [['careers.example.com', 'ad•@example.com']]);
  assert.ok(!JSON.stringify(status).includes('Sup3r-secret-pw!'));
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const raw = readFileSync(path.join(directory, 'proofloop.sqlite'));
  assert.equal(raw.includes(Buffer.from('Sup3r-secret-pw!')), false, 'password is not in the database file');
  assert.equal(raw.includes(Buffer.from('ada@example.com')), false, 'username is encrypted too');
});

test('gives a login only to the saved site or its subdomains, over https', () => {
  assert.equal(vault.credentialFor('https://careers.example.com/apply/1').password, 'Sup3r-secret-pw!');
  assert.equal(vault.credentialFor('https://eu.careers.example.com/x').username, 'ada@example.com');
  for (const url of [
    'http://careers.example.com/login', // not https
    'https://careers.example.com.evil.test/login', // look-alike
    'https://example.com/login', // parent, not the saved site
    'https://evilcareers.example.com/login',
    'not a url',
  ]) assert.equal(vault.credentialFor(url), null, url);
  vault.lockVault();
  assert.equal(vault.credentialFor('https://careers.example.com/'), null, 'nothing while locked');
});

test('deletes logins and can forget everything', () => {
  vault.unlockVault(passphrase);
  vault.saveCredential('other.example.org', 'user', 'pw-1234567');
  const [first] = vault.vaultStatus().sites;
  assert.equal(vault.deleteCredential(first.id).sites.length, 1);
  vault.resetVault();
  assert.deepEqual(vault.vaultStatus(), { initialized: false, unlocked: false, sites: [] });
});

test('the vault locks after real idle time, and using it counts as activity', async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  vault.unlockVault(passphrase, { idleMinutes: 0.005 }); // 300 ms
  vault.saveCredential('idle.example.com', 'user', 'pw-123456789');
  await wait(200);
  assert.ok(vault.credentialFor('https://idle.example.com/'), 'still unlocked, and this use resets the timer');
  await wait(200);
  assert.equal(vault.vaultStatus().unlocked, true, 'would have locked by now without the reset');
  await wait(400);
  assert.equal(vault.vaultStatus().unlocked, false);
});

test('older vaults made with the original scrypt cost still unlock', async () => {
  const { scryptSync, randomBytes, createCipheriv } = await import('node:crypto');
  vault.resetVault();
  const salt = randomBytes(16);
  const legacyKey = scryptSync('legacy passphrase here', salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', legacyKey, iv);
  const body = Buffer.concat([cipher.update('proofloop-vault-v1', 'utf8'), cipher.final()]);
  db.prepare("INSERT INTO vault_meta (id, salt, verifier, params) VALUES (1, ?, ?, '')").run(salt, Buffer.concat([iv, cipher.getAuthTag(), body]));
  assert.equal(vault.unlockVault('legacy passphrase here').unlocked, true);
  vault.resetVault();
  vault.unlockVault('a brand new passphrase');
  assert.equal(JSON.parse(db.prepare('SELECT params FROM vault_meta').get().params).N, 2 ** 17, 'new vaults use the stronger cost');
  vault.resetVault();
});
