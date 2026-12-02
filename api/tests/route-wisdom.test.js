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
