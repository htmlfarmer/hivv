
// api/tests/stream-termination.test.js — a stream must never end bare, and a
// stream that has proven NOTHING must be rotated away from.
//
// WHY THIS EXISTS (the defect, 2026-12-13 closing retest on 5c60a2e)
//
// A cold `opencode run "Say OK"` took 51.3s: dial.log shows a 20734ms
// direct serve PLUS opencode's own retry — "retrying (attempt 2): OpenAI
// Chat stream ended without finish_reason". The message is opencode-side
// (its binary carries the literal), so the hub-side law is: every stream the
// hub hands a client must terminate the way OpenAI clients require —
// finish_reason, then `data: [DONE]` — or be rotated away from BEFORE any
// byte reaches the client.
//
// Three holes, all in tryLocalAI (api/lib/router.js), all pinned here:
//
//   1. THE PROVIDER MARKER COMMITTED THE RESPONSE. Headers + the
//      `hivv_provider` frame were written on the FIRST upstream chunk, so a
//      bee whose stream then died with no frames left the client with a bare
//      stream — and every later candidate hit setHeader-after-send, so
//      failover was structurally unable to save it.
//   2. THE LOOP WROTE [DONE] REGARDLESS. A clean upstream close without a
//      finish_reason frame still got stats + [DONE] and reported ok:true —
//      exactly the frame sequence opencode rejects and retries.
//   3. MID-ANSWER DEATH HAD NO TERMINATOR. An abort/reset after content was
//      already forwarded fell through the catch to the next candidate (or to
//      a bare end when there was none) with no finish_reason ever written.
//
// The cold-budget law (the 20.7s model load) lives in _firstFrameMs and is
// pinned at the bottom of this file.
//
// Run:  cd api && node --test tests/stream-termination.test.js

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const AIRouter = require('../lib/router');

// Built WITHOUT the constructor (it starts a setInterval monitor that would
// keep the test alive) — the same trick thinking-strip/local-budget use.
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

// Track sockets so a destroyed connection can never hang close().
function track(srv) {
  const sockets = [];
  srv.on('connection', (s) => { sockets.push(s); s.on('error', () => {}); });
  return () => sockets.forEach((s) => { try { s.destroy(); } catch (_e) {} });
}
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', r));
const close = (srv) => new Promise((r) => srv.close(r));

const SSE_HDR = { 'Content-Type': 'text/event-stream' };
const frame = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n';
const REASONING_ONLY = frame({ model: 'g', choices: [{ delta: { reasoning_content: 'secret' } }] });

// One upstream that dies with NO finish_reason and NO content: it sends a
// reasoning-only frame (which the thinking-off strip throws away), then
// closes cleanly. To the client this stream never happened.
function deadStreamServer() {
  return http.createServer((req, res) => {
    res.writeHead(200, SSE_HDR);
    res.write(REASONING_ONLY);
    res.end();
  });
}

// A healthy upstream: one content frame, a real finish_reason, [DONE].
function goodStreamServer(text) {
  return http.createServer((req, res) => {
    res.writeHead(200, SSE_HDR);
    res.write(frame({ model: 'g', choices: [{ delta: { content: text } }] }));
    res.write(frame({ model: 'g', choices: [{ delta: {}, finish_reason: 'stop' }] }));
    res.write('data: [DONE]\n\n');
    res.end();
  });
}

// A mock client response: every byte the router writes lands in `chunks`.
function mockRes() {
  const chunks = [];
  return {
    chunks,
    setHeader() {},
    write(s) { chunks.push(String(s)); },
    end() { chunks.push('<<END>>'); },
    statusCode: 200,
    text() { return chunks.join(''); },
  };
}

const endpoint = (srv, name) => ({
  url: 'http://127.0.0.1:' + srv.address().port + '/v1/chat/completions',
  name, provider: 'local', model: 'gemma-4-E2B',
});

// preferredName pins the candidate order (both endpoints share provider
// 'local', so the pin matches BOTH and _orderByMode never re-orders them) —
// the dead bee must be tried FIRST for the rotation to be exercised.
const ask = (router, res) => router.tryLocalAI(
  [{ role: 'user', content: 'hi' }], res,
  { stream: true, timeout: 3000, preferredName: 'local' });

// ═══════════════════════════════════════════════════════════════════════════
// 1 · a dead stream with no frames rotates — and never opens the client
// ═══════════════════════════════════════════════════════════════════════════

