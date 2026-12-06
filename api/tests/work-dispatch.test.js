// api/tests/work-dispatch.test.js — C3, the job engine.
//
// WHY: a company splits a problem into tasks and SOME of them leave. The whole
// value of the four-level model is that the split is explicit — so each law
// below is a way the split could be quietly wrong while everything still
// "worked": a level-0 task escaping, a task classified above its job, a plan
// that deadlocks, a state moving backwards.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const wm = require('../lib/work/job-manager');
const wd = require('../lib/work/task-dispatcher');
const je = require('../lib/crypto/job-envelope');
const attest = require('../lib/attest');
const privacyMode = require('../lib/privacy-mode');

const H = () => crypto.randomBytes(32).toString('hex');
const issuer = attest.generateSigningKey();
const worker = attest.generateSigningKey();
const sigOf = (k) => ({ principal: k.principalId, privateKey: k.privateKey, rawPublicKey: k.rawPublicKey });

// A private-mesh policy that lists exactly one worker.
function withWorker(fn) {
  const prev = { ...process.env };
  Object.assign(process.env, {
    HIVV_EDITION: 'company', HIVV_PRIVACY_MODE: 'strict',
    HIVV_MESH_MODE: 'private-mesh', HIVV_ALLOWED_PEERS: worker.principalId,
  });
  privacyMode.reset();
  try { return fn(); } finally {
    for (const k of ['HIVV_EDITION', 'HIVV_PRIVACY_MODE', 'HIVV_MESH_MODE', 'HIVV_ALLOWED_PEERS']) delete process.env[k];
    Object.assign(process.env, prev);
    privacyMode.reset();
  }
}

const newJob = (privacyLevel = 0) => wm.createJob({ issuer: issuer.principalId, privacyLevel });

// ── planning ───────────────────────────────────────────────────────────────
test('W1: a job is as private as its most exposed task', () => {
  const job = wm.plan(newJob(0), [
    { privacyLevel: 0 }, { privacyLevel: 1 }, { privacyLevel: 2 },
  ]);
  assert.equal(job.privacy_level, 2,
    'nine level-0 tasks must not launder one level-2 task (W1)');
  assert.equal(wm.summarize(job).effective_name, 'encrypted');
  assert.equal(wm.summarize(job).stays_local, 1);
  assert.equal(wm.summarize(job).leaves_company, 2);
});

test('W5: a bad plan is refused WHOLE, not half-applied', () => {
  const bad = [
    [[{ privacyLevel: 9 }], 'unknown level'],
    [[{ id: 't1', privacyLevel: 1 }], 'short id'],
    [[{ privacyLevel: 1, dependsOn: ['nope'] }], 'missing dependency'],
    [[{ privacyLevel: 1, dependsOn: ['x'] }], 'self-dependency'],
    [[], 'no tasks'],
  ];
  for (const [specs, why] of bad) {
    assert.throws(() => wm.plan(newJob(), specs),
      (e) => e.code === 'WORK_REFUSED', 'expected a refusal for: ' + why);
  }
});

test('W3: a dependency cycle is refused at plan time', () => {
  const a = H(), b = H();
  assert.throws(
    () => wm.plan(newJob(), [
      { id: a, privacyLevel: 1, dependsOn: [b] },
      { id: b, privacyLevel: 1, dependsOn: [a] },
    ]),
    (e) => /cycle/.test(e.message),
    'a cycle must surface as a refusal, not as a job that never finishes');
});

test('readyTasks only offers tasks whose dependencies are done', () => {
  const a = H(), b = H(), c = H();
  let job = wm.plan(newJob(), [
    { id: a, privacyLevel: 1 },
    { id: b, privacyLevel: 1, dependsOn: [a] },
    { id: c, privacyLevel: 1, dependsOn: [b] },
  ]);
  assert.deepEqual(wm.readyTasks(job).map((t) => t.id), [a], 'only the root is ready');
  // W4: pending -> dispatched -> done; a direct pending -> done is refused.
  job = wm.transition(job, a, 'dispatched');
  job = wm.transition(job, a, 'done', { result: 'x' });
  assert.deepEqual(wm.readyTasks(job).map((t) => t.id), [b], 'then its child');
});

