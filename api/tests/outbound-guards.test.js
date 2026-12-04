// api/tests/outbound-guards.test.js — P5's anti-erosion law, in code.
//
// "Enforcement exists (P2); this makes nothing even TRY."
//
// P2 (egress-guard) is the BELT: it monkey-patches http/https/fetch/net/dns
// and makes a misbehaving module impossible. P5 is the BRACES: a well-behaved
// module ASKS FIRST (egress-policy.canAttempt) so a denied destination never
// becomes a socket, a DNS-proof failure, or an error line in the logs every
// 10 seconds.
//
// THE LAW THIS TEST ENFORCES: every AUTONOMOUS dialer in api/lib — a module
// that schedules with setInterval AND fetches — must consult egress-policy
// before dialing. Autonomous matters because nobody asked for those dials:
// they run at boot and on timers, so in a private install they are the
// silent leakers (and the noisy ones: a blocked attempt every interval).
//
// Request-driven clients (web_fetch, mcp, a2a, github-routes, ...) are NOT
// covered here on purpose: a human or the capability gate sits in front of
// them and P2 still blocks the socket. A NEW timer-driven dialer, though,
// must be wired — this test is how that stays true.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const LIB = path.join(__dirname, '..', 'lib');

// Modules that schedule AND fetch but legitimately open no socket.
// Keep this list SHORT and the reasons TRUE — every entry is a place a
// real autonomous dialer could hide.
const EXEMPT = {
  'graph.js': 'fetch(cur.kind, cur.id) is a local DB helper (kind/id args), '
    + 'not HTTP — the projector interval never opens a socket',
};

function autonomousDialers() {
  return fs.readdirSync(LIB)
    .filter((f) => f.endsWith('.js'))
    .filter((f) => {
      const src = fs.readFileSync(path.join(LIB, f), 'utf8');
      return src.includes('setInterval') && src.includes('fetch(');
    });
}

test('P5: the autonomous-dialer list is the one we expect (no silent additions)', () => {
  const found = autonomousDialers().sort();
  const expected = [
    'context-manager.js', 'graph.js', 'lyrz.js', 'omni-engine.js',
    'orchestrator.js', 'router.js', 'warmer.js',
  ].sort();
  assert.deepEqual(found, expected,
    'a new setInterval+fetch module appeared (or one vanished) — wire it '
    + 'through egress-policy.canAttempt and add it here, or give it a TRUE '
    + 'exemption in EXEMPT');
});

test('P5: every autonomous dialer consults egress-policy before dialing', () => {
  const offenders = [];
  for (const f of autonomousDialers()) {
    if (EXEMPT[f]) continue;
    const src = fs.readFileSync(path.join(LIB, f), 'utf8');
    if (!src.includes("require('./egress-policy')")) {
      offenders.push(f);
    }
  }
  assert.deepEqual(offenders, [],
    'these modules schedule AND fetch without asking egress-policy first — '
    + 'in a private install they dial (and log) what the policy denies');
});

test('P5: exemptions carry a true, specific reason', () => {
  for (const [f, reason] of Object.entries(EXEMPT)) {
    assert.ok(reason && reason.length > 20, `${f}: exemption needs a real reason`);
    const src = fs.readFileSync(path.join(LIB, f), 'utf8');
    assert.ok(src.includes('setInterval') && src.includes('fetch('),
      `${f} is exempted but is not an autonomous dialer any more — drop it`);
  }
  // and every exemption must name its evidence in this file's EXEMPT map
  // (graph's fetch really is local: assert the call shape so the reason
  // cannot rot into a lie)
  const graph = fs.readFileSync(path.join(LIB, 'graph.js'), 'utf8');
  assert.ok(graph.includes('fetch(cur.kind, cur.id)'),
    'graph exemption reason cited fetch(cur.kind, cur.id) — the line moved; re-verify');
});
