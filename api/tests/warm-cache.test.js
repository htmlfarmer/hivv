// api/tests/warm-cache.test.js — warm vs cold, and the warmer that keeps it warm.
//
// Measured 2026-12-01 against yalla's llama-server with the hive's median
// 2195-token prompt:
//
//     cold: cache_n=1    prompt_n=2195  prompt_ms=83000  wall 83.0s
//     warm: cache_n=2193 prompt_n=2     prompt_ms=76     wall  0.4s
//
// Same bee, same ~26 t/s — the difference is how many tokens need processing
// at all. A budget priced on the WHOLE prompt always prices the cold case,
// which would clamp every warm request and withhold the turns the starvation
// floor exists to give. So the hive tracks BOTH numbers: the rate, and how
// much of the next prompt will already be there.

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const perf = require('../lib/perf');
const toolkit = require('../lib/toolkit');
const hubPrompt = require('../lib/hub-prompt');
const warmer = require('../lib/warmer');
const AIRouter = require('../lib/router');

function makeRouter() {
  const r = Object.create(AIRouter.prototype);
  r.perf = { ranking: () => [], record() {} };
  r.orchestrator = null;
  r.relay = null; r.pool = null; r.policy = null; r.caps = null;
  r.providers = new Map(); r.localEndpoints = [];
  r._priceMap = new Map();
  r._rankCache = { map: new Map(), at: 0 };
  r._hubGeo = { lat: 46.73, lon: -116.99 };
  r._hubGeoAt = Date.now();
  r._sticky = new Map();
  r._lastAttempt = new Map();
  r._routeCfg = Object.assign({}, AIRouter.DEFAULT_ROUTE_CFG, { jitter: 0 });
  return r;
}

const pick = (node, model) => perf.ranking().find(x => x.node === node && x.model === model);

// ═══════════════════════════════════════════════════════════════════════════
// 1 · the measurement itself
// ═══════════════════════════════════════════════════════════════════════════

test('a cold sample prices the whole prompt; a warm one records the hit', () => {
  perf.record({ node: 'wc-cold', model: 'm', ok: true, latencyMs: 83000,
                promptTokens: 2195, cachedTokens: 1, promptTps: 26.6 });
  let r = pick('wc-cold', 'm');
  assert.ok(r.cache_hit < 0.01, 'one cached token of 2195 is a cold sample: ' + r.cache_hit);
  assert.ok(r.prompt_tps > 0, 'the rate is recorded');

  for (let i = 0; i < 8; i++) {
    perf.record({ node: 'wc-cold', model: 'm', ok: true, latencyMs: 400,
                  promptTokens: 2195, cachedTokens: 2193, promptTps: 26.3 });
  }
  r = pick('wc-cold', 'm');
  assert.ok(r.cache_hit > 0.9, 'repeated warm samples move the hit ratio: ' + r.cache_hit);
  assert.ok(r.prompt_tps > 20 && r.prompt_tps < 30,
            'the RATE is the same warm and cold — only the hit ratio moved: ' + r.prompt_tps);
});

test('a warm sample does NOT drag the rate with a 2-token numerator', () => {
  // llama.cpp reports prompt_per_second over the tokens it actually processed:
  // 2 tokens in 76ms is a fine rate and a useless sample. Without the size
  // guard the budget's rate estimate would be moved by noise.
  perf.record({ node: 'wc-noise', model: 'm', ok: true,
                promptTokens: 2195, cachedTokens: 2193, promptTps: 999 });
  const r = pick('wc-noise', 'm');
  assert.strictEqual(r.prompt_tps, 0, 'a 2-token numerator must not set the rate');
  assert.ok(r.cache_hit > 0.9, '...but the hit ratio it DID measure');
});


test('a COLD probe does establish the rate the budget divides by', () => {
  // The first warm-up after a restart is cold: everything is uncached, so the
  // numerator is the whole prompt and the rate is meaningful. That is the
  // sample the adaptive timeout needs before it can stop using the ladder.
  perf.record({ node: 'wc-coldprobe', model: 'm', probe: true,
                promptTokens: 2195, cachedTokens: 1, promptTps: 26.6 });
  const r = pick('wc-coldprobe', 'm');
  assert.ok(r.prompt_tps > 20, 'a cold probe sets the rate: ' + r.prompt_tps);
  assert.ok(r.cache_hit < 0.01, 'and records that it was cold');
  assert.strictEqual(r.ok, 0, 'without ever claiming a delivery');
});
// ═══════════════════════════════════════════════════════════════════════════
// 2 · a warm-up is an observation, never a delivery
// ═══════════════════════════════════════════════════════════════════════════

