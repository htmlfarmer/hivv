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

const { test } = require('node:test');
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

test('ourVpnIp() is a string and never throws (live interface scan)', () => {
  dial._resetCache();
  const ip = dial.ourVpnIp();
  assert.equal(typeof ip, 'string');
  if (ip) assert.match(ip, /^\d+\.\d+\.\d+\.\d+$/);
  // second call is served from cache and agrees
  assert.equal(dial.ourVpnIp(), ip);
});
