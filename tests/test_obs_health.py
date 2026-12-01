#!/usr/bin/env python3
"""tests/test_obs_health.py — CENTER A: the SYSTEM health registry.

HIVV_OBSERVATORY_PLAN §8 phase 2. `api/lib/obs-health.js` answers "is HIVV
healthy, fast, reliable and functioning correctly?" — one component at a
time, with its dependencies spelled out.

THE LAW THIS FILE EXISTS FOR
    **Unknown is never presented as healthy.**

A probe that returns nothing yields `unknown`, not `healthy`. Absence of a
signal is not a signal of wellbeing — it is `null ≠ 0` applied to health. A
component we stopped hearing from is a component about which we know
nothing, and the map must say so in its own colour, with its own word.

Four ways that law can break, all pinned here:
  1. a component with NO probe quietly inherits its parent's green
     (chat rests on gateway; gateway is healthy; chat must still be
     unknown until something actually measures it);
  2. a probe that THROWS is read as "nothing wrong";
  3. a probe returning an illegal state is coerced to healthy;
  4. a component resting on a FAILED dependency claims healthy anyway.

No network, no browser, no $HOME writes. JS assertions run under `node -e`
because pytest is the deploy gate.
"""
from __future__ import annotations

import os
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
HEALTH = REPO / "api" / "lib" / "obs-health.js"
ROUTES = REPO / "api" / "routes" / "observatory-routes.js"


def _run(js: str) -> str:
    env = dict(os.environ)
    env["HIVV_DB_REQUIRED"] = "0"
    proc = subprocess.run(["node", "-e", js], capture_output=True, text=True,
                          timeout=90, env=env, cwd=str(REPO / "api"))
    assert proc.returncode == 0, proc.stderr[-2000:]
    return proc.stdout.strip()


class Vocabulary(unittest.TestCase):
    def test_the_five_states_are_closed(self):
        src = HEALTH.read_text(encoding="utf-8")
        self.assertIn("const STATES =", src)
        m = re.search(r"const STATES = \[([^\]]+)\]", src)
        self.assertIsNotNone(m, "the state vocabulary must be data")
        words = re.findall(r"'([^']+)'", m.group(1))
        self.assertEqual(sorted(words),
                         ["degraded", "failed", "healthy", "maintenance", "unknown"])
        # the five the centre specifies, with their colours
        for state, emoji in (("healthy", "🟢"), ("degraded", "🟡"),
                             ("failed", "🔴"), ("unknown", "⚪"),
                             ("maintenance", "🔵")):
            self.assertIn(f"{state}: '{emoji}'", src,
                          f"{state} must render as {emoji}")

    def test_isState_refuses_anything_outside_the_vocabulary(self):
        # BOTH probes are stubbed, and the reason matters: the gateway
        # DEPENDS ON the host, and the dependency cap downgrades a component
        # whose substrate is strained. Stubbing only the gateway probe left
        # the real host probe in place - and the host probe measures LOAD,
        # MEMORY and DISK. On a busy box (or a full disk) it reports
        # 'degraded', the cap downgrades the gateway, and this test became a
        # measurement of the machine's mood instead of a measurement of the
        # law. Stub the substrate too.
        out = _run(r"""
        const H = require('./lib/obs-health');
        const ok = ['healthy','degraded','failed','unknown','maintenance']
          .every(s => H.isState(s));
        const bad = ['fine','OK','up',null,undefined,7,''].every(s => !H.isState(s));
        console.log(ok && bad ? 'ok' : 'FAIL');
        """)
        self.assertEqual(out, "ok")


