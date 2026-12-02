// api/lib/guard.js — HIVV-GUARD: trust & anomaly intelligence.
// Plan: HIVV_GUARD_PLAN.md. Priority: CRITICAL.
//
// WHAT THIS IS
//   A hub-side sweep that watches every bee for behavior unlike itself:
//   counters moving backwards, resource spikes against the bee's OWN
//   baseline, failure streaks, capability claims it never serves, joint
//   behavioral drift (a linear autoencoder — PCA by another name), traffic
//   surges, and registration/identity churn. Each finding is a SIGNAL with
//   evidence; high/critical signals raise incidents; trust is a score.
//
// THE LAW (enforced by api/tests/guard.test.js)
//   Reputation is never security authorization — and neither is trust.
//   GUARD may raise incidents and (Phase 2) demote routing preference.
//   It NEVER reads or writes grants, and policy.gate() never reads GUARD.
//   Honey = contribution · GUARD = belief · policy = the only door.
//
// EVIDENCE PROVENANCE
//   `hub-observed` — the hub measured it (receipts, perf rows, its own ledger
//   cursor). `node-claimed` — the node reported it (heartbeats). A compromised
//   node can lie about its own CPU; it cannot fake the hub's own receipts.
//   Node-claimed anomalies are weaker evidence and escalate only with
//   repetition or corroboration.

'use strict';

// ---- constants -------------------------------------------------------------
const SWEEP_MS = 60000;              // one pass per minute, like the honey sweep
const SIGNAL_TTL_S = 7 * 24 * 3600;  // an active signal lives 7 days unless refreshed
const STALE_GRACE_S = 600;           // a persistent signal that stops re-firing gets 10 min grace
const RESERVOIR_MAX = 200;           // recent raw values kept per metric (median/MAD)
const EWMA_ALPHA = 0.3;
const AE_WINDOW = 200;               // raw feature vectors kept for the autoencoder
const AE_RETRAIN_EVERY = 25;         // retrain after this many NEW observations
const MIN_TRAIN_OBS = 50;            // AE needs this many vectors before it may score
const MIN_ROBUST_OBS = 30;           // robust z needs this many reservoir values
const MIN_OBS_UNPROVEN = 30;         // below this with no signals → trust: null (unproven)
const AE_K = 2;                      // principal components kept
const AE_Z_MEDIUM = 3;               // reconstruction z → medium signal
const AE_Z_HIGH = 4.5;               // reconstruction z → high signal

const SEVERITY_WEIGHT = { low: 1, medium: 3, high: 7, critical: 15 };
const SEVERITY_RANK = { low: 1, medium: 2, high: 3, critical: 4 };

// The behavioral feature vector — fixed order, everything else keys off this.
const FEATURES = ['cpu_pct', 'mem_pct', 'tps', 'tokens_per_job', 'latency_p50', 'fail_rate'];

// Detector kind → incident_type (must match migration 039's vocabulary —
// the CURRENT source of truth after 037 added the first seven).
const KIND_TO_INCIDENT = {
  counter_regression: 'guard_counter_regression',
  resource_spike: 'guard_resource_spike',
  task_failure_streak: 'guard_task_failures',
  capability_mismatch: 'guard_capability_mismatch',
  behavior_drift: 'guard_behavior_drift',
  traffic_surge: 'guard_traffic_surge',
  registration_churn: 'guard_registration_churn',
  relationship_drift: 'guard_relationship_drift',
};

// Kinds that describe an ONGOING state: when they stop re-firing they get a
// 10-minute grace then expire (trust recovers). One-time events (a counter
// regression, an hw_id change) carry `one_time: true` in evidence and live
// their full 7 days unless an operator dismisses them.
const GRACE_KINDS = new Set([
  'resource_spike', 'task_failure_streak', 'behavior_drift',
  'traffic_surge', 'capability_mismatch', 'registration_churn',
  'relationship_drift',
]);

const KIND_LABEL = {
  counter_regression: 'counter regression',
  resource_spike: 'resource spike',
  task_failure_streak: 'task failure streak',
  capability_mismatch: 'capability mismatch',
  behavior_drift: 'behavior drift',
  traffic_surge: 'traffic surge',
  registration_churn: 'registration churn',
  relationship_drift: 'relationship drift',
};

// Orchestrator's own stress thresholds (cpuCritical 95, memCritical 90).
const CRIT_CPU = 95;
const CRIT_MEM = 90;
const CRIT_STREAK_NEEDED = 3;   // pinned critical for 3 sweeps → high signal
const ROBUST_Z_MEDIUM = 4;
const ROBUST_Z_HIGH = 6;
const FAIL_STREAK_HIGH = 3;     // 3 consecutive sweeps failing-only → high
const FAIL_BURST_MEDIUM = 5;    // ≥5 new failures in one sweep → medium
const FLAP_EARLY_WARNING = 3;   // re-registers in a sweep — before auto-quarantine (5/10min)
const TRAFFIC_CONFIRM = 2;      // medium surge needs 2 consecutive sweeps
// relationship_drift (Phase 3B): WHO talks to this bee changed shape.
const REL_MIN_REQUESTS = 10;    // both sides need this much traffic to judge
const REL_JSD_MEDIUM = 0.30;    // Jensen–Shannon divergence (0..1) → medium
const REL_JSD_HIGH = 0.55;      // → high
const REL_FAIL_DELTA = 0.40;    // recent fail-rate minus baseline → high

// ---- module state ----------------------------------------------------------
let pool = null;
let orch = null;
let timer = null;
let schemaReady = false;
let schemaInflight = null;   // single-flight: start() + first sweep race
const models = new Map();       // nodeId → model state (see _freshState)

// ── Phase 2: the router-facing view (rebuilt wholesale every sweep) ────────
// trustCache: nodeId → trust (0..100) | null (unproven). quarantine: nodeIds
// with an ACTIVE critical signal — isolation, not authorization. Both are
// IN-MEMORY and fail-open by construction: no DB → no sweep → empty caches →
// the router sees nothing and filters nothing.
const trustCache = new Map();   // nodeId → { trust, unproven }
let quarantine = new Set();

/**
 * The current trust for a node — sync, memory-only (the sweep refreshes it).
 * Returns { trust: null, unproven: true } for anything unmeasured: no data is
 * not zero and not a hundred (the house law).
 */
function trustOf(nodeId) {
  const t = trustCache.get(nodeId);
  return t ? { trust: t.trust, unproven: t.unproven } : { trust: null, unproven: true };
}

/** NodeIds with active CRITICAL signals — a Set (copied; callers may not mutate ours). */
function quarantineSet() {
  return new Set(quarantine);
}

/**
 * The quarantine HARD FILTER for routing candidates (Phase 2 — HIVV_GUARD_PLAN
 * §3). A bee with an active critical signal stops receiving work; this is
 * isolation in the same family as the privacy gate, and it has exactly the
 * fail-open law the tool-capable filter has:
 *   · no quarantine data (empty set / null) → candidates unchanged;
 *   · filtering would EMPTY the list → candidates unchanged (the worst bee
 *     still answers rather than routing to nobody);
 *   · hub-local entries (no nodeId) are never filtered — they are not bees.
 * THE LAW: this only ranks/gates WHERE WORK GOES — it never opens or closes
 * the policy door. A quarantined node's tools still need grants like anyone's.
 */
function filterCandidates(targets, q) {
  if (!Array.isArray(targets) || !targets.length) return targets;
  if (!q || !q.size) return targets;
  const free = targets.filter(t => !t || !t.nodeId || !q.has(t.nodeId));
  return free.length ? free : targets;
}

// ---- small math ------------------------------------------------------------
function num(x) {
  const v = Number(x);
  return Number.isFinite(v) ? v : null;
}
function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}
function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

// Welford: running mean/variance in one pass. s = {n, mean, m2}.
function welfordUpdate(s, x) {
  if (!Number.isFinite(x)) return s;
  s.n += 1;
  const d = x - s.mean;
  s.mean += d / s.n;
  s.m2 += d * (x - s.mean);
  return s;
}
function sdOf(s) {
  if (!s || s.n < 2) return null;
  const v = s.m2 / (s.n - 1);
  return v > 0 ? Math.sqrt(v) : null;
}
function ewma(prev, x, a = EWMA_ALPHA) {
  if (!Number.isFinite(x)) return prev;
  if (prev == null || !Number.isFinite(prev)) return x;
  return prev * (1 - a) + x * a;
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
// Median absolute deviation — the robust dispersion. mad=0 (all identical)
// means we cannot judge deviation → null (fail-open, never a false alarm).
function madOf(values) {
  const med = median(values);
  if (med == null) return null;
  return median(values.map(v => Math.abs(v - med)));
}
// Robust z: 0.6745·(x − median)/MAD. null when we cannot measure dispersion.
function robustZ(x, values) {
  if (!Number.isFinite(x) || !values || values.length < MIN_ROBUST_OBS) return null;
  const med = median(values);
  const mad = madOf(values);
  if (med == null || mad == null || mad <= 0) return null;
  return (0.6745 * (x - med)) / mad;
}

// ---- the linear autoencoder (PCA by another name) --------------------------
// Honest naming: a single-hidden-layer autoencoder with linear activations
// learns the principal subspace of its inputs; reconstruction error is the
// anomaly score. It catches JOINT weirdness that per-metric z misses — every
// metric in range, but not in the relationship the node has always had.
function _powerIteration(C, k) {
  const n = C.length;
  let A = C.map(r => r.slice());
  const comps = [];
  for (let c = 0; c < k; c++) {
    // Deterministic start direction — same input, same model, testable.
    let v = new Array(n).fill(0).map((_, i) => Math.cos((i + 1) * (c + 1)));
    for (let it = 0; it < 200; it++) {
      const w = A.map(row => row.reduce((s, x, i) => s + x * v[i], 0));
      const norm = Math.sqrt(w.reduce((s, x) => s + x * x, 0));
      if (!(norm > 1e-12)) break;
      v = w.map(x => x / norm);
    }
    const lam = v.reduce((s, x, i) => s + x * A[i].reduce((t, y, j) => t + y * v[j], 0), 0);
    if (!(lam > 1e-9)) break;
    comps.push({ v, lambda: lam });
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) A[i][j] -= lam * v[i] * v[j];
  }
  return comps;
}