test('a stream that dies with NO finish_reason and NO content rotates to the next candidate', async () => {
  const dead = deadStreamServer();
  const good = goodStreamServer('second bee answered');
  const killDead = track(dead); const killGood = track(good);
  await listen(dead); await listen(good);
  try {
    const router = makeRouter();
    router.localEndpoints = [endpoint(dead, 'deadbee'), endpoint(good, 'goodbee')];
    const res = mockRes();
    const out = await ask(router, res);
    const text = res.text();

    assert.ok(out && out.ok !== false,
      'the healthy second candidate must answer: ' + JSON.stringify(out));
    assert.ok(text.includes('second bee answered'),
      'the rotation never happened — the dead bee was served as an answer: ' + text);
    assert.ok(text.includes('"finish_reason":"stop"'),
      'the client stream must carry a finish_reason: ' + text);
    assert.ok(text.includes('data: [DONE]'),
      'the client stream must be terminated with [DONE]: ' + text);
    assert.ok(!text.includes('deadbee'),
      'the dead bee must not have opened the response (the provider marker is ' +
      'written lazily, on the first REAL frame): ' + text);
    const providers = text.match(/hivv_provider/g) || [];
    assert.strictEqual(providers.length, 1,
      'exactly one provider marker — the dead bee committed nothing: ' + text);
  } finally {
    killDead(); killGood();
    await close(dead); await close(good);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 2 · no candidate left → the client sees NOTHING (a JSON error from the
//    door beats a bare SSE stream)
// ═══════════════════════════════════════════════════════════════════════════

test('with no candidate left, a dead stream writes NOTHING to the client', async () => {
  const dead = deadStreamServer();
  const kill = track(dead);
  await listen(dead);
  try {
    const router = makeRouter();
    router.localEndpoints = [endpoint(dead, 'deadbee')];
    const res = mockRes();
    const out = await ask(router, res);

    assert.strictEqual(out.ok, false,
      'a stream that delivered nothing is not a success: ' + JSON.stringify(out));
    assert.strictEqual(res.chunks.length, 0,
      'the response must still be un-committed so the door can answer with a ' +
      'proper HTTP error — got: ' + JSON.stringify(res.chunks));
  } finally {
    kill();
    await close(dead);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 3 · clean close mid-answer → partial content + synthesized finish + [DONE]
// ═══════════════════════════════════════════════════════════════════════════

test('a stream that closes cleanly mid-answer delivers the partial content WITH a finish_reason', async () => {
  const up = http.createServer((req, res) => {
    res.writeHead(200, SSE_HDR);
    res.write(frame({ model: 'g', choices: [{ delta: { content: 'partial answer' } }] }));
    res.end();   // no finish_reason, no [DONE] — the bee just stopped
  });
  const kill = track(up);
  await listen(up);
  try {
    const router = makeRouter();
    router.localEndpoints = [endpoint(up, 'flakybee')];
    const res = mockRes();
    const out = await ask(router, res);
    const text = res.text();

    assert.ok(out && out.ok !== false,
      'the content that was delivered stands: ' + JSON.stringify(out));
    assert.ok(text.includes('partial answer'), 'partial content was lost: ' + text);
    assert.ok(text.includes('"finish_reason":"stop"'),
      'no finish_reason frame was synthesized — this is the exact sequence ' +
      'OpenCode rejects with "stream ended without finish_reason": ' + text);
    assert.ok(text.trimEnd().endsWith('data: [DONE]\n\n<<END>>') ||
              text.includes('data: [DONE]'),
      'the stream must end with [DONE]: ' + JSON.stringify(text.slice(-80)));
  } finally {
    kill();
    await close(up);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 4 · connection dropped mid-answer → close it properly, never mash a
//    second bee onto it
// ═══════════════════════════════════════════════════════════════════════════

test('a connection that dies mid-answer is terminated properly and NOT handed to another bee', async () => {
  const dying = http.createServer((req, res) => {
    res.writeHead(200, SSE_HDR);
    res.write(frame({ model: 'g', choices: [{ delta: { content: 'partial answer' } }] }),
      () => setTimeout(() => { try { res.socket.destroy(); } catch (_e) {} }, 150));
  });
  const second = goodStreamServer('SECOND bee answered');
  const killDying = track(dying); const killSecond = track(second);
  await listen(dying); await listen(second);
  try {
    const router = makeRouter();
    const recorded = [];
    router.perf = { ranking: () => [], record: (o) => recorded.push(o) };
    router.localEndpoints = [endpoint(dying, 'dyingbee'), endpoint(second, 'secondbee')];
    const res = mockRes();
    const out = await ask(router, res);
    const text = res.text();

    assert.strictEqual(out.ok, false, 'an interrupted stream is not a success: ' + JSON.stringify(out));
    assert.strictEqual(out.interrupted, true,
      'the interruption must be reported so routeWithFailover stops here: ' + JSON.stringify(out));
    assert.ok(text.includes('partial answer'), 'partial content was lost: ' + text);
    assert.ok(text.includes('"finish_reason":"stop"'),
      'an interrupted stream must still be terminated with finish_reason: ' + text);
    assert.ok(text.includes('data: [DONE]'), 'an interrupted stream must still get [DONE]: ' + text);
    assert.ok(!text.includes('SECOND bee'),
      'a half-delivered answer must never be mashed together with a second ' +
      "bee's answer: " + text);
    const rec = recorded.find((r) => r.ok === false);
    assert.ok(rec, 'the interruption must be recorded against the bee: ' + JSON.stringify(recorded));
  } finally {
    killDying(); killSecond();
    await close(dying); await close(second);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 5 · the cold first frame (the 20.7s model load)
// ═══════════════════════════════════════════════════════════════════════════

test('cold first frame: the FIRST request this boot to a pair gets the cold leash, the second keeps 15000', () => {
  const r = makeRouter();
  assert.strictEqual(AIRouter.LOCAL_TIMEOUT_COLD_MS, 30000,
    'the cold leash is the same 30s the probe ladder would buy on rung 1 — ' +
    'granted up front, because a cold model load (20.7s measured) dies INSIDE ' +
    'the plain 15000');
  const key = 'bee::model';
  assert.strictEqual(r._firstFrameMs(15000, key), 30000,
    'never attempted this boot → the cold leash');
  r._lastAttempt.set(key, Date.now());
  assert.strictEqual(r._firstFrameMs(15000, key), 15000,
    'warm requests (already attempted this boot) keep 15000 exactly');
  assert.strictEqual(r._firstFrameMs(30000, key), 30000,
    'a ladder rung is returned untouched');
  assert.strictEqual(r._firstFrameMs(45000, 'never-tried'), 45000,
    '...even for an untried pair — the cold extension never SHRINKS a budget');
  assert.strictEqual(r._firstFrameMs(250, 'fresh-pair'), 250,
    'a caller that asked for its own tighter leash keeps it verbatim');
});

test('cold first frame wiring: a hanging, never-attempted upstream is cut at COLD, not at 15000', async () => {
  const hang = http.createServer(() => { /* accepts, never answers */ });
  const kill = track(hang);
  await listen(hang);
  const realCold = AIRouter.LOCAL_TIMEOUT_COLD_MS;
  AIRouter.LOCAL_TIMEOUT_COLD_MS = 400;   // keep the test fast; the branch is what matters
  try {
    const router = makeRouter();
    const recorded = [];
    router.perf = { ranking: () => [], record: (o) => recorded.push(o) };
    router.localEndpoints = [endpoint(hang, 'coldbee')];
    const res = mockRes();
    const started = Date.now();
    // No timeout option → the default 15000 (=== LOCAL_TIMEOUT_GEN_MS), which
    // is exactly the budget a cold first request used to be killed at.
    const out = await router.tryLocalAI([{ role: 'user', content: 'hi' }], res,
                                        { stream: true });
    const took = Date.now() - started;
    assert.ok(out && out.ok === false, 'a hanging upstream never answers: ' + JSON.stringify(out));
    assert.ok(took < 3000,
      'the cold leash must cut the hang, not the 15000 base — ' + took + 'ms');
    const rec = recorded.find((r) => r.ok === false && r.timeout);
    assert.ok(rec, 'the abort must be recorded as OUR timeout: ' + JSON.stringify(recorded));
    assert.strictEqual(rec.latencyMs, 400,
      'the recorded wait is the deadline we armed — ' + JSON.stringify(rec));
  } finally {
    AIRouter.LOCAL_TIMEOUT_COLD_MS = realCold;
    kill();
    await close(hang);
  }
});