test('W4: state only moves forward, and terminal is terminal', () => {
  const a = H();
  let job = wm.plan(newJob(), [{ id: a, privacyLevel: 1 }]);
  assert.throws(() => wm.transition(job, a, 'done'),
    (e) => /illegal transition/.test(e.message),
    'pending cannot jump straight to done — it must be dispatched first');
  job = wm.transition(job, a, 'dispatched');
  assert.throws(() => wm.transition(job, a, 'done'),
    (e) => /needs a result/.test(e.message), 'cannot be done without a result');
  assert.throws(() => wm.transition(job, a, 'pending'),
    (e) => /illegal transition/.test(e.message), 'state never moves backwards');
  job = wm.transition(job, a, 'done', { result: 'ok' });
  assert.throws(() => wm.transition(job, a, 'failed'),
    (e) => /terminal/.test(e.message), 'a finished task stays finished');
  assert.equal(wm.summarize(job).state, 'done');
});

// ── dispatch: the three gates, in order ────────────────────────────────────
test('W2: a level-0 task NEVER leaves — refused before any crypto or peer lookup', () => {
  withWorker(() => {
    const job = wm.plan(newJob(0), [{ privacyLevel: 0 }]);
    assert.throws(
      () => wd.dispatch(job.tasks[0], job, worker.principalId, je.newJobMasterKey(), sigOf(issuer), 'secret'),
      (e) => e.code === 'DISPATCH_REFUSED' && /W2/.test(e.message),
      'level 0 must be refused at the door, not somewhere downstream');
    assert.equal(wm.mayLeave(job.tasks[0]), false);
  });
});

test('P2: a peer not on the allowlist is refused BEFORE the payload is encrypted', () => {
  withWorker(() => {
    const job = wm.plan(newJob(1), [{ privacyLevel: 1 }]);
    const stranger = attest.generateSigningKey().principalId;
    assert.throws(
      () => wd.dispatch(job.tasks[0], job, stranger, je.newJobMasterKey(), sigOf(issuer), 'q'),
      (e) => e.code === 'DISPATCH_REFUSED' && /ALLOWED_PEERS/.test(e.message),
      'policy must be checked before payload — an unlisted peer should learn nothing');
  });
});

test('W1: a task cannot be dispatched at a higher level than its job', () => {
  withWorker(() => {
    // plan() reconciles the job level UP to its tasks (W1), so a planned job
    // can never be mismatched. This check is defence-in-depth for a job built
    // by hand or loaded from storage — construct one the honest way first,
    // then corrupt it, to prove the guard exists at all.
    const planned = wm.plan(newJob(1), [{ privacyLevel: 3 }]);
    assert.equal(planned.privacy_level, 3, 'plan() must raise the job to its max task level');

    const smuggled = { ...planned, privacy_level: 1 };
    assert.throws(
      () => wd.dispatch(smuggled.tasks[0], smuggled, worker.principalId,
        je.newJobMasterKey(), sigOf(issuer), 'x'),
      (e) => e.code === 'DISPATCH_REFUSED' && /widely|widen|higher/.test(e.message),
      'a task must not widen the classification the job declared');
  });
});

// ── the round trip ─────────────────────────────────────────────────────────
test('dispatch → receive → acceptResult, with the master key never travelling', () => {
  withWorker(() => {
    const job = wm.plan(newJob(1), [{ privacyLevel: 1, capabilities: ['general_knowledge'] }]);
    const master = je.newJobMasterKey();
    const out = wd.dispatch(job.tasks[0], job, worker.principalId, master, sigOf(issuer),
      'five ways to cut inventory cost');

    assert.ok(out.payload && out.manifest && out.signature, 'a complete envelope');
    assert.ok(!JSON.stringify(out).includes(master.toString('hex')),
      'J2: the master key must never be in what we send');

    const rx = wd.receive(out, { master, seen: new Set() });
    assert.equal(rx.ok, true, 'a valid envelope must decrypt: ' + rx.problems.join(', '));
    assert.equal(rx.plaintext, 'five ways to cut inventory cost');

    // replay
    const again = wd.receive(out, { master, seen: new Set([out.manifest.nonce]) });
    assert.equal(again.ok, false, 'a captured envelope must not open twice');
    assert.match(again.problems.join(' '), /replay/);

    // result
    const reply = je.signResult(
      { jobId: job.id, taskId: job.tasks[0].id, worker: worker.principalId, result: '3 ways' },
      worker.privateKey);
    const pub = Buffer.from(worker.rawPublicKey).toString('base64');
    assert.equal(wd.acceptResult(reply, { workerPublicKey: pub, result: '3 ways' }).ok, true);
    assert.equal(wd.acceptResult(reply, { workerPublicKey: pub, result: 'TAMPERED' }).ok, false,
      'a result cannot be swapped after the worker signed it');
  });
});

test('W5/P1: a malformed envelope is a refusal, never a crash', () => {
  withWorker(() => {
    for (const bad of [null, undefined, {}, 'x', { manifest: null }]) {
      const r = wd.receive(bad, { master: je.newJobMasterKey() });
      assert.equal(r.ok, false, 'malformed must be refused');
      assert.ok(r.problems.length > 0, 'every refusal must say why');
    }
  });
});

