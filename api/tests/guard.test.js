// api/tests/guard.test.js — HIVV-GUARD: detection, scoring, and THE LAW.
// Plan: HIVV_GUARD_PLAN.md. Pure unit tests — no gateway, no database.
//
//   cd api && node --test tests/guard.test.js
//
// The law under test: reputation/trust is never security authorization.
// GUARD may raise incidents and demote routing preference (Phase 2); it
// never mints grants, and policy.gate() never reads GUARD or honey.

'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const guard = require('../lib/guard');

const API_DIR = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(API_DIR, p), 'utf8');

beforeEach(() => guard._resetForTests());

function freshCtx(overrides = {}) {
  const nodeId = overrides.nodeId || 'bee-1';
  const st = guard.getModelState(nodeId);
  return {
    nodeId,
    st,
    obs: { cpu_pct: null, mem_pct: null, tps: null, tokens_per_job: null,
           latency_p50: null, fail_rate: null, req_per_min: null, ...(overrides.obs || {}) },
    cum: { tokens: null, jobs: null, ...(overrides.cum || {}) },
    meta: { version: null, hwId: null, macFp: null, localModels: [], tools: [], quarantined: null,
            flapEvents: 0, lastHeartbeat: null, registeredAt: null, statsFailed: null,
            ...(overrides.meta || {}) },
    dbRow: overrides.dbRow || {},
    now: overrides.now || Date.now(),
  };
}

const kindsOf = sigs => sigs.map(s => s.kind).sort();

// ── math ────────────────────────────────────────────────────────────────────

test('welford keeps a running mean/variance', () => {
  const s = { n: 0, mean: 0, m2: 0 };
  for (const x of [2, 4, 4, 4, 5, 5, 7, 9]) guard.welfordUpdate(s, x);
  assert.equal(s.n, 8);
  assert.ok(Math.abs(s.mean - 5) < 1e-9);
  const sd = guard.sdOf(s);
  assert.ok(sd > 2.0 && sd < 2.2, `sd ≈ 2.14, got ${sd}`);
});

test('median and MAD are robust; MAD=0 means "cannot judge" (null), never a false alarm', () => {
  assert.equal(guard.median([3, 1, 2]), 2);
  assert.equal(guard.median([4, 1, 2, 3]), 2.5);
  assert.equal(guard.madOf([5, 5, 5, 5]), 0);
  assert.equal(guard.robustZ(100, [5, 5, 5, 5]), null, 'zero dispersion → no verdict');
  assert.equal(guard.robustZ(100, [1, 2, 3]), null, 'too few observations → no verdict');
  const z = guard.robustZ(50, Array.from({ length: 40 }, (_, i) => 10 + (i % 3) - 1));
  assert.ok(z > 10, `far-off value scores high, got ${z}`);
});

test('semverLess compares numeric tuples and refuses junk', () => {
  assert.equal(guard.semverLess('2.1.0', '2.2.0'), true);
  assert.equal(guard.semverLess('2.10.0', '2.9.0'), false);
  assert.equal(guard.semverLess('2.1', '2.1.0'), false, 'equal is not less');
  assert.equal(guard.semverLess('nightly', '1.0.0'), false, 'junk never compares');
});

// ── the linear autoencoder ──────────────────────────────────────────────────

// Training world: feature0 ≈ feature1 (strongly correlated), everything else
// constant (zero variance → dropped as dimensions).
function aeTrainingRows(n = 60) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const a = 40 + (i % 11);
    const b = a + ((i % 2) ? 0.5 : -0.5);
    rows.push([a, b, 50, 50, 100, 0.1]);
  }
  return rows;
}

test('AE trains on coherent data and scores in-range joint weirdness HIGH', () => {
  const model = guard.trainAE(aeTrainingRows());
  assert.ok(model, 'trains from 60 observations');
  assert.deepEqual(model.activeDims, [0, 1], 'constant features are dropped');

  // Means/sds of the two active features from the training world.
  const rows = aeTrainingRows();
  const mean0 = rows.reduce((s, r) => s + r[0], 0) / rows.length;
  const mean1 = rows.reduce((s, r) => s + r[1], 0) / rows.length;
  const sd0 = Math.sqrt(rows.reduce((s, r) => s + (r[0] - mean0) ** 2, 0) / (rows.length - 1));
  const sd1 = Math.sqrt(rows.reduce((s, r) => s + (r[1] - mean1) ** 2, 0) / (rows.length - 1));

  // Coherent: both features move TOGETHER (the learned relationship).
  const coherent = { cpu_pct: mean0 + 2 * sd0, mem_pct: mean1 + 2 * sd1 };
  // Jointly weird: each feature is within ±2sd (individually IN RANGE) but
  // they move OPPOSITE — exactly what a per-metric threshold cannot see.
  const weird = { cpu_pct: mean0 + 2 * sd0, mem_pct: mean1 - 2 * sd1 };

  // The marginal claim: neither value is out of range on its own.
  assert.ok(Math.abs((weird.cpu_pct - mean0) / sd0) <= 3);
  assert.ok(Math.abs((weird.mem_pct - mean1) / sd1) <= 3);

  const c = guard.aeScore(coherent, model);
  const w = guard.aeScore(weird, model);
  assert.ok(c && w, 'both score');
  assert.ok(w.z > c.z + 5, `weird z (${w.z.toFixed(1)}) must exceed coherent z (${c.z.toFixed(1)})`);
  assert.ok(w.score > 0.8, `weird scores high, got ${w.score}`);
  assert.ok(c.score < 0.3, `coherent scores low, got ${c.score}`);
});

