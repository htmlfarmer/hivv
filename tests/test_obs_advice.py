#!/usr/bin/env python3
"""tests/test_obs_advice.py — CENTER-8: the recommendation engine.

HIVV_OBSERVATORY_PLAN §8 phase 8 ("intelligent operations") + §10.

WHAT MAKES A RECOMMENDATION SAFE — three laws, all pinned here:

  1. ADVISORY, NEVER A VERDICT. §10: the judgement questions must be
     "advisory with reasons, never a verdict — a low-confidence signal
     routes to a HUMAN, it does not block." So the engine must have NO
     WRITE PATH: nothing in it can approve, deny, dismiss or deploy. The
     proof is structural — assert the module contains no mutating verb and
     exposes no function that takes an action.

  2. EVERY FINDING CARRIES ITS SOURCE. §0 law 5: a finding nobody can
     trace is a decoration. Each entry must name the endpoint that produced
     it AND the raw value, so the claim can be argued with.

  3. null IS NO DATA. A source that did not answer contributes NO finding —
     it never becomes "everything is fine." Silence is not reassurance, and
     a broken source must not be mistaken for a healthy one.

Plus the phase-8 item-9 honesty: post-deploy verification reports
`baseline: null` with the reason, because a true before/after needs a
recorded baseline and inventing one would be a lie.

No network, no browser, no $HOME writes. JS runs under `node -e`.
"""
from __future__ import annotations

import os
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
ADVICE = REPO / "api" / "lib" / "obs-advice.js"
ROUTES = REPO / "api" / "routes" / "observatory-routes.js"


def _run(js: str) -> str:
    env = dict(os.environ)
    env["HIVV_DB_REQUIRED"] = "0"
    proc = subprocess.run(["node", "-e", js], capture_output=True, text=True,
                          timeout=90, env=env, cwd=str(REPO / "api"))
    assert proc.returncode == 0, proc.stderr[-2000:]
    return proc.stdout.strip()


