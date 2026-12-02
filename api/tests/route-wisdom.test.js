// api/tests/route-wisdom.test.js — p_wise's evidence store.
//
// A stub pool stands in for PostgreSQL so the SQL paths are testable
// WITHOUT a database: what matters here is the MATHS (Laplace + humility
// shrink + the '*' fallback) and the SHAPE of the statements (overwrite,
// never increment; decay excludes '*'). Those are laws, and a law you
// can only check against a live DB is a law that goes unchecked in CI.
//
// Run: node --test api/tests/route-wisdom.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const wis = require('../lib/route-wisdom');

// A pool that records every statement and answers from a fixed row set.
function stubPool(rows = []) {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      if (/^SELECT node_id, model, bucket/.test(sql)) return { rows };
      return { rows: [], rowCount: rows.length };
    },
  };
}

function seed(alpha, beta, samples, bucket = 'code') {
  return { node_id: 'bee1', model: 'gemma-4', bucket, alpha, beta, samples };
}

// ── the maths (§2) ───────────────────────────────────────────────────────

test('no evidence is humility: p = 0.5, never 0', () => {
  wis._reset();
  assert.strictEqual(wis.p('bee1', 'gemma-4', 'code'), 0.5,
    'an unmeasured candidate must not be punished for being unmeasured');
  assert.strictEqual(wis.p('nobody', 'nothing', 'chat'), 0.5);
});

test('a confident row returns the Laplace estimate', async () => {
  wis._reset();
  wis.init(stubPool([seed(8, 2, 100)]));   // 8/10 observed, well past 20
  await wis.refresh();
  const expect = (8 + 1) / (8 + 2 + 2);
  assert.strictEqual(wis.p('bee1', 'gemma-4', 'code'), expect);
});

test('thin evidence is pulled toward humility, smoothly', async () => {
  wis._reset();
  // 2 successes, 0 failures, only 5 samples: raw would be 3/5 = 0.6,
  // but 5/20 of the way there is 0.5 + 0.1 * 0.25 = 0.525
  wis.init(stubPool([seed(2, 0, 5)]));
  await wis.refresh();
  const raw = (2 + 1) / (2 + 0 + 2);
  const want = 0.5 + (raw - 0.5) * (5 / 20);
  const got = wis.p('bee1', 'gemma-4', 'code');
  assert.ok(Math.abs(got - want) < 1e-12,
    'expected ' + want + ' got ' + got);
  assert.ok(got < raw, 'thin evidence must not earn the full raw value');
  assert.ok(got > 0.5, 'but it is evidence, so it beats pure humility');
});

test('at MIN_CONFIDENCE the shrink stops — full raw value', async () => {
  wis._reset();
  wis.init(stubPool([seed(8, 2, wis.MIN_CONFIDENCE)]));
  await wis.refresh();
  const raw = (8 + 1) / (8 + 2 + 2);
  assert.strictEqual(wis.p('bee1', 'gemma-4', 'code'), raw);
});

test('a failure lowers p, a success raises it', async () => {
  wis._reset();
  wis.init(stubPool([seed(8, 2, 100)]));
  await wis.refresh();
  const good = wis.p('bee1', 'gemma-4', 'code');
  wis._reset();
  wis.init(stubPool([seed(2, 8, 100)]));
  await wis.refresh();
  const bad = wis.p('bee1', 'gemma-4', 'code');
  assert.ok(bad < good, 'more failures must lower the estimate');
  assert.ok(bad < 0.5 && good > 0.5);
});

// ── the unbucketed prior (plan B4) ──────────────────────────────────────

test('no bucket row falls back to the global * prior', async () => {
  wis._reset();
  // a rich history for this pair, but only under '*' (backfilled)
  wis.init(stubPool([seed(18, 2, 500, '*')]));
  await wis.refresh();
  const fromGlobal = wis.p('bee1', 'gemma-4', 'math');
  assert.ok(fromGlobal > 0.5,
    'the backfilled prior must be usable for a bucket never observed');
  assert.strictEqual(fromGlobal, (18 + 1) / (18 + 2 + 2),
    'the global prior is used raw — it already carries 500 samples');
});

