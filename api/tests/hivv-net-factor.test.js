// api/tests/hivv-net-factor.test.js — HIVV-NET's factor + loader contracts.
//
// What this pins (HIVV_NET_PLAN.md §6):
//   1. affinity is factor #12 and its DEFAULT WEIGHT IS 0 IN EVERY MODE —
//      the whole feature is inert until an operator gives it a weight.
//   2. absent = neutral = no lie: null never becomes 0, and because every
//      candidate gets the same neutral, default-off cannot move a ranking.
//   3. the loader is fail-OPEN: missing/corrupt/stale/tampered artifacts all
//      collapse to state 'absent' with a reason, never a throw.
//   4. the tower math is pinned against hand-computed values (the Python
//      side of the same contract is pinned by tests/test_hivv_net.py).

const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const rf = require('../lib/route-factors');
const hivvNet = require('../lib/hivv-net');

const MODES = ['balanced', 'fast', 'quality', 'cost', 'trusted', 'private'];

const ID4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function writeArtifacts(dir, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const weights = {
    schema: 'hivv-net.weights.v1',
    dim: 4,
    cat_dim: 2,
    request_encoder: {
      num_names: ['total_tokens'], num_mean: [100], num_std: [50],
      bool_names: [],
      cat_names: ['capability'], cat_vocabs: { capability: ['reasoning'] },
      cat_emb: [{ shape: [2, 2], data: [0.1, 0.2, 0.3, 0.4] }],
      list_names: [], list_vocabs: {},
      proj: { shape: [4, 4], data: ID4 }, proj_bias: [0, 0, 0, 0],
    },
    sage1_self: { shape: [4, 4], data: ID4 }, sage1_bias: [0, 0, 0, 0],
    sage2_self: { shape: [4, 4], data: ID4 }, sage2_bias: [0, 0, 0, 0],
  };
  const embeddings = {
    schema: 'hivv-net.embeddings.v1', dim: 4, count: 2,
    vectors: { 'home:a': [1, 0, 0, 0], 'home:b': [0, 1, 0, 0] },
  };
  const wPath = path.join(dir, 'weights.json');
  const ePath = path.join(dir, 'embeddings.json');
  fs.writeFileSync(wPath, JSON.stringify(weights));
  fs.writeFileSync(ePath, JSON.stringify(embeddings));
  const sha = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  const manifest = {
    schema: 'hivv-net.manifest.v1',
    graph_hash: opts.graph_hash || 'f'.repeat(64),
    trained_at: opts.trained_at || new Date().toISOString(),
    metrics: { h1_val_auc: 0.99 },
    trained_on: { homes: 2 },
    counts: { nodes: 2, homes: 2 },
    files: {
      weights: { name: 'weights.json', sha256: sha(wPath) },
      embeddings: { name: 'embeddings.json', sha256: sha(ePath) },
    },
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return manifest;
}

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-net-test-'));
}

// ── the factor vector ───────────────────────────────────────────────────────

test('affinity is the LAST factor and unique (13 = 11 + semantic + affinity)', () => {
  // the vector grew twice: HIVV-MATCH added `semantic`, HIVV-NET added
  // `affinity` — both advisory-ranked, both NEUTRAL when their data is absent
  assert.strictEqual(rf.FACTORS.length, 13);
  assert.strictEqual(rf.FACTORS[12], 'affinity');
  assert.ok(rf.FACTORS.includes('semantic'), 'HIVV-MATCH semantic factor present');
  assert.strictEqual(new Set(rf.FACTORS).size, 13);
});

test('default weight of affinity is 0 in EVERY mode', () => {
  for (const mode of MODES) {
    assert.ok(rf.DEFAULT_WEIGHTS[mode], mode + ' row exists');
    assert.strictEqual(rf.DEFAULT_WEIGHTS[mode].affinity, 0,
      mode + ' must default affinity to 0');
  }
});

test('weights are data: an overlay can turn affinity on per mode', () => {
  const w = rf.weightsFor('balanced', { balanced: { affinity: 0.7 } });
  assert.strictEqual(w.affinity, 0.7);
  // negatives and garbage are ignored (the weightsFor contract)
  assert.strictEqual(rf.weightsFor('balanced', { balanced: { affinity: -3 } }).affinity, 0);
  assert.strictEqual(rf.weightsFor('balanced', { balanced: { affinity: 'x' } }).affinity, 0);
});