function _reconError(z, components) {
  const proj = new Array(z.length).fill(0);
  for (const v of components) {
    let dot = 0;
    for (let i = 0; i < z.length; i++) dot += z[i] * v[i];
    for (let i = 0; i < z.length; i++) proj[i] += dot * v[i];
  }
  let s = 0;
  for (let i = 0; i < z.length; i++) { const d = z[i] - proj[i]; s += d * d; }
  return s;
}

/**
 * Train the AE on a window of RAW feature vectors (null = feature absent).
 * Returns { std, activeDims, components, err } or null (not enough data).
 */
function trainAE(rows, { k = AE_K } = {}) {
  if (!Array.isArray(rows) || rows.length < MIN_TRAIN_OBS) return null;
  const nFeat = FEATURES.length;
  const presence = new Array(nFeat).fill(0);
  for (const r of rows) for (let i = 0; i < nFeat; i++) if (r[i] != null) presence[i]++;

  // A feature earns a dimension by showing up in ≥60% of rows AND varying.
  const active = [];
  for (let i = 0; i < nFeat; i++) {
    if (presence[i] < Math.ceil(rows.length * 0.6)) continue;
    const vals = rows.map(r => r[i]).filter(v => v != null);
    const mean = vals.reduce((s, v) => s + v, 0) / vals.length;
    const variance = vals.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, vals.length - 1);
    if (!(variance > 1e-9)) continue;
    active.push({ idx: i, mean, sd: Math.sqrt(variance) });
  }
  if (active.length < 2) return null;

  const std = {};
  for (const d of active) std[FEATURES[d.idx]] = { mean: d.mean, sd: d.sd };
  const m = active.length;
  // Standardize; a missing active feature imputes to the mean (→ 0).
  const Z = rows.map(r => active.map(d => (r[d.idx] != null ? (r[d.idx] - d.mean) / d.sd : 0)));

  const C = Array.from({ length: m }, () => new Array(m).fill(0));
  for (const z of Z) for (let a = 0; a < m; a++) for (let b = 0; b < m; b++) C[a][b] += z[a] * z[b];
  const div = Math.max(1, Z.length - 1);
  for (let a = 0; a < m; a++) for (let b = 0; b < m; b++) C[a][b] /= div;

  const components = _powerIteration(C, Math.min(k, m - 1));
  if (!components.length) return null;
  const vecs = components.map(c => c.v);

  const err = { n: 0, mean: 0, m2: 0 };
  for (const z of Z) welfordUpdate(err, Math.sqrt(_reconError(z, vecs)));

  return { std, activeDims: active.map(d => d.idx), components: vecs, err };
}

/**
 * Score ONE observation against a trained model.
 * Returns { error, z, score } or null (untrained / no dispersion).
 */
function aeScore(obs, model) {
  if (!model || !model.components || !model.err || model.err.n < 20) return null;
  const sd = sdOf(model.err);
  if (sd == null) return null;
  const z = model.activeDims.map(i => {
    const name = FEATURES[i];
    const s = model.std[name];
    const v = obs[name];
    return v != null && s ? (v - s.mean) / s.sd : 0; // missing → mean
  });
  const error = Math.sqrt(_reconError(z, model.components));
  const rz = (error - model.err.mean) / sd;
  return { error, z: rz, score: clamp01((rz - AE_Z_MEDIUM) / (AE_Z_HIGH - AE_Z_MEDIUM)) };
}

// ── Phase 3A: ae-deep — the NONLINEAR autoencoder (Python trains, Node scores)
//
// scripts/guard-train.py trains a 6→16→6 MLP autoencoder on the pooled,
// per-node-standardized observation windows and writes
// $HIVV_DATA_DIR/hivv-guard/ae-deep.json (state-dir law: derived files never
// live in git). This side is pure arithmetic — no torch, no numpy, no
// subprocess (local-first law).
//
// THE FAIL-OPEN CHAIN (the hivv-net laws, restated for GUARD): absent file ·
// unreadable · sha256 mismatch · wrong schema · this node not in the training
// set · zero error dispersion — every one collapses to null and the detector
// falls back to ae-linear. A deep model can only IMPROVE detection; it can
// never break it, and an artifact nobody refreshed still reads as honest
// absence rather than a stale verdict.
const os = require('os');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DEEP_FORMAT = 'hivv-guard-ae-deep.v1';
const DEEP_TTL_MS = 60000;
let deepCache = { at: 0, ok: false, reason: 'never-loaded', model: null, path: null, mtime: 0 };

function _dataDir() {
  if (process.env.HIVV_DATA_DIR) return process.env.HIVV_DATA_DIR;
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'hivv');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'hivv');
  return path.join(home, '.local', 'share', 'hivv');
}
function deepModelPath() { return path.join(_dataDir(), 'hivv-guard', 'ae-deep.json'); }
function deepSidecarPath() { return path.join(_dataDir(), 'hivv-guard', 'ae-deep.sha256'); }

// Integrity is a SIDECAR digest of the raw file bytes — trainer writes the
// .json first and the .sha256 LAST (a crash mid-write leaves no sidecar →
// absent, never a mismatched pair scored as valid). Byte hashing sidesteps
// cross-language canonical-JSON float formatting entirely.
function _sidecarDigestMatches(bytes, sidecarPath) {
  try {
    const want = fs.readFileSync(sidecarPath, 'utf8').trim().split(/\s+/)[0].toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(want)) return false;
    return crypto.createHash('sha256').update(bytes).digest('hex') === want;
  } catch (_e) {
    return false;
  }
}

function loadDeepModel({ force = false } = {}) {
  const now = Date.now();
  if (!force && now - deepCache.at < DEEP_TTL_MS) return deepCache;
  const out = { at: now, ok: false, reason: null, model: null, path: deepModelPath(), mtime: 0 };
  try {
    const p = out.path;
    const sidecar = deepSidecarPath();
    if (!fs.existsSync(p) || !fs.existsSync(sidecar)) { out.reason = 'absent'; deepCache = out; return out; }
    const stat = fs.statSync(p);
    const sideStat = fs.statSync(sidecar);
    // cache key = mtimes AND sizes: a tamper within the same millisecond
    // (same mtime) still changes the size and must invalidate the fast-path.
    const mtime = `${Math.max(stat.mtimeMs, sideStat.mtimeMs)}:${stat.size}:${sideStat.size}`;
    if (deepCache.ok && deepCache.mtime === mtime) {
      deepCache = { ...deepCache, at: now };
      return deepCache;
    }
    const bytes = fs.readFileSync(p);
    if (!_sidecarDigestMatches(bytes, sidecar)) { out.reason = 'sha256'; deepCache = out; return out; }
    const raw = JSON.parse(bytes.toString('utf8'));
    const W1 = raw && raw.weights && raw.weights.W1;
    const W2 = raw && raw.weights && raw.weights.W2;
    const b1 = raw && raw.weights && raw.weights.b1;
    const b2 = raw && raw.weights && raw.weights.b2;
    const h = raw && Array.isArray(raw.arch) ? raw.arch[1] : 0;
    const shapeOk = Array.isArray(W1) && W1.length === h && W1.every(r => Array.isArray(r) && r.length === 6)
      && Array.isArray(W2) && W2.length === 6 && W2.every(r => Array.isArray(r) && r.length === h)
      && Array.isArray(b1) && b1.length === h && Array.isArray(b2) && b2.length === 6;
    if (!raw || raw.format !== DEEP_FORMAT) out.reason = 'schema';
    else if (!Array.isArray(raw.features) || raw.features.join(',') !== FEATURES.join(',')) out.reason = 'schema';
    else if (!(raw.arch[0] === 6 && raw.arch[2] === 6 && raw.arch[1] >= 2) || !shapeOk) out.reason = 'schema';
    else if (!raw.error || !Number.isFinite(Number(raw.error.mean)) || !(Number(raw.error.sd) > 0)) out.reason = 'schema';
    else if (!raw.normalization || typeof raw.normalization !== 'object') out.reason = 'schema';
    else { out.ok = true; out.model = raw; out.mtime = mtime; out.reason = 'ready'; }
  } catch (_e) {
    out.reason = 'unreadable';
  }
  deepCache = out;
  return out;
}

/**
 * Score ONE observation with the deep model — null for every failure mode
 * (see the fail-open chain above), including "this bee wasn't in training":
 * a new bee falls back to ae-linear and is never left blind.
 */
function deepScore(nodeId, obs) {
  const m = loadDeepModel();
  if (!m.ok || !nodeId) return null;
  const norm = m.model.normalization[nodeId];
  if (!norm || !Array.isArray(norm.mean) || !Array.isArray(norm.sd)) return null;
  const z = new Array(6);
  for (let j = 0; j < 6; j++) {
    const mu = Number(norm.mean[j]);
    const sd = Number(norm.sd[j]);
    if (!Number.isFinite(mu) || !(sd > 0)) return null;
    const v = obs[FEATURES[j]];
    z[j] = v != null && Number.isFinite(Number(v)) ? (Number(v) - mu) / sd : 0; // missing → mean
  }
  const { W1, b1, W2, b2 } = m.model.weights;
  const h = new Array(W1.length);
  for (let i = 0; i < h.length; i++) {
    let s = Number(b1[i]);
    for (let j = 0; j < 6; j++) s += Number(W1[i][j]) * z[j];
    h[i] = s > 0 ? s : 0;                       // relu
  }
  let err2 = 0;
  for (let j = 0; j < 6; j++) {
    let s = Number(b2[j]);
    for (let i = 0; i < h.length; i++) s += Number(W2[j][i]) * h[i];
    const d = s - z[j];
    err2 += d * d;
  }
  const error = Math.sqrt(err2);
  const meanE = Number(m.model.error.mean);
  const sdE = Number(m.model.error.sd);
  const rz = (error - meanE) / sdE;
  return { error, z: rz, score: clamp01((rz - AE_Z_MEDIUM) / (AE_Z_HIGH - AE_Z_MEDIUM)),
           via: 'ae-deep', trained: m.model.trained || null };
}