test('the four levels are the plan’s four, in order', () => {
  assert.deepEqual(wm.LEVEL_NAMES, ['local', 'sanitized', 'encrypted', 'confidential']);
});


// ── C3: cancellation and expiry (the two states that were missing) ──────────
//
// WHY THESE TWO: the machine had no way for work to STOP except by
// succeeding or failing. An operator who wants a stuck job gone had no verb,
// and — the actual bug — createJob() wrote expires_at and NOTHING ever read
// it: a job's ttl was decorative, and a stale job would dispatch forever.

test('C3: a queued task can be cancelled, and cancellation is terminal', () => {
  const a = H();
  let job = wm.plan(newJob(), [{ id: a, privacyLevel: 1 }]);
  job = wm.transition(job, a, 'canceled', { result: 'operator stopped it' });
  assert.equal(job.tasks[0].state, 'canceled');
  assert.equal(job.tasks[0].error, 'operator stopped it');
  assert.equal(wm.summarize(job).state, 'canceled',
    'a cancelled job must NOT report done — that is the machine lying');
  assert.throws(() => wm.transition(job, a, 'dispatched'),
    (e) => /terminal/.test(e.message), 'canceled is terminal');
});

test('C3: a RUNNING task can be cancelled too', () => {
  const a = H();
  let job = wm.plan(newJob(), [{ id: a, privacyLevel: 1 }]);
  job = wm.transition(job, a, 'dispatched');
  job = wm.transition(job, a, 'canceled');
  assert.equal(job.tasks[0].state, 'canceled');
  assert.equal(wm.summarize(job).state, 'canceled');
});

test('C3: cancellation needs no result — there is no outcome to record', () => {
  const a = H();
  let job = wm.plan(newJob(), [{ id: a, privacyLevel: 1 }]);
  job = wm.transition(job, a, 'canceled');
  assert.equal(job.tasks[0].error, 'canceled by issuer');
});

test('C3: done and failed stay terminal — cancel cannot rewrite them', () => {
  const a = H();
  let job = wm.plan(newJob(), [{ id: a, privacyLevel: 1 }]);
  job = wm.transition(job, a, 'dispatched');
  job = wm.transition(job, a, 'done', { result: 'ok' });
  assert.throws(() => wm.transition(job, a, 'canceled'),
    (e) => /terminal/.test(e.message), 'a finished task stays finished');
});

test('C3: expiry was decorative — readyTasks now refuses an expired job', () => {
  const a = H();
  const job = wm.plan(
    wm.createJob({ issuer: issuer.principalId, ttlMs: 1000, now: 0 }),
    [{ id: a, privacyLevel: 0 }]);
  assert.ok(Number.isFinite(job.expires_at), 'createJob records expires_at');
  // before the deadline: dispatchable
  assert.equal(wm.readyTasks(job, 500).length, 1, 'not yet due');
  // after it: nothing, whether or not anyone recorded the expiry
  assert.deepEqual(wm.readyTasks(job, 2000), [],
    'an expired job must dispatch NOTHING — before this the ttl was never read');
});

test('C3: expireIfYet records WHY, and is idempotent', () => {
  const a = H();
  const job = wm.plan(
    wm.createJob({ issuer: issuer.principalId, ttlMs: 1000, now: 0 }),
    [{ id: a, privacyLevel: 0 }]);
  const live = wm.expireIfYet(job, 500);
  assert.equal(live.tasks[0].state, 'pending', 'not due yet — unchanged');
  assert.equal(live, job, 'and returned unchanged, not a copy');

  const dead = wm.expireIfYet(job, 2000);
  assert.equal(dead.tasks[0].state, 'expired', 'due tasks are recorded expired');
  assert.match(dead.tasks[0].error, /ttl elapsed/, 'the reason names the ttl');
  assert.equal(wm.summarize(dead).state, 'expired');

  // terminal states are terminal — a second pass must not throw or double-count
  const again = wm.expireIfYet(dead, 3000);
  assert.equal(again.tasks[0].state, 'expired');
  assert.equal(again.tasks[0].error, dead.tasks[0].error, 'idempotent');
});

test('C3: a fully-expired job reports expired, not done', () => {
  const a = H(), b = H();
  const job = wm.plan(
    wm.createJob({ issuer: issuer.principalId, ttlMs: 1000, now: 0 }),
    [{ id: a, privacyLevel: 0 }, { id: b, privacyLevel: 0 }]);
  const dead = wm.expireIfYet(job, 2000);
  assert.equal(wm.summarize(dead).state, 'expired');
});
