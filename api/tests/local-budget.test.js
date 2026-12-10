// api/tests/local-budget.test.js — the four fixes for "traffic is never routed
// to yalla" (2026-12-01).
//
//   A  the LOCAL TIMEOUT is sized per candidate, not one flat 15s for every bee
//   B  reliability EVIDENCE ages, so an old poison cannot last forever
//   C  a STARVATION FLOOR gives a neglected pair an actual turn
//   D  a timeout is counted as a timeout — our budget, not the bee's character
//
// The bug, in one paragraph: yalla needs ~31 prompt-t/s, the hive's median
// prompt is 2332 tokens, and the hub cut every local candidate off at 15s.
// Every attempt was therefore aborted, the abort was recorded as a RELIABILITY
// failure, 16 served / 39 aborted froze okRate at 0.29, which put yalla 4th of
// 6 — and the exploration jitter (0..8) could never close a 15-20 point gap.
// A bee that cannot be tried cannot improve the number that keeps it from
// being tried.
//
// The tests assert the LAWS, not the constants: where a number matters it is
// derived from the shipped constant rather than retyped, so tuning
// HALF_LIFE_MS does not turn the suite red.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

const perf = require('../lib/perf');
const AIRouter = require('../lib/router');

// ═══════════════════════════════════════════════════════════════════════════
// helpers
// ═══════════════════════════════════════════════════════════════════════════

// Route-factors builds its router WITHOUT the constructor (the real one starts
// a spare-time monitor on setInterval, which would keep the test alive). Same
// trick here — the point of these tests is the scoring maths, not the boot.
function makeRouter(opts) {
  opts = opts || {};
  const r = Object.create(AIRouter.prototype);
  r.perf = { ranking: function () { return opts.perfRows || []; }, record: function () {} };
  r.orchestrator = null;
  r.relay = null;
  r.pool = null;
  r.policy = null;
  r.caps = null;
  r.providers = new Map();
  r.localEndpoints = [];
  r._priceMap = new Map();
  r._rankCache = { map: new Map(), at: 0 };
  // Cached so _hubLocation() never reaches for the network in a unit test.
  r._hubGeo = { lat: 46.73, lon: -116.99 };
  r._hubGeoAt = Date.now();
  r._sticky = new Map();
  r._lastAttempt = new Map();
  // Everything EXCEPT jitter comes from the PRODUCTION defaults, so a fixture
  // can never pin a value the code has moved on from. That is not
  // hypothetical: this helper used to hardcode starvation: 30 while the code
  // shipped 120, and the assertion meant to catch that could not see the real
  // number.
  r._routeCfg = Object.assign({}, AIRouter.DEFAULT_ROUTE_CFG, {
    jitter: 0,            // determinism: no epsilon-greedy noise in an intent test
    unknown_tps: 8,
    quality_weights: {},
  }, opts.cfg || {});
  return r;
}

// A perf row in the shape perf.ranking() returns.
function row(node, model, over) {
  return Object.assign({ node: node, model: model, via: 'direct', tps: 50,
                         latency_ms: 400, prompt_tps: 600, ttfb_ms: 300,
                         ok: 20, err: 0, timeouts: 0 }, over || {});
}

function target(name, model) {
  return { url: 'http://' + name + ':8080/v1/chat/completions',
           name: name, nodeId: name, provider: 'local', model: model };
}

// A bee record with a registration date — the starvation floor's fallback
// clock for a pair this process has never attempted.
function bee(name, registeredAt) {
  return { node_id: name, name: name, registered_at: registeredAt, last_served_at: null };
}

const MAX = AIRouter.LOCAL_TIMEOUT_MAX_MS;
const GEN = AIRouter.LOCAL_TIMEOUT_GEN_MS;

// ═══════════════════════════════════════════════════════════════════════════
// A — the adaptive local timeout
// ═══════════════════════════════════════════════════════════════════════════

test('A: no prompt estimate, or no measurement → the base cap, never a guess', () => {
  const r = makeRouter();
  assert.strictEqual(r._localTimeoutMs({ timeout: 15000 }, null), 15000,
    'no measurement at all must not buy a longer leash');
  assert.strictEqual(r._localTimeoutMs({ timeout: 15000, promptEst: 5000 }, { ptps: 0, tps: 0 }),
    15000, 'an unmeasured pair falls back to the base cap');
  assert.strictEqual(r._localTimeoutMs({ timeout: 15000, promptEst: 100 }, { ptps: 31 }),
    15000, 'a small prompt already fits the base cap');
  assert.strictEqual(r._localTimeoutMs({}, { ptps: 31 }), 15000, 'base defaults to 15s');
});

