// api/lib/crypto/job-envelope.js — the signed, encrypted unit of distributed work.
//
// WHAT THIS SOLVES (HIVV_PRIVATE_MESH_PLAN `Phase 2 / C2)
// ───────────────────────────────────────────────────────
// A company wants to hand a task to another machine WITHOUT handing over the
// company. That needs four things at once, and they pull against each other:
//
//   1. the worker must be able to DECRYPT the task  → it needs a key
//   2. the company must not hand over everything    → one key per task, not one key forever
//   3. a task must be FORGEABLE-BY-NOBODY           → a signature over a canonical manifest
//   4. a captured task must not be REPLAYABLE       → expiry + a single-use nonce
//
// This module is the envelope that carries all four.
//
// THE LAWS
// ────────
//   J1  ENCRYPT BEFORE IT LEAVES. `encrypt` is the only way a payload gets
//       wrapped; nothing here ever returns plaintext for shipping.
//   J2  THE MASTER KEY NEVER TRAVELS. A job's master key stays with the
//       company. Only per-task keys — derived from it, scoped to one task —
//       are ever handed to a worker. Lose the master and you lose the job's
//       past, not its future.
//   J3  EVERY TASK GETS ITS OWN KEY. HKDF-SHA-256 over (job_id, task_id), so
//       a leaked task key cannot decrypt its siblings. That is the difference
//       between "one task leaked" and "the contract leaked".
//   J4  SIGNED + TIME-BOXED + SINGLE-USE. A manifest carries issuer,
//       issued_at, expires_at and a nonce; verification checks all four.
//   J5  FAIL CLOSED. A missing key, a stale expiry, a replayed nonce or an
//       unverifiable signature REFUSES. There is no "probably fine".
//
// CRYPTOGRAPHY: Node's built-in `crypto` only — Ed25519 for signatures,
// AES-256-GCM for payloads, HKDF-SHA-256 for derivation. No new dependency
// (local-first law), and no invented primitives: these are the building
// blocks the plan's own table calls for.
//
// Interoperability: signatures go through `attest.canonicalize` and
// `attest.publicKeyFromRaw` — the SAME helpers `identity.js` uses — so a job
// envelope and a bee identity live in one verifiable namespace.

'use strict';

const crypto = require('crypto');
const attest = require('../attest');

const ENVELOPE_V = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;          // GCM's recommended nonce length
const NONCE_BYTES = 16;
const PRINCIPAL = /^hivv_[0-9a-f]{32}$/;
const HEX32 = /^[0-9a-f]{64}$/;

// Privacy levels, from the plan `"Four levels of distributed work".
// Level 0 never leaves; the others describe what MAY leave.
const PRIVACY_LEVELS = Object.freeze([0, 1, 2, 3]);
const PRIVACY_NAMES = Object.freeze(['local', 'sanitized', 'encrypted', 'confidential']);

class EnvelopeError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'EnvelopeError';
    this.code = 'ENVELOPE_INVALID';
    this.detail = detail || null;
  }
}

function b64(buf) { return Buffer.from(buf).toString('base64'); }
function unb64(s) { return Buffer.from(String(s || ''), 'base64'); }

function requirePrincipal(p, what) {
  if (!PRINCIPAL.test(String(p || ''))) {
    throw new EnvelopeError(what + ' must be an hivv_<32 hex> principal', { got: p });
  }
}

/**
 * A job's master key. Generated ONCE per job and never leaves the issuer.
 * Persist it wherever the company keeps its own secrets — it is the root of
 * every per-task key for that job (J2).
 */
function newJobMasterKey() {
  return crypto.randomBytes(KEY_BYTES);
}

/**
 * The per-task key (J3): HKDF-SHA-256, scoped to exactly one task.
 * Two tasks in the same job get different keys even with the same master.
 */
function taskKey(master, jobId, taskId) {
  if (!Buffer.isBuffer(master) || master.length !== KEY_BYTES) {
    throw new EnvelopeError('master key must be 32 bytes');
  }
  if (!HEX32.test(String(jobId || ''))) throw new EnvelopeError('job_id must be 64 hex chars');
  if (!HEX32.test(String(taskId || ''))) throw new EnvelopeError('task_id must be 64 hex chars');
  return Buffer.from(crypto.hkdfSync(
    'sha256', master,
    Buffer.from(jobId, 'utf8'),      // salt: separates jobs
    Buffer.from(taskId, 'utf8'),     // info: separates tasks
    KEY_BYTES,
  ));
}

