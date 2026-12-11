// api/tests/dial.test.js — WHICH ADDRESS we dial for a bee.
//
// The bug this pins (found 2026-12-09): `getAllEndpoints()` built every peer
// URL from `lan_ip` alone. khoji's lan_ip answered *No route to host* while
// its tunnel answered in 5ms — an online bee with 3 models, 185 attempts,
// 183 failures, `last_served_at` null, and `hivv stats` printing a structural
// 0 under REQS and TOKENS. The bee was invisible because nobody dialled the
// address that works.
//
// THREE LAWS, one per group:
//   L1  the tunnel is used only when BOTH ends have one (a hive with no
//       tailscale must behave exactly as it did before);
//   L2  with no tunnel on either side the LAN/registered ip is dialled —
//       byte-identical to the old behaviour;
//   L3  a 100.x path is PRIVATE, so `private` mode keeps it and the horizon
//       verdict does not claim the answer left private space.
//
// Run with:  cd api && node --test tests/dial.test.js

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const dial = require('../lib/dial');
const AIRouter = require('../lib/router');

// The constructor starts a periodic spare-time probe whose interval is never
// unref'd — without this the test process never exits. Same stub as
// route-prefs / route-verdict / embed-model / key-spend / local-file-keys /
// hivv-net-factor.
AIRouter.prototype.startSpareTimeMonitor = function () {};

// A bee shaped like khoji: LAN unreachable, tunnel alive.
const KHOJI = { node_id: 'khoji', name: 'khoji', lan_ip: '192.168.1.217', tailscale_ip: '100.86.132.95' };
// A plain LAN bee, the shape most of the fleet has.
const MASJID = { node_id: 'masjid', name: 'masjid', lan_ip: '192.168.1.33', tailscale_ip: '' };

// ── L1: the tunnel is used only when both ends have one ─────────────────────

test('dialHost prefers the tunnel when both ends have one', () => {
  assert.equal(dial.dialHost(KHOJI, { haveVpn: true }), '100.86.132.95');
});

test('dialHost falls back to the LAN when THIS box has no tunnel', () => {
  // A peer's 100.x is unroutable if our own tunnel is down — preferring it
  // unconditionally would break every direct path on a box that never
  // installed tailscale. This is the whole safety argument.
  assert.equal(dial.dialHost(KHOJI, { haveVpn: false }), '192.168.1.217');
});

test('dialHost ignores the tunnel when the BEE has none', () => {
  assert.equal(dial.dialHost(MASJID, { haveVpn: true }), '192.168.1.33');
});

test('dialHost with no tunnel anywhere is the old behaviour exactly', () => {
  assert.equal(dial.dialHost(MASJID, { haveVpn: false }), '192.168.1.33');
});

test('dialHost falls through lan_ip → ip', () => {
  assert.equal(dial.dialHost({ ip: '10.0.0.7', tailscale_ip: '' }, { haveVpn: true }), '10.0.0.7');
});

test('dialHost on a missing/unusable node is "" — never a crash', () => {
  assert.equal(dial.dialHost(null, { haveVpn: true }), '');
  assert.equal(dial.dialHost(undefined, { haveVpn: false }), '');
  assert.equal(dial.dialHost({}, { haveVpn: true }), '');
  assert.equal(dial.dialHost({ tailscale_ip: '   ', lan_ip: '' }, { haveVpn: true }), '');
});

// ── L2: dialUrls — primary first, the OTHER address after it ────────────────

test('dialUrls offers the tunnel first and the LAN as the retry', () => {
  assert.deepEqual(dial.dialUrls(KHOJI, { haveVpn: true }),
    ['100.86.132.95', '192.168.1.217']);
});

test('dialUrls with no local tunnel is ONE candidate — no dead retry', () => {
  // A hive with no tailscale pays nothing for this feature: one candidate,
  // the same URL the router built before lib/dial.js existed.
  assert.deepEqual(dial.dialUrls(KHOJI, { haveVpn: false }), ['192.168.1.217']);
  assert.deepEqual(dial.dialUrls(MASJID, { haveVpn: true }), ['192.168.1.33']);
});

