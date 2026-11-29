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
  const st = guard.getModelState(overrides.nodeId || 'bee-1');
  return {
    st,
    obs: { cpu_pct: null, mem_pct: null, tps: null, tokens_per_job: null,
           latency_p50: null, fail_rate: null, req_per_min: null, ...(overrides.obs || {}) },
    cum: { tokens: null, jobs: null, ...(overrides.cum || {}) },
    meta: { version: null, hwId: null, localModels: [], tools: [], quarantined: null,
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

test('LAW: every detector kind maps to an incident type, and migration 037 carries the FULL vocabulary', () => {
  const expected = ['behavior_drift', 'capability_mismatch', 'counter_regression',
                    'registration_churn', 'resource_spike', 'task_failure_streak', 'traffic_surge'];
  assert.deepEqual(Object.keys(guard.KIND_TO_INCIDENT).sort(), expected);

  const mig = read('migrations/037_hivv_guard.sql');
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