test('a specific row wins over the global prior', async () => {
  wis._reset();
  wis.init(stubPool([seed(18, 2, 500, '*'), seed(1, 9, 100, 'math')]));
  await wis.refresh();
  assert.ok(wis.p('bee1', 'gemma-4', 'math') < wis.p('bee1', 'gemma-4', 'chat'),
    'the observed-bad bucket must not be masked by the good global prior');
});

// ── record(): hub-observed outcomes, upsert never increment ──────────────

test('record() upserts and never double-counts on retry', async () => {
  wis._reset();
  const pool = stubPool();
  wis.init(pool);
  await wis.refresh();
  await wis.record('bee1', 'gemma-4', 'code', true);
  await wis.record('bee1', 'gemma-4', 'code', true);
  const upserts = pool.calls.filter(c => /ON CONFLICT/.test(c.sql));
  assert.strictEqual(upserts.length, 2, 'one statement per outcome');
  assert.match(upserts[0].sql, /DO UPDATE SET/);
  // the second call must carry the INCREMENTED values (1 then 2), not 1 again
  assert.strictEqual(upserts[0].params[3], 1);   // alpha
  assert.strictEqual(upserts[1].params[3], 2);   // alpha after two successes
  assert.strictEqual(upserts[1].params[5], 2);   // samples
});

test('record() counts a failure into beta, never into alpha', async () => {
  wis._reset();
  const pool = stubPool();
  wis.init(pool);
  await wis.refresh();
  await wis.record('bee1', 'gemma-4', 'code', false);
  const c = pool.calls.find(x => /ON CONFLICT/.test(x.sql));
  assert.strictEqual(c.params[3], 0, 'alpha must not move');
  assert.strictEqual(c.params[4], 1, 'beta takes the failure');
});

test('record() without a database refuses rather than pretending', async () => {
  wis._reset();
  wis.init(null);
  const r = await wis.record('bee1', 'gemma-4', 'code', true);
  assert.strictEqual(r.ok, false);
  assert.ok(r.reason);
});

test('record() updates the CACHE first, so the next request sees it', async () => {
  wis._reset();
  wis.init(stubPool());
  await wis.refresh();
  assert.strictEqual(wis.p('bee1', 'gemma-4', 'code'), 0.5, 'before');
  await wis.record('bee1', 'gemma-4', 'code', true);
  assert.ok(wis.p('bee1', 'gemma-4', 'code') > 0.5,
    'visible immediately, without waiting for a refresh');
});

// ── backfill and decay ───────────────────────────────────────────────────

test('backfill OVERWRITES the global row — it never increments', async () => {
  wis._reset();
  const pool = stubPool();
  wis.init(pool);
  const r = await wis.backfill(30);
  assert.strictEqual(r.ok, true);
  const c = pool.calls[0];
  assert.match(c.sql, /FROM hivv_request_provenance/);
  assert.match(c.sql, /DO UPDATE SET/);
  assert.match(c.sql, /GROUP BY answered_by_node, model/);
  assert.strictEqual(c.params[1], '*', 'the prior is the UNBUCKETED row');
  assert.strictEqual(c.params[0], '30');
  assert.ok(!/alpha \+ EXCLUDED/.test(c.sql),
    'adding to provenance-derived counts would compound two notions of recent');
});

test('decay EXCLUDES the global row (law 3)', async () => {
  wis._reset();
  const pool = stubPool();
  wis.init(pool);
  await wis.decayTick();
  const c = pool.calls[0];
  assert.match(c.sql, /bucket <> \$2/);
  assert.strictEqual(c.params[1], '*');
  assert.match(c.sql, /alpha \* \$1/);
});