/**
 * The training export (Phase 3A): raw observation windows per bee, for
 * scripts/guard-train.py. Operator-gated at the route — this is per-bee
 * behavioural telemetry, not public data.
 */
function exportWindows({ minVectors = MIN_TRAIN_OBS } = {}) {
  const nodes = {};
  let total = 0;
  for (const [id, st] of models) {
    if (!Array.isArray(st.rawWindow) || st.rawWindow.length < minVectors) continue;
    nodes[id] = { window: st.rawWindow, observations: st.obsCount };
    total += st.rawWindow.length;
  }
  return {
    ok: true,
    format: 'hivv-guard-export.v1',
    features: FEATURES,
    min_vectors: minVectors,
    generated_at: new Date().toISOString(),
    nodes,
    total_vectors: total,
  };
}

// ---- per-node model state --------------------------------------------------
function _freshState() {
  return {
    obsCount: 0,
    reservoirs: {},            // metric → [recent raw values]
    rawWindow: [],             // raw feature vectors for the AE
    std: null, activeDims: null, components: null, err: null,
    sinceTrain: 0,
    prevCum: { tokens: null, jobs: null },
    prevProv: { requests: null, successes: null, failures: null },
    lastSweepAt: 0,
    failEwma: null,
    failStreak: 0,
    critStreak: { cpu: 0, mem: 0 },
    surgeStreak: 0,
    flapPrev: null,
    version: null,
    hwId: null,
    macFp: null,
  };
}
function getModelState(nodeId) {
  let st = models.get(nodeId);
  if (!st) { st = _freshState(); models.set(nodeId, st); }
  return st;
}

// ---- observation extraction (roster + hub-observed DB truth) ---------------
function extractRow(node, st, now, dbRow) {
  const m = node.metrics || {};
  const cum = node.cum || {};
  const cpu = num(node.total_cpu_percent) ?? num(m.cpu_percent);
  const mem = num(node.total_mem_percent) ?? num(m.mem_pct);
  const cumTokens = num(cum.tokens_processed) ?? num(node.total_tokens_processed);
  const cumJobs = num(cum.tasks_completed) ?? num(node.tasks_completed);

  const dtS = st.lastSweepAt ? (now - st.lastSweepAt) / 1000 : 0;
  const tokDelta = (cumTokens != null && st.prevCum.tokens != null && cumTokens >= st.prevCum.tokens)
    ? cumTokens - st.prevCum.tokens : null;
  const tps = (dtS > 0 && tokDelta != null) ? tokDelta / dtS : null;

  const prov = dbRow?.prov || null;
  let reqPerMin = null;
  let failRate = st.failEwma;
  if (prov && st.prevProv.requests != null && dtS > 0) {
    const dReq = Math.max(0, num(prov.requests) - st.prevProv.requests);
    const dFail = Math.max(0, num(prov.failures) - (st.prevProv.failures ?? 0));
    reqPerMin = dReq / (dtS / 60);
    if (dReq > 0) st.failEwma = ewma(st.failEwma, dFail / dReq);
    failRate = st.failEwma;
  }

  return {
    obs: {
      cpu_pct: cpu,
      mem_pct: mem,
      tps,
      tokens_per_job: (cumJobs != null && cumJobs > 0 && cumTokens != null) ? cumTokens / cumJobs : null,
      latency_p50: prov ? num(prov.avg_ttfb_ms) : null,
      fail_rate: failRate,
      req_per_min: reqPerMin,
    },
    cum: { tokens: cumTokens, jobs: cumJobs },
    meta: {
      version: node.version || null,
      hwId: node.hw_id || null,
      macFp: node.mac_fp || node.metrics?.mac_fp || null,
      localModels: Array.isArray(node.local_models) ? node.local_models : [],
      tools: Array.isArray(node.tools) ? node.tools : [],
      quarantined: node.quarantined || null,
      flapEvents: num(node.flap_events) ?? 0,
      lastHeartbeat: num(node.last_heartbeat) ?? null,
      registeredAt: num(node.registered_at) ?? null,
      statsFailed: num(node.stats?.tasks_failed) ?? null,
    },
  };
}

