// api/tests/live-stream.test.js — the instant LIVE layer.
//
// WHY THIS FILE EXISTS
// The LIVE section promises incoming requests and routing decisions as
// they happen (SSE) — not on the next 30s poll. That promise rests on
// three pieces that must not drift: the bus (public-safe fields ONLY),
// the door (SSE law: blank-line frames, replay, heartbeat), and the
// publish points in the hot path (router + provenance must keep calling
// it). Plus the client (one EventSource, backoff, visibility pause) and
// the cadence framework (one timer per bucket, sse panels never poll).
//
// Run with:  cd api && node --test tests/live-stream.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PUBLIC = path.join(REPO, 'public_html');
const BASE = 'http://localhost:3011';

function read(rel) {
  return fs.readFileSync(path.join(REPO, rel), 'utf8');
}

// ── the bus ────────────────────────────────────────────────────────────────

test('the bus sanitizes: allowlisted primitives only, never raw fields', () => {
  const bus = require('../lib/live-bus');
  bus._reset();
  bus.emitResult({
    ok: false,
    endpoint: '/api/chat',
    node: 'yalla',
    model: 'gemma-2b',
    mode: 'fast',
    transport: 'direct',
    ms: 1234,
    ttft: 88,
    error_class: 'timeout',
    // hostile extras that must NEVER ride an event:
    principal: 'user:42',
    prompt: 'the secret prompt',
    ip_address: '10.0.0.9',
    error_message: 'ECONNRESET while reading THE PROMPT',
    api_key: 'sk-xxxxxx-not-a-real-key',   // a SHAPE, so the scanner stays green (the law here is the key is DROPPED)
  });
  const [ev] = bus.recent(1);
  assert.equal(ev.kind, 'result');
  assert.equal(ev.ok, false);
  assert.equal(ev.error_class, 'timeout');
  for (const leak of ['principal', 'prompt', 'ip_address', 'error_message', 'api_key']) {
    assert.ok(!(leak in ev), 'the event must not carry ' + leak);
  }
  assert.equal(typeof ev.at, 'number', 'every event is stamped');
});

test('the bus: ring is bounded, subscribe detaches, one bad listener cannot stop the hive', () => {
  const bus = require('../lib/live-bus');
  bus._reset();
  let good = 0;
  const offBad = bus.subscribe(() => { throw new Error('subscriber bug'); });
  const offGood = bus.subscribe(() => { good += 1; });
  for (let i = 0; i < 250; i++) bus.emitRequest({ capability: 'reasoning' });
  assert.equal(good, 250, 'a throwing listener must not swallow events');
  assert.ok(bus.recent(200).length <= 200, 'the ring is bounded');
  assert.ok(bus.recent().length <= 50, 'recent() defaults to 50');
  offBad(); offGood();
  bus.emitRequest({});
  assert.equal(good, 250, 'a detached listener must not fire');
  bus._reset();
});

test('the bus: emit builders drop unknown keys by construction', () => {
  const bus = require('../lib/live-bus');
  bus._reset();
  bus.emitRouting({ node: 'a', model: 'b', via: 'direct', mode: 'quality', sneaky: 'x' });
  const [ev] = bus.recent(1);
  assert.deepEqual(Object.keys(ev).sort(), ['at', 'kind', 'mode', 'model', 'node', 'via']);
  bus.emitRequest({});
  assert.deepEqual(Object.keys(bus.recent(1)[0]).sort(), ['at', 'kind']);
  bus._reset();
});

// ── the publish points (the hot path must keep calling the bus) ───────────

