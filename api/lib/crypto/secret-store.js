// api/lib/crypto/secret-store.js — where a secret actually lives, said honestly.
//
// WHY THIS EXISTS (HIVV_COMPANY_PRIVATE_TODO C2: secure secret storage)
// ─────────────────────────────────────────────────────────────────────
// Keys today are a raw 0600 file. That is the FLOOR, not the ceiling: an
// OS keyring (libsecret / macOS Keychain) protects the same bytes with the
// user's login session and, on TPM-backed machines, hardware. This module
// picks the best store AVAILABLE and — the part that matters — REPORTS
// which one is really holding the secret, including when a hoped-for
// keyring silently failed and we fell back.
//
// THE LAWS
// ────────
//   S1  NEVER CLAIM A STORE THAT ISN'T HOLDING THE KEY. If the keyring
//       write failed and the file took it, which() says file WITH THE
//       REASON. A status that says keyring while the bytes sit in a
//       file is a security claim with no evidence behind it.
//   S2  NO NEW DEPENDENCIES. The OS's own CLIs (secret-tool, security)
//       are the established mechanism — we shell out to what the platform
//       already ships, never implement credential storage ourselves.
//   S3  FALLBACK IS SAFE, NOT SILENT. The file path is 0600 + atomic
//       (write-temp, chmod, rename) — the same floor identity.js uses.
//   S4  NO SECRET EVER APPEARS IN A REPORT, LOG OR ERROR. which() and
//       errors name the backend and the reason, never the value.
//   S5  LOCAL-FIRST. No keyring CLI? File store, honestly labelled.
//       A test box and a laptop get the same code path.
//
// The runner is injectable so tests exercise the REAL detection and
// fallback logic with a fake CLI — no keyring needed in CI (same seam
// shape as system-metrics' getGpu).

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

class SecretStoreError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'SecretStoreError';
    this.code = 'SECRET_STORE';
    this.detail = detail || null;
  }
}

// Where the file floor lives. HIVV_DATA_DIR keeps it with the rest of the
// installation's state (local-first law); api/.keys is the legacy spot.
function _defaultFile() {
  const dir = process.env.HIVV_DATA_DIR
    || path.join(os.homedir(), '.local', 'share', 'hivv');
  return path.join(dir, 'secrets.json');
}

// ── platform detection ─────────────────────────────────────────────────
// Returns the keyring CLI this platform would use, or null. Detection is
// pure (checks env + PATH presence), never touches a secret.

function detectKeyring({ runner = null } = {}) {
  const forced = String(process.env.HIVV_SECRET_STORE || '').toLowerCase();
  if (forced === 'file') return { cli: null, reason: 'HIVV_SECRET_STORE=file (operator chose the file floor)' };
  if (forced === 'keyring') {
    // Operator DEMANDS keyring: still verify the CLI exists, or startup
    // would claim a store that cannot work (S1 at configuration time).
    const c = _platformCli({ runner });
    if (!c) return { cli: null, reason: 'HIVV_SECRET_STORE=keyring but no keyring CLI found on PATH' };
    return { cli: c, reason: 'HIVV_SECRET_STORE=keyring (operator requirement)' };
  }
  const c = _platformCli({ runner });
  if (!c) return { cli: null, reason: 'no keyring CLI on PATH (secret-tool / security) — file floor' };
  return { cli: c, reason: 'keyring CLI detected: ' + c.name };
}

function _platformCli({ runner = null } = {}) {
  const plan = process.platform === 'darwin'
    ? [{ name: 'security', kind: 'keychain' }]
    : process.platform === 'win32'
      ? []   // cmdkey cannot store arbitrary secrets — say so, don't fake it
      : [{ name: 'secret-tool', kind: 'libsecret' }];
  for (const p of plan) {
    if (_which(p.name, { runner })) return p;
  }
  return null;
}