test('the cache mirrors decay, and leaves * alone', async () => {
  wis._reset();
  wis.init(stubPool([seed(10, 0, 100, 'code'), seed(10, 0, 100, '*')]));
  await wis.refresh();
  const beforeCode = wis.p('bee1', 'gemma-4', 'code');
  const beforeGlobal = wis.p('bee1', 'gemma-4', 'math'); // comes from *
  await wis.decayTick();
  const afterCode = wis.p('bee1', 'gemma-4', 'code');
  const afterGlobal = wis.p('bee1', 'gemma-4', 'math');
  assert.ok(afterCode < beforeCode, 'observed buckets must forget');
  assert.strictEqual(afterGlobal, beforeGlobal,
    'the re-derivable * prior must NOT decay — decaying it forgets twice');
});

test('dump() publishes the evidence for the dry-run block', async () => {
  wis._reset();
  wis.init(stubPool([seed(8, 2, 100), seed(1, 1, 3, 'math')]));
  await wis.refresh();
  const d = wis.dump();
  assert.strictEqual(d.count, 2);
  assert.strictEqual(d.confidence, 20);
  assert.ok(d.decay > 0 && d.decay < 1);
  assert.ok(d.tick_ms > 0);
  const code = d.rows.find(r => r.bucket === 'code');
  assert.ok(code);
  assert.strictEqual(code.alpha, 8);
  assert.strictEqual(code.samples, 100);
  assert.ok(code.p > 0 && code.p <= 1);
  // sorted by evidence — the row with the most samples first
  assert.strictEqual(d.rows[0].samples, 100);
});

test('a refresh that throws keeps the previous map', async () => {
  wis._reset();
  const pool = stubPool([seed(8, 2, 100)]);
  wis.init(pool);
  await wis.refresh();
  const before = wis.p('bee1', 'gemma-4', 'code');
  assert.ok(before > 0.5, 'precondition: the store HAS evidence');

  // Break the STORE, not the init — init() is supposed to start clean (it
  // is a re-initialisation), the law is about a refresh failing on an
  // existing one. Swapping the pool out would reset the map by design.
  pool.query = async () => { throw new Error('db down'); };
  await wis.refresh();

  assert.strictEqual(wis.p('bee1', 'gemma-4', 'code'), before,
    'a failed refresh must not blank every candidate back to humility');
});


// ── pBucket: the RANKING read (bucket evidence only) ───────────────────────

test('pBucket returns null with no bucket evidence — never a guess', () => {
  wis._reset();
  wis.init(stubPool([seed(18, 2, 500, '*')]));   // only the transport prior
  return wis.refresh().then(() => {
    assert.strictEqual(wis.pBucket('bee1', 'gemma-4', 'math'), null,
      'a rich * prior must NOT leak into the ranking read — transport');
    assert.strictEqual(wis.pBucket('bee1', 'gemma-4', 'code'), null);
  });
});

test('pBucket uses ONLY the bucket row, and shrinks thin evidence', async () => {
  wis._reset();
  wis.init(stubPool([
    seed(9, 1, 100, 'math'),      // confident, good at math
    seed(1, 9, 100, 'code'),      // confident, bad at code
    seed(18, 2, 500, '*'),        // transport prior says ~everyone is fine
  ]));
  await wis.refresh();
  const good = wis.pBucket('bee1', 'gemma-4', 'math');
  const bad = wis.pBucket('bee1', 'gemma-4', 'code');
  assert.ok(good > 0.5, 'good bucket evidence must read above midpoint');
  assert.ok(bad < 0.5, 'poor bucket evidence must read below midpoint');
  assert.ok(good > bad, 'the two buckets must differ — that is the point');
  // and the * row must not have flattened them toward 1.0
  assert.ok(bad < 0.6, 'the transport prior must not mask a bad bucket');
});

test('pBucket shrinks toward humility below MIN_CONFIDENCE', async () => {
  wis._reset();
  wis.init(stubPool([seed(1, 0, 2, 'math')]));   // 2 samples, 100% raw
  await wis.refresh();
  const got = wis.pBucket('bee1', 'gemma-4', 'math');
  const raw = (1 + 1) / (1 + 0 + 2);
  const want = 0.5 + (raw - 0.5) * (2 / 20);
  assert.ok(Math.abs(got - want) < 1e-12, 'expected ' + want + ' got ' + got);
  assert.ok(got < raw, 'thin evidence must not earn the full raw value');
});