// ---- the detectors ---------------------------------------------------------
// Each detector returns AT MOST one signal per node per sweep (or null).
// detectAll also advances the per-node bookkeeping counters (failStreak,
// critStreak, surgeStreak) — called once per sweep per node, after extraction
// and BEFORE the cursors move, so deltas are computed against last sweep.
function detectAll({ nodeId, st, obs, cum, meta, dbRow, now }) {
  const out = [];
  const db = dbRow || {};
  cum = cum || {};

  // 1) counter_regression — cumulative counters moved BACKWARDS. Either the
  //    node contradicts itself across heartbeats or (worse) contradicts the
  //    hub's own honey ledger. Honey integrity depends on monotone counters.
  {
    const claimed = cum.tokens ?? null;
    const prev = st.prevCum.tokens;
    const ledger = db.ledger ? num(db.ledger.seenTokens) : null;
    const floorSelf = prev;
    const floorLedger = ledger;
    if (claimed != null && ((floorSelf != null && claimed < floorSelf) ||
                            (floorLedger != null && claimed < floorLedger))) {
      const vsLedger = floorLedger != null && claimed < floorLedger;
      out.push({
        kind: 'counter_regression',
        severity: vsLedger ? 'critical' : 'high',
        score: vsLedger ? 0.95 : 0.8,
        summary: `cumulative tokens went backwards: claimed ${claimed} < ${vsLedger ? 'hub ledger ' + floorLedger : 'previous claim ' + floorSelf}`,
        evidence: { claimed_tokens: claimed, previous_claim: floorSelf, hub_ledger: floorLedger,
                    jobs_claimed: cum.jobs ?? null, one_time: true },
        provenance: vsLedger ? 'hub-observed' : 'node-claimed',
      });
    }
  }

  // 2) resource_spike — the bee's own CPU/mem far above ITS OWN baseline, or
  //    pinned at the orchestrator's critical thresholds for several sweeps.
  {
    let hit = null;
    for (const [metric, crit, streakKey] of [['cpu_pct', CRIT_CPU, 'cpu'], ['mem_pct', CRIT_MEM, 'mem']]) {
      const v = obs[metric];
      if (v == null) continue;
      const reservoir = st.reservoirs[metric] || [];
      const z = robustZ(v, reservoir);
      if (z != null && z >= ROBUST_Z_MEDIUM) {
        const sev = z >= ROBUST_Z_HIGH ? 'high' : 'medium';
        if (!hit || SEVERITY_RANK[sev] > SEVERITY_RANK[hit.severity]) {
          const med = median(reservoir);
          hit = { metric, kind: 'resource_spike', severity: sev, score: clamp01(z / 10),
                  summary: `${metric} ${v} vs baseline median ${med} (robust z=${z.toFixed(1)})`,
                  evidence: { metric, value: v, z: Number(z.toFixed(2)),
                              median: med, mad: madOf(reservoir), threshold: ROBUST_Z_MEDIUM },
                  provenance: 'node-claimed' };
        }
      }
      if (v >= crit) st.critStreak[streakKey] += 1; else st.critStreak[streakKey] = 0;
      if (st.critStreak[streakKey] >= CRIT_STREAK_NEEDED) {
        const sev = 'high';
        if (!hit || SEVERITY_RANK[sev] > SEVERITY_RANK[hit.severity]) {
          hit = { metric, kind: 'resource_spike', severity: sev, score: 0.85,
                  summary: `${metric} pinned at critical (${v}% ≥ ${crit}%) for ${st.critStreak[streakKey]} sweeps`,
                  evidence: { metric, value: v, critical_at: crit, pinned_sweeps: st.critStreak[streakKey] },
                  provenance: 'node-claimed' };
        }
      }
    }
    if (hit) out.push(hit);
  }

  // 3) task_failure_streak — hub-observed requests failing with no successes
  //    across consecutive sweeps. Provenance is recorded hub-side from real
  //    requests, so a lying node cannot fake this one.
  {
    const prov = db.prov;
    if (prov && st.prevProv.requests != null) {
      const dReq = Math.max(0, num(prov.requests) - st.prevProv.requests);
      const dOk = Math.max(0, num(prov.successes) - (st.prevProv.successes ?? 0));
      const dFail = Math.max(0, num(prov.failures) - (st.prevProv.failures ?? 0));
      if (dFail > 0 && dOk === 0 && dReq > 0) st.failStreak += 1;
      else if (dOk > 0) st.failStreak = 0;
      if (st.failStreak >= FAIL_STREAK_HIGH || dFail >= FAIL_BURST_MEDIUM) {
        const high = st.failStreak >= FAIL_STREAK_HIGH;
        out.push({
          kind: 'task_failure_streak',
          severity: high ? 'high' : 'medium',
          score: clamp01((high ? st.failStreak : dFail) / 10),
          summary: high
            ? `${st.failStreak} consecutive sweeps with failures and no successes (${dFail} new failures)`
            : `${dFail} request failures in one sweep`,
          evidence: { fail_streak_sweeps: st.failStreak, new_failures: dFail, new_successes: dOk,
                      window_sweeps: 1, node_claimed_failed: meta.statsFailed },
          provenance: 'hub-observed',
        });
      }
    }
  }

  // 4) capability_mismatch — the bee ADVERTISES a model but the hub has only
  //    ever seen it fail (≥3 attempts, zero successes). Suspicious
  //    advertisement: either broken or padding the roster.
  {
    const advertised = meta.localModels || [];
    const failOnly = (db.perf?.failOnlyModels || []).filter(m => advertised.includes(m));
    if (failOnly.length && advertised.length) {
      const allBad = failOnly.length === advertised.length;
      out.push({
        kind: 'capability_mismatch',
        severity: allBad ? 'high' : 'medium',
        score: clamp01(failOnly.length / Math.max(1, advertised.length)),
        summary: allBad
          ? `advertises ${advertised.length} model(s) but none has ever succeeded: ${failOnly.join(', ')}`
          : `advertises ${failOnly.join(', ')} — ${failOnly.length} model(s) with ≥3 attempts and 0 successes`,
        evidence: { advertised, never_served: failOnly, all_bad: allBad,
                    attempts_each: db.perf?.failOnlyAttempts || {} },
        provenance: 'hub-observed',
      });
    }
  }

  // 5) behavior_drift — the joint feature vector leaves the learned subspace
  //    (ae-deep when a verified artifact covers THIS bee, else ae-linear),
  //    or a single non-resource metric is far off baseline.
  {
    const deep = nodeId ? deepScore(nodeId, obs) : null;   // fail-open → null
    const ae = deep || aeScore(obs, st);
    if (ae && ae.z >= AE_Z_MEDIUM) {
      out.push({
        kind: 'behavior_drift',
        severity: ae.z >= AE_Z_HIGH ? 'high' : 'medium',
        score: ae.score,
        summary: `behavior left the learned pattern (reconstruction z=${ae.z.toFixed(1)})`,
        evidence: { ae_z: Number(ae.z.toFixed(2)), reconstruction_error: Number(ae.error.toFixed(3)),
                    via: ae.via || 'ae-linear',
                    trained_on: deep ? (deep.trained?.vectors ?? null) : (st.err?.n ?? 0),
                    active_features: deep ? FEATURES.slice() : (st.activeDims || []).map(i => FEATURES[i]) },
        provenance: 'node-claimed',
      });
    } else if (!ae) {
      // Untrained AE — fall back to per-metric robust z on the non-resource
      // features (cpu/mem are resource_spike's job).
      let hit = null;
      for (const metric of ['tps', 'tokens_per_job', 'latency_p50', 'fail_rate']) {
        const v = obs[metric];
        if (v == null) continue;
        const z = robustZ(v, st.reservoirs[metric] || []);
        if (z != null && z >= ROBUST_Z_MEDIUM && (!hit || z > hit.z)) {
          hit = { metric, z, v, med: median(st.reservoirs[metric] || []), mad: madOf(st.reservoirs[metric] || []) };
        }
      }
      if (hit) {
        out.push({
          kind: 'behavior_drift',
          severity: hit.z >= ROBUST_Z_HIGH ? 'high' : 'medium',
          score: clamp01(hit.z / 10),
          summary: `${hit.metric} ${hit.v} far from baseline median ${hit.med} (robust z=${hit.z.toFixed(1)})`,
          evidence: { metric: hit.metric, value: hit.v, z: Number(hit.z.toFixed(2)),
                      median: hit.med, mad: hit.mad, via: 'robust-z (AE untrained)' },
          provenance: 'node-claimed',
        });
      }
    }
  }

  // 6) traffic_surge — request rate leaves the bee's own baseline. Needs two
  //    consecutive sweeps at medium (confirmation); high fires at once.
  {
    const v = obs.req_per_min;
    if (v != null) {
      const z = robustZ(v, st.reservoirs.req_per_min || []);
      if (z != null && z >= ROBUST_Z_HIGH) {
        st.surgeStreak = 0;
        out.push({
          kind: 'traffic_surge', severity: 'high', score: clamp01(z / 10),
          summary: `request rate ${v.toFixed(1)}/min far above baseline (robust z=${z.toFixed(1)})`,
          evidence: { req_per_min: Number(v.toFixed(2)), z: Number(z.toFixed(2)),
                      median: median(st.reservoirs.req_per_min || []), threshold: ROBUST_Z_HIGH },
          provenance: 'hub-observed',
        });
      } else if (z != null && z >= ROBUST_Z_MEDIUM) {
        st.surgeStreak += 1;
        if (st.surgeStreak >= TRAFFIC_CONFIRM) {
          out.push({
            kind: 'traffic_surge', severity: 'medium', score: clamp01(z / 10),
            summary: `request rate ${v.toFixed(1)}/min elevated for ${st.surgeStreak} sweeps (z=${z.toFixed(1)})`,
            evidence: { req_per_min: Number(v.toFixed(2)), z: Number(z.toFixed(2)), confirm_sweeps: st.surgeStreak },
            provenance: 'hub-observed',
          });
        }
      } else st.surgeStreak = 0;
    }
  }

  // 7) registration_churn — re-register bursts (early warning before the
  //    orchestrator's auto-quarantine), an active quarantine, a version
  //    rollback, or an hw_id change (the machine under the bee changed).
  {
    const parts = [];
    let severity = null;
    let oneTime = false;
    const flap = meta.flapEvents || 0;
    if (st.flapPrev != null && flap - st.flapPrev >= FLAP_EARLY_WARNING) {
      parts.push(`${flap - st.flapPrev} re-registrations in one sweep`);
      severity = severity || 'medium';
    }
    if (meta.quarantined) {
      parts.push(`quarantined (${meta.quarantined.by || 'auto'})`);
      severity = 'high';
    }
    if (st.version && meta.version && semverLess(meta.version, st.version)) {
      parts.push(`version rolled back ${st.version} → ${meta.version}`);
      severity = severity || 'medium';
      oneTime = true;
    }
    if (st.hwId && meta.hwId && meta.hwId !== st.hwId) {
      parts.push(`hw_id changed (${String(st.hwId).slice(0, 8)}… → ${String(meta.hwId).slice(0, 8)}…)`);
      severity = 'high';
      oneTime = true;
    }
    // MAC fingerprint change — the NIC set under the bee changed (new box,
    // swapped NIC, VM migrated). Same family as hw_id: the MACHINE under
    // the bee. Digest-only, node-claimed, one-time, never an auth factor.
    // Absent on either side = no data → no claim (a pre-CLI-0.3.x bee or
    // a fully-randomized-NIC box must not alarm).
    let macChanged = false;
    if (st.macFp && meta.macFp && meta.macFp !== st.macFp) {
      parts.push(`mac_fp changed (${String(st.macFp).slice(0, 8)}… → ${String(meta.macFp).slice(0, 8)}…)`);
      severity = 'high';
      oneTime = true;
      macChanged = true;
    }
    if (parts.length) {
      out.push({
        kind: 'registration_churn', severity, score: severity === 'high' ? 0.85 : 0.5,
        summary: parts.join('; '),
        evidence: { parts, flap_events: flap, quarantined: Boolean(meta.quarantined),
                    version: meta.version, previous_version: st.version,
                    hw_id_changed: oneTime && parts.some(p => p.startsWith('hw_id')),
                    mac_fp_changed: macChanged, one_time: oneTime },
        provenance: 'node-claimed',
      });
    }
  }

  // 8) relationship_drift — WHO talks to this bee changed shape. The temporal
  //    layer's statistical v1 over hub-observed provenance: last hour vs the
  //    prior 24h as principal distributions (DIGESTS only — raw principals
  //    never leave the harvest). The GNN itself rides HIVV-NET's pipeline
  //    later; this is the honest statistical detector we can stand behind now.
  {
    const rel = db.relations;
    if (rel && Array.isArray(rel.recent) && Array.isArray(rel.baseline)) {
      const tot = list => list.reduce((s, x) => s + (Number(x.requests) || 0), 0);
      const fails = list => list.reduce((s, x) => s + (Number(x.failures) || 0), 0);
      const rTot = tot(rel.recent);
      const bTot = tot(rel.baseline);
      if (rTot >= REL_MIN_REQUESTS && bTot >= REL_MIN_REQUESTS) {
        const jsd = jensenShannon(rel.recent, rel.baseline);
        if (jsd != null && jsd >= REL_JSD_MEDIUM) {
          const rFail = fails(rel.recent) / rTot;
          const bFail = fails(rel.baseline) / bTot;
          const failJump = rFail - bFail;
          const high = jsd >= REL_JSD_HIGH || failJump >= REL_FAIL_DELTA;
          const baseSet = new Set(rel.baseline.map(x => x.d));
          const top = [...rel.recent].sort((a, b) => (Number(b.requests) || 0) - (Number(a.requests) || 0))
            .slice(0, 3)
            .map(x => ({ digest: x.d, share: Math.round((100 * (Number(x.requests) || 0)) / rTot) }));
          const newcomers = rel.recent.filter(x => !baseSet.has(x.d)).slice(0, 3).map(x => x.d);
          out.push({
            kind: 'relationship_drift',
            severity: high ? 'high' : 'medium',
            score: clamp01(jsd),
            summary: high
              ? `who talks to this bee changed sharply (JSD=${jsd.toFixed(2)}${failJump >= REL_FAIL_DELTA ? `, failures +${Math.round(failJump * 100)}pp` : ''})`
              : `principal mix shifted (JSD=${jsd.toFixed(2)})`,
            evidence: { jsd: Number(jsd.toFixed(3)), requests_recent: rTot, requests_baseline: bTot,
                        recent_fail_rate: Number(rFail.toFixed(3)), baseline_fail_rate: Number(bFail.toFixed(3)),
                        top_recent: top, newcomers, window: 'last hour vs prior 24h' },
            provenance: 'hub-observed',
          });
        }
      }
    }
  }

  return out;
}