test('AE fails OPEN below the training floor and on empty models', () => {
  assert.equal(guard.trainAE(aeTrainingRows(40)), null, '40 rows < 50 → untrained');
  assert.equal(guard.aeScore({ cpu_pct: 50 }, null), null, 'no model → no verdict');
  assert.equal(guard.aeScore({ cpu_pct: 50 }, { err: { n: 3, mean: 0, m2: 0 } }), null,
    'too few error samples → no verdict');
});

// ── detectors ───────────────────────────────────────────────────────────────

test('counter_regression: self-contradiction is high, ledger contradiction is critical, monotone is silent', () => {
  // Monotone counters → silent.
  let ctx = freshCtx({ cum: { tokens: 1500, jobs: 20 } });
  ctx.st.prevCum = { tokens: 1000, jobs: 10 };
  assert.equal(guard.detectAll(ctx).length, 0, 'healthy counters raise nothing');

  // Node contradicts its own previous claim → high, node-claimed, one_time.
  ctx = freshCtx({ cum: { tokens: 500, jobs: 10 } });
  ctx.st.prevCum = { tokens: 1000, jobs: 10 };
  let sigs = guard.detectAll(ctx);
  let s = sigs.find(x => x.kind === 'counter_regression');
  assert.ok(s, 'regression detected');
  assert.equal(s.severity, 'high');
  assert.equal(s.provenance, 'node-claimed');
  assert.equal(s.evidence.one_time, true);

  // Node contradicts the HUB'S OWN ledger → critical, hub-observed.
  ctx = freshCtx({ cum: { tokens: 900 }, dbRow: { ledger: { seenTokens: 950 } } });
  ctx.st.prevCum = { tokens: 1000 };
  s = guard.detectAll(ctx).find(x => x.kind === 'counter_regression');
  assert.equal(s.severity, 'critical');
  assert.equal(s.provenance, 'hub-observed');
});

test('resource_spike: far above own baseline → high; pinned critical 3 sweeps → high; healthy → silent', () => {
  // Far above baseline (median 50, mad 1) → z huge → high.
  let ctx = freshCtx({ obs: { cpu_pct: 90 } });
  ctx.st.reservoirs.cpu_pct = Array.from({ length: 40 }, (_, i) => 50 + (i % 3) - 1);
  let s = guard.detectAll(ctx).find(x => x.kind === 'resource_spike');
  assert.ok(s && s.severity === 'high', `got ${s && s.severity}`);

  // At baseline → silent.
  ctx = freshCtx({ obs: { cpu_pct: 51 } });
  ctx.st.reservoirs.cpu_pct = Array.from({ length: 40 }, (_, i) => 50 + (i % 3) - 1);
  assert.equal(guard.detectAll(ctx).length, 0);

  // Pinned at critical (96%) where the baseline itself is 96 (mad=0 → no z):
  // the streak path must still catch it on the third sweep.
  ctx = freshCtx({ obs: { cpu_pct: 96 } });
  ctx.st.reservoirs.cpu_pct = Array.from({ length: 40 }, () => 96);
  assert.equal(guard.detectAll(ctx).length, 0, 'sweep 1: no streak yet');
  guard.detectAll(ctx);
  s = guard.detectAll(ctx).find(x => x.kind === 'resource_spike');
  assert.ok(s, 'sweep 3: pinned critical fires');
  assert.equal(s.severity, 'high');
  assert.equal(s.evidence.pinned_sweeps, 3);
  assert.equal(s.provenance, 'node-claimed', 'heartbeat numbers are claims');
});

test('task_failure_streak: 3 fail-only sweeps → high; a success resets; a burst → medium', () => {
  const ctx = freshCtx({
    dbRow: { prov: { requests: 110, successes: 90, failures: 20 } },
  });
  ctx.st.prevProv = { requests: 100, successes: 90, failures: 10 };

  // Sweep 1: +10 failures, 0 successes → medium burst (≥5), streak=1.
  let s = guard.detectAll(ctx).find(x => x.kind === 'task_failure_streak');
  assert.ok(s && s.severity === 'medium', `burst → medium, got ${s && s.severity}`);
  assert.equal(ctx.st.failStreak, 1);

  // Sweeps 2–3 keep failing with no successes → streak hits 3 → high.
  ctx.st.prevProv = { requests: 120, successes: 90, failures: 30 };
  ctx.dbRow.prov = { requests: 130, successes: 90, failures: 40 };
  guard.detectAll(ctx);
  ctx.st.prevProv = { requests: 130, successes: 90, failures: 40 };
  ctx.dbRow.prov = { requests: 140, successes: 90, failures: 50 };
  s = guard.detectAll(ctx).find(x => x.kind === 'task_failure_streak');
  assert.ok(s && s.severity === 'high', `streak → high, got ${s && s.severity}`);
  assert.equal(ctx.st.failStreak, 3);
  assert.equal(s.provenance, 'hub-observed', 'provenance is recorded hub-side');

  // A success resets the streak.
  ctx.st.prevProv = { requests: 140, successes: 90, failures: 50 };
  ctx.dbRow.prov = { requests: 145, successes: 95, failures: 50 };
  assert.equal(guard.detectAll(ctx).length, 0);
  assert.equal(ctx.st.failStreak, 0);
});