test('dialUrls never offers the same address twice', () => {
  const both = { lan_ip: '100.64.1.2', tailscale_ip: '100.64.1.2' };
  assert.deepEqual(dial.dialUrls(both, { haveVpn: true }), ['100.64.1.2']);
});

test('dialUrls always returns something iterable', () => {
  assert.deepEqual(dial.dialUrls(null, { haveVpn: true }), ['']);
  assert.deepEqual(dial.dialUrls({}, { haveVpn: false }), ['']);
});

// ── L3: a 100.x path is private ─────────────────────────────────────────────

test('isVpnAddr knows CGNAT/Tailscale space', () => {
  assert.equal(dial.isVpnAddr('100.64.0.1'), true);
  assert.equal(dial.isVpnAddr('100.86.132.95'), true);
  assert.equal(dial.isVpnAddr('100.127.255.255'), true);
  assert.equal(dial.isVpnAddr('100.63.255.255'), false);   // just below the block
  assert.equal(dial.isVpnAddr('100.128.0.1'), false);      // just above it
  assert.equal(dial.isVpnAddr('192.168.1.217'), false);
  assert.equal(dial.isVpnAddr('10.0.0.1'), false);
});

test('isVpnAddr refuses junk instead of guessing', () => {
  assert.equal(dial.isVpnAddr(''), false);
  assert.equal(dial.isVpnAddr(null), false);
  assert.equal(dial.isVpnAddr('100.64.1'), false);          // not four octets
  assert.equal(dial.isVpnAddr('100.64.1.999'), false);      // out of range
  assert.equal(dial.isVpnAddr('tailscale0'), false);
});

test('router._isPrivateAddress treats a tunnel path as private', () => {
  // horizon.isPrivateIp and ssrf.js already knew 100.64/10; the router did
  // not, so dialling over the tunnel would have reported the answer as having
  // LEFT private space, and `private` mode would have filtered the very path
  // that makes the bee reachable.
  const r = new AIRouter();
  assert.equal(r._isPrivateAddress('100.86.132.95'), true);
  assert.equal(r._isPrivateAddress('192.168.1.217'), true);
  assert.equal(r._isPrivateAddress('8.8.8.8'), false);
});

// ── the integration: what the router actually builds ────────────────────────

function fakeOrch(nodes) {
  const map = new Map();
  for (const n of nodes) map.set(n.node_id, n);
  return { nodes: map };
}

test('getAllEndpoints dials the tunnel first for a bee whose LAN is dead', () => {
  // The tunnel answer is INJECTED. Without it this assertion asked the
  // machine running the suite whether it has tailscale: a GitHub-hosted
  // runner has no 100.64/10 interface, `ourVpnIp()` read "", and the LAN
  // won — so `unit tests (ubuntu-latest)` was red on MAIN itself with this
  // exact line, green on any box that does have a tunnel (khoji). A test
  // about dialling order must not depend on where it is run.
  const orch = fakeOrch([{
    ...KHOJI, status: 'online', last_heartbeat: Date.now(),
    local_models: [{ provider: 'llama.cpp:8080', model: 'gemma-4-E2B-it-Q4_K_M.gguf', port: 8080 }],
  }]);
  const r = new AIRouter();
  r.setOrchestrator(orch);
  const eps = r.getAllEndpoints({ haveVpn: true }).filter((e) => e.nodeId === 'khoji');
  assert.equal(eps.length, 1, 'one model → one candidate, never two');
  assert.equal(eps[0].url, 'http://100.86.132.95:8080/v1/chat/completions');
  assert.deepEqual(eps[0].altUrls, ['http://192.168.1.217:8080/v1/chat/completions'],
    'the LAN must survive as the retry, or a tunnel-down restart loses the bee again');
});

