// api/tests/outbound-guards.test.js — P5 + B5's audit, in code.
//
// "Enforcement exists (P2); this makes nothing even TRY."
//
// P2 (egress-guard) is the BELT: it monkey-patches http/https/fetch/net/dns
// and makes a misbehaving module impossible. P5 is the BRACES: a well-behaved
// module ASKS FIRST (egress-policy.canAttempt) so a denied destination never
// becomes a socket or an error line in the logs every 10 seconds.
//
// THIS FILE IS ALSO B5's AUDIT: "many independent HTTP clients — module
// built, audit outstanding". The audit deliverable is not a spreadsheet,
// it is THIS list — every file in api/lib that can open an outbound
// connection, each one either WIRED (requires egress-policy) or EXEMPT
// with a reason a reviewer can check. A new outbound module fails here
// until it is classified, so the audit cannot go stale.
//
// canAttempt's laws (api/lib/egress-policy.js):
//   * INERT UNLESS PRIVATE — hosted behaviour byte-identical;
//   * DNS-PROVEN in private mode — loopback/company/allowlist without DNS,
//     a bare name must resolve to company space, a public literal denied.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const LIB = path.join(__dirname, '..', 'lib');

// An outbound module = any file that can open a connection.
const OUTBOUND = /fetch\(|https?\.(request|get)\(/;

// ── the audit: every outbound module NOT wired through canAttempt ──────────
// Keep this list SHORT and the reasons TRUE — every entry is a place a
// real dialer could hide. None of these may be an autonomous (timer-driven)
// dialer: those must be WIRED (asserted below), not exempted.
const EXEMPT = {
  // ARE the gates — they cannot gate themselves.
  'egress-guard.js': 'IS the belt — monkey-patches the sockets themselves; '
    + 'install() is the first require in server.js',
  'egress-policy.js': 'IS the gate — canAttempt/guardedFetch are defined here',
  'ssrf.js': 'IS a guard — safeFetch() is the URL-validation layer other '
    + 'modules fetch THROUGH; its callers sit behind route gates and P2',

  // Part C — the private MESH, owner M (HIVV_PRIVATE_MESH_PLAN): destinations
  // may be INTERNAL peers, so they need the mesh plan's own gating, not a
  // blanket private skip. canAttempt lands here with the mesh wave.
  'a2a-client.js': 'Part C mesh (owner M) — may legitimately dial internal agents',
  'hive-clients.js': 'Part C mesh (owner M) — bridge peers may be internal',
  'mcp-client.js': 'called only from hive-clients (Part C, owner M)',

  // Human/consent in front.
  'toolkit.js': 'capability gate first — web.fetch/http.request are ask-tier '
    + '(a human approves each call) and company mode disables external_tools '
    + 'entirely; P2 belt behind',

  // Not a socket.
  'graph.js': 'fetch(cur.kind, cur.id) is a local DB helper (kind/id args), '
    + 'not HTTP — the projector interval never opens a socket',
};

function outboundModules() {
  return fs.readdirSync(LIB)
    .filter((f) => f.endsWith('.js'))
    .filter((f) => OUTBOUND.test(fs.readFileSync(path.join(LIB, f), 'utf8')));
}

function isWired(f) {
  return fs.readFileSync(path.join(LIB, f), 'utf8')
    .includes("require('./egress-policy')");
}

test('P5/B5: the outbound audit list is the one we expect (no silent additions)', () => {
  const found = outboundModules().sort();
  const expected = [
    'a2a-client.js', 'context-manager.js', 'contributors.js', 'egress-guard.js',
    'egress-policy.js', 'embed.js', 'free-probe.js', 'github-relay.js',
    'graph.js', 'hive-clients.js', 'local-mode.js', 'lyrz.js', 'mcp-client.js',
    'omni-engine.js', 'orchestrator.js', 'router.js', 'ssrf.js', 'toolkit.js',
    'warmer.js',
  ].sort();
  assert.deepEqual(found, expected,
    'a new outbound module appeared (or one vanished) — wire it through '
    + 'egress-policy.canAttempt and add it here, or exempt it with a TRUE reason');
});

test('P5/B5: every outbound module is wired OR carries a true exemption', () => {
  const offenders = [];
  for (const f of outboundModules()) {
    if (EXEMPT[f]) continue;
    if (!isWired(f)) offenders.push(f);
  }
  assert.deepEqual(offenders, [],
    'these modules can open a connection without asking egress-policy first');
  // nothing exempted that is not even in the list (stale exemptions rot)
  for (const f of Object.keys(EXEMPT)) {
    assert.ok(outboundModules().includes(f),
      `${f} is exempted but is no longer an outbound module — drop the entry`);
  }
});

test('P5: no AUTONOMOUS dialer hides in the exemptions', () => {
  // A module that schedules (setInterval) AND fetches runs with nobody
  // asking — it must be WIRED. graph.js is the single exception, because
  // its fetch is a DB helper; its evidence line is asserted below.
  const autonomous = outboundModules().filter((f) => {
    const src = fs.readFileSync(path.join(LIB, f), 'utf8');
    return src.includes('setInterval') && src.includes('fetch(');
  });
  for (const f of autonomous) {
    if (f === 'graph.js') continue;
    assert.ok(isWired(f), `${f} schedules AND fetches — it must be WIRED, not exempted`);
    assert.ok(!EXEMPT[f], `${f} is an autonomous dialer — exemptions are not allowed`);
  }
  assert.ok(autonomous.includes('warmer.js'), 'the warmer is the canary: it must be in scope');
});

test('P5: exemptions carry a true, checkable reason', () => {
  for (const [f, reason] of Object.entries(EXEMPT)) {
    assert.ok(reason && reason.length > 20, `${f}: exemption needs a real reason`);
  }
  // graph's reason cites a specific line — assert it still exists so the
  // reason cannot rot into a lie.
  const graph = fs.readFileSync(path.join(LIB, 'graph.js'), 'utf8');
  assert.ok(graph.includes('fetch(cur.kind, cur.id)'),
    'graph exemption cited fetch(cur.kind, cur.id) — the line moved; re-verify');
  // the mesh exemptions must still be mesh modules (Part C owns them)
  for (const f of ['a2a-client.js', 'hive-clients.js', 'mcp-client.js']) {
    assert.ok(!isWired(f), `${f}: if it is now wired, drop the Part C exemption`);
  }
});