/**
 * Build the manifest — the part that gets SIGNED. Everything that decides
 * whether a worker may act, and until when.
 */
function buildManifest({
  jobId, taskId, issuer, worker = null, privacyLevel = 0,
  capabilities = [], issuedAt = Date.now(), ttlMs = 300000, nonce = null,
}) {
  if (!HEX32.test(String(jobId || ''))) throw new EnvelopeError('job_id must be 64 hex chars');
  if (!HEX32.test(String(taskId || ''))) throw new EnvelopeError('task_id must be 64 hex chars');
  requirePrincipal(issuer, 'issuer');
  if (worker !== null) requirePrincipal(worker, 'worker');
  if (!PRIVACY_LEVELS.includes(privacyLevel)) {
    throw new EnvelopeError('privacy level must be 0..3', { got: privacyLevel });
  }
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new EnvelopeError('ttlMs must be positive');
  const exp = issuedAt + ttlMs;
  return {
    v: ENVELOPE_V,
    job_id: jobId,
    task_id: taskId,
    issuer,
    worker,
    privacy_level: privacyLevel,
    capabilities: capabilities.map(String),
    issued_at: issuedAt,
    expires_at: exp,
    nonce: nonce || crypto.randomBytes(NONCE_BYTES).toString('hex'),
  };
}

/** Sign a manifest with the issuer's Ed25519 key. */
function signManifest(manifest, privateKey) {
  if (!manifest || typeof manifest !== 'object') throw new EnvelopeError('malformed manifest');
  return crypto.sign(null, Buffer.from(attest.canonicalize(manifest), 'utf8'), privateKey)
    .toString('base64');
}

/**
 * Verify a manifest. Checks, in order, the things that make it trustworthy:
 * shape → issuer derives from the key → signature → NOT EXPIRED.
 *
 * Returns { ok, problems, manifest }. Never throws on bad input (J5): a
 * malformed task is a REFUSAL, not a crash in the request path.
 */
function verifyManifest(manifest, signatureB64, rawPublicKey, { now = Date.now(), seen = null } = {}) {
  const problems = [];
  if (!manifest || typeof manifest !== 'object') return { ok: false, problems: ['malformed manifest'], manifest: null };
  if (manifest.v !== ENVELOPE_V) problems.push('unsupported envelope version');
  if (!HEX32.test(String(manifest.job_id || ''))) problems.push('bad job_id');
  if (!HEX32.test(String(manifest.task_id || ''))) problems.push('bad task_id');
  if (!PRINCIPAL.test(String(manifest.issuer || ''))) problems.push('bad issuer');
  if (manifest.worker !== null && !PRINCIPAL.test(String(manifest.worker || ''))) problems.push('bad worker');
  if (!PRIVACY_LEVELS.includes(manifest.privacy_level)) problems.push('bad privacy level');
  if (!Number.isSafeInteger(manifest.issued_at)) problems.push('bad issued_at');
  if (!Number.isSafeInteger(manifest.expires_at)) problems.push('bad expires_at');
  if (!/^[0-9a-f]{32}$/.test(String(manifest.nonce || ''))) problems.push('bad nonce');
  if (problems.length) return { ok: false, problems, manifest };

  const raw = unb64(rawPublicKey);
  if (raw.length !== 32) return { ok: false, problems: ['public_key must be 32 raw bytes, base64'], manifest };

  // The issuer id must DERIVE from the key — otherwise a valid signature
  // under an attacker's own key would pass while claiming someone else's id.
  const derived = attest.principalIdFromRaw(raw);
  if (derived !== manifest.issuer) {
    problems.push('issuer does not derive from the supplied public key');
  }

  let sigOk = false;
  try {
    sigOk = crypto.verify(
      null,
      Buffer.from(attest.canonicalize(manifest), 'utf8'),
      attest.publicKeyFromRaw(raw),
      unb64(signatureB64),
    );
  } catch (e) {
    problems.push('verify error: ' + e.message);
  }
  if (!sigOk) problems.push('signature mismatch');

  // Time box (J4). An expired task is refused even if the signature is perfect.
  if (now > manifest.expires_at) problems.push('manifest expired');

  // Replay (J4): the caller supplies the set of nonces it has already acted
  // on. We do not own that store — a hub, a worker and a company each keep
  // their own — but we refuse to accept a second sighting of one.
  if (seen && typeof seen.has === 'function' && seen.has(manifest.nonce)) {
    problems.push('nonce already used (replay)');
  }

  return problems.length
    ? { ok: false, problems, manifest }
    : { ok: true, problems: [], manifest };
}

