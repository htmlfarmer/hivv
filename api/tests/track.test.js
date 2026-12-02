// api/tests/track.test.js — /track/ : the per-bee tracker, and the honesty
// laws it must keep.
//
// WHY THIS FILE EXISTS
// /track/ composes one row per bee from endpoints that ALREADY exist — and
// the fastest way to break it is to quietly bind it to one of the fabricated
// surfaces this repo carries (the Math.random() agent pages, the demo node
// store, the stub that shadows the real router), or to let a field-name drift
// (activities vs activity) silently empty a panel again.
//
// THE LAWS PINNED HERE
//   1. /track/ exists, loads THE shared nav, and carries no bespoke <nav>.
//   2. /track/ binds ONLY real endpoints — never the fabricated trio.
//   3. null renders as — (never a typed 0), polling pauses when hidden.
//   4. the nav inventory lists /track/ (one-inventory law).
//   5. the two 2026-11-30 bug fixes stay fixed:
//        · command-center reads `activity` (the API's real field)
//        · homepage universe graph carries no hardcoded fictional edges
//        · /api/control/logs passes the node filter the orchestrator supports
//
// Run with:  cd api && node --test tests/track.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const REPO = path.resolve(__dirname, '..', '..');
const PUBLIC = path.join(REPO, 'public_html');
const BASE = 'http://localhost:3011';

function read(rel) {
  return fs.readFileSync(path.join(PUBLIC, rel), 'utf8');
}

// The fabricated surfaces — none may ever appear in /track/'s source.
// (See AGENTS.md + the data-trap list: hardcoded current_action, Math.random
// utilization, the demo store, the stub registered before the real router.)
const FABRICATED = [
  '/api/hivv/agents/',        // present/past/future return invented numbers
  '/api/hivv/nodes',          // demo in-memory store, Math.random utilization
  '/api/agents/mine',         // stub {agents:[]}
];

test('the /track/ page exists and loads THE shared nav', () => {
  const html = read('track/index.html');
  assert.ok(html.includes('/js/hivv-nav.js'), 'track/index.html must load the shared nav');
  assert.ok(!/<nav\b/i.test(html), 'track/index.html must not carry a bespoke <nav>');
  assert.ok(html.includes('/js/track.js'), 'the page must load its composer');
});

test('/track/ binds only real endpoints — never the fabricated trio', () => {
  const page = read('track/index.html');
  const js = read('js/track.js');
  for (const bad of FABRICATED) {
    assert.ok(!page.includes(bad), 'track/index.html must not fetch ' + bad);
    assert.ok(!js.includes(bad), 'js/track.js must not fetch ' + bad);
  }
  // and it must bind the real roster (the one true node list)
  assert.ok(js.includes('/api/control/nodes'), 'js/track.js must read the real roster');
  assert.ok(js.includes('/api/hive/perf'), 'js/track.js must read measured performance');
});

test('the composer keeps the null law and pauses when the tab is hidden', () => {
  const js = read('js/track.js');
  assert.ok(/function dash\(/.test(js), 'every unknown must go through dash() — muted —, never a typed 0');
  assert.ok(/document\.hidden/.test(js), 'polling must pause on a hidden tab (observatory law)');
  assert.ok(/visibilitychange/.test(js), 'polling must resume when the tab returns');
  // operator-gated detail degrades to a NOTE, never to an empty box
  assert.ok(/operator view required/.test(js), '401/403 must render an honest note');
});

test('the nav inventory lists /track/', () => {
  const src = fs.readFileSync(path.join(PUBLIC, 'js', 'hivv-nav.js'), 'utf8');
  assert.ok(src.includes("href: '/track/'"), 'hivv-nav.js must list /track/ in the inventory');
});

test('command-center reads `activity` — the API field that actually exists', () => {
  const src = read('command-center.html');
  assert.ok(/data\?\.activity\s*\|\|\s*data\?\.activities/.test(src),
    'refreshFeed must read data.activity (the route returns `activity`; the old `activities` read left the panel permanently empty)');
});

test('the homepage universe graph carries no hardcoded fictional edges', () => {
  const src = read('index.html');
  assert.ok(!/source: 'agent-[0-9]'/.test(src),
    'the universe graph must not draw edges to agent-1…8 — they are not real nodes');
  assert.ok(!/source: 'hardware',\s*target: 'agent-/.test(src),
    'the universe graph must not draw edges to the removed fake-agent fiction');
});

test('/api/control/logs passes the node filter the orchestrator already supports', () => {
  const src = fs.readFileSync(path.join(REPO, 'api', 'routes', 'control-routes.js'), 'utf8');
  const route = src.match(/router\.get\('\/logs'[\s\S]*?\n\}\);/);
  assert.ok(route, 'the /logs route must exist');
  assert.ok(/req\.query\.node/.test(route[0]),
    'the route must pass ?node= through — orchestrator.getRequestLogs supports filter.node, the route just never forwarded it');
});