test('getAllEndpoints honours an injected NO-tunnel answer too', () => {
  // The other half of the same injection: a box with no tunnel must dial the
  // LAN — and it must not depend on the runner's interfaces either. This is
  // the direction that pins the threading itself: `opts` really does reach
  // `dialUrls`, not just the truthy branch.
  const orch = fakeOrch([{
    ...KHOJI, status: 'online', last_heartbeat: Date.now(),
    local_models: [{ provider: 'llama.cpp:8080', model: 'gemma-4-E2B-it-Q4_K_M.gguf', port: 8080 }],
  }]);
  const r = new AIRouter();
  r.setOrchestrator(orch);
  const eps = r.getAllEndpoints({ haveVpn: false }).filter((e) => e.nodeId === 'khoji');
  assert.equal(eps.length, 1);
  assert.equal(eps[0].url, 'http://192.168.1.217:8080/v1/chat/completions');
  // No tunnel here ⇒ no 100.x anywhere in the candidate list: a peer's
  // tunnel address is unroutable from a box without one, so keeping it as a
  // retry would just burn a connection attempt (dial's law, pinned by
  // dialUrls(KHOJI, { haveVpn: false }) above).
  assert.deepEqual(eps[0].altUrls, [],
    'a box with no tunnel must not be handed an address it cannot route to');
});

test('the bee is attributable by EITHER address (receipts, perf, credit)', () => {
  // A miss in _nodeByHost does not degrade — it misattributes: _routeLabel
  // falls through to the raw host, so the perf row, the provenance row and
  // the credit for the answer would all be keyed on "100.86.132.95" instead
  // of "khoji", and `hivv stats` would print 0 for a bee that just answered.
  const orch = fakeOrch([{ ...KHOJI, status: 'online', last_heartbeat: Date.now() }]);
  const r = new AIRouter();
  r.setOrchestrator(orch);
  assert.equal(r._nodeByHost('100.86.132.95')?.name, 'khoji');
  assert.equal(r._nodeByHost('192.168.1.217')?.name, 'khoji');
});

test('a bee with no tunnel at all builds the exact pre-dial.js URL', () => {
  const orch = fakeOrch([{
    ...MASJID, status: 'online', last_heartbeat: Date.now(), tailscale_ip: '',
    local_models: [{ provider: 'llama.cpp:8080', model: 'gemma-4-E2B-it-GGUF', port: 8080 }],
  }]);
  const r = new AIRouter();
  r.setOrchestrator(orch);
  const eps = r.getAllEndpoints().filter((e) => e.nodeId === 'masjid');
  assert.equal(eps[0].url, 'http://192.168.1.33:8080/v1/chat/completions');
  assert.deepEqual(eps[0].altUrls, [], 'no tunnel → no second candidate');
});


// ── L4: HIVV_LOCAL_ENDPOINTS is NORMALIZED at the source ────────────────────
//
// The dial-shim 404 (found 2026-12-10): the constructor seeded the env var
// VERBATIM while discovery rewrote it to a chat url, so BOTH lived in
// localEndpoints and the dial door — whose consumers pass t.url verbatim —
// could hand the shim http://localhost:8090/v1/models. llama.cpp answered
// *File Not Found*, the shim called it ok, and the broken endpoint ranked UP.

test('normalizeChatUrl rewrites a models probe url to the chat url', () => {
  assert.equal(dial.normalizeChatUrl('http://localhost:8090/v1/models'),
    'http://localhost:8090/v1/chat/completions');
  assert.equal(dial.normalizeChatUrl('http://localhost:8090/models'),
    'http://localhost:8090/chat/completions');
});

test('normalizeChatUrl appends the chat path to a bare origin', () => {
  assert.equal(dial.normalizeChatUrl('http://localhost:8090'),
    'http://localhost:8090/v1/chat/completions');
  assert.equal(dial.normalizeChatUrl('http://localhost:8090/v1/'),
    'http://localhost:8090/v1/chat/completions');
});

test('normalizeChatUrl leaves a chat url byte-identical', () => {
  const chat = 'http://10.0.0.9:8080/v1/chat/completions';
  assert.equal(dial.normalizeChatUrl(chat), chat);
});