test('null affinity -> NEUTRAL (no data is not zero)', () => {
  assert.strictEqual(rf.computeFactors({}).factors.affinity, rf.NEUTRAL);
  assert.strictEqual(rf.computeFactors({ affinity: null }).factors.affinity, rf.NEUTRAL);
  assert.strictEqual(rf.computeFactors({ affinity: undefined }).factors.affinity, rf.NEUTRAL);
  // out of range clamps, garbage hits the NaN belt
  assert.strictEqual(rf.computeFactors({ affinity: 1.7 }).factors.affinity, 1);
  assert.strictEqual(rf.computeFactors({ affinity: -0.4 }).factors.affinity, 0);
  assert.strictEqual(rf.computeFactors({ affinity: 'garbage' }).factors.affinity, rf.NEUTRAL);
  assert.strictEqual(rf.computeFactors({ affinity: NaN }).factors.affinity, rf.NEUTRAL);
});

test('default-off is arithmetically inert in every mode', () => {
  const base = {
    ttfbMs: 300, latMs: 800, tps: 40, unknownTps: 8, okRate: 0.95,
    qualityScore: 8, free: true, priceUsd: 0.01, isLocal: false, isPeer: true,
    isPublicPeer: true, trustScore: 3, contextOk: true, toolsOk: true,
  };
  const without = rf.computeFactors(base).factors;
  const withHigh = rf.computeFactors({ ...base, affinity: 0.99 }).factors;
  for (const mode of MODES) {
    const w = rf.weightsFor(mode, null);
    assert.strictEqual(
      rf.scoreWith(w, without), rf.scoreWith(w, withHigh),
      mode + ': affinity weight must be 0 so the score cannot move');
    assert.strictEqual(rf.weightTotal(w),
      rf.weightTotal(Object.fromEntries(
        Object.entries(w).filter(([k]) => k !== 'affinity'))),
      mode + ': a zero weight contributes nothing to the total');
  }
});

// ── the loader: absent = neutral = no lie ───────────────────────────────────

test('absent: no files at all -> state absent, affinity null (never 0)', () => {
  const dir = tmp();
  hivvNet.reset();
  assert.strictEqual(hivvNet.load({ dir, force: true }), null);
  const st = hivvNet.state({ dir });
  assert.strictEqual(st.state, 'absent');
  assert.ok(st.error, 'must say WHY it is absent');
  assert.strictEqual(hivvNet.encode({ capability: 'reasoning' }), null);
  assert.strictEqual(hivvNet.affinity('a'), null);
  assert.notStrictEqual(hivvNet.affinity('a'), 0);   // null is not 0
  fs.rmSync(dir, { recursive: true, force: true });
});

test('loaded: identity tower pins the math to hand-computed values', () => {
  const dir = tmp();
  writeArtifacts(dir);
  hivvNet.reset();
  assert.ok(hivvNet.load({ dir, force: true, maxAgeDays: 365 }), 'clean load');
  // z=(200-100)/50=2, known=1, reasoning row=[0.3,0.4] -> [2,1,0.3,0.4]
  const h = hivvNet.encode({ total_tokens: 200, capability: 'reasoning' });
  assert.ok(h instanceof Float64Array);
  assert.deepStrictEqual(Array.from(h), [2, 1, 0.3, 0.4]);
  // unknown capability -> UNK row [0.1,0.2]
  const unk = hivvNet.encode({ total_tokens: 200, capability: 'nonsense' });
  assert.deepStrictEqual(Array.from(unk), [2, 1, 0.1, 0.2]);
  // affinity = (cos+1)/2, independently computed here
  const hv = [1, 0, 0, 0];
  const dot = 2 * 1;
  const cos = dot / Math.hypot(...h) / Math.hypot(...hv);
  const expected = (cos + 1) / 2;
  const got = hivvNet.affinityOf('a', h);
  assert.ok(Math.abs(got - expected) < 1e-12, got + ' vs ' + expected);
  assert.ok(got > 0 && got < 1);
  // unknown home: no data -> null, again never 0
  assert.strictEqual(hivvNet.affinityOf('does-not-exist', h), null);
  const st = hivvNet.state({ maxAgeDays: 365 });
  assert.strictEqual(st.state, 'loaded');
  assert.strictEqual(st.homes, 2);
  assert.strictEqual(st.graph_hash, 'f'.repeat(64));
  fs.rmSync(dir, { recursive: true, force: true });
  hivvNet.reset();
});