test('A: the budget is measured prompt time + the generation allowance', () => {
  const r = makeRouter();
  // 600 tokens at 300 t/s = 2s of prompt processing, plus the allowance.
  const got = r._localTimeoutMs({ timeout: 15000, promptEst: 600 }, { ptps: 300 });
  assert.strictEqual(got, Math.ceil(600 / 300 * 1000) + GEN);
  assert.ok(got > 15000, 'a prompt the base cap cannot hold must extend the budget');
  // Slower bee, same prompt → strictly more time. Monotone in slowness.
  const slow = r._localTimeoutMs({ timeout: 15000, promptEst: 600 }, { ptps: 60 });
  assert.ok(slow > got, 'a slower bee must get more time, not less');
});

test('A: the budget is BOUNDED — failover can never be held hostage', () => {
  const r = makeRouter();
  const huge = r._localTimeoutMs({ timeout: 15000, promptEst: 50000 }, { ptps: 31 });
  assert.strictEqual(huge, MAX, 'whatever the maths says, the cap is the cap');
  assert.ok(MAX <= 60000, 'the bound must stay inside a sane failover window');
  assert.ok(GEN >= 15000, 'the generation allowance is at least the old flat cap');
});

// ═══════════════════════════════════════════════════════════════════════════
// B — evidence ages
// ═══════════════════════════════════════════════════════════════════════════

// Freeze the clock perf.js reads. Restored in `finally` so a throw can never
// leave Date.now monkey-patched for the rest of the file.
function withClock(startMs, fn) {
  const real = Date.now;
  let now = startMs;
  Date.now = function () { return now; };
  try {
    return fn({
      advance: function (ms) { now += ms; },
      get now() { return now; },
    });
  } finally {
    Date.now = real;
  }
}

function rateOf(node, model) {
  const r = perf.ranking().find(function (x) { return x.node === node && x.model === model; });
  if (!r) return null;
  const total = (r.ok || 0) + (r.err || 0);
  return total > 0 ? (r.ok || 0) / total : null;
}

test('B: a lifetime poison thins with silence, so one good attempt lands', () => {
  // yalla's actual history: 16 served, 39 aborted by our own cap.
  const NODE = 'age-bee';
  const MODEL = 'gemma';
  withClock(Date.parse('2026-11-30T00:00:00Z'), function (clock) {
    for (let i = 0; i < 39; i++) perf.record({ node: NODE, model: MODEL, ok: false, timeout: true });
    for (let i = 0; i < 16; i++) perf.record({ node: NODE, model: MODEL, ok: true });
    const poisoned = rateOf(NODE, MODEL);
    assert.ok(Math.abs(poisoned - 16 / 55) < 1e-9,
      'the fixture must reproduce the reported 0.29, got ' + poisoned);

    // Ten hours of silence — exactly the shape of the report.
    clock.advance(10 * 3600 * 1000);
    perf.record({ node: NODE, model: MODEL, ok: true });
    const afterOne = rateOf(NODE, MODEL);
    assert.ok(afterOne > poisoned + 0.15,
      'one success after a long silence must move the rate materially: ' +
      poisoned + ' -> ' + afterOne);

    // ...and a run of successes finishes the job.
    for (let h = 1; h <= 6; h++) {
      clock.advance(3600 * 1000);
      perf.record({ node: NODE, model: MODEL, ok: true });
    }
    const healed = rateOf(NODE, MODEL);
    assert.ok(healed > 0.8, 'a bee that keeps answering must recover, got ' + healed);
  });
});