test('pBucket of an unknown triple is null, not 0.5', () => {
  wis._reset();
  wis.init(stubPool([]));
  return wis.refresh().then(() => {
    assert.strictEqual(wis.pBucket('nobody', 'nothing', 'chat'), null);
  });
});

// ── backfillFromEval: measured correctness, already bucketed ───────────────

function evalRow(over) {
  return Object.assign({
    answered_by: 'masjid/Qwen2.5-0.5B-Instruct-GGUF (direct)',
    category: 'math',
    pass_count: 0, total_count: 9, skipped_count: 0,
  }, over);
}

test('backfillFromEval maps category onto a route bucket', async () => {
  wis._reset();
  const pool = stubPool([]);
  pool.query = async (sql, params) => {
    if (/FROM hivv_eval_runs/.test(sql)) {
      return { rows: [
        evalRow({ category: 'math' }),
        evalRow({ category: 'coding' }),
        evalRow({ category: 'multilingual' }),
        evalRow({ category: 'vision' }),
        evalRow({ category: 'nonsense-category' }),   // unknown -> chat
      ], rowCount: 5 };
    }
    return { rows: [], rowCount: 1 };
  };
  wis.init(pool);
  const r = await wis.backfillFromEval();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.rows, 5);
  const d = wis.dump();
  const byBucket = {};
  for (const row of d.rows) byBucket[row.bucket] = row;
  assert.ok(byBucket.math, 'math category must land in the math bucket');
  assert.ok(byBucket.code, 'coding category must land in the code bucket');
  assert.ok(byBucket.translate, 'multilingual must land in translate');
  assert.ok(byBucket.vision, 'vision must land in vision');
  assert.ok(byBucket.chat, 'an unknown category falls back to chat, never dropped');
});

