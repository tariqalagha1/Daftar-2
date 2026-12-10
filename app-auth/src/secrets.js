/**
 * Credential storage for the SMTP password (and any future secret).
 *
 * Two backends, chosen once at first use:
 *
 *   keychain  macOS Keychain via /usr/bin/security. OS-protected: the value is
 *             encrypted by the login keychain and only readable by the user
 *             account that stored it. Used when DAFTAR_SECRET_BACKEND=keychain
 *             or when the Electron desktop shell runs the backend
 *             (DAFTAR_DESKTOP=1).
 *   file      AES-256-GCM with a random 32-byte machine key at
 *             <dataDir>/secrets.key (chmod 0600) and ciphertext at
 *             <dataDir>/secrets.json (chmod 0600). Default for CLI/tests so a
 *             build never blocks on an interactive Keychain prompt.
 *
 * Recovery behaviour: secrets are never exported and never logged. If the
 * machine key is lost (deleted data directory, restored backup without
 * secrets.key, different OS account) the stored SMTP password is
 * unrecoverable by design — the administrator re-enters it in Settings →
 * Email and presses "Test connection". Nothing else depends on the secret, so
 * recovery is a single field, not a data restore.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { config } from './config.js';

const SERVICE = 'app.daftar.credentials';
const dataDir = () => process.env.DAFTAR_DATA_DIR || path.join(config.root, 'data');
const keyFile = () => path.join(dataDir(), 'secrets.key');
const storeFile = () => path.join(dataDir(), 'secrets.json');

function backend() {
  const forced = String(process.env.DAFTAR_SECRET_BACKEND || '').toLowerCase();
  if (forced === 'file' || forced === 'keychain') return forced;
  if (process.platform === 'darwin' && process.env.DAFTAR_DESKTOP === '1') return 'keychain';
  return 'file';
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

// --- file backend -----------------------------------------------------------
function machineKey() {
  ensureDir(dataDir());
  if (!fs.existsSync(keyFile())) {
    fs.writeFileSync(keyFile(), crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
  }
  const raw = fs.readFileSync(keyFile(), 'utf8').trim();
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('machine key corrupt: re-enter stored credentials');
  return key;
}

function readStore() {
  try {
    return JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
  } catch {
    return {};
  }
}

function writeStore(store) {
  ensureDir(dataDir());
  fs.writeFileSync(storeFile(), JSON.stringify(store), { mode: 0o600 });
  fs.chmodSync(storeFile(), 0o600);
}

function filePut(name, value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', machineKey(), iv);
  const body = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  const store = readStore();
  store[name] = {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: body.toString('base64'),
    at: new Date().toISOString(),
  };
  writeStore(store);
}

function fileGet(name) {
  const rec = readStore()[name];
  if (!rec) return null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', machineKey(), Buffer.from(rec.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(rec.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(rec.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    // Tampered or key rotated: treat as absent rather than crashing the server.
    return null;
  }
}

// --- keychain backend -------------------------------------------------------
function keychainPut(name, value) {
  try {
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', name], { stdio: 'ignore' });
  } catch { /* first write */ }
  execFileSync('/usr/bin/security', ['add-generic-password', '-s', SERVICE, '-a', name, '-w', String(value), '-U'], { stdio: 'ignore' });
}

function keychainGet(name) {
  try {
    return execFileSync('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\n$/, '');
  } catch {
    return null;
  }
}

function keychainDelete(name) {
  try {
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', name], { stdio: 'ignore' });
  } catch { /* already gone */ }
}

// --- public API -------------------------------------------------------------
export const secretBackend = backend;

export function putSecret(name, value) {
  if (value === null || value === undefined || value === '') return deleteSecret(name);
  if (backend() === 'keychain') keychainPut(name, value);
  else filePut(name, value);
  return true;
}

export function getSecret(name) {
  return backend() === 'keychain' ? keychainGet(name) : fileGet(name);
}

export function deleteSecret(name) {
  if (backend() === 'keychain') keychainDelete(name);
  else {
    const store = readStore();
    if (Object.prototype.hasOwnProperty.call(store, name)) {
      delete store[name];
      writeStore(store);
    }
  }
  return true;
}

export const hasSecret = (name) => Boolean(getSecret(name));

/** Whether the selected backend is actually reachable right now. */
export function secretBackendStatus() {
  const name = backend();
  if (name === 'keychain') {
    if (process.platform !== 'darwin') return { backend: name, available: false, reason: 'keychain requires macOS' };
    try {
      execFileSync('/usr/bin/security', ['-h'], { stdio: 'ignore' });
      return { backend: name, available: true };
    } catch {
      return { backend: name, available: false, reason: 'security CLI unavailable' };
    }
  }
  try {
    const key = machineKey();
    fs.chmodSync(keyFile(), 0o600);
    return { backend: name, available: key.length === 32, keyFile: keyFile() };
  } catch (err) {
    return { backend: name, available: false, reason: err.message };
  }
}