test('B: silence alone never changes the ratio — only new evidence does', () => {
  // Discounting is SYMMETRIC: it scales ok and err together. If that ever
  // stops being true, "aged out" and "measured bad" become the same thing.
  const NODE = 'sym-bee';
  const MODEL = 'm';
  withClock(Date.parse('2026-11-30T00:00:00Z'), function (clock) {
    for (let i = 0; i < 10; i++) perf.record({ node: NODE, model: MODEL, ok: true });
    for (let i = 0; i < 10; i++) perf.record({ node: NODE, model: MODEL, ok: false });
    const before = rateOf(NODE, MODEL);
    clock.advance(500 * 3600 * 1000);   // far beyond any half-life
    perf.ranking();                      // no new sample — nothing to age against
    assert.strictEqual(rateOf(NODE, MODEL), before,
      'aging happens when a NEW sample lands, never on read');
  });
});

test('B: the floor — thin evidence is kept, not evaporated into a verdict', () => {
  const NODE = 'floor-bee';
  const MODEL = 'm';
  withClock(Date.parse('2026-11-30T00:00:00Z'), function (clock) {
    perf.record({ node: NODE, model: MODEL, ok: true });
    perf.record({ node: NODE, model: MODEL, ok: true });
    clock.advance(10000 * 3600 * 1000);  // absurd silence
    perf.record({ node: NODE, model: MODEL, ok: false });
    const r = rateOf(NODE, MODEL);
    assert.ok(Number.isFinite(r), 'no NaN from a 0/0 after discounting');
    assert.ok(r > 0, 'one failure must not erase the successes before it (got ' + r + ')');
    // Without the MIN_EVIDENCE floor this would read as ~0 → the 0.25
    // reliability floor → a one-sample lockout: the same bug wearing the
    // opposite shoe.
  });
});

test('B: the LEDGER never goes backwards, even while the evidence does', async () => {
  const NODE = 'ledger-bee';
  const MODEL = 'm';
  const old = {
    node_id: NODE, model: MODEL, via: 'direct',
    ewma_tps: 50, ewma_latency_ms: 400, ewma_ttfb_ms: 300, ewma_prompt_tps: 300,
    timeout_count: 3, samples: 20, ok_count: 16, err_count: 4,
    updated_at: new Date(Date.now() - 10 * 3600 * 1000),
  };
  const queries = [];
  const stub = { query: async function (sql, params) {
    queries.push({ sql: sql, params: params });
    return { rows: [old] };
  } };

  const seeded = await perf.seed(stub);
  assert.ok(seeded >= 1, 'the fixture row must load');

  // One more failure, ten hours after the row was written → the evidence ages.
  perf.record({ node: NODE, model: MODEL, ok: false, timeout: true, latencyMs: 45000 });
  const aged = perf.ranking().find(function (x) { return x.node === NODE && x.model === MODEL; });
  assert.ok(aged.ok < 16, 'the in-memory EVIDENCE must age (16 -> ' + aged.ok + ')');
  assert.strictEqual(aged.timeouts, 4, 'the seeded timeout_count carries forward');

  // Flush through a stub pool and read the DELTAS off the wire.
  queries.length = 0;
  perf.start(stub, 5);
  await new Promise(function (res) { setTimeout(res, 60); });
  perf.stop();

  // Every other fixture in this file is dirty too — read OUR row's deltas.
  const insert = queries.find(function (q) {
    return /INSERT INTO hivv_model_perf/.test(q.sql) && q.params && q.params[0] === NODE;
  });
  assert.ok(insert, 'nothing was flushed for ' + NODE);
  assert.ok(/timeout_count/.test(insert.sql), '047 columns must ship when present');
  // params: $6 samples · $7 ok · $8 err · $11 timeouts
  const dSamples = insert.params[5];
  const dOk = insert.params[6];
  const dErr = insert.params[7];
  assert.strictEqual(dOk, 0, 'the ok ledger ships 0, not a NEGATIVE delta');
  assert.strictEqual(dErr, 1, 'exactly one new failure');
  assert.strictEqual(insert.params[10], 1, 'exactly one new timeout');
  assert.ok(dSamples >= 1);
});

// ═══════════════════════════════════════════════════════════════════════════
// C — the starvation floor
// ═══════════════════════════════════════════════════════════════════════════