test('tampered artifact: sha256 mismatch refuses the load', () => {
  const dir = tmp();
  writeArtifacts(dir);
  const wPath = path.join(dir, 'weights.json');
  const w = JSON.parse(fs.readFileSync(wPath, 'utf8'));
  w.dim = 4; w.sage2_bias = [9, 9, 9, 9];    // edited AFTER manifest hashing
  fs.writeFileSync(wPath, JSON.stringify(w));
  hivvNet.reset();
  assert.strictEqual(hivvNet.load({ dir, force: true, maxAgeDays: 365 }), null);
  const st = hivvNet.state({ dir, maxAgeDays: 365 });
  assert.strictEqual(st.state, 'absent');
  assert.match(st.error, /sha256/);
  fs.rmSync(dir, { recursive: true, force: true });
  hivvNet.reset();
});

test('stale artifact: past the horizon -> absent, not silently trusted', () => {
  const dir = tmp();
  writeArtifacts(dir, { trained_at: new Date(Date.now() - 30 * 86400000).toISOString() });
  hivvNet.reset();
  assert.strictEqual(hivvNet.load({ dir, force: true, maxAgeDays: 14 }), null);
  const st = hivvNet.state({ dir, maxAgeDays: 14 });
  assert.strictEqual(st.state, 'absent');
  assert.match(st.error, /stale/);
  // the same files ARE usable when the caller widens the horizon (tests, ops)
  assert.ok(hivvNet.load({ dir, force: true, maxAgeDays: 365 }));
  fs.rmSync(dir, { recursive: true, force: true });
  hivvNet.reset();
});

test('wrong schema: an artifact from another contract is refused', () => {
  const dir = tmp();
  writeArtifacts(dir);
  const mPath = path.join(dir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  m.schema = 'someone-elses.manifest.v1';
  fs.writeFileSync(mPath, JSON.stringify(m));
  hivvNet.reset();
  assert.strictEqual(hivvNet.load({ dir, force: true, maxAgeDays: 365 }), null);
  assert.match(hivvNet.state({ dir, maxAgeDays: 365 }).error, /schema/);
  fs.rmSync(dir, { recursive: true, force: true });
  hivvNet.reset();
});

// ── the dry-run explains HIVV-NET, in the shape users already read ──────────

test('routePreview carries a hivv_net block and per-candidate affinity', async () => {
  const AIRouter = require('../lib/router');
  // same neutralization as route-prefs.test.js: the spare-time monitor is a
  // live-process concern that would keep the test process alive forever.
  AIRouter.prototype.startSpareTimeMonitor = function () {};
  const rt = new AIRouter();
  rt._routeCfg = { ...rt._routeCfg, hub_location: 'off' }; // no geoIP in tests
  const prev = await rt.routePreview({ capability: 'reasoning', mode: 'balanced' });
  const hn = prev.routing && prev.routing.hivv_net;
  assert.ok(hn, 'routing block must carry hivv_net');
  assert.strictEqual(hn.factor, 'affinity');
  assert.strictEqual(hn.formula, '(cos+1)/2');
  assert.ok(['loaded', 'absent'].includes(hn.state));
  if (hn.state === 'absent') {
    assert.ok(hn.error, 'absent must explain WHY (a reason, not a zero)');
    assert.strictEqual(hn.graph_hash, null);
  }
  assert.strictEqual(prev.routing.factors[prev.routing.factors.length - 1], 'affinity');
  // the weight table printed in the preview still defaults to 0
  assert.strictEqual(prev.routing.weights.affinity, 0);
  for (const c of prev.transports.direct || []) {
    assert.ok(c.factors && Object.prototype.hasOwnProperty.call(c.factors, 'affinity'),
      'every scored candidate row carries the affinity factor');
    assert.ok(Number.isFinite(c.factors.affinity));
  }
});