// Jensen–Shannon divergence between two principal distributions
// ([{d, requests}]) — 0 = identical mix, 1 = no overlap. null when either
// side has no traffic (unknown is not drift — the house law).
function jensenShannon(a, b) {
  const dist = list => {
    const m = new Map();
    let tot = 0;
    for (const x of list || []) {
      const v = Number(x.requests) || 0;
      if (v > 0) { m.set(x.d, (m.get(x.d) || 0) + v); tot += v; }
    }
    return tot > 0 ? { m, tot } : null;
  };
  const pa = dist(a);
  const pb = dist(b);
  if (!pa || !pb) return null;
  const keys = new Set([...pa.m.keys(), ...pb.m.keys()]);
  let jsd = 0;
  for (const k of keys) {
    const p = (pa.m.get(k) || 0) / pa.tot;
    const q = (pb.m.get(k) || 0) / pb.tot;
    const mid = 0.5 * (p + q);
    if (p > 0 && mid > 0) jsd += 0.5 * p * Math.log2(p / mid);
    if (q > 0 && mid > 0) jsd += 0.5 * q * Math.log2(q / mid);
  }
  return jsd;
}

// 1.2.3 → true when a < b (numeric tuple compare; non-numeric → false).
function semverLess(a, b) {
  const pa = String(a).split('.').map(x => parseInt(x, 10));
  const pb = String(b).split('.').map(x => parseInt(x, 10));
  if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return false;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0; const y = pb[i] || 0;
    if (x !== y) return x < y;
  }
  return false;
}

// ---- bookkeeping (runs AFTER detection, cursors move last) -----------------
function advanceState(st, row, now) {
  const { obs, cum, meta } = row;
  for (const metric of ['cpu_pct', 'mem_pct', 'tps', 'tokens_per_job', 'latency_p50', 'req_per_min', 'fail_rate']) {
    const v = obs[metric];
    if (v == null) continue;
    const arr = st.reservoirs[metric] || (st.reservoirs[metric] = []);
    arr.push(v);
    if (arr.length > RESERVOIR_MAX) arr.splice(0, arr.length - RESERVOIR_MAX);
  }
  const present = FEATURES.filter(f => obs[f] != null).length;
  if (present >= 2) {
    st.rawWindow.push(FEATURES.map(f => (obs[f] != null ? obs[f] : null)));
    if (st.rawWindow.length > AE_WINDOW) st.rawWindow.splice(0, st.rawWindow.length - AE_WINDOW);
    st.sinceTrain += 1;
    if (st.sinceTrain >= AE_RETRAIN_EVERY && st.rawWindow.length >= MIN_TRAIN_OBS) {
      const trained = trainAE(st.rawWindow);
      if (trained) {
        st.std = trained.std; st.activeDims = trained.activeDims;
        st.components = trained.components; st.err = trained.err;
        st.sinceTrain = 0;
      }
    }
  }
  st.obsCount += 1;
  if (cum.tokens != null) st.prevCum.tokens = cum.tokens;
  if (cum.jobs != null) st.prevCum.jobs = cum.jobs;
  const prov = row.__prov;
  if (prov) {
    if (num(prov.requests) != null) st.prevProv.requests = num(prov.requests);
    if (num(prov.successes) != null) st.prevProv.successes = num(prov.successes);
    if (num(prov.failures) != null) st.prevProv.failures = num(prov.failures);
  }
  st.lastSweepAt = now;
  st.flapPrev = meta.flapEvents ?? st.flapPrev;
  if (meta.version) st.version = meta.version;
  if (meta.hwId) st.hwId = meta.hwId;
  if (meta.macFp) st.macFp = meta.macFp;
}

// ---- trust -----------------------------------------------------------------
/**
 * Trust = 100 − Σ severity weights over ACTIVE signals. Unproven nodes
 * (no signals, almost no observations) report trust: null — no data is not
 * zero and not a hundred.
 */
function computeTrust(activeSignals, obsCount = 0) {
  let penalty = 0;
  let worst = null;
  let worstRank = 0;
  for (const s of activeSignals) {
    penalty += SEVERITY_WEIGHT[s.severity] ?? 3;
    const rank = SEVERITY_RANK[s.severity] ?? 0;
    if (rank > worstRank) { worstRank = rank; worst = s.kind; }
  }
  const unproven = activeSignals.length === 0 && obsCount < MIN_OBS_UNPROVEN;
  return {
    trust: unproven ? null : clamp(Math.round(100 - penalty), 0, 100),
    unproven,
    active: activeSignals.length,
    worst_kind: worst,
  };
}

// ---- pure planners (unit-tested) -------------------------------------------
// Given the currently-active signals for a node and the fresh detections,
// decide what to INSERT and what to UPDATE (one active row per node+kind).
function planSignalWrites(activeForNode, signals) {
  const byKind = new Map((activeForNode || []).map(s => [s.kind, s]));
  const inserts = [];
  const updates = [];
  for (const sig of signals) {
    const existing = byKind.get(sig.kind);
    if (!existing) inserts.push(sig);
    else updates.push({
      id: existing.id,
      sig,
      existingSeverity: existing.severity,
      worse: (SEVERITY_RANK[sig.severity] || 0) > (SEVERITY_RANK[existing.severity] || 0),
      attempts: (Number(existing.attempts) || 1) + 1,
      oneTime: Boolean(sig.evidence?.one_time || existing.evidence?.one_time),
    });
  }
  const refreshed = new Set(signals.map(s => s.kind));
  const stale = (activeForNode || []).filter(s => !refreshed.has(s.kind));
  return { inserts, updates, stale };
}
// Which fresh signals deserve an incident: high/critical only, one active
// incident per (node, type) — repeats bump the attempt counter instead.
function planIncidentWrites(activeIncidents, insertedSignals, nodeId) {
  const creates = [];
  const bumps = [];
  for (const sig of insertedSignals) {
    if (!['high', 'critical'].includes(sig.severity)) continue;
    const type = KIND_TO_INCIDENT[sig.kind];
    if (!type) continue;
    const existing = (activeIncidents || []).find(x => x.node_id === nodeId && x.incident_type === type);
    if (!existing) {
      creates.push({ node_id: nodeId, type, severity: sig.severity, sig });
    } else {
      bumps.push({ id: existing.id, attempts: (Number(existing.attempts) || 1) + 1 });
    }
  }
  return { creates, bumps };
}

// ---- persistence -----------------------------------------------------------
async function ensureSchema() {
  if (!pool) return false;
  if (schemaReady) return true;
  if (!schemaInflight) {
    schemaInflight = _ensureSchemaOnce()
      .finally(() => { schemaInflight = null; });
  }
  return schemaInflight;
}