test('C: off by config, and no free lunch without provenance', () => {
  const r = makeRouter({ cfg: { starvation: 0 } });
  const t = target('bee-a', 'm');
  assert.strictEqual(r._starvationBoost(t, 'bee-a::m', {}, { ptps: 600 }, r._routeCfg), 0,
    'routing.starvation = 0 must switch it off');

  const r2 = makeRouter();
  r2.orchestrator = null;                       // no node → no provenance
  assert.strictEqual(r2._starvationBoost(target('ghost', 'm'), 'ghost::m', {}, { ptps: 600 },
                                          r2._routeCfg), 0,
    'an endpoint we cannot attribute gets no bonus');
  assert.strictEqual(r2._starvationBoost(target('fresh', 'm'), 'fresh::m', {}, { ptps: 600 },
                                          r2._routeCfg), 0,
    'never attempted AND no node → nothing to measure the silence against');
});

test('C: a neglected pair climbs to the cap, an attempted one starts at zero', () => {
  // ONE INSTANT FOR THE WHOLE TEST. Every assertion here is an exact
  // equality against a formula driven by Date.now() — cap * idle / ramp —
  // so a real clock that ticks between two adjacent statements turns
  // exactness into a race. CI measured it on a loaded runner: 4 ms elapsed
  // between the set and the read gave 200 * 4ms / 2h = 1.111e-4 and
  // strictEqual(0) failed. The halfway case carried a 1e-6 tolerance for
  // the same disease (a 4 ms tick there drifts it by 2.78e-5/ms, which is
  // well past that tolerance too); freezing the clock cures both instead of
  // widening either assertion.
  const realNow = Date.now;
  const now = realNow();
  Date.now = () => now;
  try {
    const r = makeRouter();
    r.orchestrator = { nodes: new Map([['yalla', bee('yalla', now - 10 * 3600 * 1000)]]) };
    const t = target('yalla', 'm');
    const cfg = r._routeCfg;
    const st = { ptps: 600 };

    const full = r._starvationBoost(t, 'yalla::m', {}, st, cfg);
    assert.strictEqual(full, cfg.starvation, 'never served, registered 10h ago → the full cap');

    // Halfway up the ramp — exact now that the instant is.
    r._lastAttempt.set('yalla::m', now - AIRouter.STARVATION_RAMP_MS / 2);
    const half = r._starvationBoost(t, 'yalla::m', {}, st, cfg);
    assert.strictEqual(half, cfg.starvation / 2,
      'the bonus must ramp with the silence, got ' + half);

    // Just attempted → no bonus. This is what stops a failing candidate from
    // monopolising every request while it is "due a go".
    r._lastAttempt.set('yalla::m', now);
    assert.strictEqual(r._starvationBoost(t, 'yalla::m', {}, st, cfg), 0);
  } finally {
    Date.now = realNow;
  }
});

test('C: withheld when the candidate cannot finish THIS prompt', () => {
  const r = makeRouter();
  r.orchestrator = { nodes: new Map([['slow', bee('slow', Date.now() - 10 * 3600 * 1000)]]) };
  const t = target('slow', 'm');
  const cfg = r._routeCfg;

  // 5000 tokens at 31 t/s ≈ 161s — far past the cap, so the budget clamps.
  const big = r._starvationBoost(t, 'slow::m', { promptEst: 5000 }, { ptps: 31 }, cfg);
  assert.strictEqual(big, 0, 'a candidate whose budget was clamped gets no turn');

  // The same bee, a prompt it can actually finish.
  const small = r._starvationBoost(t, 'slow::m', { promptEst: 400 }, { ptps: 31 }, cfg);
  assert.strictEqual(small, cfg.starvation, 'a prompt inside the budget still gets the turn');
});