test('the router announces request + every routing decision', () => {
  const src = read('api/lib/router.js');
  assert.ok(/liveBus\.emitRequest\(/.test(src), 'routeWithFailover entry must emit request');
  const routings = (src.match(/liveBus\.emitRouting\(/g) || []).length;
  assert.ok(routings >= 4,
    'direct + relay + local + cloud decisions must each emit (got ' + routings + ')');
  for (const via of ["via: 'direct'", "via: 'relay'", "via: 'local'", "via: 'cloud'"]) {
    assert.ok(src.includes(via), 'missing a routing decision: ' + via);
  }
});

test('provenance records the RESULT to the bus — even with no database', () => {
  const src = read('api/lib/request-provenance.js');
  const i = src.indexOf('liveBus.emitResult(');
  assert.ok(i !== -1, 'record() must emit the result');
  const poolGate = src.indexOf('if (!_pool)', i);
  assert.ok(poolGate !== -1 && i < poolGate,
    'the emit must sit BEFORE the pool gate (local-first: the event is about the request, not the ledger)');
});

test('server mounts the live door', () => {
  const src = read('api/server.js');
  assert.ok(src.includes("require('./routes/live-routes')"), 'the route file must be required');
  assert.ok(src.includes("app.use('/api/live'"), 'the door must be mounted at /api/live');
});

// ── the door ───────────────────────────────────────────────────────────────

test('the SSE door keeps the SSE law and caps itself', () => {
  const src = read('api/routes/live-routes.js');
  assert.ok(src.includes('text/event-stream'), 'content type must be SSE');
  assert.ok(src.includes('\\n\\n'), 'every frame must end with a blank line (the 2026-11-14 law)');
  assert.ok(src.includes(': hb'), 'a heartbeat comment keeps proxies from idling us out');
  assert.ok(/recent\(20\)/.test(src), 'a late subscriber replays the ring first');
  assert.ok(/MAX_STREAMS/.test(src), 'open streams must be capped');
  assert.ok(!/principal|prompt|error_message/.test(src),
    'the door must not project fields the bus never carries');
});

test('LIVE: the door answers (skips until deployed)', async (t) => {
  let recent;
  try {
    const r = await fetch(BASE + '/api/live/recent?n=5');
    if (r.status === 404) { t.skip('gateway is running a build without /api/live yet'); return; }
    recent = await r.json();
  } catch (_e) { t.skip('gateway not running'); return; }
  assert.equal(recent.ok, true);
  assert.ok(Array.isArray(recent.events));
  assert.equal(typeof recent.ring_max, 'number');
  for (const ev of recent.events) {
    // `refresh` rides the SAME ring: it is the realtime-dashboard poke and
    // carries only {at, kind, topic} from a closed vocabulary (pinned below,
    // in the emitRefresh test). Asserting only the three traffic kinds made
    // this door fail whenever a node registered — which on a live hive is
    // every few seconds, so the test was red for a reason that was not a bug.
    if (ev.kind === 'refresh') {
      assert.deepEqual(Object.keys(ev).sort(), ['at', 'kind', 'topic']);
      assert.equal(typeof ev.topic, 'string');
      continue;
    }
    assert.ok(ev.kind === 'request' || ev.kind === 'routing' || ev.kind === 'result');
    assert.equal(typeof ev.at, 'number');
    for (const leak of ['principal', 'prompt', 'ip_address', 'error_message']) {
      assert.ok(!(leak in ev), 'served event leaks ' + leak);
    }
  }

  // The stream itself: SSE headers, and a frame we can parse.
  try {
    const ctrl = new AbortController();
    const s = await fetch(BASE + '/api/live/stream', { signal: ctrl.signal });
    assert.equal(s.status, 200);
    assert.match(s.headers.get('content-type') || '', /text\/event-stream/);
    ctrl.abort();
  } catch (_e) { /* aborting mid-stream throws — headers already asserted */ }
});

// ── the client + the cadence framework ────────────────────────────────────

test('the stream client: one local EventSource, backoff, visibility pause', () => {
  const src = read(path.join('public_html', 'js', 'hivv-live-stream.js'));
  assert.ok(src.includes("'/api/live/stream'"), 'the client must read the local door');
  assert.ok(!/EventSource\(\s*['"]https?:/.test(src), 'never an off-origin EventSource');
  assert.ok(/Math\.min\(backoffMs \* 2, 30000\)/.test(src), 'reconnect backoff caps at 30s');
  assert.ok(/visibilitychange/.test(src), 'the feed pauses when the tab hides');
  assert.ok(/document\.hidden/.test(src), 'and must not open while hidden');
});

test('the cadence framework: one timer per bucket, sse panels never poll, failures back off', () => {
  const src = read(path.join('public_html', 'js', 'hivv-cadence.js'));
  assert.ok(/visibilitychange/.test(src), 'pollers pause when the tab hides');
  assert.ok(/ensureTimer/.test(src), 'timers are shared per bucket, not per panel');
  assert.ok(/mechanism === 'sse'/.test(src), 'sse panels must never get a timer');
  assert.ok(/Math\.pow\(2, p\.failures\)/.test(src), 'a failing panel backs off exponentially');

  // Functional: the report + poke + backoff, no timers waited on.
  global.window = global; // the IIFE binds to window when present
  delete require.cache[require.resolve('../../public_html/js/hivv-cadence.js')];
  require('../../public_html/js/hivv-cadence.js');
  const C = global.HIVVcadence;
  let runs = 0;
  C.register({ name: 't-sse', mechanism: 'sse' });
  C.register({ name: 't-poll', mechanism: 'poll', intervalMs: 60000, run: () => { runs += 1; } });
  assert.equal(runs, 1, 'a poller runs once on registration');
  C.poke('t-poll');
  assert.equal(runs, 2, 'poke forces a run');
  const rep = C.report();
  const sse = rep.find((p) => p.name === 't-sse');
  const poll = rep.find((p) => p.name === 't-poll');
  assert.equal(sse.mechanism, 'sse');
  assert.equal(poll.intervalMs, 60000);
  // A panel that throws records the error and schedules a backoff.
  C.register({ name: 't-broken', mechanism: 'poll', intervalMs: 60000, run: () => { throw new Error('door down'); } });
  const broken = C.report().find((p) => p.name === 't-broken');
  assert.equal(broken.lastError, 'door down');
  assert.ok(broken.nextDueInMs > 0, 'the failure schedules a backoff');
  C._reset();               // clear the shared timers — they would keep this process alive
  delete global.window;
  delete global.HIVVcadence;
});

test('the LIVE page declares its refresh contract and feeds the wire safely', () => {
  const html = read(path.join('public_html', 'live', 'index.html'));
  assert.ok(html.includes('/js/hivv-live-stream.js'), 'the page loads the stream client');
  assert.ok(html.includes('/js/hivv-cadence.js'), 'the page loads the cadence framework');
  assert.ok(html.includes("HIVVcadence.register({ name: 'live-wire', mechanism: 'sse' })"),
    'the SSE panel is DECLARED');
  assert.ok(html.includes("mechanism: 'poll', intervalMs: 10000"), 'the poller declares its cadence');
  assert.ok(!html.includes('setInterval(tick'), 'the page must own no raw timer for tick');
  assert.ok(html.includes("HIVVStream.on('*'"), 'the wire listens to the stream');
  // The wire writes with textContent — markup can never ride an event.
  assert.ok(html.includes('div.textContent = t +'), 'wire lines are text, not HTML');
  assert.ok(!/wire\.innerHTML/.test(html), 'the wire must never set innerHTML');
  delete global.window;   // the cadence shim must not leak past this test
});


// ── the cockpit joins the same contract ─────────────────────────────────────

test('command-center DECLARES its refresh instead of scattering setInterval', () => {
  const src = read('public_html/command-center.html');

  // It must actually load the framework — registering against a missing
  // global throws inside init() and takes the whole cockpit down.
  assert.ok(src.includes('src="/js/hivv-cadence.js"'),
    'the page must load /js/hivv-cadence.js BEFORE its own script');

  const panels = (src.match(/HIVVcadence\.register\(/g) || []).length;
  assert.ok(panels >= 8, 'every recurring refresh must be registered, got ' + panels);
  assert.ok(/name: 'cc-ticker'/.test(src), 'the ticker is a panel like any other');
  assert.ok(/name: 'cc-gpu'/.test(src), 'the GPU wall must declare its own cadence');

  // Exactly two raw timers are allowed to remain, and both are deliberate:
  //   · the clock — a local computation, honest at 1s, fetches nothing
  //   · whenD3()  — a bounded poll for a deferred script tag, not a panel
  // A third means a panel escaped the contract: no visibility pause, no
  // shared bucket, no backoff, and no single place to see what refreshes.
  const raw = (src.match(/setInterval\(/g) || []).length;
  assert.ok(raw <= 2,
    'raw setInterval crept back into the cockpit: ' + raw + ' (clock + whenD3 only)');

  // register() runs a poll panel immediately — so the old explicit first
  // calls must be gone, or every panel double-fetches on load.
  assert.ok(!/refreshNodeCards\(\);\s*\n\s*refreshFeed\(\);/.test(src),
    'the explicit first calls are redundant now that register() ticks once');
});

test('the ticker stays on the rich feed — the live bus cannot feed it', () => {
  // This is a deliberate NON-migration, pinned so nobody "optimises" it.
  // emitRequest() carries only {capability, mode, via}: allowlisted
  // primitives, by privacy law (no model, no tokens, no latency, no status).
  // The ticker renders model + tokens + latency + status. Wiring it to
  // /api/live/stream would mean gutting the display or breaking that law —
  // the honest fix is a richer event, not a poorer ticker.
  const bus = read('api/lib/live-bus.js');
  const cc = read('public_html/command-center.html');
  assert.ok(/pub\('request', \{/.test(bus), 'the bus emits a request event');
  assert.ok(!/tokens/.test(bus.match(/function emitRequest[\s\S]*?\n}/)?.[0] || ''),
    'emitRequest must not carry tokens');
  assert.ok(/\/api\/public\/activity/.test(cc),
    'the ticker keeps polling the feed that carries the fields it renders');
});

// ── the refresh channel: realtime dashboards (What's-Next) ─────────────────
// The WebSocket item, shipped over the SSE bus that already exists: an event
// carrying ONLY an allowlisted topic, pokes the cadence bucket, and the
// panel re-fetches its own rich data. No second push protocol, no new dep.

test('emitRefresh: a closed vocabulary that reaches subscribers', () => {
  const bus = require('../lib/live-bus');
  const seen = [];
  const off = bus.subscribe((ev) => seen.push(ev));
  bus.emitRefresh({ topic: 'nodes' });
  bus.emitRefresh({ topic: 'DROP-ME' });                // not in the vocabulary
  bus.emitRefresh({ topic: 123 });                      // primitives only
  bus.emitRefresh({ topic: 'nodes', prompt: 'secret' }); // valid topic, extra key dropped
  off();
  const refreshes = seen.filter((e) => e.kind === 'refresh');
  assert.equal(refreshes.length, 2, JSON.stringify(refreshes));
  assert.deepEqual(Object.keys(refreshes[0]).sort(), ['at', 'kind', 'topic']);
  assert.equal(refreshes[0].topic, 'nodes');
  assert.ok(!('prompt' in refreshes[1]), 'extra keys never ride the channel');
  assert.deepEqual([...bus.REFRESH_TOPICS].sort(),
    ['goals', 'honey', 'incidents', 'metrics', 'nodes', 'policy', 'relay'],
    'the vocabulary is closed — pin it so it cannot silently grow');
});

test('the refresh channel has publishers where state actually changes', () => {
  const orch = read(path.join('api', 'lib', 'orchestrator.js'));
  assert.ok(orch.includes("emitRefresh({ topic: 'nodes' })"), 'a register must poke the roster');
  const policy = read(path.join('api', 'lib', 'policy.js'));
  assert.equal((policy.match(/emitRefresh\(\{ topic: 'policy' \}\)/g) || []).length, 2,
    'BOTH grant moments: minted (a MAYBE on the board) and decided (a verdict)');
  const relay = read(path.join('api', 'lib', 'relay.js'));
  assert.equal((relay.match(/emitRefresh\(\{ topic: 'relay' \}\)/g) || []).length, 2,
    'BOTH job moments: accepted and finished');
});

test('the stream client listens for refresh and delivers it to listeners', () => {
  global.window = global;
  class FakeES {
    constructor(url) { FakeES.last = this; this.url = url; this.listeners = {}; }
    addEventListener(kind, fn) { (this.listeners[kind] = this.listeners[kind] || []).push(fn); }
    close() {}
  }
  FakeES.last = null;
  global.EventSource = FakeES;
  delete require.cache[require.resolve('../../public_html/js/hivv-live-stream.js')];
  require('../../public_html/js/hivv-live-stream.js');
  const S = global.HIVVStream;
  try {
    assert.ok(S.KINDS.includes('refresh'), 'the client must SUBSCRIBE to the kind');
    let got = null;
    S.on('refresh', (ev) => { got = ev; });
    assert.ok(FakeES.last, 'the first listener opens the feed');
    assert.equal(FakeES.last.url, '/api/live/stream', 'one local EventSource');
    // deliver the frame exactly the way the SSE door writes it
    FakeES.last.listeners.refresh.forEach((fn) =>
      fn({ data: JSON.stringify({ at: 1, kind: 'refresh', topic: 'policy' }) }));
    assert.ok(got, 'the listener must fire');
    assert.equal(got.topic, 'policy');
  } finally {
    S.stop();
    delete global.EventSource;
    delete global.HIVVStream;
    delete global.window;
    delete require.cache[require.resolve('../../public_html/js/hivv-live-stream.js')];
  }
});

test('command-center subscribes to refresh and pokes its cadence buckets', () => {
  const cc = read(path.join('public_html', 'command-center.html'));
  assert.ok(cc.includes('/js/hivv-live-stream.js'), 'the page must load the stream client');
  assert.ok(cc.includes("HIVVStream.on('refresh'"), 'and subscribe to the channel');
  assert.ok(cc.includes('HIVVcadence.poke('), 'and poke buckets early');
  // every topic it maps must exist in the bus vocabulary (a typo in the
  // map would silently never fire)
  const bus = require('../lib/live-bus');
  const mapBlock = cc.split("HIVVStream.on('refresh'")[1].split('HIVVcadence.poke')[0];
  const mapped = [...mapBlock.matchAll(/(?:^|[,{])\s*(nodes|metrics|relay|policy|incidents|honey|goals):/g)]
    .map((m) => m[1]);
  assert.ok(mapped.length >= 3, 'the map must actually map topics: ' + mapped.join(','));
  for (const t of mapped) {
    assert.ok(bus.REFRESH_TOPICS.has(t), 'command-center maps unknown topic: ' + t);
  }
  // polling stays the floor: the cadence registrations are untouched
  assert.ok(cc.includes("HIVVcadence.register({ name: 'cc-nodes'"), 'the timer still exists');
});