test('probe mode moves the prefix numbers and NOTHING else', () => {
  const NODE = 'wc-probe';
  // A real delivery first, so there is evidence for a probe to spoil.
  perf.record({ node: NODE, model: 'm', ok: true, latencyMs: 9000, tps: 30,
                promptTokens: 2195, cachedTokens: 1, promptTps: 26 });
  const before = pick(NODE, 'm');

  perf.record({ node: NODE, model: 'm', probe: true, latencyMs: 400, tps: 500,
                promptTokens: 2195, cachedTokens: 2193, promptTps: 26 });
  const after = pick(NODE, 'm');

  assert.strictEqual(after.ok, before.ok, 'a probe must not count as a delivery');
  assert.strictEqual(after.err, before.err, '...nor as a failure');
  assert.strictEqual(after.timeouts, before.timeouts, '...nor as a timeout');
  assert.strictEqual(after.latency_ms, before.latency_ms,
    'a 4-token generation must not price itself against a real one');
  assert.strictEqual(after.tps, before.tps, '...nor its throughput');
  assert.ok(after.cache_hit > before.cache_hit,
    'the prefix measurement is exactly what a probe is FOR');
  assert.ok(after.prompt_tps > 0, 'and the rate it observed');
  assert.ok(after.samples > before.samples, 'it is still an observation, and flushes');
});

// ═══════════════════════════════════════════════════════════════════════════
// 3 · the budget reads both numbers
// ═══════════════════════════════════════════════════════════════════════════

test('the SAME prompt gets a small budget warm and a clamped one cold', () => {
  const r = makeRouter();
  const opts = { timeout: 15000, promptEst: 2195 };
  const warm = r._localTimeoutMs(opts, { ptps: 26, cacheHit: 0.999 });
  const cold = r._localTimeoutMs(opts, { ptps: 26, cacheHit: 0 });

  assert.strictEqual(warm, 15000,
    '2 of 2195 uncached tokens costs milliseconds — the base cap covers it');
  assert.strictEqual(cold, AIRouter.LOCAL_TIMEOUT_MAX_MS,
    'all 2195 uncached at 26 t/s is ~84s — the cap holds failover bounded');
  assert.ok(warm < cold, 'warm must be cheaper than cold, always');
});

test('an unknown hit ratio is read as COLD — conservative, never generous', () => {
  const r = makeRouter();
  const opts = { timeout: 15000, promptEst: 2195 };
  const unknown = r._localTimeoutMs(opts, { ptps: 26 });
  const knownCold = r._localTimeoutMs(opts, { ptps: 26, cacheHit: 0 });
  assert.strictEqual(unknown, knownCold,
    'no data and no cache must price the whole prompt');
  // ...which is why the starvation floor must not withold on it: see
  // local-budget.test.js 'withhold a turn only on a MEASURED rate'.
});

// ═══════════════════════════════════════════════════════════════════════════
// 4 · ONE builder of the prefix
// ═══════════════════════════════════════════════════════════════════════════

test('the warmer sends the SAME prefix real traffic sends', () => {
  const msgs = hubPrompt.warmMessages();
  assert.strictEqual(msgs.length, 3);
  assert.strictEqual(msgs[0].role, 'system');
  assert.strictEqual(msgs[1].role, 'system');
  assert.strictEqual(msgs[2].role, 'user');
  assert.strictEqual(msgs[1].content, toolkit.toolBriefing(null),
    'the briefing must be the full-catalog one the hub auto-attaches');
  assert.strictEqual(msgs[0].content, hubPrompt.IDENTITY_MSG.content);
  // The clock must NOT be in here: it changes every second, and a prefix that
  // changes every second is a prefix the KV cache can never hold.
  assert.ok(!/MEASURED CLOCK/.test(msgs[1].content), 'never the clock');
});

test('server.js has exactly ONE builder — it aliases hub-prompt', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.ok(src.includes('hubPrompt.IDENTITY_MSG'),
    'server.js must take the identity line from hub-prompt, not retype it');
  assert.ok(src.includes('hubPrompt.toolSystemMessage'),
    '...and the briefing envelope too');
  assert.ok(!/const HIVV_IDENTITY_MSG = \{/.test(src),
    'a second literal copy of the identity message would drift');
  assert.ok(src.includes("require('./lib/warmer')"), 'the warmer must be started');
});