test('C: END-TO-END — the floor is what lifts a starved bee over the leader', async () => {
  const model = 'gemma-4-E2B';
  const fast = row('bee-fast', model, { tps: 90, latency_ms: 400, ttfb_ms: 150, ok: 20, err: 0 });
  const starved = row('bee-slow', model, { tps: 6, latency_ms: 4000, ttfb_ms: null,
                                           ok: 16, err: 39, prompt_tps: 31 });
  const r = makeRouter({ perfRows: [fast, starved] });
  r.orchestrator = { nodes: new Map([
    ['bee-fast', bee('bee-fast', Date.now() - 10 * 3600 * 1000)],
    ['bee-slow', bee('bee-slow', Date.now() - 10 * 3600 * 1000)],
  ]) };
  // The leader was served a moment ago; the starved bee has not been tried.
  r._lastAttempt.set('bee-fast::' + model, Date.now() - 1000);

  async function order(cfg) {
    r._routeCfg = Object.assign({}, AIRouter.DEFAULT_ROUTE_CFG,
                                { jitter: 0, unknown_tps: 8, quality_weights: {} },
                                cfg || {});
    const scored = await r._scoreTargets([target('bee-fast', model), target('bee-slow', model)],
                                         'balanced');
    return scored.map(function (s) { return s.dbg.node; });
  }

  // Control: with the floor off, the measured-faster bee wins — proving the
  // fixture is not accidentally rigged in the starved bee's favour.
  const without = await order({ starvation: 0 });
  assert.strictEqual(without[0], 'bee-fast', 'control: speed decides when nobody is starved');

  const withFloor = await order({});
  assert.strictEqual(withFloor[0], 'bee-slow',
    'the starved bee must take the turn, got ' + JSON.stringify(withFloor));
});


// ═══════════════════════════════════════════════════════════════════════════
// A·2 — the probe ladder (the hole the LIVE log found on shipping day)
// ═══════════════════════════════════════════════════════════════════════════

// ewma_prompt_tps is a brand-new column: every row starts at 0, and ptps is
// only written on a SUCCESS. So a slow bee that needs a longer budget to
// produce its first success never gets one — observed live an hour after the
// migration landed: `yalla:8080 exceeded its 15000ms budget for a
// ~331-token prompt`, ptps still 0.
test('A: with no rate to read, consecutive timeouts climb a bounded ladder', () => {
  const r = makeRouter();
  const opts = { timeout: 15000, promptEst: 331 };
  const noRate = { ptps: 0 };
  const at = function (streak) {
    return r._localTimeoutMs(opts, Object.assign({ ptps: 0 }, { timeoutStreak: streak }));
  };
  assert.strictEqual(at(0), 15000, 'rung 0 is the base — nothing has been tried yet');
  assert.strictEqual(at(1), 30000, 'one timeout buys one doubling');
  assert.strictEqual(at(2), MAX, 'two timeouts reach the cap (4x would be 60s)');
  assert.strictEqual(at(9), MAX, 'the ladder is BOUNDED however deep the streak runs');
  assert.ok(MAX <= 60000, 'and the cap is still a sane failover window');
  assert.ok(at(1) > at(0) && at(2) > at(1), 'strictly increasing until the cap');
  // An unmeasured pair with no streak still gets the plain base — the ladder
  // only spends extra time after it has actually been spent and failed.
  assert.strictEqual(r._localTimeoutMs(opts, noRate), 15000);
});

test('A: a WARM pair climbs the ladder too — a hot cache must not pin the budget', () => {
  // masjid, 2026-12-10: prefix cache 0.986 on a ~332-token prompt leaves an
  // uncached remainder of 5, so the warm branch fired on EVERY attempt and
  // returned the flat 15000ms — skipping the ladder below it — while the
  // model's own average latency was 14982ms. It timed out on the cap, forever,
  // and stopped being chosen at all (last successful serve 12:28, four failed
  // attempts after it).
  //
  // The warm path may still skip the ptps sizing (there is nothing to prefill);
  // it must never skip consecutive-timeout recovery. The assertion that would
  // have caught the bug is the FIRST one: at(1) was 15000 before the fix.
  const r = makeRouter();
  const opts = { timeout: 15000, promptEst: 332 };
  const warm = { ptps: 59.2, cacheHit: 0.986 };
  const at = function (streak) {
    return r._localTimeoutMs(opts, Object.assign({}, warm, { timeoutStreak: streak }));
  };
  assert.strictEqual(at(0), 15000, 'no timeouts yet → the base, exactly as before');
  assert.ok(at(1) > 15000,
    'a warm pair that keeps timing out must still grow its budget — ' +
    'returning the base here is the bug that starved masjid');
  assert.strictEqual(at(1), 30000, 'one timeout buys one doubling, warm or cold');
  assert.strictEqual(at(2), MAX, 'and it reaches the same cap as the cold path');
  assert.strictEqual(at(9), MAX, 'bounded however deep the streak runs');
  // The warm branch must not have changed the NO-TIMEOUT case at all: a warm
  // bee that answers still gets the plain base.
  assert.strictEqual(at(0), r._localTimeoutMs(opts, { ptps: 59.2, cacheHit: 0.986, timeoutStreak: 0 }));
});