test('capability_mismatch: advertised-but-never-served fires; a served model is silent', () => {
  let ctx = freshCtx({ meta: { localModels: ['llama-7b', 'qwen-3b'] },
                       dbRow: { perf: { failOnlyModels: ['llama-7b'], failOnlyAttempts: { 'llama-7b': 5 } } } });
  let s = guard.detectAll(ctx).find(x => x.kind === 'capability_mismatch');
  assert.ok(s && s.severity === 'medium', 'one bad claim of two → medium');
  assert.deepEqual(s.evidence.never_served, ['llama-7b']);

  // Every advertised model never served → high.
  ctx = freshCtx({ meta: { localModels: ['llama-7b', 'qwen-3b'] },
                   dbRow: { perf: { failOnlyModels: ['llama-7b', 'qwen-3b'], failOnlyAttempts: {} } } });
  s = guard.detectAll(ctx).find(x => x.kind === 'capability_mismatch');
  assert.equal(s.severity, 'high');

  // The model serves fine → silent.
  ctx = freshCtx({ meta: { localModels: ['llama-7b'] },
                   dbRow: { perf: { servedModels: ['llama-7b'], failOnlyModels: [] } } });
  assert.equal(guard.detectAll(ctx).length, 0);

  // Advertised but NEVER ATTEMPTED is unproven, not a mismatch.
  ctx = freshCtx({ meta: { localModels: ['llama-7b'] }, dbRow: { perf: { failOnlyModels: [] } } });
  assert.equal(guard.detectAll(ctx).length, 0);
});

test('behavior_drift: AE path scores joint drift; untrained AE falls back to robust z', () => {
  // AE path: a model whose error distribution is tight (mean .1, sd .1).
  let ctx = freshCtx({ obs: { cpu_pct: 80, mem_pct: 20 } });
  ctx.st.activeDims = [0, 1];
  ctx.st.std = { cpu_pct: { mean: 50, sd: 10 }, mem_pct: { mean: 50, sd: 10 } };
  ctx.st.components = [[Math.SQRT1_2, Math.SQRT1_2]];
  ctx.st.err = { n: 100, mean: 0.1, m2: 1 };   // sd = sqrt(1/99) ≈ 0.1
  let s = guard.detectAll(ctx).find(x => x.kind === 'behavior_drift');
  assert.ok(s, 'joint drift detected via AE');
  assert.ok(s.evidence.ae_z > 10, `strong drift, got ${s.evidence.ae_z}`);

  // Same model, coherent values → silent.
  ctx = freshCtx({ obs: { cpu_pct: 60, mem_pct: 60 } });
  ctx.st.activeDims = [0, 1];
  ctx.st.std = { cpu_pct: { mean: 50, sd: 10 }, mem_pct: { mean: 50, sd: 10 } };
  ctx.st.components = [[Math.SQRT1_2, Math.SQRT1_2]];
  ctx.st.err = { n: 100, mean: 0.1, m2: 1 };
  assert.equal(guard.detectAll(ctx).length, 0, 'coherent vector raises nothing');

  // Untrained AE → robust-z fallback on a non-resource metric.
  guard._resetForTests();   // fresh state: the AE above must not be consulted
  ctx = freshCtx({ obs: { tps: 50 } });
  ctx.st.reservoirs.tps = Array.from({ length: 40 }, (_, i) => 10 + (i % 3) - 1);
  s = guard.detectAll(ctx).find(x => x.kind === 'behavior_drift');
  assert.ok(s, 'fallback catches a tps outlier');
  assert.match(s.evidence.via, /robust-z/);
});

test('traffic_surge: medium needs two consecutive sweeps; high fires at once', () => {
  const base = Array.from({ length: 40 }, (_, i) => 5 + (i % 3) - 1); // median 5, mad 1

  // z ≈ 5 (between 4 and 6): confirmation required.
  let ctx = freshCtx({ obs: { req_per_min: 12.4 } });
  ctx.st.reservoirs.req_per_min = base;
  assert.equal(guard.detectAll(ctx).length, 0, 'first elevated sweep waits for confirmation');
  let s = guard.detectAll(ctx).find(x => x.kind === 'traffic_surge');
  assert.ok(s && s.severity === 'medium', `second sweep confirms medium, got ${s && s.severity}`);
  assert.equal(s.evidence.confirm_sweeps, 2);

  // Far above (z ≥ 6) fires high immediately.
  ctx = freshCtx({ obs: { req_per_min: 40 } });
  ctx.st.reservoirs.req_per_min = base;
  s = guard.detectAll(ctx).find(x => x.kind === 'traffic_surge');
  assert.ok(s && s.severity === 'high', `extreme surge → high, got ${s && s.severity}`);
  assert.equal(s.provenance, 'hub-observed');
});

test('registration_churn: hw_id change → high one-time; version rollback → medium; flap burst → medium', () => {
  // hw_id change — the machine under the bee changed.
  let ctx = freshCtx({ meta: { hwId: 'bbb', version: '2.0.0' } });
  ctx.st.hwId = 'aaa';
  ctx.st.version = '2.0.0';
  let s = guard.detectAll(ctx).find(x => x.kind === 'registration_churn');
  assert.ok(s && s.severity === 'high');
  assert.equal(s.evidence.one_time, true);

  // Version rollback.
  ctx = freshCtx({ meta: { version: '2.0.0' } });
  ctx.st.version = '2.1.0';
  s = guard.detectAll(ctx).find(x => x.kind === 'registration_churn');
  assert.ok(s && s.severity === 'medium');
  assert.match(s.summary, /rolled back/);

  // Re-registration burst (early warning before auto-quarantine at 5/10min).
  ctx = freshCtx({ meta: { flapEvents: 4 } });
  ctx.st.flapPrev = 0;
  s = guard.detectAll(ctx).find(x => x.kind === 'registration_churn');
  assert.ok(s && s.severity === 'medium');
  assert.match(s.summary, /re-registrations/);

  // An active quarantine is high.
  ctx = freshCtx({ meta: { quarantined: { by: 'auto-flap' } } });
  s = guard.detectAll(ctx).find(x => x.kind === 'registration_churn');
  assert.ok(s && s.severity === 'high');

  // First sight of a bee (no prior state) raises nothing.
  guard._resetForTests();   // forget everything the cases above recorded
  ctx = freshCtx({ meta: { flapEvents: 4, version: '2.0.0' } });
  assert.equal(guard.detectAll(ctx).length, 0, 'no prior state → no churn claim');
});