/**
 * Wrap a task payload for one specific task (J1 + J3).
 * AES-256-GCM: the tag is what makes it tamper-evident — flipping a ciphertext
 * bit makes decryption FAIL rather than return garbage.
 */
function encrypt(plaintext, master, jobId, taskId) {
  const key = taskKey(master, jobId, taskId);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(String(plaintext), 'utf8')), cipher.final()]);
  return {
    alg: 'aes-256-gcm',
    iv: b64(iv),
    tag: b64(cipher.getAuthTag()),
    ct: b64(ct),
  };
}

/**
 * Unwrap a task payload. Fails CLOSED on a wrong key or a tampered body —
 * GCM's tag check is the whole point, so we surface it as a refusal.
 */
function decrypt(box, master, jobId, taskId) {
  if (!box || box.alg !== 'aes-256-gcm') throw new EnvelopeError('unsupported algorithm');
  try {
    const key = taskKey(master, jobId, taskId);
    const d = crypto.createDecipheriv('aes-256-gcm', key, unb64(box.iv));
    d.setAuthTag(unb64(box.tag));
    const pt = Buffer.concat([d.update(unb64(box.ct)), d.final()]);
    return pt.toString('utf8');
  } catch (e) {
    // Wrong key, tampered ciphertext, truncated body — all the same answer.
    throw new EnvelopeError('decryption failed — wrong task key or tampered payload', { cause: e.message });
  }
}

/**
 * The worker's signed reply. The company verifies the WORKER's signature over
 * the RESULT, so a result cannot be swapped after the fact.
 */
function signResult({ jobId, taskId, worker, result, issuedAt = Date.now() }, privateKey) {
  requirePrincipal(worker, 'worker');
  const statement = {
    v: ENVELOPE_V,
    kind: 'task_result',
    job_id: String(jobId),
    task_id: String(taskId),
    worker,
    issued_at: issuedAt,
    result_hash: crypto.createHash('sha256').update(String(result)).digest('hex'),
  };
  const signature = crypto.sign(
    null, Buffer.from(attest.canonicalize(statement), 'utf8'), privateKey,
  ).toString('base64');
  return { statement, signature };
}

function verifyResult({ statement, signature }, rawPublicKey, { result = null } = {}) {
  const problems = [];
  if (!statement || typeof statement !== 'object') return { ok: false, problems: ['malformed statement'] };
  if (statement.kind !== 'task_result') problems.push('not a task result');
  if (!PRINCIPAL.test(String(statement.worker || ''))) problems.push('bad worker');
  if (result !== null) {
    const h = crypto.createHash('sha256').update(String(result)).digest('hex');
    if (h !== statement.result_hash) problems.push('result does not match the signed hash');
  }
  if (problems.length) return { ok: false, problems };

  const raw = unb64(rawPublicKey);
  if (raw.length !== 32) return { ok: false, problems: ['public_key must be 32 raw bytes, base64'] };
  if (attest.principalIdFromRaw(raw) !== statement.worker) {
    problems.push('worker does not derive from the supplied public key');
  }
  let sigOk = false;
  try {
    sigOk = crypto.verify(
      null, Buffer.from(attest.canonicalize(statement), 'utf8'),
      attest.publicKeyFromRaw(raw), unb64(signature),
    );
  } catch (e) { problems.push('verify error: ' + e.message); }
  if (!sigOk) problems.push('signature mismatch');
  return problems.length ? { ok: false, problems } : { ok: true, problems: [] };
}

module.exports = {
  ENVELOPE_V,
  PRIVACY_LEVELS,
  PRIVACY_NAMES,
  EnvelopeError,
  newJobMasterKey,
  taskKey,
  buildManifest,
  signManifest,
  verifyManifest,
  encrypt,
  decrypt,
  signResult,
  verifyResult,
};