test('A: any SUCCESS ends the ladder — a probe, not a probation', () => {
  const NODE = 'ladder-bee';
  const MODEL = 'm';
  perf.record({ node: NODE, model: MODEL, ok: false, timeout: true, latencyMs: 15000 });
  perf.record({ node: NODE, model: MODEL, ok: false, timeout: true, latencyMs: 30000 });
  let r = perf.ranking().find(function (x) { return x.node === NODE && x.model === MODEL; });
  assert.strictEqual(r.timeoutStreak, 2, 'two consecutive timeouts');
  assert.strictEqual(r.timeouts, 2, 'the lifetime ledger counts them too');

  perf.record({ node: NODE, model: MODEL, ok: true, latencyMs: 9000, promptTps: 40 });
  r = perf.ranking().find(function (x) { return x.node === NODE && x.model === MODEL; });
  assert.strictEqual(r.timeoutStreak, 0, 'one success resets the streak');
  assert.strictEqual(r.timeouts, 2, 'while the lifetime ledger keeps its history');
  assert.ok(r.prompt_tps > 0, 'and the real rate is now what the budget reads');
});

test('C: withhold a turn only on a MEASURED rate that cannot fit the cap', () => {
  const r = makeRouter();
  r.orchestrator = { nodes: new Map([['slow', bee('slow', Date.now() - 10 * 3600 * 1000)]]) };
  const t = target('slow', 'm');
  const cfg = r._routeCfg;
  const bigPrompt = { promptEst: 5000 };

  // MEASURED and clamped → withheld. We know the answer, so we do not spend
  // the user's 45s proving it again.
  assert.strictEqual(r._starvationBoost(t, 'slow::m', bigPrompt, { ptps: 31 }, cfg), 0);

  // UNMEASURED, even at the very top of the ladder → still explored. This is
  // the whole point: an unmeasured pair needs a turn in order to BECOME
  // measured, and withholding on a guess is how yalla went invisible.
  const unmeasured = r._starvationBoost(t, 'slow::m', bigPrompt,
                                         { ptps: 0, timeoutStreak: 9 }, cfg);
  assert.strictEqual(unmeasured, cfg.starvation,
    'a guess that it is too slow must never withhold the turn');
});


// The regression that shipped and then quietly stopped working: a floor sized
// against yesterday's gap. Scores are bounded 0..100 and sticky adds +45, so
// the CAP has to clear the worst case or it stops firing the moment the
// leader gets faster — which is exactly what happened when masjid's prefix
// cache warmed and its latency fell 825ms -> 233ms.
test('C: the default cap clears the worst case, not yesterday\'s gap', async () => {
  const cfg = makeRouter()._routeCfg;
  assert.ok(cfg.starvation > 100 + 45 + 8,
    'the cap must exceed a SATURATED leader (100) + sticky (45) + jitter (8)',
    );
  assert.ok(cfg.starvation_ramp_ms >= 60 * 60 * 1000
            && cfg.starvation_ramp_ms <= 8 * 60 * 60 * 1000,
    'the ramp must be measured in HOURS — it is the only thing standing '
    + 'between a 200-point cap and one bee taking over the hive (got '
    + cfg.starvation_ramp_ms + 'ms)');

  const model = 'gemma-4-E2B';
  // A leader with every factor at the ceiling, and a bee that is genuinely
  // behind on all of them — the widest natural gap the scorer can produce.
  const leader = row('bee-best', model, { tps: 300, latency_ms: 10, ttfb_ms: 5,
                                          prompt_tps: 900, ok: 500, err: 0 });
  const laggard = row('bee-worst', model, { tps: 1, latency_ms: 9000, ttfb_ms: null,
                                            prompt_tps: 900, ok: 16, err: 39 });
  const r = makeRouter({ perfRows: [leader, laggard] });
  r.orchestrator = { nodes: new Map([
    ['bee-best', bee('bee-best', Date.now() - 10 * 3600 * 1000)],
    ['bee-worst', bee('bee-worst', Date.now() - 10 * 3600 * 1000)],
  ]) };
  // The leader served a moment ago; the laggard has not been tried at all.
  r._lastAttempt.set('bee-best::' + model, Date.now() - 1000);

  const order = async function (starvation) {
    r._routeCfg = Object.assign({ jitter: 0, unknown_tps: 8, quality_weights: {},
                                  starvation: cfg.starvation,
                                  starvation_ramp_ms: cfg.starvation_ramp_ms },
                                 starvation === null ? {} : { starvation: starvation });
    const scored = await r._scoreTargets([target('bee-best', model),
                                          target('bee-worst', model)], 'balanced');
    return scored.map(function (s) { return s.dbg.node + ':' + Math.round(s.score); });
  };

  const control = await order(0);
  assert.ok(control[0].indexOf('bee-best') === 0,
    'control: the saturated leader wins when the floor is off — ' + control.join(' '));

  const live = await order(null);
  assert.ok(live[0].indexOf('bee-worst') === 0,
    'the starved bee must take the turn even against a saturated leader — ' + live.join(' '));
});
// ═══════════════════════════════════════════════════════════════════════════
// D — a timeout is a timeout
// ═══════════════════════════════════════════════════════════════════════════

