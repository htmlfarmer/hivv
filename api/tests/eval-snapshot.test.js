// api/tests/eval-snapshot.test.js — the eval ledger as the ROUTER sees it.
//
// The snapshot is the seam between two systems that must never disagree:
// /leaderboard/ ranks models on the Wilson lower bound with a 6-case
// floor, and the router now uses the same number to steer traffic. If they
// ever compute it differently the hive publishes one quality and routes on
// another.
//
// Everything here runs LOCAL-FIRST (pool === null, a temp HIVV_DATA_DIR):
// the laws are about the maths and the floor, not about PostgreSQL.
//
// Run: node --test api/tests/eval-snapshot.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const evalRuns = require('../lib/eval-runs');
const evalSnap = require('../lib/eval-snapshot');
const modelBoard = require('../lib/model-board');
const AIRouter = require('../lib/router');

// A fresh local ledger per test — state leaking between cases is how a floor
// assertion passes on the first run and fails on the third.
async function withLedger(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hivv-snap-'));
  evalSnap._reset();
  evalRuns.init(null, { dataDir: dir });
  try {
    await fn();
  } finally {
    evalSnap._reset();
    evalRuns.init(null, { dataDir: dir });
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_e) {}
  }
}

function run(over) {
  return Object.assign({
    suite: 'math',
    suite_hash: 'a'.repeat(64),
    category: 'math',
    model: 'gemma-4-E2B',
    pass_count: 8,
    total_count: 9,
    skipped_count: 0,
    client: 'cli',
  }, over);
}

test('an empty ledger reads as NO EVIDENCE, never as zero', async () => {
  await withLedger(async () => {
    await evalSnap.refresh();
    assert.strictEqual(evalSnap.get('gemma-4-E2B'), null,
      'no runs -> null, which route-factors treats as inert');
    assert.strictEqual(evalSnap.get('a-model-nobody-ran'), null);
    assert.strictEqual(evalSnap.get(''), null);
    assert.strictEqual(evalSnap.get(null), null);
  });
});

test('below the evidence floor the model is ABSENT, not low', async () => {
  await withLedger(async () => {
    // 5 pooled cases — one short of the board's MIN_EVAL_CASES (6)
    await evalRuns.submit(run({ total_count: 5, pass_count: 5 }));
    await evalSnap.refresh();
    assert.strictEqual(evalSnap.get('gemma-4-E2B'), null,
      'a perfect 5/5 must still be ABSENT — 5 < 6 is noise, not a signal');
    // crossing the floor makes it appear
    await evalRuns.submit(run({ suite: 'coding', suite_hash: 'b'.repeat(64),
                                category: 'coding', total_count: 9, pass_count: 9 }));
    await evalSnap.refresh();
    assert.notStrictEqual(evalSnap.get('gemma-4-E2B'), null,
      '14 pooled cases clear the floor');
  });
});

test("THE FLOOR IS THE BOARD'S — one constant, not two", () => {
  assert.strictEqual(evalSnap.MIN_CASES, modelBoard.thresholds.MIN_EVAL_CASES,
    'the router and /leaderboard/ must read the same evidence floor');
  assert.strictEqual(evalSnap.MIN_CASES, 6);
});

test('the rate is the WILSON lower bound, not the raw pass rate', async () => {
  await withLedger(async () => {
    // a perfect but THIN run, and a large merely-good run
    await evalRuns.submit(run({ model: 'lucky', suite_hash: 'c'.repeat(64),
                                total_count: 6, pass_count: 6 }));
    await evalRuns.submit(run({ model: 'steady', suite_hash: 'd'.repeat(64),
                                total_count: 45, pass_count: 40 }));
    await evalSnap.refresh();
    const lucky = evalSnap.get('lucky');
    const steady = evalSnap.get('steady');
    assert.notStrictEqual(lucky, null);
    assert.notStrictEqual(steady, null);
    assert.ok(steady > lucky,
      '40/45 must outrank 6/6 — a fluke cannot top evidence. got steady='
      + steady + ' lucky=' + lucky);
    assert.ok(lucky < 1, 'a 6/6 run must not read as a perfect 1.0');
    assert.strictEqual(lucky, modelBoard.wilsonLower(6, 6));
    assert.strictEqual(steady, modelBoard.wilsonLower(40, 45));
  });
});