function _which(cmd, { runner = null } = {}) {
  try {
    if (runner) {
      const r = runner('sh', ['-c', 'command -v ' + cmd], '');
      return r.code === 0 && String(r.stdout || '').trim().length > 0;
    }
    // Synchronous PATH scan — no shell, no secret, no network.
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    return dirs.some((d) => {
      try { return fs.existsSync(path.join(d, cmd)); } catch (_e) { return false; }
    });
  } catch (_e) {
    return false;
  }
}
// ── the runner seam ────────────────────────────────────────────────────
// Real world: execFile (no shell — a secret must never meet a shell string).
// Tests: an injected function with the same shape.

function _exec(cmd, args, stdin, { runner = null, timeoutMs = 5000 } = {}) {
  if (runner) return Promise.resolve(runner(cmd, args, stdin));
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (err.code || 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || (err && err.message) || ''),
        });
      });
    child.stdin.on('error', () => { /* reader gone — treated as empty */ });
    child.stdin.end(stdin == null ? '' : String(stdin));
  });
}

// ── keyring operations (the CLI is the established mechanism, S2) ───────

async function _keyringPut(cli, name, secret, { runner = null }) {
  if (cli.kind === 'keychain') {
    // macOS: -w takes the password as an ARGV element, not shell text.
    // -U makes it update-in-place — rotation is a re-put, not a dance.
    const r = await _exec('security',
      ['add-generic-password', '-U', '-a', 'hivv', '-s', name, '-w', String(secret)],
      null, { runner });
    return r.code === 0;
  }
  // libsecret: the secret rides STDIN (never argv — argv is world-readable
  // in /proc on Linux for the duration of the call).
  const r = await _exec('secret-tool',
    ['store', '--label', 'hivv ' + name, 'service', 'hivv', 'name', name],
    String(secret), { runner });
  return r.code === 0;
}

async function _keyringGet(cli, name, { runner = null }) {
  if (cli.kind === 'keychain') {
    const r = await _exec('security',
      ['find-generic-password', '-a', 'hivv', '-s', name, '-w'], null, { runner });
    return r.code === 0 ? String(r.stdout).trim() : null;
  }
  const r = await _exec('secret-tool',
    ['lookup', 'service', 'hivv', 'name', name], null, { runner });
  return r.code === 0 ? String(r.stdout) : null;
}

async function _keyringDel(cli, name, { runner = null }) {
  if (cli.kind === 'keychain') {
    const r = await _exec('security',
      ['delete-generic-password', '-a', 'hivv', '-s', name], null, { runner });
    return r.code === 0;
  }
  const r = await _exec('secret-tool',
    ['clear', 'service', 'hivv', 'name', name], null, { runner });
  return r.code === 0;
}

// ── the file floor (S3: 0600 + atomic, same as identity.js) ─────────────

function _readRaw(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (_e) {
    return {};   // absent file / corrupt — both mean nothing stored here
  }
}

function _writeRaw(file, raw) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);           // atomic on the same filesystem
}

function _fileGet(file, name) {
  const v = _readRaw(file)[name];
  return typeof v === 'string' ? v : null;
}

function _filePut(file, name, secret) {
  const raw = _readRaw(file);
  raw[name] = String(secret);
  _writeRaw(file, raw);
}

function _fileDel(file, name) {
  const raw = _readRaw(file);
  delete raw[name];
  _writeRaw(file, raw);
}

// Per-key provenance (S1): which store took THIS key, and did a fallback
// happen. Lives beside the secrets under __meta — reports the BACKEND
// name and a reason, never the value (S4).
function _recordMeta(file, key, info) {
  try {
    const raw = _readRaw(file);
    if (!raw.__meta || typeof raw.__meta !== 'object') raw.__meta = {};
    raw.__meta[key] = info;
    _writeRaw(file, raw);
  } catch (_e) { /* provenance is best-effort; the secret already landed */ }
}

function _clearMeta(file, key) {
  try {
    const raw = _readRaw(file);
    if (raw.__meta) delete raw.__meta[key];
    _writeRaw(file, raw);
  } catch (_e) { /* best-effort */ }
}
// ── the public surface ─────────────────────────────────────────────────