test('registration_churn: mac_fp change → high one-time; stable/absent → nothing', () => {
  const A = 'a'.repeat(64), B = 'b'.repeat(64);

  // The NIC set under the bee changed (new box, swapped NIC, VM migrated).
  let ctx = freshCtx({ meta: { hwId: 'same', macFp: B } });
  ctx.st.hwId = 'same';
  ctx.st.macFp = A;
  let s = guard.detectAll(ctx).find(x => x.kind === 'registration_churn');
  assert.ok(s, 'a changed mac_fp must fire registration_churn');
  assert.equal(s.severity, 'high');
  assert.equal(s.evidence.one_time, true);
  assert.equal(s.evidence.mac_fp_changed, true);
  assert.equal(s.evidence.hw_id_changed, false, 'hw_id did NOT change here');
  assert.match(s.summary, /mac_fp changed/);

  // Same fingerprint → no claim.
  ctx = freshCtx({ meta: { macFp: A } });
  ctx.st.macFp = A;
  assert.equal(guard.detectAll(ctx).find(x => x.kind === 'registration_churn'), undefined,
    'a stable mac_fp must stay silent');

  // Absent on ONE side → no claim: a pre-CLI bee (no mac_fp yet) or a box
  // whose NICs are all randomized must not alarm — absence is not a change.
  ctx = freshCtx({ meta: { macFp: null } });
  ctx.st.macFp = A;
  assert.equal(guard.detectAll(ctx).find(x => x.kind === 'registration_churn'), undefined,
    'no incoming fingerprint → no claim');
  ctx = freshCtx({ meta: { macFp: B } });
  ctx.st.macFp = null;
  assert.equal(guard.detectAll(ctx).find(x => x.kind === 'registration_churn'), undefined,
    'no prior fingerprint → first sight, no claim');

  // First sight of a bee raises nothing (the general first-sight law).
  guard._resetForTests();
  ctx = freshCtx({ meta: { macFp: A } });
  assert.equal(guard.detectAll(ctx).length, 0, 'first sight → no signals');
});

test('macFp persists across restarts (fresh state, save shape, load shape)', () => {
  const src = read('lib/guard.js');
  assert.match(src, /macFp: null/, '_freshState must init macFp');
  assert.match(src, /macFp: st\.macFp/, 'saveState must persist macFp');
  assert.match(src, /macFp: s\.macFp \|\| null/, 'loadState must restore macFp');
  // advanceState adopts the latest observed fingerprint
  const ctx = freshCtx({ meta: { macFp: 'c'.repeat(64) } });
  guard.advanceState(ctx.st, ctx, ctx.now);
  assert.equal(ctx.st.macFp, 'c'.repeat(64), 'advanceState must adopt macFp');
});

// ── trust ───────────────────────────────────────────────────────────────────

test('trust: severity weights, clamp, worst kind, and the unproven null', () => {
  // No signals, few observations → unproven: trust is null (not 0, not 100).
  let t = guard.computeTrust([], 10);
  assert.equal(t.trust, null);
  assert.equal(t.unproven, true);

  // No signals, plenty of observations → clean 100.
  t = guard.computeTrust([], 100);
  assert.equal(t.trust, 100);
  assert.equal(t.unproven, false);

  // Weights: critical 15, high 7, medium 3, low 1.
  assert.equal(guard.computeTrust([{ severity: 'critical' }], 100).trust, 85);
  assert.equal(guard.computeTrust([{ severity: 'high' }, { severity: 'medium' }], 100).trust, 90);
  assert.equal(guard.computeTrust([{ severity: 'low' }], 100).trust, 99);

  // Clamped at 0, never negative.
  t = guard.computeTrust(Array.from({ length: 10 }, () => ({ severity: 'critical' })), 100);
  assert.equal(t.trust, 0);

  // Worst kind = highest severity present.
  t = guard.computeTrust([{ severity: 'medium', kind: 'traffic_surge' },
                          { severity: 'high', kind: 'behavior_drift' }], 100);
  assert.equal(t.worst_kind, 'behavior_drift');
});

// ── planners ────────────────────────────────────────────────────────────────

test('planSignalWrites: one active row per node+kind, severity only moves up, stale classified', () => {
  const sig = { kind: 'resource_spike', severity: 'medium', score: 0.5, summary: 's', evidence: {}, provenance: 'node-claimed' };

  // Fresh kind → insert.
  let plan = guard.planSignalWrites([], [sig]);
  assert.equal(plan.inserts.length, 1);
  assert.equal(plan.updates.length, 0);

  // Existing medium, new low → update but NOT worse; attempts bumps.
  plan = guard.planSignalWrites(
    [{ id: 7, kind: 'resource_spike', severity: 'medium', attempts: 1, evidence: {} }],
    [{ ...sig, severity: 'low' }]);
  assert.equal(plan.updates.length, 1);
  assert.equal(plan.updates[0].worse, false);
  assert.equal(plan.updates[0].existingSeverity, 'medium');
  assert.equal(plan.updates[0].attempts, 2);

  // Existing medium, new high → worse.
  plan = guard.planSignalWrites(
    [{ id: 7, kind: 'resource_spike', severity: 'medium', attempts: 1, evidence: {} }],
    [{ ...sig, severity: 'high' }]);
  assert.equal(plan.updates[0].worse, true);

  // A kind that stopped firing is stale (grace/expire candidate).
  plan = guard.planSignalWrites(
    [{ id: 9, kind: 'task_failure_streak', severity: 'high', attempts: 3, evidence: {} }],
    [sig]);
  assert.equal(plan.stale.length, 1);
  assert.equal(plan.stale[0].kind, 'task_failure_streak');
});