test('normalizeChatUrl never invents a path it does not know', () => {
  // ollama's probe url is /api/tags — turning it into a chat url would be
  // a guess dressed up as a fact. isChatUrl() is what refuses it.
  assert.equal(dial.normalizeChatUrl('http://localhost:11434/api/tags'),
    'http://localhost:11434/api/tags');
  assert.equal(dial.normalizeChatUrl('not a url'), 'not a url');
  assert.equal(dial.normalizeChatUrl(''), '');
  assert.equal(dial.normalizeChatUrl(null), null);
});

test('normalizeChatUrl preserves the query (?delegated=1)', () => {
  // HIVV_LOCAL_ENDPOINTS marks a DELEGATED endpoint with a query flag —
  // dropping it would silently change the endpoint's idle threshold.
  assert.equal(dial.normalizeChatUrl('http://h:8090/v1/models?delegated=1'),
    'http://h:8090/v1/chat/completions?delegated=1');
});

test('isChatUrl is the door: only a chat path answers a chat POST', () => {
  assert.equal(dial.isChatUrl('http://h:8090/v1/chat/completions'), true);
  assert.equal(dial.isChatUrl('http://h:8090/chat/completions'), true);
  assert.equal(dial.isChatUrl('http://h:8090/v1/models'), false);
  assert.equal(dial.isChatUrl('http://h:11434/api/tags'), false);
  assert.equal(dial.isChatUrl('http://h/v1/chat/completions/'), true);
  assert.equal(dial.isChatUrl('ftp://h/v1/chat/completions'), false);
  assert.equal(dial.isChatUrl(''), false);
  assert.equal(dial.isChatUrl(null), false);
});

test('the constructor normalizes HIVV_LOCAL_ENDPOINTS to chat urls', () => {
  const prev = process.env.HIVV_LOCAL_ENDPOINTS;
  process.env.HIVV_LOCAL_ENDPOINTS =
    'http://localhost:8090/v1/models, http://localhost:8080/v1/chat/completions';
  try {
    const r = new AIRouter();
    assert.deepEqual(r.localEndpoints.map((e) => e.url), [
      'http://localhost:8090/v1/chat/completions',
      'http://localhost:8080/v1/chat/completions',
    ]);
    for (const e of r.localEndpoints) {
      assert.ok(dial.isChatUrl(e.url), e.url + ' is not a chat endpoint');
    }
  } finally {
    if (prev === undefined) delete process.env.HIVV_LOCAL_ENDPOINTS;
    else process.env.HIVV_LOCAL_ENDPOINTS = prev;
  }
});

test('the constructor dedupes two env urls naming the SAME server', () => {
  const prev = process.env.HIVV_LOCAL_ENDPOINTS;
  process.env.HIVV_LOCAL_ENDPOINTS =
    'http://localhost:8090/v1/models,http://localhost:8090/v1/chat/completions';
  try {
    const r = new AIRouter();
    assert.equal(r.localEndpoints.length, 1,
      'one server must not become two candidates (the second would win some ' +
      'requests and 404 the others)');
  } finally {
    if (prev === undefined) delete process.env.HIVV_LOCAL_ENDPOINTS;
    else process.env.HIVV_LOCAL_ENDPOINTS = prev;
  }
});

test('the env entry and the DISCOVERY entry collapse to one', async () => {
  // Discovery dedupes against localEndpoints by exact url
  // (find(e => e.url === ep.url)) — it can only match when the constructor
  // produced the SAME string discovery rewrites to.
  const prevEnv = process.env.HIVV_LOCAL_ENDPOINTS;
  const prevFetch = globalThis.fetch;
  process.env.HIVV_LOCAL_ENDPOINTS = 'http://localhost:8090/v1/models';
  globalThis.fetch = async (url) => ({
    ok: String(url) === 'http://localhost:8090/v1/models',
    json: async () => ({ data: [{ id: 'gemma-4-E2B' }] }),
  });
  try {
    const r = new AIRouter();
    await r.discoverLocalEndpoints();
    const for8090 = r.localEndpoints.filter((e) => e.url.includes(':8090'));
    assert.equal(for8090.length, 1,
      'the constructor entry and the discovered entry must be ONE entry, got: '
      + JSON.stringify(for8090.map((e) => e.url)));
    assert.equal(for8090[0].url, 'http://localhost:8090/v1/chat/completions');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevEnv === undefined) delete process.env.HIVV_LOCAL_ENDPOINTS;
    else process.env.HIVV_LOCAL_ENDPOINTS = prevEnv;
  }
});