// S1: the honest report. What holds secrets RIGHT NOW, and why this and
// not the other. Never includes a value (S4).
function which({ runner = null } = {}) {
  const det = detectKeyring({ runner });
  return {
    backend: det.cli ? 'keyring' : 'file',
    cli: det.cli ? det.cli.name : null,
    kind: det.cli ? det.cli.kind : null,
    reason: det.reason,
    file: _defaultFile(),
    // Per-key truth lives in meta() — this is the POLICY, labelled as such,
    // never a blanket claim that every secret is in the keyring (S1).
    policy: 'keyring-first with a 0600 file floor; failures fall back and are recorded',
  };
}

/**
 * Store a secret under the given name.
 *
 * Keyring-first. If the keyring write FAILS, the file floor takes it and
 * the fallback is RECORDED in __meta — which() and meta() will say so
 * (S1). Never throws for a keyring problem: the floor exists. Throws
 * SecretStoreError only when even the floor cannot write — better an
 * error than a caller believing a secret was stored.
 *
 * @returns {Promise<{ok:true, backend:'keyring'|'file', fallback?:string}>}
 */
async function put(name, secret, { runner = null, file = null } = {}) {
  const key = String(name || '').trim();
  if (!key) throw new SecretStoreError('secret name is required');
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new SecretStoreError('secret must be a non-empty string (S4: value never logged)');
  }
  const target = file || _defaultFile();
  const det = detectKeyring({ runner });

  if (det.cli) {
    try {
      const ok = await _keyringPut(det.cli, key, secret, { runner });
      if (ok) {
        _recordMeta(target, key, { backend: 'keyring', at: new Date().toISOString() });
        return { ok: true, backend: 'keyring' };
      }
      // Keyring refused — fall through to the floor WITH THE REASON (S1).
      const why = 'keyring write refused (' + det.cli.name + ') — fell back to file floor';
      _filePut(target, key, secret);
      _recordMeta(target, key, { backend: 'file', fallback: why, at: new Date().toISOString() });
      return { ok: true, backend: 'file', fallback: why };
    } catch (e) {
      const why = 'keyring error: ' + String(e.message).slice(0, 120) + ' — fell back to file floor';
      _filePut(target, key, secret);
      _recordMeta(target, key, { backend: 'file', fallback: why, at: new Date().toISOString() });
      return { ok: true, backend: 'file', fallback: why };
    }
  }

  try {
    _filePut(target, key, secret);
  } catch (e) {
    throw new SecretStoreError('file store failed: ' + String(e.message).slice(0, 160));
  }
  _recordMeta(target, key, { backend: 'file', at: new Date().toISOString() });
  return { ok: true, backend: 'file' };
}

/**
 * Read a secret back. Keyring first (when one exists), then the file
 * floor — a value written during a fallback must still be findable.
 * @returns {Promise<string|null>} null = not stored (never a fake empty)
 */
async function get(name, { runner = null, file = null } = {}) {
  const key = String(name || '').trim();
  if (!key) return null;
  const target = file || _defaultFile();
  const det = detectKeyring({ runner });
  if (det.cli) {
    try {
      const v = await _keyringGet(det.cli, key, { runner });
      if (v != null && v !== '') return v;
    } catch (_e) { /* fall to floor */ }
  }
  return _fileGet(target, key);
}

/** Remove from BOTH stores — a secret half-deleted is not deleted. */
async function del(name, { runner = null, file = null } = {}) {
  const key = String(name || '').trim();
  if (!key) return { ok: true };
  const target = file || _defaultFile();
  const det = detectKeyring({ runner });
  let keyringCleared = true;
  if (det.cli) {
    try { await _keyringDel(det.cli, key, { runner }); }
    catch (_e) { keyringCleared = false; }
  }
  _fileDel(target, key);
  _clearMeta(target, key);
  return { ok: keyringCleared };
}

/** Per-key provenance for reports: {name: {backend, fallback?, at}}. No values. */
function meta({ file = null } = {}) {
  const raw = _readRaw(file || _defaultFile());
  return raw.__meta && typeof raw.__meta === 'object' ? { ...raw.__meta } : {};
}

module.exports = {
  SecretStoreError,
  detectKeyring,
  which,
  put,
  get,
  del,
  meta,
  _defaultFile,
};