test('planIncidentWrites: high/critical only, one incident per node+type, repeats bump', () => {
  const high = { kind: 'counter_regression', severity: 'critical', summary: 'x', evidence: {} };
  const medium = { kind: 'resource_spike', severity: 'medium', summary: 'y', evidence: {} };

  // Only high/critical become incidents.
  let plan = guard.planIncidentWrites([], [high, medium], 'bee-1');
  assert.equal(plan.creates.length, 1);
  assert.equal(plan.creates[0].type, 'guard_counter_regression');
  assert.equal(plan.creates[0].severity, 'critical');

  // Already open for this node+type → bump, never duplicate.
  plan = guard.planIncidentWrites(
    [{ id: 'inc-1', node_id: 'bee-1', incident_type: 'guard_counter_regression', evidence: { attempts: 1 } }],
    [high], 'bee-1');
  assert.equal(plan.creates.length, 0);
  assert.equal(plan.bumps.length, 1);
  assert.equal(plan.bumps[0].attempts, 2);

  // Another node's open incident does not block this node's.
  plan = guard.planIncidentWrites(
    [{ id: 'inc-2', node_id: 'bee-2', incident_type: 'guard_counter_regression' }],
    [high], 'bee-1');
  assert.equal(plan.creates.length, 1);
});

// ── THE LAW ─────────────────────────────────────────────────────────────────

