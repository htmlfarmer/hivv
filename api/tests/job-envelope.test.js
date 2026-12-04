// api/tests/job-envelope.test.js — C2, the encrypted unit of work.
//
// WHY: a company handing a task to another machine must not hand over the
// company. Each law below is a way that could quietly go wrong and still
// "work" — so each one is pinned rather than assumed.
//
// Offline, no database: these are pure crypto over Node's built-in modules.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const env = require('../lib/crypto/job-envelope');
const attest = require('../lib/attest');

const H64 = () => crypto.randomBytes(32).toString('hex');
const job = H64();
const task = H64();

test('HKDF is deterministic for the same task and unique across tasks', () => {
  const master = env.newJobMasterKey();
  const a = env.taskKey(master, job, task);
  const b = env.taskKey(master, job, task);
  const other = env.taskKey(master, job, H64());
  assert.equal(Buffer.compare(a, b), 0, 'the same task must always derive the same key');
  assert.notEqual(Buffer.compare(a, other), 0,
    'two tasks in one job MUST get different keys — otherwise one leaked key opens the whole job (J3)');
});

test('a task key is scoped to its job, not just its task id', () => {
  const m1 = env.newJobMasterKey();
  const m2 = env.newJobMasterKey();
  assert.notEqual(Buffer.compare(env.taskKey(m1, job, task), env.taskKey(m2, job, task)), 0,
    'two jobs sharing a task id must not share a key');
});

test('J1: encrypt then decrypt round-trips, and a sibling key is refused', () => {
  const master = env.newJobMasterKey();
  const sibling = H64();
  const box = env.encrypt('the Q4 acquisition plan', master, job, task);
  assert.equal(box.alg, 'aes-256-gcm');
  assert.equal(env.decrypt(box, master, job, task), 'the Q4 acquisition plan');
  assert.throws(() => env.decrypt(box, master, job, sibling),
    (e) => e.code === 'ENVELOPE_INVALID',
    'a sibling task key must NOT decrypt this payload — that is the whole point of J3');
});

test('J1: a tampered ciphertext is refused, not returned as garbage', () => {
  const master = env.newJobMasterKey();
  const box = env.encrypt('harmless', master, job, task);
  const raw = Buffer.from(box.ct, 'base64');
  raw[0] ^= 0xff;                                   // flip a bit
  const flipped = { ...box, ct: raw.toString('base64') };
  assert.throws(() => env.decrypt(flipped, master, job, task),
    (e) => e.code === 'ENVELOPE_INVALID',
    'GCM must reject a modified body — returning plaintext here would hide tampering');
});

test('a signed manifest verifies, and the issuer must derive from the key', () => {
  const issuer = attest.generateSigningKey();
  const worker = attest.generateSigningKey();
  const m = env.buildManifest({ jobId: job, taskId: task, issuer: issuer.principalId, worker: worker.principalId });
  const sig = env.signManifest(m, issuer.privateKey);
  const raw = Buffer.from(issuer.rawPublicKey).toString('base64');

  const ok = env.verifyManifest(m, sig, raw);
  assert.equal(ok.ok, true, 'a correctly signed manifest must verify: ' + ok.problems.join(', '));

  // The classic mistake: a valid signature under the ATTACKER's key while
  // claiming someone else's issuer id.
  const attacker = attest.generateSigningKey();
  const forged = { ...m, issuer: attacker.principalId };
  const forgedSig = env.signManifest(forged, attacker.privateKey);
  assert.equal(env.verifyManifest(forged, forgedSig, raw).ok, false,
    'the issuer id must derive from the supplied key, or anyone can claim to be anyone');
});

test('J4: an expired manifest is refused even with a perfect signature', () => {
  const issuer = attest.generateSigningKey();
  const m = env.buildManifest({ jobId: job, taskId: task, issuer: issuer.principalId, ttlMs: 1000 });
  const sig = env.signManifest(m, issuer.privateKey);
  const raw = Buffer.from(issuer.rawPublicKey).toString('base64');
  assert.equal(env.verifyManifest(m, sig, raw, { now: Date.now() + 5000 }).ok, false,
    'an expired task must not be executable');
});

test('J4: a replayed nonce is refused', () => {
  const issuer = attest.generateSigningKey();
  const m = env.buildManifest({ jobId: job, taskId: task, issuer: issuer.principalId });
  const sig = env.signManifest(m, issuer.privateKey);
  const raw = Buffer.from(issuer.rawPublicKey).toString('base64');
  const seen = new Set([m.nonce]);
  assert.equal(env.verifyManifest(m, sig, raw, { seen }).ok, false,
    'a captured manifest must not be executable a second time');
});

test('a wrong public key refuses rather than throwing', () => {
  const issuer = attest.generateSigningKey();
  const other = attest.generateSigningKey();
  const m = env.buildManifest({ jobId: job, taskId: task, issuer: issuer.principalId });
  const sig = env.signManifest(m, issuer.privateKey);
  const wrongRaw = Buffer.from(other.rawPublicKey).toString('base64');
  const r = env.verifyManifest(m, sig, wrongRaw);
  assert.equal(r.ok, false);
  assert.ok(r.problems.length > 0, 'a refusal must SAY why');
});

test('J5: malformed input is a refusal, never a crash', () => {
  for (const bad of [null, undefined, {}, 'x', 42]) {
    const r = env.verifyManifest(bad, 'AAAA', Buffer.alloc(32).toString('base64'));
    assert.equal(r.ok, false, 'malformed must be refused');
    assert.ok(Array.isArray(r.problems) && r.problems.length > 0);
  }
  assert.throws(() => env.taskKey(Buffer.alloc(3), job, task),
    (e) => e.code === 'ENVELOPE_INVALID', 'a short master key must be refused');
});

test('privacy levels are the plan’s four, and 0..3 only', () => {
  assert.deepEqual(env.PRIVACY_NAMES, ['local', 'sanitized', 'encrypted', 'confidential']);
  const issuer = attest.generateSigningKey();
  assert.throws(() => env.buildManifest({ jobId: job, taskId: task, issuer: issuer.principalId, privacyLevel: 9 }),
    (e) => e.code === 'ENVELOPE_INVALID', 'an unknown level must be refused');
});

test('a result is bound to its content — swapping it after signing fails', () => {
  const worker = attest.generateSigningKey();
  const res = env.signResult({ jobId: job, taskId: task, worker: worker.principalId, result: 'approved' }, worker.privateKey);
  const raw = Buffer.from(worker.rawPublicKey).toString('base64');
  assert.equal(env.verifyResult(res, raw, { result: 'approved' }).ok, true);
  assert.equal(env.verifyResult(res, raw, { result: 'REJECTED' }).ok, false,
    'the worker signed THIS result — a different body must not verify');
});
