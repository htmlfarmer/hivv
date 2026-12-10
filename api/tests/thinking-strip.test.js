
// api/tests/thinking-strip.test.js — the reasoning strip actually reaches
// the wire, and only when the client did not ask for thinking.
//
// WHY THIS EXISTS (the defect, 2026-12-10)
// emitLine built `outputLine = 'data: ' + JSON.stringify(parsed)` BEFORE the
// thinking-off deletes below it, so a frame carrying BOTH content and
// `reasoning_content` was serialized pre-mutation: the "sanitize" was dead
// code and reasoning leaked to every client that had thinking OFF. The
// reasoning-ONLY early return still worked (it `return`s before any write),
// which is why the leak looked intermittent — only MIXED frames leaked.
//
// Two laws pinned here:
//   1. thinking OFF  -> reasoning_content never reaches the client (either
//      frame shape: reasoning-only is dropped, mixed is stripped).
//   2. thinking ON   -> reasoning passes through UNTOUCHED (OpenCode users
//      see the reasoning; that is the whole point of the toggle).
// The live-bus observation stays on the other side of the strip — see
// live-stream.test.js, which pins "published BEFORE the strip".
//
// Run:  cd api && node --test tests/thinking-strip.test.js

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const AIRouter = require('../lib/router');

// Built WITHOUT the constructor (it starts a setInterval monitor that would
// keep the test alive) — the same trick route-factors/local-budget use.
function makeRouter() {
  const r = Object.create(AIRouter.prototype);
  r.perf = { ranking: () => [], record: () => {} };
  r.orchestrator = null; r.relay = null; r.pool = null; r.policy = null;
  r.caps = null; r.providers = new Map(); r.localEndpoints = [];
  r._priceMap = new Map(); r._rankCache = { map: new Map(), at: 0 };
  r._hubGeo = { lat: 1, lon: 1 }; r._hubGeoAt = Date.now();
  r._sticky = new Map(); r._lastAttempt = new Map();
  r._routeCfg = Object.assign({}, AIRouter.DEFAULT_ROUTE_CFG,
    { jitter: 0, unknown_tps: 8, quality_weights: {} });
  return r;
}

// One reasoning-ONLY frame, one MIXED frame (content + reasoning), then [DONE].
const FRAMES =
  'data: {"model":"gemma-4-E2B","choices":[{"delta":{"reasoning_content":"SECRET_ONLY"}}]}\n\n' +
  'data: {"model":"gemma-4-E2B","choices":[{"delta":{"content":"hello","reasoning_content":"SECRET_MIXED"}}]}\n\n' +
  'data: [DONE]\n\n';

async function streamWith(thinking) {
  const up = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(FRAMES);
    res.end();
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  try {
    const router = makeRouter();
    router.localEndpoints = [{
      url: 'http://127.0.0.1:' + up.address().port + '/v1/chat/completions',
      name: 'bee', provider: 'local', model: 'gemma-4-E2B',
    }];
    const chunks = [];
    const res = { setHeader() {}, write(s) { chunks.push(String(s)); }, end() {}, statusCode: 200 };
    const out = await router.tryLocalAI([{ role: 'user', content: 'hi' }], res,
                                        { stream: true, timeout: 3000,
                                          gen: { thinking } });
    return { out, text: chunks.join('') };
  } finally {
    await new Promise((r) => up.close(r));
  }
}

test('thinking OFF: no reasoning reaches the client, mixed frames included', async () => {
  const { out, text } = await streamWith(false);
  assert.ok(out && out.ok !== false, 'the stream failed: ' + JSON.stringify(out));
  assert.ok(text.includes('hello'), 'the ANSWER must still arrive: ' + text);
  assert.ok(!text.includes('SECRET_ONLY'), 'a reasoning-only frame leaked: ' + text);
  assert.ok(!text.includes('SECRET_MIXED'),
    'reasoning leaked from a MIXED frame — the stringify ran before the delete: ' + text);
});

test('thinking ON: reasoning passes through untouched', async () => {
  const { out, text } = await streamWith(true);
  assert.ok(out && out.ok !== false, 'the stream failed: ' + JSON.stringify(out));
  assert.ok(text.includes('hello'), 'the answer must still arrive: ' + text);
  assert.ok(text.includes('SECRET_MIXED'),
    'a client that asked for thinking must SEE the reasoning: ' + text);
});