test('D: our budget expiring is counted apart from every other failure', () => {
  const NODE = 'to-bee';
  perf.record({ node: NODE, model: 'm', ok: false, timeout: true, latencyMs: 15000 });
  perf.record({ node: NODE, model: 'm', ok: false, timeout: true, latencyMs: 15000 });
  perf.record({ node: NODE, model: 'm', ok: false });          // a genuine refusal
  const r = perf.ranking().find(function (x) { return x.node === NODE && x.model === 'm'; });
  assert.strictEqual(r.timeouts, 2, 'two of the three were ours');
  assert.strictEqual(r.err, 3, 'all three are still non-deliveries — reliability counts them');
});

test('D: a timeout is still an OBSERVATION of latency', () => {
  const NODE = 'lat-bee';
  perf.record({ node: NODE, model: 'm', ok: true, latencyMs: 400, tps: 90 });
  perf.record({ node: NODE, model: 'm', ok: false, timeout: true, latencyMs: 45000 });
  const r = perf.ranking().find(function (x) { return x.node === NODE && x.model === 'm'; });
  // Without this the latency factor keeps showing a stale, optimistic number
  // for a pair whose real behaviour is "exceeds the cap".
  assert.ok(r.latency_ms > 400,
    'the timeout must pull the latency toward the budget, got ' + r.latency_ms);
  assert.ok(r.latency_ms <= 45000, 'and never past the budget we actually waited');
});

test('D: INTEGRATION — the failover loop records the abort as a timeout', async () => {
  // An upstream that accepts and then never answers: exactly the shape of a
  // bee whose prompt processing outlives our budget.
  const upstream = http.createServer(function () { /* deliberately no response */ });
  await new Promise(function (res) { upstream.listen(0, '127.0.0.1', res); });
  const port = upstream.address().port;
  try {
    const recorded = [];
    const r = makeRouter();
    r.perf = { ranking: function () { return []; },
               record: function (o) { recorded.push(o); } };
    r.localEndpoints = [{ url: 'http://127.0.0.1:' + port + '/v1/chat/completions',
                          name: 'hang-upstream', provider: 'local', model: 'gemma' }];
    const res = { setHeader: function () {}, write: function () {}, end: function () {},
                  statusCode: 200 };
    const out = await r.tryLocalAI([{ role: 'user', content: 'hi' }], res,
                                   { stream: false, timeout: 250 });

    assert.strictEqual(out.ok, false, 'a hanging upstream must not report success');
    const rec = recorded.find(function (x) { return x.ok === false; });
    assert.ok(rec, 'the failure was never recorded: ' + JSON.stringify(recorded));
    assert.strictEqual(rec.timeout, true, 'an abort is OUR budget, not the bee refusing');
    assert.strictEqual(rec.latencyMs, 250, 'the budget we waited is the latency we observed');
    // C's bookkeeping: the attempt resets the starvation clock whether or not
    // it succeeded.
    assert.ok(r._lastAttempt.size >= 1, 'the attempt must be recorded');
    const only = Array.from(r._lastAttempt.values())[0];
    assert.ok(Date.now() - only < 5000, 'recorded as just now');
  } finally {
    await new Promise(function (res) { upstream.close(res); });
  }
});