class TheLaw(unittest.TestCase):
    """Unknown is never presented as healthy."""

    def test_a_component_with_no_probe_is_unknown_not_healthy(self):
        """The inheritance trap: chat rests on gateway, gateway is healthy,
        chat must STILL be unknown until something measures it."""
        # The gateway probe is FORCED healthy rather than observed. The real
        # one rests on 'host', and under the pytest gate the box is genuinely
        # loaded — probeHost() then reports failed and the dependency cap
        # correctly downgrades gateway to degraded. Asserting the observed
        # value made this test a measurement of the machine's load instead of
        # a measurement of the law: it failed on the deploy box (2139 passed,
        # this one red) while passing locally. Stubbing gateway isolates the
        # only thing under test — that a GREEN parent does not paint its
        # probeless child green.
        out = _run(r"""
        const H = require('./lib/obs-health');
        const origGw = H.PROBES.gateway;
        const origHost = H.PROBES.host;
        H.PROBES.gateway = () => ({ state: 'healthy', detail: 'forced for this test' });
        H.PROBES.host = () => ({ state: 'healthy', detail: 'forced for this test' });
        (async () => {
          const r = await H.evaluate({});
          const by = Object.fromEntries(r.components.map(c => [c.id, c]));
          if (by.gateway.state !== 'healthy')
            throw new Error('gateway should be forced healthy, got ' + by.gateway.state);
          for (const id of ['chat','tools','tasks']) {
            const c = by[id];
            if (!c) throw new Error(id + ' missing from the map');
            if (c.has_probe) throw new Error(id + ' should have no probe yet');
            if (c.state !== 'unknown') throw new Error(id + ' reported ' + c.state);
            if (!/no probe/.test(c.detail)) throw new Error(id + ' does not say why');
          }
          H.PROBES.gateway = origGw;
          H.PROBES.host = origHost;
          console.log('ok');
        })().catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_a_probe_that_throws_is_unknown(self):
        """An exception is not evidence of health — and not evidence of
        failure either. It is evidence we could not ask."""
        out = _run(r"""
        const H = require('./lib/obs-health');
        const orig = H.PROBES.host;
        H.PROBES.host = () => { throw new Error('kaboom'); };
        (async () => {
          const r = await H.evaluate({});
          const ok = r.states.host === 'unknown';
          H.PROBES.host = orig;
          console.log(ok ? 'ok' : 'FAIL: ' + r.states.host);
        })().catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_an_illegal_state_is_never_coerced_to_healthy(self):
        out = _run(r"""
        const H = require('./lib/obs-health');
        const orig = H.PROBES.host;
        H.PROBES.host = () => ({ state: 'excellent', detail: 'x' });
        (async () => {
          const r = await H.evaluate({});
          const ok = r.states.host === 'unknown';
          H.PROBES.host = orig;
          console.log(ok ? 'ok' : 'FAIL: ' + r.states.host);
        })().catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_a_failed_dependency_caps_a_healthy_component(self):
        """The queue cannot be fine while its database is down. This is a
        FLOOR, not a fabrication: a component that measured its own failure
        keeps it; only an unqualified healthy is taken down a notch."""
        out = _run(r"""
        const H = require('./lib/obs-health');
        const orig = H.PROBES.database;
        H.PROBES.database = () => ({ state: 'failed', detail: 'down' });
        (async () => {
          const r = await H.evaluate({});
          const q = r.components.find(c => c.id === 'queue');
          const blocked = (q.blocked_by || []).map(b => b.id);
          const ok = blocked.includes('database')
            && q.state !== 'healthy'
            && r.states.database === 'failed';
          H.PROBES.database = orig;
          console.log(ok ? 'ok' : 'FAIL: ' + q.state + ' blocked=' + JSON.stringify(blocked));
        })().catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_no_pool_reads_unknown_with_a_reason(self):
        """Local-first is a legitimate configuration — but we still cannot
        measure a database that is not there, so it must never read healthy."""
        out = _run(r"""
        const H = require('./lib/obs-health');
        (async () => {
          const r = await H.probeDatabase(null);
          const ok = r.state === 'unknown' && /local-first/.test(r.detail);
          console.log(ok ? 'ok' : 'FAIL: ' + r.state);
        })().catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_a_database_error_is_failed_not_unknown(self):
        """A pool that answers 'connection refused' has MEASURED failure —
        downgrading it to unknown would hide the most useful signal there is."""
        out = _run(r"""
        const H = require('./lib/obs-health');
        const bad = { query: async () => { throw new Error('connection refused'); } };
        (async () => {
          const r = await H.probeDatabase(bad);
          const ok = r.state === 'failed' && /connection refused/.test(r.detail);
          console.log(ok ? 'ok' : 'FAIL: ' + r.state);
        })().catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")


class TheMap(unittest.TestCase):
    def test_the_registry_is_the_component_map(self):
        """The centre's map, as data: gateway over chat/tools/tasks over
        router/toolkit/queue, then orchestrator and the bees."""
        out = _run(r"""
        const H = require('./lib/obs-health');
        const ids = H.COMPONENTS.map(c => c.id);
        for (const need of ['host','database','redis','gateway','chat','tools',
                            'tasks','router','toolkit','queue','orchestrator','bees']) {
          if (!ids.includes(need)) throw new Error('missing component: ' + need);
        }
        // every declared dependency must be a real component — a dangling
        // edge is a lie about what would go down with what
        for (const c of H.COMPONENTS) {
          for (const d of c.depends_on) {
            if (!ids.includes(d)) throw new Error(c.id + ' depends on unknown ' + d);
          }
        }
        // and the shape the centre drew
        const by = Object.fromEntries(H.COMPONENTS.map(c => [c.id, c]));
        const has = (a, b) => by[a].depends_on.includes(b);
        if (!has('chat','gateway')) throw new Error('chat must rest on gateway');
        if (!has('chat','router')) throw new Error('chat must rest on router');
        if (!has('tasks','queue')) throw new Error('tasks must rest on queue');
        if (!has('bees','orchestrator')) throw new Error('bees must rest on orchestrator');
        console.log('ok');
        """)
        self.assertEqual(out, "ok")

    def test_counts_account_for_every_component(self):
        """An uncounted component is an invisible one."""
        out = _run(r"""
        const H = require('./lib/obs-health');
        (async () => {
          const r = await H.evaluate({});
          const total = Object.values(r.counts).reduce((a, b) => a + b, 0);
          const ok = total === r.components.length;
          console.log(ok ? 'ok' : 'FAIL: ' + total + ' vs ' + r.components.length);
        })().catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_every_component_reports_why(self):
        """A coloured dot nobody can argue with is a decoration — the same
        rule as the source tooltips on the page."""
        out = _run(r"""
        const H = require('./lib/obs-health');
        (async () => {
          const r = await H.evaluate({});
          for (const c of r.components) {
            if (typeof c.detail !== 'string' || !c.detail.length)
              throw new Error(c.id + ' has no explanation');
            if (!c.what) throw new Error(c.id + ' does not say what it is');
          }
          console.log('ok');
        })().catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")


class TheDoor(unittest.TestCase):
    def test_the_system_door_exists_and_states_the_law(self):
        src = ROUTES.read_text(encoding="utf-8")
        self.assertIn("router.get('/system'", src)
        self.assertIn("obsHealth.evaluate", src, "the door must call the evaluator")
        self.assertIn("unknown is never healthy", src,
                      "the door must carry the law in its own words")

    def test_the_manifest_advertises_system(self):
        src = ROUTES.read_text(encoding="utf-8")
        self.assertIn("id: 'system'", src)
        self.assertIn("is HIVV healthy", src)

    def test_no_eval_and_no_secret(self):
        for f in (HEALTH, ROUTES):
            src = f.read_text(encoding="utf-8")
            self.assertNotIn("eval(", src, f"{f.name} must not eval")
            self.assertNotRegex(
                src, r"(api[_-]?key|password|secret)\s*=\s*['\"]",
                f"{f.name} must not carry a literal credential")


if __name__ == "__main__":
    unittest.main()