test('LAW: the policy gate reads nothing from GUARD or honey', () => {
  const policySrc = read('lib/policy.js');
  assert.ok(!/require\(['"][^'"]*guard/.test(policySrc), 'policy.js must not require guard');
  assert.ok(!/require\(['"][^'"]*honey/.test(policySrc), 'policy.js must not require honey');
  assert.ok(!/hivv_guard/.test(policySrc), 'policy.js must not touch guard tables');
  assert.ok(!/honey/i.test(policySrc.replace(/honeybee/gi, '')), 'policy.js must not read honey');
  // The gate's verdicts come from exactly these four inputs.
  assert.match(policySrc, /caps\.resolve/, 'gate resolves capabilities');
  assert.match(policySrc, /loadPolicies/, 'gate reads policy docs');
  assert.match(policySrc, /_consumeGrant|requestGrant/, 'gate consults grants');
  assert.match(policySrc, /_resolveDelegationChain/, 'gate resolves delegations');
});

test('LAW: GUARD never mints grants and exports no authorization-shaped API', () => {
  // Strip comments first — we are scanning CODE, and the file header
  // legitimately says "policy.gate() never reads GUARD".
  const stripComments = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const guardSrc = stripComments(read('lib/guard.js'));
  assert.ok(!/hivv_grants/.test(guardSrc), 'guard.js must not write grants');
  assert.ok(!/require\(['"][^'"]*policy/.test(guardSrc), 'guard.js must not require policy');
  assert.ok(!/require\(['"][^'"]*honey/.test(guardSrc), 'guard.js must not mint honey');
  assert.ok(!/\bgate\s*\(/.test(guardSrc), 'guard.js must not call the policy gate');

  const shaped = Object.keys(guard).filter(k => /grant|allow|authoriz|permission|approve/i.test(k));
  assert.deepEqual(shaped, [], `guard exports must be intelligence-shaped only, found: ${shaped}`);
});

test('LAW: every detector kind maps to an incident type, and migration 041 carries the FULL vocabulary', () => {
  const expected = ['behavior_drift', 'capability_mismatch', 'counter_regression',
                    'registration_churn', 'relationship_drift', 'resource_spike',
                    'task_failure_streak', 'traffic_surge'];
  assert.deepEqual(Object.keys(guard.KIND_TO_INCIDENT).sort(), expected);

  // Migration 041 is the CURRENT vocabulary source (it re-adds the CHECK with
  // all 21 types); 037/039/040 carried the list forward in between.
  const mig = read('migrations/041_hivv_guard_edges.sql');
  // Every pre-existing type must survive the CHECK extension (017/031 lesson).
  for (const t of ['node_offline', 'node_stale', 'node_restart_loop', 'node_crash',
                   'port_unreachable', 'model_unavailable', 'network_partition',
                   'hub_unreachable', 'auth_failure', 'config_error',
                   'upgrade_suspicious', 'upgrade_failed', 'identity_revoked']) {
    assert.ok(mig.includes(`'${t}'`), `migration must carry '${t}' forward`);
  }
  // And every guard type.
  for (const type of Object.values(guard.KIND_TO_INCIDENT)) {
    assert.ok(mig.includes(`'${type}'`), `migration must allow '${type}'`);
  }
});

test('LAW: signals carry evidence provenance — hub-observed vs node-claimed', () => {
  // The distinction that keeps a lying bee from grading itself: every signal
  // declares who could have fabricated its numbers.
  const ctx = freshCtx({ obs: { cpu_pct: 90 }, cum: { tokens: 500 } });
  ctx.st.prevCum = { tokens: 1000 };
  ctx.st.reservoirs.cpu_pct = Array.from({ length: 40 }, (_, i) => 50 + (i % 3) - 1);
  const sigs = guard.detectAll(ctx);
  assert.ok(sigs.length >= 2);
  for (const s of sigs) {
    assert.ok(['hub-observed', 'node-claimed'].includes(s.provenance),
      `${s.kind} must declare provenance`);
  }
  // A counter regression vs the hub's own ledger is hub-observed.
  const ctx2 = freshCtx({ cum: { tokens: 900 }, dbRow: { ledger: { seenTokens: 950 } } });
  ctx2.st.prevCum = { tokens: 1000 };
  const reg = guard.detectAll(ctx2).find(x => x.kind === 'counter_regression');
  assert.equal(reg.provenance, 'hub-observed');
});

test('LAW: severities come from the closed vocabulary', () => {
  const ctx = freshCtx({ obs: { cpu_pct: 90, req_per_min: 40, tps: 50 },
                         cum: { tokens: 500 },
                         meta: { hwId: 'b', flapEvents: 9, quarantined: { by: 'x' } },
                         dbRow: { prov: { requests: 110, successes: 90, failures: 30 },
                                  perf: { failOnlyModels: ['m1'], failOnlyAttempts: { m1: 9 } },
                                  ledger: { seenTokens: 950 } } });
  ctx.st.prevCum = { tokens: 1000 };
  ctx.st.prevProv = { requests: 100, successes: 90, failures: 10 };
  ctx.st.flapPrev = 0;
  ctx.st.hwId = 'a';
  ctx.st.reservoirs.cpu_pct = Array.from({ length: 40 }, (_, i) => 50 + (i % 3) - 1);
  ctx.st.reservoirs.req_per_min = Array.from({ length: 40 }, (_, i) => 5 + (i % 3) - 1);
  ctx.st.reservoirs.tps = Array.from({ length: 40 }, (_, i) => 10 + (i % 3) - 1);
  for (const s of guard.detectAll(ctx)) {
    assert.ok(['low', 'medium', 'high', 'critical'].includes(s.severity),
      `${s.kind} severity ${s.severity} outside vocabulary`);
    assert.ok(typeof s.score === 'number' && s.score >= 0 && s.score <= 1,
      `${s.kind} score must be in [0,1]`);
    assert.ok(s.summary && s.summary.length > 0, `${s.kind} must explain itself`);
    assert.ok(s.evidence && typeof s.evidence === 'object', `${s.kind} must attach evidence`);
  }
});

test('extractRow: hub extraction pulls heartbeat truth and computes rates', () => {
  const st = guard.getModelState('bee-x');
  st.prevCum = { tokens: 1000, jobs: 10 };
  st.lastSweepAt = Date.now() - 60000;
  st.prevProv = { requests: 100, successes: 95, failures: 5 };
  const node = {
    node_id: 'bee-x', version: '2.0.0', hw_id: 'hw1',
    total_cpu_percent: 42, total_mem_percent: 55,
    cum: { tokens_processed: 1600, tasks_completed: 16 },
    metrics: { cpu_percent: 42, mem_pct: 55 },
    local_models: ['m1'], tools: ['web_search'], flap_events: 0,
    last_heartbeat: Date.now(),
  };
  const row = guard.extractRow(node, st, Date.now(), {
    prov: { requests: 130, successes: 125, failures: 5, avg_ttfb_ms: 800 },
    ledger: { seenTokens: 1000 },
  });
  assert.equal(row.obs.cpu_pct, 42);
  assert.equal(row.obs.mem_pct, 55);
  assert.ok(Math.abs(row.obs.tps - 10) < 0.5, `10 tok/s over 60s, got ${row.obs.tps}`);
  assert.equal(row.obs.tokens_per_job, 100, '1600/16');
  assert.equal(row.obs.latency_p50, 800);
  assert.ok(Math.abs(row.obs.req_per_min - 30) < 0.1, '30 requests/min, got ' + row.obs.req_per_min);
  assert.equal(row.meta.localModels[0], 'm1');
  assert.equal(row.cum.tokens, 1600);
});


// ── Phase 2: the router-facing surface ─────────────────────────────────────

test('Phase 2: trustOf/quarantineSet — memory-only, fail-open defaults, copy-on-read', () => {
  guard._resetForTests();
  // No sweep has run (no DB) → everything unproven, nothing quarantined:
  // this is the fail-open state the router sees in local mode.
  assert.deepEqual(guard.trustOf('anyone'), { trust: null, unproven: true });
  assert.equal(guard.quarantineSet().size, 0);

  guard._setCachesForTests(
    { a: { trust: 90, unproven: false }, b: { trust: null, unproven: true } },
    ['a']);
  assert.equal(guard.trustOf('a').trust, 90);
  assert.equal(guard.trustOf('b').trust, null, 'null trust, not 0');
  assert.deepEqual(guard.trustOf('never-seen'), { trust: null, unproven: true });
  assert.ok(guard.quarantineSet().has('a'));

  // copy-on-read: a caller cannot poison the cache through the returned Set
  const s = guard.quarantineSet();
  s.add('injected');
  assert.ok(!guard.quarantineSet().has('injected'), 'quarantineSet must be a copy');
  guard._resetForTests();
});

test('Phase 2: filterCandidates — isolation with the fail-open law', () => {
  const targets = [
    { nodeId: 'good' },
    { nodeId: 'bad' },
    { url: 'http://localhost:8080' },   // hub-local entry: never a bee, never filtered
  ];
  // no data → unchanged (fail-open #1)
  assert.equal(guard.filterCandidates(targets, null), targets);
  assert.equal(guard.filterCandidates(targets, new Set()), targets);
  const empty = [];
  assert.equal(guard.filterCandidates(empty, new Set(['x'])), empty, 'empty list passes through untouched');

  // the critical bee is isolated; hub-local entries survive
  const out = guard.filterCandidates(targets, new Set(['bad']));
  assert.deepEqual(out.map(t => t.nodeId || 'local'), ['good', 'local']);

  // would-empty → original kept (fail-open #2: routing to the worst bee
  // beats routing to nobody)
  assert.equal(guard.filterCandidates([{ nodeId: 'bad' }], new Set(['bad'])).length, 1);
  assert.equal(guard.filterCandidates([{ nodeId: 'bad' }, { nodeId: 'worse' }],
    new Set(['bad', 'worse'])).length, 2);
});


// ── Phase 3A: ae-deep — the nonlinear scorer (Python trains, Node scores) ──

test('Phase 3A: deep loader fail-open chain + hand-computed forward pass', () => {
  const os = require('node:os');
  const crypto = require('node:crypto');
  guard._resetForTests();
  const origDir = process.env.HIVV_DATA_DIR;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-deep-'));
  process.env.HIVV_DATA_DIR = home;
  try {
    const dir = path.join(home, 'hivv-guard');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'ae-deep.json');
    const side = path.join(dir, 'ae-deep.sha256');
    const digest = b => crypto.createHash('sha256').update(b).digest('hex');

    // absent (no sidecar either) → honest absence, never a score
    let m = guard.loadDeepModel({ force: true });
    assert.equal(m.ok, false);
    assert.equal(m.reason, 'absent');
    assert.equal(guard.deepScore('bee-x', { cpu_pct: 2 }), null);

    // a crafted artifact whose math is hand-checkable:
    // W1 picks dims 0,1 through a relu gate; W2 copies them back.
    const model = {
      format: 'hivv-guard-ae-deep.v1',
      features: guard.FEATURES,
      arch: [6, 3, 6],
      weights: {
        W1: [[1, 0, 0, 0, 0, 0], [0, 1, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0]],
        b1: [0, 0, 0],
        W2: [[1, 0, 0], [0, 1, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]],
        b2: [0, 0, 0, 0, 0, 0],
      },
      error: { mean: 0.1, sd: 0.1 },
      normalization: { 'bee-x': { mean: [0, 0, 0, 0, 0, 0], sd: [1, 1, 1, 1, 1, 1] } },
      trained: { vectors: 100 },
    };
    const blob = JSON.stringify(model, null, 1);
    fs.writeFileSync(file, blob);
    // json present, sidecar not yet → a crash mid-write reads as ABSENT (law)
    m = guard.loadDeepModel({ force: true });
    assert.equal(m.reason, 'absent');

    fs.writeFileSync(side, digest(blob) + '  ae-deep.json\n');
    m = guard.loadDeepModel({ force: true });
    assert.equal(m.ok, true, `expected ready, got ${m.reason}`);

    // HAND-COMPUTED: z=[2,-3,0,0,0,0] → h=relu([2,-3,0])=[2,0,0]
    // → xhat=[2,0,0,0,0,0] → err=||(0,3,0,0,0,0)||=3 → z=(3-0.1)/0.1=29 → score 1
    let s = guard.deepScore('bee-x', { cpu_pct: 2, mem_pct: -3 });
    assert.ok(Math.abs(s.error - 3) < 1e-12, `error ${s.error}`);
    assert.ok(Math.abs(s.z - 29) < 1e-9, `z ${s.z}`);
    assert.equal(s.score, 1);
    assert.equal(s.via, 'ae-deep');

    // coherent: z=[2,1,0,…] → xhat=[2,1,0,…] → err 0 → z=-1 → score 0
    s = guard.deepScore('bee-x', { cpu_pct: 2, mem_pct: 1 });
    assert.ok(Math.abs(s.error) < 1e-12, `error ${s.error}`);
    assert.ok(s.z < 0 && s.score === 0);

    // every feature missing → standardized zeros → err 0
    s = guard.deepScore('bee-x', {});
    assert.ok(Math.abs(s.error) < 1e-12);

    // tampered bytes → sha256 → null scores (fail-open)
    fs.writeFileSync(file, blob + ' ');
    m = guard.loadDeepModel({ force: true });
    assert.equal(m.reason, 'sha256');
    assert.equal(guard.deepScore('bee-x', { cpu_pct: 2 }), null);

    // a bee outside the training set → null (production falls back to ae-linear)
    fs.writeFileSync(file, blob);
    fs.writeFileSync(side, digest(blob) + '\n');
    assert.equal(guard.deepScore('bee-stranger', { cpu_pct: 2 }), null);

    // THE DETECTOR PREFERES DEEP: fresh state (ae-linear untrained) but the
    // nodeId is covered by the artifact → evidence.via says ae-deep.
    guard._resetForTests();
    const ctx = freshCtx({ nodeId: 'bee-x', obs: { cpu_pct: 2, mem_pct: -3 } });
    const sigs = guard.detectAll(ctx);
    const drift = sigs.find(x => x.kind === 'behavior_drift');
    assert.ok(drift, 'deep reconstruction error must raise drift');
    assert.equal(drift.evidence.via, 'ae-deep');
    assert.equal(drift.severity, 'high', 'z=29 is far past the high threshold');
    // and with NO artifact the same context falls back to linear (untrained
    // here) → no drift: absence never fabricates a signal
    fs.rmSync(dir, { recursive: true, force: true });
    guard._resetForTests();
    const ctx2 = freshCtx({ nodeId: 'bee-x', obs: { cpu_pct: 2, mem_pct: -3 } });
    assert.equal(guard.detectAll(ctx2).find(x => x.kind === 'behavior_drift'), undefined);
  } finally {
    if (origDir === undefined) delete process.env.HIVV_DATA_DIR;
    else process.env.HIVV_DATA_DIR = origDir;
    fs.rmSync(home, { recursive: true, force: true });
    guard._resetForTests();
  }
});


// ── Phase 3B: relationship edges + drift ────────────────────────────────────

test('Phase 3B: jensenShannon — identical 0, disjoint 1, empty is null (never drift)', () => {
  const same = [{ d: 'a', requests: 10 }, { d: 'b', requests: 10 }];
  assert.ok(Math.abs(guard.jensenShannon(same, same)) < 1e-12, 'identical mix → 0');
  const swap = [{ d: 'a', requests: 18 }, { d: 'b', requests: 2 }];
  const other = [{ d: 'a', requests: 2 }, { d: 'b', requests: 18 }];
  const jsd = guard.jensenShannon(swap, other);
  assert.ok(jsd > 0.4 && jsd < 0.7, `swapped mix lands mid-range, got ${jsd}`);
  assert.ok(Math.abs(jsd - guard.jensenShannon(other, swap)) < 1e-12, 'symmetric');
  assert.equal(guard.jensenShannon(same, [{ d: 'c', requests: 20 }]), 1, 'no overlap → 1');
  assert.equal(guard.jensenShannon([], same), null, 'no traffic → null, never a verdict');
  assert.equal(guard.jensenShannon(same, []), null);
});

test('Phase 3B: shapeRelations — newest hour is recent, older is baseline, digests only', () => {
  const h = ms => new Date(ms).toISOString();
  const hour = 3600000;
  const now = Date.now();
  const rows = [
    { node_id: 'n1', who: 'alice', bucket: h(now - 3 * hour), requests: 12, ok: 12 },
    { node_id: 'n1', who: 'bob', bucket: h(now - 2 * hour), requests: 8, ok: 8 },
    { node_id: 'n1', who: 'alice', bucket: h(now - hour), requests: 15, ok: 15 },
    { node_id: 'n1', who: 'carol', bucket: h(now - hour), requests: 5, ok: 3 },
    // a bee with ONE bucket only: baseline stays empty — unknown ≠ drift
    { node_id: 'new-bee', who: 'alice', bucket: h(now - hour), requests: 30, ok: 30 },
  ];
  const byNode = guard.shapeRelations(rows);
  const n1 = byNode.get('n1');
  assert.equal(n1.recent.length, 2, 'both rows of the newest bucket are recent');
  assert.equal(n1.baseline.length, 2, 'earlier buckets are baseline');
  assert.deepEqual(n1.recent.map(x => x.d).sort(),
    [guard.principalDigest('alice'), guard.principalDigest('carol')].sort());
  // failures derived from requests − ok; carol: 5−3=2
  const carol = n1.recent.find(x => x.d === guard.principalDigest('carol'));
  assert.equal(carol.failures, 2);
  // THE PRIVACY LAW: nothing in the shaped output carries a raw principal
  for (const e of [n1.recent, n1.baseline, byNode.get('new-bee').recent]) {
    for (const item of e) {
      assert.equal(item.who, undefined, 'raw principals never leave the harvest');
      assert.match(item.d, /^[0-9a-f]{16}$/, 'digest form');
    }
  }
  assert.equal(byNode.get('new-bee').baseline.length, 0, 'one bucket → no baseline');
});

test('Phase 3B: relationship_drift detector — volume rules, JSD thresholds, fail-jump escalation', () => {
  const R = (d, requests, failures = 0) => ({ d, requests, failures });

  // healthy: identical mix → no signal
  let ctx = freshCtx({ dbRow: { relations: {
    recent: [R('a', 15), R('b', 15)],
    baseline: [R('a', 20), R('b', 20)],
  } } });
  assert.equal(guard.detectAll(ctx).filter(s => s.kind === 'relationship_drift').length, 0);

  // thin recent traffic → silent (a quiet hour is not a new crowd)
  ctx = freshCtx({ dbRow: { relations: {
    recent: [R('c', 5)], baseline: [R('a', 30), R('b', 30)],
  } } });
  assert.equal(guard.detectAll(ctx).filter(s => s.kind === 'relationship_drift').length, 0);

  // no baseline (brand-new bee) → silent: unknown is not drift
  ctx = freshCtx({ dbRow: { relations: { recent: [R('c', 30)], baseline: [] } } });
  assert.equal(guard.detectAll(ctx).filter(s => s.kind === 'relationship_drift').length, 0);

  // complete crowd swap → JSD 1 → high, newcomers named, digests only
  ctx = freshCtx({ dbRow: { relations: {
    recent: [R('c', 20), R('d', 10)], baseline: [R('a', 30), R('b', 30)],
  } } });
  let s = guard.detectAll(ctx).find(x => x.kind === 'relationship_drift');
  assert.ok(s, 'crowd swap must fire');
  assert.equal(s.severity, 'high');
  assert.equal(s.evidence.jsd, 1);
  assert.deepEqual(s.evidence.newcomers.sort(), ['c', 'd']);
  assert.equal(s.provenance, 'hub-observed', 'the hub counted who asked');

  // flipped mix (JSD ≈ 0.53) → medium …
  ctx = freshCtx({ dbRow: { relations: {
    recent: [R('a', 18), R('b', 2)], baseline: [R('a', 2), R('b', 18)],
  } } });
  s = guard.detectAll(ctx).find(x => x.kind === 'relationship_drift');
  assert.ok(s && s.severity === 'medium', `got ${s && s.severity} (jsd ${s && s.evidence.jsd})`);

  // … the same shift PLUS a failure jump (≥40pp) escalates to high
  ctx = freshCtx({ dbRow: { relations: {
    recent: [R('a', 18, 4), R('b', 2, 4)], baseline: [R('a', 2), R('b', 18)],
  } } });
  s = guard.detectAll(ctx).find(x => x.kind === 'relationship_drift');
  assert.ok(s && s.severity === 'high', `fail jump must escalate, got ${s && s.severity}`);
  assert.ok(s.evidence.recent_fail_rate - s.evidence.baseline_fail_rate >= 0.4);

  // absent relations (harvest failed) → detector silent: fail-open
  ctx = freshCtx({ dbRow: {} });
  assert.equal(guard.detectAll(ctx).filter(x => x.kind === 'relationship_drift').length, 0);
});