test('the tracker page is served by the gateway', async (t) => {
  let up = false;
  try {
    const r = await fetch(BASE + '/api/health');
    up = r.ok;
  } catch (_) { up = false; }
  if (!up) { t.skip('gateway not running'); return; }
  const r = await fetch(BASE + '/track/');
  assert.equal(r.status, 200, '/track/ must serve');
  const html = await r.text();
  assert.ok(html.includes('/js/hivv-nav.js'), 'the served page must load the shared nav');
  assert.ok(html.includes('🛰️ TRACK'), 'the served page must be the tracker');
});


// ── Phase 3: the task window, attribution, and the console law ─────────────

test('the console law: /track/ never fires a request that can only 401 in a browser', () => {
  const js = read('js/track.js');
  // /api/guard/node/:id is requireOperator with NO public view — fetching it
  // from a browser produces 401 noise on every refresh cycle (the lesson
  // PR #68 wrote into AGENTS.md: a failing request that serves no purpose
  // is noise, not graceful degradation).
  assert.ok(!js.includes('/api/guard/node/'),
    'track.js must not fetch the operator-only guard door — render the note instead');
  // Every /api literal in the composer must be a door that answers an
  // anonymous caller (public, or explicitly view=public).
  const ALLOWED = new Set([
    '/api/control/nodes', '/api/control/incidents', '/api/control/logs',
    '/api/hive/perf', '/api/hive/leaderboard', '/api/hive/honey',
    // THE CONTRIBUTION SCORE — public GET, no gate: honey's ledger is
    // already public and this only regroups it by kind.
    '/api/hive/contribution',
    '/api/identity', '/api/identity/trust',
    '/api/capabilities/node',
    '/api/provenance/requests',          // view=public is appended
    '/api/pulse/node', '/api/errors/recent',
    '/api/policy/stats', '/api/policy/audit',
    '/api/proposals',
    '/api/telemetry/overview',
    '/api/telemetry/tasks',              // Phase 3: the task window door
    '/api/collaboration/edges',          // Phase 3: real bee↔bee edges
  ]);
  const literals = [...js.matchAll(/'(\/api\/[a-z0-9\/-]+)/g)].map((m) => m[1].replace(/\/$/, ''));
  assert.ok(literals.length >= 10, 'expected the composer to fetch a real number of doors');
  for (const u of literals) {
    assert.ok(ALLOWED.has(u), 'track.js fetches an endpoint that is not on the public allowlist: ' + u);
  }
});

test('the task-window door projects the SHAPE of work, never its contents', () => {
  const src = fs.readFileSync(path.join(REPO, 'api', 'routes', 'telemetry-routes.js'), 'utf8');
  const route = src.match(/router\.get\('\/tasks'[\s\S]*?\n\}\);/);
  assert.ok(route, 'telemetry-routes must expose GET /tasks');
  const body = route[0];
  assert.ok(body.includes('filter.worker'), 'the door must filter on the lease worker');
  assert.ok(!/payload:\s*t\./.test(body), 'payload must never be projected — a bridge payload is the peer hive\u2019s work verbatim');
  assert.ok(!/principal:/.test(body), 'principal is an identity — it never rides a public door');
  assert.ok(body.includes('req.query.worker'), 'the door must read ?worker= from the query');
});

test('task-queue carries the Phase-3 attributions: wait, retry, cost join, home, holds', () => {
  const src = fs.readFileSync(path.join(REPO, 'api', 'lib', 'task-queue.js'), 'utf8');
  assert.ok(src.includes('filter.worker'), 'list() must filter by lease worker');
  assert.ok(/wait_ms: _agg\(/.test(src), 'stats() must report wait percentiles');
  assert.ok(/duration_ms: _agg\(/.test(src), 'stats() must report duration percentiles');
  assert.ok(/retry: \{ retried, finished/.test(src), 'stats() must report the retry rate');
  assert.ok(/cost_per_done:/.test(src), 'the task↔cost join must be arithmetic, not a guess');
  assert.ok(/by_home: byHome/.test(src), 'cross-home attribution must be counted');
  assert.ok(/policy_holds:/.test(src), 'auth holds must be counted separately from failures');
});

test('bridge tasks are stamped with the peer hive at submit (cross-home key)', () => {
  const src = fs.readFileSync(path.join(REPO, 'api', 'routes', 'bridge-routes.js'), 'utf8');
  assert.ok(/metadata: \{ bridge: true, peer_kind: kind,[^}]*home: origin \}/.test(src),
    'POST /api/bridge/requests must stamp metadata.home = X-Hive-Origin');
});

test('the collaboration-edges door computes from real events, never demo rows', () => {
  const src = fs.readFileSync(path.join(REPO, 'api', 'server.js'), 'utf8');
  const at = src.indexOf("app.get('/api/collaboration/edges'");
  assert.ok(at > -1, 'server.js must expose GET /api/collaboration/edges');
  const body = src.slice(at, at + 3000);
  assert.ok(body.includes('hivv_proposals'), 'edges must come from real proposal votes');
  assert.ok(body.includes('taskQueueLib.list'), 'edges must come from live job pairs');
  assert.ok(!body.includes('hivv_relationships') || body.includes('never read'),
    'the door must say why hivv_relationships is not the source (demo rows)');
  assert.ok(!/pool\.query\([^)]*hivv_agents/.test(body), 'no demo-agent table may feed the edges');
});