// ── L5: the dial door never hands out a non-chat endpoint ───────────────────

const express = require('express');
const os = require('os');
const DialRoutes = require('../routes/dial-routes');

let dialServer = null;
let dialBase = '';

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/route', DialRoutes);
  dialServer = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  dialBase = 'http://127.0.0.1:' + dialServer.address().port;
});

after(() => {
  if (dialServer) dialServer.close();
});

// A router with ONLY the parts /api/route/dial reads — ordering is the
// identity here (the door must not re-sort), so _orderByMode returns the
// list exactly as given.
function fakeDialRouter(entries) {
  return {
    getAllEndpoints: () => entries,
    _isLocalUrl: (u) => /localhost|127\.0\.0\.1/.test(u),
    _toolCapable: () => true,
    _orderByMode: async (t) => t,
    stickyKeyFor: (t) => (t.name || t.url) + '::m',
  };
}

async function dialOnce(entries) {
  DialRoutes.inject(null, fakeDialRouter(entries), null);
  const res = await fetch(dialBase + '/api/route/dial', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'balanced', prompt_est: 100, shim: 'test-shim',
      shim_host: os.hostname(),   // same box → localhost candidates are kept
    }),
  });
  assert.equal(res.status, 200, 'the dial door must answer');
  return res.json();
}

test('the dial door rewrites /v1/models and refuses a non-chat candidate', async () => {
  const data = await dialOnce([
    { url: 'http://localhost:8090/v1/models', name: 'llamacpp', provider: 'local' },
    { url: 'http://10.0.0.9:8080/v1/chat/completions', name: 'bee', nodeId: 'bee', model: 'm' },
    { url: 'http://localhost:11434/api/tags', name: 'ollama', provider: 'ollama' },
  ]);
  const direct = data.candidates.filter((c) => c.transport === 'direct');
  const endpoints = direct.map((c) => c.endpoint);
  assert.ok(endpoints.includes('http://localhost:8090/v1/chat/completions'),
    'the /v1/models candidate must be rewritten, got: ' + JSON.stringify(endpoints));
  assert.ok(!endpoints.some((e) => e.endsWith('/v1/models')),
    'a /v1/models endpoint is a guaranteed 404 for a chat POST: '
    + JSON.stringify(endpoints));
  assert.ok(!endpoints.some((e) => e.includes('/api/tags')),
    'an endpoint that cannot answer a chat POST must be dropped, not forwarded: '
    + JSON.stringify(endpoints));
  for (const e of endpoints) assert.ok(dial.isChatUrl(e), e);
  // the safety net is still last, so a filtered list is never an empty one
  assert.equal(data.candidates[data.candidates.length - 1].transport, 'hub');
  assert.match(data.candidates[data.candidates.length - 1].endpoint,
    /\/v1\/chat\/completions$/);
});

test('the dial door never returns the same endpoint twice', async () => {
  // The same server named by a models url AND a chat url — one candidate,
  // or half the requests 404 while the other half answer.
  const data = await dialOnce([
    { url: 'http://10.0.0.9:8080/v1/models', name: 'a', nodeId: 'a', model: 'm' },
    { url: 'http://10.0.0.9:8080/v1/chat/completions', name: 'b', nodeId: 'a', model: 'm' },
  ]);
  const endpoints = data.candidates
    .filter((c) => c.transport === 'direct').map((c) => c.endpoint);
  assert.deepEqual(endpoints, ['http://10.0.0.9:8080/v1/chat/completions']);
});

test('ourVpnIp() is a string and never throws (live interface scan)', () => {
  dial._resetCache();
  const ip = dial.ourVpnIp();
  assert.equal(typeof ip, 'string');
  if (ip) assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/);
  // second call is served from cache and agrees
  assert.equal(dial.ourVpnIp(), ip);
});