test('runs under several suites POOL before bounding', async () => {
  await withLedger(async () => {
    await evalRuns.submit(run({ suite: 'math', suite_hash: 'e'.repeat(64),
                                category: 'math', total_count: 6, pass_count: 5 }));
    await evalRuns.submit(run({ suite: 'coding', suite_hash: 'f'.repeat(64),
                                category: 'coding', total_count: 8, pass_count: 7 }));
    await evalSnap.refresh();
    assert.strictEqual(evalSnap.get('gemma-4-E2B'), modelBoard.wilsonLower(12, 14),
      '12/14 pooled — averaging the two BOUNDS instead would be wrong');
  });
});

test('a receipt, a path and a bare id are the SAME model', async () => {
  await withLedger(async () => {
    await evalRuns.submit(run({ model: 'gemma-4-E2B', total_count: 9,
                                pass_count: 8 }));
    await evalSnap.refresh();
    for (const spelling of [
      'gemma-4-E2B',
      'bee1/gemma-4-E2B (direct)',
      '/models/gemma-4-E2B.gguf',
      'GEMMA-4-E2B',
    ]) {
      assert.strictEqual(evalSnap.get(spelling), evalSnap.get('gemma-4-E2B'),
        'must resolve the same key: ' + spelling);
    }
  });
});

test('a refresh that THROWS keeps the previous map — it never blanks', async () => {
  await withLedger(async () => {
    await evalRuns.submit(run({ total_count: 9, pass_count: 8 }));
    await evalSnap.refresh();
    const before = evalSnap.get('gemma-4-E2B');
    assert.notStrictEqual(before, null);

    // Break the ledger hard enough to throw. (Pointing init at a missing
    // directory does NOT throw — it reads as "no runs", which is
    // indistinguishable from legitimately expired evidence and SHOULD empty
    // the map. The law is about a failed refresh, so make one fail.)
    const orig = evalRuns.aggregate;
    evalRuns.aggregate = async () => { throw new Error('ledger unavailable'); };
    try {
      await evalSnap.refresh();
    } finally {
      evalRuns.aggregate = orig;
    }
    assert.strictEqual(evalSnap.get('gemma-4-E2B'), before,
      'a failed refresh must not demote every measured model back to its prior');
  });
});

test('dump() exposes the evidence, for the dry-run block', async () => {
  await withLedger(async () => {
    await evalRuns.submit(run({ total_count: 9, pass_count: 8 }));
    await evalSnap.refresh();
    const d = evalSnap.dump();
    assert.ok(Array.isArray(d.models));
    assert.strictEqual(d.models.length, 1);
    assert.strictEqual(d.models[0].model, 'gemma-4-e2b');
    assert.ok(d.models[0].wilson > 0 && d.models[0].wilson < 1);
    assert.ok(d.ttl_ms > 0, 'the TTL must be published so a reader can judge freshness');
  });
});

// ---- the kill switch (plan D5) ----

function routerWith(cfg) {
  const r = Object.create(AIRouter.prototype);
  r._routeCfg = Object.assign({
    jitter: 0, unknown_tps: 8,
    quality_weights: { gemma: 7, 'gpt-4': 10 },
  }, cfg);
  return r;
}

test('the kill switch short-circuits BEFORE the snapshot is read', async () => {
  await withLedger(async () => {
    await evalRuns.submit(run({ total_count: 9, pass_count: 9 }));
    await evalSnap.refresh();
    assert.notStrictEqual(evalSnap.get('gemma-4-E2B'), null,
      'precondition: the snapshot HAS evidence');
    const off = routerWith({ measured_quality: false });
    assert.strictEqual(off._qualityMeasured('gemma-4-E2B'), null,
      'measured_quality:false must return null — never look');
    const on = routerWith({ measured_quality: true });
    assert.strictEqual(typeof on._qualityMeasured('gemma-4-E2B'), 'number',
      'measured_quality:true must read the snapshot');
  });
});

test('a snapshot that throws degrades to the prior, never to a crash', () => {
  const r = routerWith({ measured_quality: true });
  const orig = evalSnap.get;
  evalSnap.get = () => { throw new Error('boom'); };
  try {
    assert.strictEqual(r._qualityMeasured('gemma-4-E2B'), null,
      'a snapshot problem must read as no evidence');
  } finally {
    evalSnap.get = orig;
  }
});