class NoWritePath(unittest.TestCase):
    """Law 1: advisory, never a verdict."""

    def test_the_module_cannot_mutate_anything(self):
        src = ADVICE.read_text(encoding="utf-8")
        for verb in ("method: 'POST'", 'method: "POST"', "method: 'PUT'",
                     "method: 'PATCH'", "method: 'DELETE'",
                     "decideGrant", "approve(", "deny(", "dismiss(",
                     "merge(", ".send(", "body:"):
            self.assertNotIn(verb, src,
                             f"the advice engine must never expose {verb}")

    def test_every_action_is_a_deep_link_never_a_verb(self):
        """An action is where a HUMAN goes. If any carried an HTTP method
        or a function name, the advisory line would be a lie."""
        out = _run(r"""
        const A = require('./lib/obs-advice');
        A.advise({}).then((r) => {
          for (const f of r.findings) {
            if (!f.action) continue;
            if (f.action.method) throw new Error(f.id + ' action carries a method');
            if (typeof f.action.href !== 'string' || !f.action.href.startsWith('/'))
              throw new Error(f.id + ' action is not a same-origin link: ' + f.action.href);
          }
          console.log('ok');
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_the_law_travels_with_the_answer(self):
        """A consumer that forgets what it is holding is how an advisory
        becomes a verdict."""
        out = _run(r"""
        const A = require('./lib/obs-advice');
        A.advise({}).then((r) => {
          if (!/advisory only/.test(r.law)) throw new Error('missing law: ' + r.law);
          if (!/never an action/.test(r.law)) throw new Error('law is vague');
          console.log('ok');
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")


class Evidence(unittest.TestCase):
    """Law 2: every finding carries its source and raw value."""

    def test_every_finding_names_a_source_and_a_value(self):
        out = _run(r"""
        const A = require('./lib/obs-advice');
        A.advise({}).then((r) => {
          for (const f of r.findings) {
            if (!f.id || !f.kind) throw new Error('finding without id/kind');
            if (typeof f.finding !== 'string' || !f.finding.length)
              throw new Error(f.id + ' has no statement of the problem');
            if (typeof f.recommendation !== 'string' || !f.recommendation.length)
              throw new Error(f.id + ' has advice but no reason');
            if (!Array.isArray(f.evidence) || !f.evidence.length)
              throw new Error(f.id + ' has NO evidence — a decoration');
            for (const e of f.evidence) {
              if (!e.source || e.value === undefined)
                throw new Error(f.id + ' evidence missing source/value: ' + JSON.stringify(e));
            }
          }
          console.log('ok:' + r.findings.length);
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertTrue(out.startswith("ok"), out)

    def test_findings_are_sorted_worst_first(self):
        out = _run(r"""
        const A = require('./lib/obs-advice');
        const rank = { critical: 0, warn: 1, info: 2 };
        A.advise({}).then((r) => {
          const sev = r.findings.map(f => rank[f.severity] ?? 3);
          for (let i = 1; i < sev.length; i++) {
            if (sev[i] < sev[i - 1]) throw new Error('not sorted: ' + JSON.stringify(sev));
          }
          console.log('ok');
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_counts_agree_with_the_list(self):
        out = _run(r"""
        const A = require('./lib/obs-advice');
        A.advise({}).then((r) => {
          const c = r.counts;
          const total = c.critical + c.warn + c.info;
          if (total !== r.findings.length)
            throw new Error(total + ' vs ' + r.findings.length);
          console.log('ok');
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")


class NoDataIsNotGoodNews(unittest.TestCase):
    """Law 3: a source that cannot answer contributes NO finding — it never
    becomes 'everything is fine', and it never throws."""

    def test_a_dead_source_yields_no_finding_and_no_throw(self):
        out = _run(r"""
        const A = require('./lib/obs-advice');
        const tel = require('./lib/telemetry');
        const guard = require('./lib/guard');
        const policy = require('./lib/policy');
        const pulse = require('./lib/hivv-pulse');
        // break every source at once
        tel.slo = () => { throw new Error('dead'); };
        tel.histogramsList = () => { throw new Error('dead'); };
        guard.overview = async () => { throw new Error('dead'); };
        policy.pendingCount = async () => { throw new Error('dead'); };
        pulse.state = () => { throw new Error('dead'); };
        pulse.schedule = () => { throw new Error('dead'); };
        A.advise({}).then((r) => {
          if (r.ok !== true) throw new Error('a dead source must not fail the door');
          if (r.findings.length !== 0)
            throw new Error('a dead source produced findings: ' + JSON.stringify(r.findings));
          console.log('ok');
        }).catch(e => { console.error('THREW: ' + e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_pending_minus_one_is_no_data_not_a_finding(self):
        """-1 is pendingCount's error sentinel. Reporting it would invent a
        count; treating it as '0 pending' would invent a health."""
        out = _run(r"""
        const A = require('./lib/obs-advice');
        const policy = require('./lib/policy');
        policy.pendingCount = async () => -1;
        A.advise({}).then((r) => {
          const hit = r.findings.find(f => f.id === 'policy.pending_grants');
          if (hit) throw new Error('an error sentinel became a finding');
          console.log('ok');
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_zero_pending_is_nothing_to_say(self):
        out = _run(r"""
        const A = require('./lib/obs-advice');
        const policy = require('./lib/policy');
        policy.pendingCount = async () => 0;
        A.advise({}).then((r) => {
          const hit = r.findings.find(f => f.id === 'policy.pending_grants');
          if (hit) throw new Error('nothing pending should produce no finding');
          console.log('ok');
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")

    def test_no_fleet_is_no_finding_not_a_panic(self):
        out = _run(r"""
        const A = require('./lib/obs-advice');
        A.advise({ orchestrator: null }).then((r) => {
          const hit = r.findings.find(f => f.id === 'fleet.offline');
          if (hit) throw new Error('no roster must not read as bees offline');
          console.log('ok');
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")


class PostDeployVerification(unittest.TestCase):
    """Phase 8, §10 item 9 — the one nobody builds."""

    def test_it_reports_no_baseline_rather_than_inventing_one(self):
        out = _run(r"""
        const A = require('./lib/obs-advice');
        A.advise({}).then((r) => {
          const v = r.verification;
          if (!v) throw new Error('no verification block');
          if (v.baseline !== null)
            throw new Error('a baseline was invented: ' + v.baseline);
          if (!/no pre-deploy baseline/.test(v.baseline_note || ''))
            throw new Error('it must say WHY there is no baseline');
          if (!/measured vs SLO target/.test(v.basis))
            throw new Error('it must say what it compared instead');
          console.log('ok');
        }).catch(e => { console.error(e.message); process.exit(1); });
        """)
        self.assertEqual(out, "ok")


class TheDoor(unittest.TestCase):
    def test_the_recommendations_door_exists_and_is_advisory(self):
        src = ROUTES.read_text(encoding="utf-8")
        self.assertIn("router.get('/recommendations'", src)
        self.assertIn("obs-advice", src)
        self.assertIn("advisory", src)

    def test_the_door_has_no_write_path(self):
        src = ROUTES.read_text(encoding="utf-8")
        # the door itself: no mutating verb anywhere in this file's handlers
        self.assertNotIn("router.post(", src, "observatory doors are GET only")
        self.assertNotIn("router.put(", src)
        self.assertNotIn("router.delete(", src)

    def test_manifest_advertises_it(self):
        src = ROUTES.read_text(encoding="utf-8")
        self.assertIn("id: 'recommendations'", src)

    def test_no_eval_and_no_secret(self):
        for f in (ADVICE, ROUTES):
            src = f.read_text(encoding="utf-8")
            self.assertNotIn("eval(", src, f"{f.name} must not eval")
            self.assertNotRegex(src, r"(api[_-]?key|password|secret)\s*=\s*['\"]",
                                f"{f.name} must not carry a literal credential")


if __name__ == "__main__":
    unittest.main()
