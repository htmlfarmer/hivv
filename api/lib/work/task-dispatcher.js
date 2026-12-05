// api/lib/work/task-dispatcher.js — the only place a task leaves the company.
//
// WHY A SEPARATE MODULE
// ─────────────────────
// Everything that could leak is concentrated HERE, so "did we check?" has one
// answer. job-manager decides WHAT may leave (levels); peer-authentication
// decides WHO may receive it; the job-envelope decides HOW it is protected.
// This module is the single point where those three are applied together, in
// an order that cannot be skipped by starting halfway through.
//
// THE ORDER MATTERS (and is the law)
// ──────────────────────────────────
//   1. W2   level 0 never leaves — refused BEFORE a key is derived or a peer
//           is even looked up, so a local task cannot leak through an error
//           path that happens after the crypto.
//   2. P2   the peer must be on HIVV_ALLOWED_PEERS — policy before payload.
//   3. W1   the task's level must not exceed the job's — a task cannot be
//           smuggled out at a higher classification than the job declared.
//   4. then encrypt, then sign.
//
// Skip any of the first three and you get a leak that still "works".

'use strict';

const crypto = require('crypto');
const attest = require('../attest');
const env = require('../crypto/job-envelope');
const peerAuth = require('../network/peer-authentication');
const work = require('./job-manager');

class DispatchError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'DispatchError';
    this.code = 'DISPATCH_REFUSED';
    this.detail = detail || null;
  }
}

/**
 * Build the envelope a worker receives. Returns the material to transmit —
 * never the plaintext (J1), and never the master key (J2).
 *
 * @param {object} task     a planned task from job-manager
 * @param {object} job      its job (for the level check and ids)
 * @param {string} peerId   the intended recipient's principal
 * @param {Buffer} master   the job master key — stays with the company
 * @param {object} issuer   { principal, privateKey }
 * @param {string|object} payload
 */
function dispatch(task, job, peerId, master, issuer, payload, { now = Date.now(), ttlMs = 300000 } = {}) {
  // 1. W2 — the local-only rule, first and unconditional.
  if (!task || typeof task !== 'object') throw new DispatchError('malformed task');
  if (!work.LEVELS.includes(task.privacy_level)) {
    throw new DispatchError('unknown privacy level', { task: task.id });
  }
  if (task.privacy_level === 0) {
    throw new DispatchError(
      'W2: a level-0 (local) task never leaves the company — dispatch refused. '
      + 'Raise its privacy level explicitly if it is meant to travel.',
      { task: task.id, level: 0 },
    );
  }

  // 2. P2 — policy before payload. An unlisted peer learns nothing, because
  //    nothing has been encrypted or signed yet.
  if (!peerAuth.isAllowedPeer(peerId)) {
    throw new DispatchError('peer not on HIVV_ALLOWED_PEERS', { peer: peerId });
  }

  // 3. W1 — the task cannot be more exposed than the job declared.
  if (job && task.privacy_level > job.privacy_level) {
    throw new DispatchError(
      'task is classified higher than its job — refusing to widen the job silently',
      { task: task.id, task_level: task.privacy_level, job_level: job.privacy_level },
    );
  }
  if (job && task.job_id !== job.id) {
    throw new DispatchError('task does not belong to this job', { task: task.id });
  }

  // 4. now it is safe to do crypto.
  const manifest = env.buildManifest({
    jobId: job.id,
    taskId: task.id,
    issuer: issuer.principal,
    worker: peerId,
    privacyLevel: task.privacy_level,
    capabilities: task.capabilities || [],
    issuedAt: now,
    ttlMs,
  });
  const signature = env.signManifest(manifest, issuer.privateKey);
  const box = env.encrypt(
    typeof payload === 'string' ? payload : JSON.stringify(payload),
    master, job.id, task.id,
  );

  return {
    manifest,
    signature,
    payload: box,
    // Only what the worker needs to find its own key material — the master
    // key is deliberately absent (J2).
    issuer_public_key: Buffer.from(issuer.rawPublicKey || attest.rawFromPublicKey(
      // callers may hand us the KeyObject form; normalise to raw bytes
      issuer.publicKey || crypto.createPublicKey(issuer.privateKey),
    )).toString('base64'),
  };
}

/**
 * The worker side: verify the manifest, THEN decrypt. Verification first so a
 * forged or expired task never causes us to touch a key.
 *
 * Returns { ok, problems, plaintext } — a refusal, never a throw (W5/P1).
 */
function receive(envelope, { master, now = Date.now(), seen = null } = {}) {
  const problems = [];
  if (!envelope || typeof envelope !== 'object') return { ok: false, problems: ['malformed envelope'] };
  const { manifest, signature, payload, issuer_public_key: rawPub } = envelope;

  const v = env.verifyManifest(manifest, signature, rawPub, { now, seen });
  if (!v.ok) return { ok: false, problems: v.problems };

  // The worker may only decrypt what it is classified to hold.
  if (!work.LEVELS.includes(manifest.privacy_level)) {
    return { ok: false, problems: ['unknown privacy level'] };
  }
  if (manifest.privacy_level === 0) {
    return { ok: false, problems: ['a level-0 task must never have been sent'] };
  }
  if (!master) return { ok: false, problems: ['no task key available'] };

  try {
    return { ok: true, problems: [], plaintext: env.decrypt(payload, master, manifest.job_id, manifest.task_id) };
  } catch (e) {
    return { ok: false, problems: ['decryption failed: ' + e.message] };
  }
}

/**
 * The company side of a reply: verify the WORKER's signature over the result,
 * and — if the caller supplies the expected plaintext — that it matches the
 * hash the worker signed. A result cannot be swapped after signing.
 */
function acceptResult(reply, { workerPublicKey, result = null } = {}) {
  if (!reply || typeof reply !== 'object') return { ok: false, problems: ['malformed reply'] };
  const r = env.verifyResult(reply, workerPublicKey, { result });
  if (!r.ok) return r;
  if (!peerAuth.isAllowedPeer(reply.statement.worker)) {
    return { ok: false, problems: ['reply from a peer not on HIVV_ALLOWED_PEERS'] };
  }
  return r;
}

module.exports = {
  DispatchError,
  dispatch,
  receive,
  acceptResult,
};