async function _ensureSchemaOnce() {
  if (schemaReady) return true;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hivv_guard_baselines (
        node_id VARCHAR(255) NOT NULL, metric VARCHAR(64) NOT NULL,
        n BIGINT NOT NULL DEFAULT 0, mean DOUBLE PRECISION, m2 DOUBLE PRECISION,
        ewma DOUBLE PRECISION, last_value DOUBLE PRECISION,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (node_id, metric))`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hivv_guard_models (
        node_id VARCHAR(255) PRIMARY KEY, state JSONB NOT NULL DEFAULT '{}',
        observations INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hivv_guard_signals (
        id BIGSERIAL PRIMARY KEY, node_id VARCHAR(255) NOT NULL,
        kind VARCHAR(64) NOT NULL, severity VARCHAR(20) NOT NULL DEFAULT 'medium',
        score DOUBLE PRECISION NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '',
        evidence JSONB NOT NULL DEFAULT '{}',
        provenance VARCHAR(20) NOT NULL DEFAULT 'hub-observed',
        state VARCHAR(20) NOT NULL DEFAULT 'active',
        detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ,
        dismissed_by VARCHAR(255), dismissed_at TIMESTAMPTZ,
        CONSTRAINT chk_guard_severity CHECK (severity IN ('low','medium','high','critical')),
        CONSTRAINT chk_guard_state CHECK (state IN ('active','dismissed','expired')),
        CONSTRAINT chk_guard_provenance CHECK (provenance IN ('hub-observed','node-claimed')))`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_guard_signals_node ON hivv_guard_signals(node_id, detected_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_guard_signals_state ON hivv_guard_signals(state, severity, detected_at DESC)`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_guard_signals_kind ON hivv_guard_signals(kind, detected_at DESC)`);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hivv_guard_trust (
        node_id VARCHAR(255) PRIMARY KEY, trust DOUBLE PRECISION,
        unproven BOOLEAN NOT NULL DEFAULT TRUE, worst_kind VARCHAR(64),
        active_signals INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    // Phase 3B: relationship edges — digests only (the table IS the privacy
    // boundary: raw principals never reach it).
    await pool.query(`
      CREATE TABLE IF NOT EXISTS hivv_guard_edges (
        id BIGSERIAL PRIMARY KEY, node_id VARCHAR(255) NOT NULL,
        principal_digest CHAR(16) NOT NULL, bucket TIMESTAMPTZ NOT NULL,
        requests INT NOT NULL DEFAULT 0, failures INT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_guard_edge UNIQUE (node_id, principal_digest, bucket))`);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_guard_edges_node ON hivv_guard_edges (node_id, bucket DESC)`);
    // Incident vocabulary (same DROP+ADD idiom as 017/031 — full list forward).
    // Non-fatal on purpose: hivv_incidents belongs to migration 006, and a box
    // that somehow lacks it must not lose the whole engine — signals still
    // record, and raiseIncidents fails per-node (caught by the sweep).
    try {
      await pool.query(`ALTER TABLE hivv_incidents DROP CONSTRAINT IF EXISTS chk_incident_type`);
      await pool.query(`ALTER TABLE hivv_incidents ADD CONSTRAINT chk_incident_type CHECK (incident_type IN (
        'node_offline','node_stale','node_restart_loop','node_crash','port_unreachable',
        'model_unavailable','network_partition','hub_unreachable','auth_failure','config_error',
        'upgrade_suspicious','upgrade_failed','identity_revoked',
        'guard_counter_regression','guard_resource_spike','guard_task_failures',
        'guard_capability_mismatch','guard_behavior_drift','guard_traffic_surge',
        'guard_registration_churn','guard_relationship_drift'))`);
    } catch (e) {
      console.warn('[GUARD] incident vocabulary extension skipped:', e.message);
    }
    schemaReady = true;
    return true;
  } catch (e) {
    console.warn('[GUARD] ensureSchema failed:', e.message);
    return false;
  }
}

async function loadState() {
  if (!pool) return;
  try {
    const r = await pool.query('SELECT node_id, state, observations FROM hivv_guard_models');
    for (const row of r.rows) {
      const st = _freshState();
      const s = row.state || {};
      Object.assign(st, {
        obsCount: Number(row.observations) || 0,
        reservoirs: s.reservoirs || {},
        rawWindow: Array.isArray(s.rawWindow) ? s.rawWindow : [],
        std: s.std || null, activeDims: s.activeDims || null,
        components: s.components || null, err: s.err || null,
        sinceTrain: Number(s.sinceTrain) || 0,
        prevCum: s.prevCum || { tokens: null, jobs: null },
        prevProv: s.prevProv || { requests: null, successes: null, failures: null },
        lastSweepAt: Number(s.lastSweepAt) || 0,
        failEwma: s.failEwma ?? null,
        failStreak: Number(s.failStreak) || 0,
        critStreak: s.critStreak || { cpu: 0, mem: 0 },
        surgeStreak: Number(s.surgeStreak) || 0,
        flapPrev: s.flapPrev ?? null,
        version: s.version || null, hwId: s.hwId || null,
        macFp: s.macFp || null,
      });
      models.set(row.node_id, st);
    }
    console.log(`[GUARD] state loaded for ${models.size} bee(s)`);
  } catch (e) {
    console.warn('[GUARD] state load failed:', e.message);
  }
}

async function saveState(nodeId, st) {
  if (!pool) return;
  try {
    await pool.query(
      `INSERT INTO hivv_guard_models (node_id, state, observations, updated_at)
       VALUES ($1, $2::jsonb, $3, NOW())
       ON CONFLICT (node_id) DO UPDATE SET state = EXCLUDED.state,
         observations = EXCLUDED.observations, updated_at = NOW()`,
      [nodeId, JSON.stringify({
        reservoirs: st.reservoirs, rawWindow: st.rawWindow,
        std: st.std, activeDims: st.activeDims, components: st.components, err: st.err,
        sinceTrain: st.sinceTrain, prevCum: st.prevCum, prevProv: st.prevProv,
        lastSweepAt: st.lastSweepAt, failEwma: st.failEwma, failStreak: st.failStreak,
        critStreak: st.critStreak, surgeStreak: st.surgeStreak,
        flapPrev: st.flapPrev, version: st.version, hwId: st.hwId,
        macFp: st.macFp,
      }), st.obsCount]);
  } catch (e) {
    console.warn(`[GUARD] state save ${nodeId} failed:`, e.message);
  }
}

// ── Phase 3B: relationship edges (who talks to which bee) ───────────────────
// ONE provenance round per sweep, digested immediately: raw principals live
// only inside this hub-side query — what persists (hivv_guard_edges) and what
// any API shows are DIGESTS (sha256[:16]) by law.
function principalDigest(who) {
  return crypto.createHash('sha256').update(String(who ?? 'anon')).digest('hex').slice(0, 16);
}

async function fetchEdgeRows() {
  try {
    // answered_by_node is what the recorder actually fills (worker_node_id
    // is null in every live row — found on the first real harvest); the
    // rollup at request-provenance.js:401 uses the same column.
    const r = await pool.query(`
      SELECT COALESCE(worker_node_id, answered_by_node) AS node_id,
             COALESCE(principal, anonymous_visitor_id,
                      CASE WHEN user_id IS NOT NULL THEN 'user:' || user_id::text END,
                      'anon') AS who,
             date_trunc('hour', created_at) AS bucket,
             COUNT(*)::int AS requests,
             COUNT(*) FILTER (WHERE status = 'success')::int AS ok
        FROM hivv_request_provenance
       WHERE created_at > NOW() - interval '25 hours'
         AND COALESCE(worker_node_id, answered_by_node) IS NOT NULL
       GROUP BY 1, 2, 3`);
    return r.rows.map(row => ({ ...row, d: principalDigest(row.who) }));
  } catch (e) {
    console.warn('[GUARD] edge harvest failed:', e.message);
    return null;   // fail-open: relationship_drift just doesn't fire
  }
}

// recent = the NEWEST hourly bucket seen for this bee (the hour that just
// happened); baseline = every earlier hour. One bucket only (a brand-new bee)
// → empty baseline → the detector refuses to call that drift.
function shapeRelations(enrichedRows) {
  const byNode = new Map();
  if (!enrichedRows) return byNode;
  const maxBucket = new Map();
  for (const r of enrichedRows) {
    const t = new Date(r.bucket).getTime();
    if (!maxBucket.has(r.node_id) || t > maxBucket.get(r.node_id)) maxBucket.set(r.node_id, t);
  }
  for (const r of enrichedRows) {
    let e = byNode.get(r.node_id);
    if (!e) { e = { recent: [], baseline: [] }; byNode.set(r.node_id, e); }
    const item = { d: r.d || principalDigest(r.who), requests: Number(r.requests) || 0,
                   failures: Math.max(0, (Number(r.requests) || 0) - (Number(r.ok) || 0)) };
    if (new Date(r.bucket).getTime() === maxBucket.get(r.node_id)) e.recent.push(item);
    else e.baseline.push(item);
  }
  return byNode;
}

async function saveEdges(enrichedRows) {
  if (!enrichedRows || !enrichedRows.length) return;
  const nodes = [], digs = [], buckets = [], reqs = [], fails = [], nows = [];
  const ts = new Date();
  for (const r of enrichedRows) {
    nodes.push(r.node_id);
    digs.push(r.d);
    buckets.push(new Date(r.bucket));
    reqs.push(Number(r.requests) || 0);
    fails.push(Math.max(0, (Number(r.requests) || 0) - (Number(r.ok) || 0)));
    nows.push(ts);
  }
  try {
    await pool.query(
      `INSERT INTO hivv_guard_edges (node_id, principal_digest, bucket, requests, failures, updated_at)
       SELECT * FROM unnest($1::text[], $2::char(16)[], $3::timestamptz[], $4::int[], $5::int[], $6::timestamptz[])
       ON CONFLICT (node_id, principal_digest, bucket) DO UPDATE
         SET requests = EXCLUDED.requests, failures = EXCLUDED.failures, updated_at = NOW()`,
      [nodes, digs, buckets, reqs, fails, nows]);
  } catch (e) {
    console.warn('[GUARD] edge save failed:', e.message);
  }
}

// One round of hub-observed truth per sweep.
async function fetchAggregates() {
  const [provR, perfR, ledgerR] = await Promise.all([
    pool.query(`SELECT node_id, requests, successes, failures, avg_ttfb_ms
                  FROM hivv_node_provenance_stats`),
    pool.query(`SELECT node_id, model, ok_count, err_count FROM hivv_model_perf`),
    pool.query(`SELECT node_id, seen_tokens, seen_jobs FROM hivv_node_stats`),
  ]);
  const byNode = new Map();
  const get = id => {
    let row = byNode.get(id);
    if (!row) { row = { prov: null, perf: { servedModels: [], failOnlyModels: [], failOnlyAttempts: {}, totalOk: 0, totalErr: 0 }, ledger: null }; byNode.set(id, row); }
    return row;
  };
  for (const p of provR.rows) get(p.node_id).prov = p;
  for (const l of ledgerR.rows) get(l.node_id).ledger = { seenTokens: l.seen_tokens, seenJobs: l.seen_jobs };
  for (const p of perfR.rows) {
    const row = get(p.node_id);
    const ok = Number(p.ok_count) || 0;
    const err = Number(p.err_count) || 0;
    row.perf.totalOk += ok;
    row.perf.totalErr += err;
    if (ok > 0) row.perf.servedModels.push(p.model);
    else if (err >= 3) {
      row.perf.failOnlyModels.push(p.model);
      row.perf.failOnlyAttempts[p.model] = err;
    }
  }
  return byNode;
}

async function recordSignals(nodeId, signals, now = new Date()) {
  const activeR = await pool.query(
    `SELECT id, kind, severity, evidence, (evidence->>'attempts')::int AS attempts
       FROM hivv_guard_signals
      WHERE node_id = $1 AND state = 'active'`, [nodeId]);
  const { inserts, updates, stale } = planSignalWrites(activeR.rows, signals);
  // Explicit expires param: `$8 + interval` made Postgres deduce `timestamp`
  // for the arithmetic and `timestamptz` for the column — "inconsistent types
  // deduced for parameter $8" killed the INSERT and a real signal was lost
  // (found live on the first production sweep). One type, one param.
  const expires = new Date(now.getTime() + SIGNAL_TTL_S * 1000);
  const inserted = [];
  for (const sig of inserts) {
    const r = await pool.query(
      `INSERT INTO hivv_guard_signals
         (node_id, kind, severity, score, summary, evidence, provenance, state, detected_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, 'active', $8::timestamptz, $9::timestamptz)
       RETURNING id, kind, severity`,
      [nodeId, sig.kind, sig.severity, sig.score, sig.summary,
       JSON.stringify(sig.evidence || {}), sig.provenance || 'hub-observed', now, expires]);
    inserted.push({ ...sig, id: r.rows[0].id });
  }
  for (const u of updates) {
    const ev = { ...(u.sig.evidence || {}), attempts: u.attempts };
    // Severity only ever moves UP while a signal is open — a spike that
    // calms down stays at its worst observed grade until it expires.
    const severity = u.worse ? u.sig.severity : u.existingSeverity;
    await pool.query(
      `UPDATE hivv_guard_signals
          SET severity = $2, score = $3, summary = $4, evidence = $5::jsonb,
              provenance = $6, detected_at = $7::timestamptz, expires_at = $8::timestamptz
        WHERE id = $1`,
      [u.id, severity, u.sig.score, u.sig.summary,
       JSON.stringify(ev), u.sig.provenance || 'hub-observed', now, expires]);
  }
  // Signals that stopped re-firing: ongoing-state kinds get a short grace,
  // then trust recovers via bulk expiry. One-time events live their full TTL.
  for (const s of stale) {
    if (!GRACE_KINDS.has(s.kind)) continue;
    if (s.evidence?.one_time) continue;
    await pool.query(
      `UPDATE hivv_guard_signals
          SET expires_at = LEAST(expires_at, $2)
        WHERE id = $1 AND state = 'active'`,
      [s.id, new Date(now.getTime() + STALE_GRACE_S * 1000)]);
  }
  // `touched` = everything that fired this sweep (inserts + refreshes) — the
  // incident layer uses it so a repeat bumps attempts instead of duplicating.
  const touched = [
    ...inserted,
    ...updates.map(u => ({ ...u.sig, id: u.id, attempts: u.attempts })),
  ];
  return { inserted, updated: updates.length, touched };
}

async function raiseIncidents(nodeId, inserted) {
  if (!inserted.length) return [];
  const activeR = await pool.query(
    `SELECT id, node_id, incident_type, evidence FROM hivv_incidents
      WHERE state = 'active' AND incident_type LIKE 'guard_%'`);
  const { creates, bumps } = planIncidentWrites(activeR.rows, inserted, nodeId);
  const made = [];
  for (const c of creates) {
    const label = KIND_LABEL[c.sig.kind] || c.sig.kind;
    const r = await pool.query(
      `INSERT INTO hivv_incidents
         (incident_type, severity, state, node_id, title, description, evidence)
       VALUES ($1, $2, 'active', $3, $4, $5, $6::jsonb)
       RETURNING id`,
      [c.type, c.severity, c.node_id,
       `GUARD: ${label} on ${c.node_id}`,
       `${c.sig.summary} — evidence attached; trust is intelligence, not authorization.`,
       JSON.stringify({ source: 'guard', kind: c.sig.kind, provenance: c.sig.provenance,
                        score: c.sig.score, ...(c.sig.evidence || {}) })]);
    made.push({ id: r.rows[0].id, type: c.type, severity: c.severity });
  }
  for (const b of bumps) {
    await pool.query(
      `UPDATE hivv_incidents
          SET evidence = CASE WHEN jsonb_typeof(evidence) = 'object' THEN evidence ELSE '{}'::jsonb END
                || jsonb_build_object('attempts', $2::int)
        WHERE id = $1`, [b.id, b.attempts]);
  }
  return made;
}

async function expireStale() {
  try {
    const r = await pool.query(
      `UPDATE hivv_guard_signals SET state = 'expired'
        WHERE state = 'active' AND expires_at IS NOT NULL AND expires_at < NOW()`);
    // edges are history, not signals — keep 30 days of digests for the TGN
    await pool.query(
      `DELETE FROM hivv_guard_edges WHERE bucket < NOW() - interval '30 days'`);
    return r.rowCount;
  } catch (e) {
    console.warn('[GUARD] expire failed:', e.message);
    return 0;
  }
}

// One trust refresh for every node that is alive OR has active signals —
// and the Phase 2 rebuild of the router-facing caches (trust + quarantine).
async function refreshTrustAll() {
  const sigR = await pool.query(
    `SELECT node_id, kind, severity FROM hivv_guard_signals
      WHERE state = 'active' AND (expires_at IS NULL OR expires_at > NOW())`);
  const byNode = new Map();
  for (const s of sigR.rows) {
    let arr = byNode.get(s.node_id);
    if (!arr) { arr = []; byNode.set(s.node_id, arr); }
    arr.push(s);
  }
  const ids = new Set([...byNode.keys()]);
  if (orch) for (const node of orch.nodes.values()) if (node?.node_id) ids.add(node.node_id);
  const nextTrust = new Map();
  const nextQuarantine = new Set();
  for (const id of ids) {
    const active = byNode.get(id) || [];
    const st = models.get(id);
    const t = computeTrust(active, st?.obsCount || 0);
    nextTrust.set(id, { trust: t.trust, unproven: t.unproven });
    if (active.some(s => s.severity === 'critical')) nextQuarantine.add(id);
    try {
      await pool.query(
        `INSERT INTO hivv_guard_trust (node_id, trust, unproven, worst_kind, active_signals, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (node_id) DO UPDATE SET trust = EXCLUDED.trust,
           unproven = EXCLUDED.unproven, worst_kind = EXCLUDED.worst_kind,
           active_signals = EXCLUDED.active_signals, updated_at = NOW()`,
        [id, t.trust, t.unproven, t.worst_kind, t.active]);
    } catch (e) {
      console.warn(`[GUARD] trust upsert ${id} failed:`, e.message);
    }
  }
  // Wholesale swap — one writer (the sweep), many sync readers (the router).
  trustCache.clear();
  for (const [k, v] of nextTrust) trustCache.set(k, v);
  quarantine = nextQuarantine;
}

// ---- the sweep -------------------------------------------------------------
async function sweepOnce() {
  if (!pool || !orch) return { skipped: true };
  const _sweepStarted = Date.now();
  if (!(await ensureSchema())) return { skipped: true, reason: 'schema' };
  await expireStale();
  const db = await fetchAggregates();
  const edgeRows = await fetchEdgeRows();
  const relations = shapeRelations(edgeRows);
  const now = Date.now();
  let signalCount = 0;
  let incidentCount = 0;
  for (const node of orch.nodes.values()) {
    const id = node.node_id;
    if (!id) continue;
    try {
      const st = getModelState(id);
      const dbRow = db.get(id) || {};
      dbRow.relations = relations.get(id) || null;
      const row = extractRow(node, st, now, dbRow);
      row.__prov = dbRow.prov;
      const signals = detectAll({ nodeId: id, st, obs: row.obs, cum: row.cum, meta: row.meta, dbRow, now });
      advanceState(st, row, now);
      await saveState(id, st);
      if (signals.length) {
        const rec = await recordSignals(id, signals, new Date(now));
        signalCount += rec.inserted.length;
        if (rec.touched.some(s => ['high', 'critical'].includes(s.severity))) {
          const made = await raiseIncidents(id, rec.touched);
          incidentCount += made.length;
          for (const m of made) console.log(`[GUARD] incident ${m.type} (${m.severity}) on ${id}`);
        }
      }
    } catch (e) {
      console.warn(`[GUARD] sweep ${id} failed:`, e.message);
    }
  }
  if (edgeRows) await saveEdges(edgeRows);
  await refreshTrustAll();
  await saveBaselines();
  // K1.5: sweep cadence + cost. Guard had ZERO telemetry — a sweep that
  // silently slowed (or stopped) was unobservable from /api/telemetry.
  try {
    const t = require('./telemetry');
    t.counter('guard_sweeps_total', { outcome: 'ok' });
    t.histogram('guard_sweep_ms', {}, Date.now() - _sweepStarted);
    if (signalCount) t.counter('guard_signals_total', { source: 'sweep' }, signalCount);
  } catch (_e) { /* telemetry must never break a sweep */ }
  return { nodes: orch.nodes.size, signals: signalCount, incidents: incidentCount };
}

// Recent-window baselines (from the robust reservoirs) written in ONE batched
// upsert per sweep — humans and the API read them; the detectors use the
// in-memory reservoirs directly.
async function saveBaselines() {
  if (!pool || !models.size) return;
  const ids = []; const mets = []; const ns = []; const means = []; const m2s = []; const lasts = [];
  const ts = new Date();
  for (const [nodeId, st] of models) {
    for (const [metric, arr] of Object.entries(st.reservoirs || {})) {
      if (!Array.isArray(arr) || !arr.length) continue;
      const med = median(arr);
      const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
      const variance = arr.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, arr.length - 1);
      ids.push(nodeId); mets.push(metric); ns.push(arr.length);
      means.push(mean); m2s.push(variance * Math.max(0, arr.length - 1)); lasts.push(arr[arr.length - 1]);
    }
  }
  if (!ids.length) return;
  try {
    await pool.query(
      `INSERT INTO hivv_guard_baselines (node_id, metric, n, mean, m2, last_value, updated_at)
       SELECT * FROM unnest($1::text[], $2::text[], $3::bigint[], $4::double precision[],
                            $5::double precision[], $6::double precision[], $7::timestamptz[])
       ON CONFLICT (node_id, metric) DO UPDATE SET
         n = EXCLUDED.n, mean = EXCLUDED.mean, m2 = EXCLUDED.m2,
         last_value = EXCLUDED.last_value, updated_at = NOW()`,
      [ids, mets, ns, means, m2s, lasts, ids.map(() => ts)]);
  } catch (e) {
    console.warn('[GUARD] baselines save failed:', e.message);
  }
}

// ---- reads -----------------------------------------------------------------
async function overview({ worstLimit = 10 } = {}) {
  if (!pool) return { ok: false, reason: 'no database' };
  const [trustR, sigR, distR] = await Promise.all([
    pool.query(`SELECT node_id, trust, unproven, worst_kind, active_signals, updated_at
                  FROM hivv_guard_trust ORDER BY trust ASC NULLS LAST LIMIT $1`, [worstLimit]),
    pool.query(`SELECT kind, severity, COUNT(*)::int AS n FROM hivv_guard_signals
                  WHERE state = 'active' GROUP BY kind, severity`),
    pool.query(`SELECT CASE
                    WHEN trust IS NULL THEN 'unproven'
                    WHEN trust >= 90 THEN 'excellent'
                    WHEN trust >= 70 THEN 'good'
                    WHEN trust >= 40 THEN 'shaky'
                    ELSE 'suspect' END AS band, COUNT(*)::int AS n
                  FROM hivv_guard_trust GROUP BY 1`),
  ]);
  const bands = { excellent: 0, good: 0, shaky: 0, suspect: 0, unproven: 0 };
  for (const r of distR.rows) bands[r.band] = r.n;
  return {
    ok: true,
    bands,
    active_signals: sigR.rows.map(r => ({ kind: r.kind, severity: r.severity, n: r.n })),
    worst: trustR.rows.map(r => ({
      node_id: r.node_id, trust: r.trust == null ? null : Number(r.trust),
      unproven: r.unproven, worst_kind: r.worst_kind,
      active_signals: r.active_signals, updated_at: r.updated_at,
    })),
    law: 'trust is intelligence, never authorization — the policy gate is the only door',
  };
}

async function nodeReport(nodeId) {
  if (!pool) return { ok: false, reason: 'no database' };
  const [trustR, sigR, baseR, provR] = await Promise.all([
    pool.query(`SELECT * FROM hivv_guard_trust WHERE node_id = $1`, [nodeId]),
    pool.query(`SELECT id, kind, severity, score, summary, evidence, provenance, state,
                       detected_at, expires_at, dismissed_by
                  FROM hivv_guard_signals WHERE node_id = $1
                 ORDER BY detected_at DESC LIMIT 50`, [nodeId]),
    pool.query(`SELECT metric, n, mean, m2, last_value, updated_at
                  FROM hivv_guard_baselines WHERE node_id = $1`, [nodeId]).catch(() => ({ rows: [] })),
    pool.query(`SELECT requests, successes, failures, avg_ttfb_ms, ewma_tps, last_seen_at
                  FROM hivv_node_provenance_stats WHERE node_id = $1`, [nodeId]).catch(() => ({ rows: [] })),
  ]);
  const st = models.get(nodeId);
  const t = trustR.rows[0];
  return {
    ok: true,
    node_id: nodeId,
    trust: t ? (t.trust == null ? null : Number(t.trust)) : null,
    unproven: t ? t.unproven : true,
    worst_kind: t?.worst_kind || null,
    active_signals: t?.active_signals ?? 0,
    model: st ? {
      observations: st.obsCount,
      // machine identity as guard has observed it (operator view only) —
      // hw_id and the MAC digest; raw MACs never exist hub-side at all
      hw_id: st.hwId || null,
      mac_fp: st.macFp || null,
      ae_trained: Boolean(st.components),
      ae_trained_on: st.err?.n ?? 0,
      active_features: (st.activeDims || []).map(i => FEATURES[i]),
    } : null,
    baselines: baseR.rows.map(r => ({
      metric: r.metric, n: Number(r.n), mean: r.mean == null ? null : Number(r.mean),
      last_value: r.last_value == null ? null : Number(r.last_value), updated_at: r.updated_at,
    })),
    provenance: provR.rows[0] || null,
    signals: sigR.rows.map(r => ({
      id: Number(r.id), kind: r.kind, severity: r.severity, score: Number(r.score),
      summary: r.summary, provenance: r.provenance, state: r.state,
      detected_at: r.detected_at, expires_at: r.expires_at,
      dismissed_by: r.dismissed_by, evidence: r.evidence,
    })),
    law: 'trust is intelligence, never authorization',
  };
}

async function listSignals({ nodeId = null, kind = null, state = 'active', limit = 50 } = {}) {
  if (!pool) return { ok: false, reason: 'no database' };
  const where = [];
  const params = [];
  if (nodeId) { params.push(nodeId); where.push(`node_id = $${params.length}`); }
  if (kind) { params.push(kind); where.push(`kind = $${params.length}`); }
  if (state) { params.push(state); where.push(`state = $${params.length}`); }
  params.push(Math.min(parseInt(limit) || 50, 500));
  const r = await pool.query(
    `SELECT id, node_id, kind, severity, score, summary, provenance, state,
            detected_at, expires_at, dismissed_by, evidence
       FROM hivv_guard_signals
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY detected_at DESC LIMIT $${params.length}`, params);
  return {
    ok: true,
    signals: r.rows.map(x => ({
      id: Number(x.id), node_id: x.node_id, kind: x.kind, severity: x.severity,
      score: Number(x.score), summary: x.summary, provenance: x.provenance,
      state: x.state, detected_at: x.detected_at, expires_at: x.expires_at,
      dismissed_by: x.dismissed_by, evidence: x.evidence,
    })),
  };
}

/**
 * K2.2 — per-detector OUTCOME rates. dismissed vs detected was never
 * counted anywhere, so detector quality was unmeasurable.
 *
 * THE HONEST LABEL: this is a DISMISS RATE, not a false-positive rate.
 * A dismissal means a human said "not worth acting on" — usually because
 * it was noise, sometimes because it was true but acceptable. Calling it
 * precision would claim a ground truth we do not have. The counts are
 * here so a human can LOOK and judge; the name never overclaims.
 *
 * Law 2: every rate carries n; a detector with no rows reports null rate
 * with n=0 — never a confident 0.
 *
 * @param {object} opts {days} window over detected_at
 * @returns {Promise<object>} {ok, window_days, detectors:[{kind, active,
 *   dismissed, expired, dismiss_rate, n}], totals, law}
 */
const DISMISS_LAW = 'dismiss rate is NOT false-positive rate — a dismissal is a human judgement, not a ground truth';

async function dismissStats({ days = 30 } = {}) {
  if (!pool) return { ok: false, reason: "no database", detectors: null, law: DISMISS_LAW };
  const windowDays = Math.max(1, Math.min(Number(days) || 30, 365));
  let rows;
  try {
    rows = (await pool.query(
      `SELECT kind, state, count(*)::int AS n
         FROM hivv_guard_signals
        WHERE detected_at >= NOW() - ($1 || ' days')::interval
        GROUP BY kind, state`, [String(windowDays)])).rows;
  } catch (e) {
    console.warn('[GUARD] dismissStats failed:', e.message);
    return { ok: false, reason: "query failed", detectors: null, law: DISMISS_LAW };
  }
  const byKind = new Map();
  for (const r of rows) {
    const e = byKind.get(r.kind) || { kind: r.kind, active: 0, dismissed: 0, expired: 0 };
    e[r.state] = (e[r.state] || 0) + r.n;
    byKind.set(r.kind, e);
  }
  const detectors = [...byKind.values()].sort((a, b) =>
    (b.active + b.dismissed) - (a.active + a.dismissed)).map((e) => {
    const n = e.active + e.dismissed + e.expired;
    return {
      ...e,
      n,
      // dismiss_rate over RESOLVED signals (active+dismissed): an expired
      // row says the window passed, not that a human judged it.
      dismiss_rate: (e.active + e.dismissed) > 0
        ? Math.round((e.dismissed / (e.active + e.dismissed)) * 1000) / 1000
        : null,
      judged: e.active + e.dismissed,
    };
  });
  const totals = detectors.reduce((m, e) => ({
    active: m.active + e.active, dismissed: m.dismissed + e.dismissed,
    expired: m.expired + e.expired, n: m.n + e.n,
  }), { active: 0, dismissed: 0, expired: 0, n: 0 });
  totals.dismiss_rate = (totals.active + totals.dismissed) > 0
    ? Math.round((totals.dismissed / (totals.active + totals.dismissed)) * 1000) / 1000
    : null;
  totals.judged = totals.active + totals.dismissed;
  return {
    ok: true, window_days: windowDays,
    detectors, totals,
    law: "dismiss rate is NOT false-positive rate — a dismissal is a human judgement, not a ground truth",
  };
}

async function dismissSignal(id, by = 'operator') {
  if (!pool) return { ok: false, reason: 'no database' };
  const r = await pool.query(
    `UPDATE hivv_guard_signals SET state = 'dismissed', dismissed_by = $2, dismissed_at = NOW()
      WHERE id = $1 AND state = 'active' RETURNING id, node_id, kind`, [id, by]);
  if (!r.rows[0]) return { ok: false, reason: 'not active' };
  await refreshTrustAll();
  return { ok: true, signal: r.rows[0] };
}

// ---- lifecycle -------------------------------------------------------------
function start(orchestratorRef, pgPool, intervalMs = SWEEP_MS) {
  if (!pgPool) {
    console.warn('[GUARD] no database — anomaly intelligence disabled (local/offline mode)');
    return;
  }
  pool = pgPool;
  orch = orchestratorRef;
  ensureSchema().then(() => loadState()).catch(e => console.warn('[GUARD] init failed:', e.message));
  const tick = () => sweepOnce().catch(e => console.warn('[GUARD] sweep failed:', e.message));
  timer = setInterval(tick, intervalMs);
  tick();
  console.log(`[GUARD] trust & anomaly intelligence started (every ${Math.round(intervalMs / 1000)}s)`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

// Test seams: a fresh module state, and direct access to the model map.
function _resetForTests() {
  models.clear();
  schemaReady = false;
  pool = null;
  orch = null;
  trustCache.clear();
  quarantine = new Set();
  deepCache = { at: 0, ok: false, reason: 'never-loaded', model: null, path: null, mtime: 0 };
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  start, stop, sweepOnce, overview, nodeReport, listSignals, dismissSignal, dismissStats,
  ensureSchema, computeTrust, detectAll, trainAE, aeScore, extractRow,
  advanceState, planSignalWrites, planIncidentWrites, getModelState,
  // Phase 2 — the router-facing surface (sync, memory-only, fail-open)
  trustOf, quarantineSet, filterCandidates,
  // Phase 3A — the deep autoencoder surface (Python trains, Node scores)
  deepScore, loadDeepModel, deepModelPath, exportWindows, DEEP_FORMAT,
  // Phase 3B — relationship edges + drift
  jensenShannon, shapeRelations, principalDigest,
  _setCachesForTests: (trustObj, qSet) => {
    trustCache.clear();
    if (trustObj) for (const [k, v] of Object.entries(trustObj)) trustCache.set(k, v);
    quarantine = new Set(qSet || []);
  },
  _resetForTests,
  // constants the tests (and Phase 2 routing) pin
  FEATURES, KIND_TO_INCIDENT, SEVERITY_WEIGHT, SEVERITY_RANK,
  MIN_TRAIN_OBS, MIN_OBS_UNPROVEN, SIGNAL_TTL_S,
  // pure math, exported for tests
  robustZ, median, madOf, welfordUpdate, sdOf, ewma, semverLess, clamp01,
};