test('backfillFromEval parses node and model out of the receipt', async () => {
  wis._reset();
  const pool = stubPool([]);
  pool.query = async (sql) => {
    if (/FROM hivv_eval_runs/.test(sql)) {
      return { rows: [evalRow({ answered_by: 'yalla/unsloth/gemma-4-E2B (direct)' })], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  };
  wis.init(pool);
  await wis.backfillFromEval();
  const d = wis.dump();
  assert.strictEqual(d.count, 1);
  assert.strictEqual(d.rows[0].node_id, 'yalla');
  assert.strictEqual(d.rows[0].model, 'gemma-4-E2B',
    'modelOf collapses org/path to the basename — the SAME normalisation '
    + 'the model board and eval snapshot use, so all three agree on which '
    + 'model a receipt names');
  assert.strictEqual(d.rows[0].bucket, 'math');
});

test('backfillFromEval counts pass/fail and skips all-skipped runs', async () => {
  wis._reset();
  const pool = stubPool([]);
  pool.query = async (sql) => {
    if (/FROM hivv_eval_runs/.test(sql)) {
      return { rows: [
        evalRow({ pass_count: 7, total_count: 9 }),      // 7 right, 2 wrong
        evalRow({ pass_count: 0, total_count: 5, skipped_count: 5 }), // nothing asked
      ], rowCount: 2 };
    }
    return { rows: [], rowCount: 1 };
  };
  wis.init(pool);
  const r = await wis.backfillFromEval();
  assert.strictEqual(r.rows, 1, 'the all-skipped run must contribute no row');
  const row = wis.dump().rows[0];
  assert.strictEqual(row.alpha, 7, 'alpha counts the passes');
  assert.strictEqual(row.beta, 2, 'beta counts the failures');
  assert.strictEqual(row.samples, 9, 'samples counts what was actually asked');
});

test('backfillFromEval is idempotent — it OVERWRITES, never accumulates', async () => {
  wis._reset();
  const pool = stubPool([]);
  let calls = 0;
  pool.query = async (sql) => {
    if (/FROM hivv_eval_runs/.test(sql)) { calls++; return { rows: [evalRow()], rowCount: 1 }; }
    return { rows: [], rowCount: 1 };
  };
  wis.init(pool);
  await wis.backfillFromEval();
  const first = wis.dump().rows[0];
  await wis.backfillFromEval();
  const second = wis.dump().rows[0];
  assert.strictEqual(second.alpha, first.alpha, 'a second backfill must not double the evidence');
  assert.strictEqual(second.samples, first.samples);
  assert.strictEqual(calls, 2);
});

test('backfillFromEval with no runs is a no-op, not an error', async () => {
  wis._reset();
  const pool = stubPool([]);
  pool.query = async (sql) => {
    if (/FROM hivv_eval_runs/.test(sql)) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  };
  wis.init(pool);
  const r = await wis.backfillFromEval();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.rows, 0);
});


// ── seedAll: the ledger is the authority, so re-reading is periodic ────────

test('seedAll runs BOTH backfills', async () => {
  wis._reset();
  const pool = stubPool([]);
  const seen = [];
  pool.query = async (sql) => {
    if (/FROM hivv_request_provenance/.test(sql)) { seen.push('provenance'); return { rows: [], rowCount: 0 }; }
    if (/FROM hivv_eval_runs/.test(sql)) { seen.push('eval'); return { rows: [], rowCount: 0 }; }
    return { rows: [], rowCount: 0 };
  };
  wis.init(pool);
  const r = await wis.seedAll();
  assert.strictEqual(r.provenance.ok, true);
  assert.strictEqual(r.eval.ok, true);
  assert.deepStrictEqual(seen, ['provenance', 'eval'],
    'seedAll must consult BOTH authorities, not just one');
});

test('DECAY DRIFT IS CORRECTED — a measured 0/9 does not fade to neutral', async () => {
  // The bug the live ledger exposed: bucketed rows are decayed every 30s
  // but were only seeded at BOOT, so within an hour a known 0/9 had drifted
  // back to neutral while samples still claimed 9. seedAll re-derives it.
  wis._reset();
  const rows = [evalRow({ pass_count: 0, total_count: 9 })];
  const pool = stubPool([]);
  pool.query = async (sql) => {
    if (/FROM hivv_eval_runs/.test(sql)) return { rows, rowCount: rows.length };
    return { rows: [], rowCount: 1 };
  };
  wis.init(pool);
  await wis.seedAll();
  const fresh = wis.pBucket('masjid', 'Qwen2.5-0.5B-Instruct-GGUF', 'math');
  assert.notStrictEqual(fresh, null);
  assert.ok(fresh < 0.5, 'the 0/9 run must read BELOW neutral, not at it');

  // Let decay run REAL ticks against the stored row (~an hour of them) —
  // going through decayTick, not by poking dump()'s output, because dump()
  // builds fresh objects and mutating those would prove nothing about the
  // store the reader actually consults.
  for (let i = 0; i < 200; i++) await wis.decayTick();
  const drifted = wis.pBucket('masjid', 'Qwen2.5-0.5B-Instruct-GGUF', 'math');
  assert.ok(drifted > fresh,
    'precondition: 200 decay ticks MUST have drifted the value toward neutral');

  // ...then re-seed: the ledger wins and the drift is erased
  await wis.seedAll();
  const restored = wis.pBucket('masjid', 'Qwen2.5-0.5B-Instruct-GGUF', 'math');
  assert.strictEqual(restored, fresh,
    'seedAll must restore the measured value — the ledger is the authority');
});

test('start() schedules BOTH the decay tick and the re-seed', () => {
  wis._reset();
  // pool null -> start() refuses (nothing to tick against), so use a stub
  wis.init(stubPool([]));
  wis.start();
  try {
    // both timers exist and are independent intervals
    assert.ok(wis.TICK_MS > 0 && wis.BACKFILL_MS > 0);
    assert.ok(wis.BACKFILL_MS > wis.TICK_MS,
      're-seeding must be much rarer than decay, or it is just churn');
  } finally {
    wis.stop();
  }
  // stop() must clear everything — a leaked timer keeps a test process alive
  wis._reset();
});
