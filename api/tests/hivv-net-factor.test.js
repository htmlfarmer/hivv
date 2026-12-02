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
    // P6 combination substrate: GRAPH TRUTH adjacency. home:c is deliberately
    // profiled WITHOUT a vector (affinity must go null, coverage must not).
    // home:a's gpu is deliberately null (unknown must never count as proven).
    home_profile: {
      'home:a': { caps: ['capability:coding', 'capability:vision'], gpu_count: null },
      'home:b': { caps: ['capability:coding', 'capability:web.search'], gpu_count: 1 },
      'home:c': { caps: ['capability:vision'], gpu_count: 2 },
    },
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

test('affinity is the LAST factor and unique (14 = 11 + semantic + affinity + quota)', () => {
  // the vector grew three times: HIVV-MATCH added `semantic`, HIVV-NET added
  // `affinity`, HIVV FREE POOLS added `quota` — all ranked, all NEUTRAL when
  // their data is absent. `affinity` stays LAST: a new factor joins BEFORE
  // it, never after (this test is the pin that keeps that true).
  assert.strictEqual(rf.FACTORS.length, 14);
  assert.strictEqual(rf.FACTORS[13], 'affinity');
  assert.ok(rf.FACTORS.includes('semantic'), 'HIVV-MATCH semantic factor present');
  assert.ok(rf.FACTORS.includes('quota'), 'HIVV FREE POOLS quota factor present');
  assert.strictEqual(new Set(rf.FACTORS).size, 14);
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

// ── P6: combination selection (the team, not the individual) ────────────────

test('combo: greedy set cover over graph truth, affinity only ranks', () => {
  const dir = tmp();
  writeArtifacts(dir);
  hivvNet.reset();
  assert.ok(hivvNet.load({ dir, force: true, maxAgeDays: 365 }));
  const combo = hivvNet.selectCombo(['coding', 'web.search', 'vision'], {
    features: { capability: 'coding', route_mode: 'balanced',
                endpoint: '/api/chat', total_tokens: 0, hour: 12,
                age_days: 0, tools: [] },
  });
  assert.ok(combo, 'a combo answers');
  assert.strictEqual(combo.coverage, 1, 'b+c+a together cover all three');
  assert.deepStrictEqual(combo.uncovered, []);
  // every need is covered by SOME picked home (union law)
  const union = new Set(combo.homes.flatMap(h => h.covers));
  for (const need of combo.needs) assert.ok(union.has(need), need);
  assert.strictEqual(combo.source, 'profile+affinity');
  for (const h of combo.homes) {
    if (h.affinity != null) assert.ok(h.affinity >= 0 && h.affinity <= 1);
  }
  fs.rmSync(dir, { recursive: true, force: true });
  hivvNet.reset();
});

test('combo: an impossible need is REPORTED, never dropped', () => {
  const dir = tmp();
  writeArtifacts(dir);
  hivvNet.reset();
  hivvNet.load({ dir, force: true, maxAgeDays: 365 });
  const combo = hivvNet.selectCombo(['coding', 'physical.world'], {});
  assert.deepStrictEqual(combo.uncovered, ['capability:physical.world']);
  assert.strictEqual(combo.coverage, 0.5);
  assert.strictEqual(combo.source, 'profile');   // no features -> no ranking
  fs.rmSync(dir, { recursive: true, force: true });
  hivvNet.reset();
});

test('combo: minGpu excludes unknown GPUs; profile-only home still covers', () => {
  const dir = tmp();
  writeArtifacts(dir);
  hivvNet.reset();
  hivvNet.load({ dir, force: true, maxAgeDays: 365 });
  // a has gpu_count null -> never counts as proven, so ['coding'] must not
  // pick a even though it holds the capability
  const g1 = hivvNet.selectCombo(['coding'], { minGpu: 1 });
  assert.ok(g1.homes.every(h => h.home !== 'home:a'), 'unknown GPU is not a GPU');
  // vision with minGpu 1 -> only c qualifies (b lacks vision, a lacks GPU)
  const g2 = hivvNet.selectCombo(['vision'], { minGpu: 1 });
  assert.deepStrictEqual(g2.homes.map(h => h.home), ['home:c']);
  // c has NO vector: coverage works, affinity says null (no data, not 0)
  assert.strictEqual(g2.homes[0].affinity, null);
  assert.strictEqual(g2.source, 'profile');
  fs.rmSync(dir, { recursive: true, force: true });
  hivvNet.reset();
});

test('combo: eligible subset + deterministic across calls', () => {
  const dir = tmp();
  writeArtifacts(dir);
  hivvNet.reset();
  hivvNet.load({ dir, force: true, maxAgeDays: 365 });
  // restrict to a single home that CANNOT cover everything -> honest partial
  const only = hivvNet.selectCombo(['coding', 'web.search'], { homes: ['a'] });
  assert.strictEqual(only.coverage, 0.5);
  assert.deepStrictEqual(only.uncovered, ['capability:web.search']);
  const twice = hivvNet.selectCombo(['coding', 'vision'], {});
  const again = hivvNet.selectCombo(['coding', 'vision'], {});
  assert.deepStrictEqual(twice, again, 'same graph + same ask = same team');
  fs.rmSync(dir, { recursive: true, force: true });
  hivvNet.reset();
});

test('combo: no artifacts at all -> null (absent, never a fake team)', () => {
  const dir = tmp();
  hivvNet.reset();
  assert.strictEqual(hivvNet.load({ dir, force: true, maxAgeDays: 365 }), null);
  assert.strictEqual(hivvNet.selectCombo(['coding'], {}), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── P7: the refresh receipt (decay must be VISIBLE, not silent) ─────────────

test('P7: state carries refresh info — failures surface, absence tolerates', () => {
  const dir = tmp();
  writeArtifacts(dir);
  // no receipt at all (pre-P7 artifacts) -> refresh null, not an error
  hivvNet.reset();
  hivvNet.load({ dir, force: true, maxAgeDays: 365 });
  assert.strictEqual(hivvNet.state({ maxAgeDays: 365 }).refresh, null);

  // a FAILED refresh must be visible WITHOUT killing the loaded factor
  fs.writeFileSync(path.join(dir, 'refresh.json'), JSON.stringify({
    ok: false, stage: 'train', error: 'train: CUDA OOM at epoch 3',
    finished_at: '2026-11-29T00:00:00+00:00',
  }));
  hivvNet.reset();
  hivvNet.load({ dir, force: true, maxAgeDays: 365 });
  const st = hivvNet.state({ maxAgeDays: 365 });
  assert.strictEqual(st.state, 'loaded');
  assert.strictEqual(st.refresh.ok, false);
  assert.match(st.refresh.error, /CUDA OOM/);

  // a successful receipt reads through
  fs.writeFileSync(path.join(dir, 'refresh.json'), JSON.stringify({
    ok: true, finished_at: '2026-11-29T01:00:00+00:00', seconds: 42.0,
  }));
  hivvNet.reset();
  hivvNet.load({ dir, force: true, maxAgeDays: 365 });
  assert.strictEqual(hivvNet.state({ maxAgeDays: 365 }).refresh.ok, true);

  // corrupt receipt -> neutral info, never a throw
  fs.writeFileSync(path.join(dir, 'refresh.json'), '{oops');
  hivvNet.reset();
  hivvNet.load({ dir, force: true, maxAgeDays: 365 });
  const st2 = hivvNet.state({ maxAgeDays: 365 });
  assert.strictEqual(st2.refresh.ok, null);
  assert.match(st2.refresh.error, /unreadable/);

  // absent model -> refresh null too (uniform shape)
  const empty = tmp();
  hivvNet.reset();
  assert.strictEqual(hivvNet.load({ dir: empty, force: true, maxAgeDays: 365 }), null);
  assert.strictEqual(hivvNet.state({ dir: empty, maxAgeDays: 365 }).refresh, null);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(empty, { recursive: true, force: true });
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
  // P6: asking the SAME dry-run for a team attaches a combo key; with no
  // model loaded it is null — absent, not an empty/fake team
  const withNeeds = await rt.routePreview({ capability: 'reasoning',
    mode: 'balanced', needs: ['coding', 'web.search'], minGpu: null });
  assert.ok(Object.prototype.hasOwnProperty.call(withNeeds.routing.hivv_net, 'combo'),
    'needs requested -> combo key present');
  if (withNeeds.routing.hivv_net.state === 'absent') {
    assert.strictEqual(withNeeds.routing.hivv_net.combo, null);
  }
  // HIVV-PULSE rides the same dry-run as STATE ONLY (plan §6): the block is
  // present, absent carries a reason — and there is no pulse factor and no
  // pulse weight anywhere (prediction ≠ authorization; v1 ships reporting).
  const hp = prev.routing && prev.routing.hivv_pulse;
  assert.ok(hp, 'routing block must carry hivv_pulse');
  assert.ok(['loaded', 'absent'].includes(hp.state));
  if (hp.state === 'absent') {
    assert.ok(hp.error, 'absent must explain WHY (a reason, not a zero)');
  } else {
    assert.strictEqual(hp.model, 'seasonal_baseline');
    assert.strictEqual(typeof hp.forecast_valid, 'boolean');
  }
  assert.ok(!prev.routing.factors.includes('pulse'),
    'v1 ships no pulse factor — reporting only');
  assert.strictEqual(prev.routing.weights.pulse, undefined);
  for (const c of prev.transports.direct || []) {
    assert.ok(c.factors && Object.prototype.hasOwnProperty.call(c.factors, 'affinity'),
      'every scored candidate row carries the affinity factor');
    assert.ok(Number.isFinite(c.factors.affinity));
  }
});

// ── K2.5 serving quality: the pool+artifacts path (found broken in PROD) ──
//
// local-first tests cannot reach this path: pool-null returns early and test
// state is always 'absent' — which is exactly how a bare `vectors`
// ReferenceError (module-local inside load()) shipped to production and made
// the whole NET registry row vanish as 'degraded'. This supplies BOTH: real
// fixture artifacts and a stub pool.
test('servingQuality joins provenance to graph-known homes (pool + artifacts)', async () => {
  const dir = tmp();
  writeArtifacts(dir);                      // vectors: home:a, home:b
  const queries = [];
  const stubPool = {
    query: async (sql, args) => {
      queries.push({ sql, args });
      return { rows: [
        { node_id: 'a', requests: 10, successes: 9 },        // graph-known
        { node_id: 'stranger', requests: 5, successes: 2 },  // not in the graph
      ] };
    },
  };
  hivvNet.reset();
  hivvNet.init(stubPool);
  try {
    const q = await hivvNet.servingQuality({ days: 7, dir });
    assert.strictEqual(q.ok, true, 'must answer, not throw: ' + (q.error || ''));
    assert.strictEqual(q.n, 15);
    assert.strictEqual(q.coverage, 0.667, '10 of 15 requests hit a graph-known home');
    assert.strictEqual(q.coverage_n, 10);
    assert.strictEqual(q.known.n, 10);
    assert.strictEqual(q.known.rate, 0.9, '9/10 succeeded on known homes');
    assert.strictEqual(q.unknown.n, 5);
    assert.strictEqual(q.unknown.rate, 0.4, '2/5 on unknown homes — split is honest');
    assert.strictEqual(q.graph_nodes, 2, "both home: keys count, user:/model: keys don't");
    assert.match(q.law, /association, not causation/);
    assert.ok(queries.length >= 1, 'the provenance query actually ran');
    assert.match(queries[0].sql, /hivv_request_provenance/);
    assert.strictEqual(queries[0].args[0], '7', 'the window rides as a param');
  } finally {
    hivvNet.init(null);
    hivvNet.reset();
  }
});

test('servingQuality refuses honestly with no pool', async () => {
  hivvNet.reset();
  hivvNet.init(null);
  const noPool = await hivvNet.servingQuality({ days: 7 });
  assert.strictEqual(noPool.ok, false);
  assert.strictEqual(noPool.need, 'database');
  hivvNet.reset();
});