test('the CLI direct path sends the SAME identity line, and FIRST', () => {
  const cli = fs.readFileSync(
    path.join(__dirname, '..', '..', 'public_html', 'hivv-cli.py'), 'utf8');
  const m = cli.match(/^HUB_IDENTITY_MSG = '(.*)'$/m);
  assert.ok(m, 'the CLI must vendor the hub identity line');
  assert.strictEqual(m[1], hubPrompt.IDENTITY_MSG.content,
    "the two copies have DRIFTED — a CLI prefix that differs from the hub's " +
    'is a prefix the KV cache cannot hold');
  const idAt = cli.indexOf('_direct_msgs.append({"role": "system", "content": HUB_IDENTITY_MSG})');
  const brAt = cli.indexOf('content": _briefing_line');
  assert.ok(idAt > 0, 'the identity line must actually be sent on the direct path');
  assert.ok(brAt > idAt, '...and FIRST, or the cache still misses on token one');
});
// ═══════════════════════════════════════════════════════════════════════════
// 5 · the warmer, against a real socket
// ═══════════════════════════════════════════════════════════════════════════

test('a warm-up records under the router\'s key and delivers nothing', async () => {
  let seen = null;
  const upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      seen = JSON.parse(body || '{}');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: '.' },
                    finish_reason: 'stop' }],
        usage: { prompt_tokens: 2195,
                 prompt_tokens_details: { cached_tokens: 2193 },
                 completion_tokens: 4, total_tokens: 2199 },
        timings: { cache_n: 2193, prompt_n: 2, prompt_ms: 76, prompt_per_second: 26.3,
                   predicted_n: 4, predicted_ms: 200, predicted_per_second: 20 },
      }));
    });
  });
  await new Promise(res => upstream.listen(0, '127.0.0.1', res));
  const port = upstream.address().port;
  try {
    const url = 'http://127.0.0.1:' + port + '/v1/chat/completions';
    const r = makeRouter();
    r.localEndpoints = [{ url: url, name: 'warm-me', provider: 'local',
                          model: 'gemma-4-E2B' }];
    warmer.start(r, { checkMs: 0 });   // no timer — tests drive warmOnce()
    const n = await warmer.warmOnce();
    assert.strictEqual(n, 1, 'the endpoint must have been warmed');

    assert.ok(seen, 'the upstream never got a request');
    assert.strictEqual(seen.max_tokens, 4, 'a warm-up must not ask for an answer');
    assert.ok(Array.isArray(seen.messages) && seen.messages.length === 3,
      'the real prefix, not a placeholder');
    assert.strictEqual(seen.messages[1].content, toolkit.toolBriefing(null));

    // Recorded under _routeLabel + _prettyModel — the same key the scorer
    // reads, because a measurement nobody can look up is not a measurement.
    const label = r._routeLabel(r.localEndpoints[0]);
    const row = pick(label, AIRouter._prettyModel('gemma-4-E2B'));
    assert.ok(row, 'no perf row for key ' + label + '::gemma-4-E2B — got ' +
              JSON.stringify(perf.ranking().map(x => x.node + '::' + x.model)));
    assert.strictEqual(row.ok, 0, 'a warm-up is not a delivery');
    assert.strictEqual(row.err, 0, '...and not a failure');
    assert.ok(row.cache_hit > 0.9, 'the hit ratio it observed is recorded');
    // This pass was WARM: llama.cpp processed 2 of the 2195 tokens, and a
    // 2-token numerator must not be allowed to move the rate the budget
    // divides by. The rate is established by a COLD pass — see the next test.
    assert.strictEqual(row.prompt_tps, 0,
      'the size guard must refuse a 2-token numerator, however valid the ratio');
    assert.strictEqual(row.latency_ms, 0, 'and no latency was claimed');
  } finally {
    warmer.stop();
    await new Promise(res => upstream.close(res));
  }
});

test('a pair real traffic just warmed is left alone', async () => {
  let hits = 0;
  const upstream = http.createServer((req, res) => {
    hits++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: '.' } }],
      usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } },
      timings: { prompt_n: 10, cache_n: 0, prompt_per_second: 30 } }));
  });
  await new Promise(res => upstream.listen(0, '127.0.0.1', res));
  const port = upstream.address().port;
  try {
    const r = makeRouter();
    const ep = { url: 'http://127.0.0.1:' + port + '/v1/chat/completions',
                 name: 'busy-bee', provider: 'local', model: 'gemma-4-E2B',
                 nodeId: 'busy-bee' };
    r.localEndpoints = [ep];
    // The bee served a moment ago — its cache is warm BY DEFINITION, and
    // touching it again only risks the slot a real request is about to want.
    r.orchestrator = { nodes: new Map([
      ['busy-bee', { node_id: 'busy-bee', name: 'busy-bee',
                      last_served_at: Date.now() }],
    ]) };
    warmer.start(r, { checkMs: 0 });
    const n = await warmer.warmOnce();
    assert.strictEqual(n, 0, 'a just-served pair must not be warmed');
    assert.strictEqual(hits, 0, 'and the upstream must not be touched at all');
  } finally {
    warmer.stop();
    await new Promise(res => upstream.close(res));
  }
});
