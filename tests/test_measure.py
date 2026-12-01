#!/usr/bin/env python3
"""tests/test_measure.py — the Observatory's MEASURE door and the telemetry
behind it (HIVV_OBSERVATORY_PLAN.md section 8 phase 2).

MEASURE adds no new measurement engine: it is the window onto the ones the
hive already takes. So what gates it is (a) the four recording points that
feed it, (b) the two-window law — in-process counters that reset on restart
beside durable provenance rows, both NAMED — and (c) the null law at the
gate itself: a limit the enforcement cannot read is a wall, not a limit.

The checks are source-level plus one real node run of the quota gate
(pytest is the deploy gate — the JS laws ride node -e, the way
test_observatory.py runs the null helper).

No network, no browser, no $HOME writes.
"""
from __future__ import annotations

import json
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PAGE = REPO / "public_html" / "observatory" / "index.html"
JS = REPO / "public_html" / "js" / "observatory.js"
ROUTES = REPO / "api" / "routes" / "observatory-routes.js"
SERVER = REPO / "api" / "server.js"


def _node(script: str) -> dict:
    """Run a node snippet and parse its JSON stdout (stderr carries the
    library's own noise — a null pool logs, and that is fine)."""
    proc = subprocess.run(["node", "-e", script], capture_output=True,
                          text=True, timeout=60, cwd=str(REPO))
    assert proc.returncode == 0, proc.stderr[-2000:]
    return json.loads(proc.stdout.strip().splitlines()[-1])


class QuotaGate(unittest.TestCase):
    """Quota consumption starts at the gate: the defaults must be complete
    and READABLE, or enforcement is a coin flip."""

    def test_every_quota_default_is_a_number_and_the_gate_allows_clean_users(self):
        """The requestsPerMonth NaN regression, run for real.

        defaultLimits had no requestsPerMonth, so limits.requestsPerMonth
        was undefined for every user without a user_quotas row,
        Math.max(0, undefined - n) was NaN, and the allowed test
        (remaining > 0 for every window) came out false — every logged-in
        user without a quota row was permanently quota-blocked on /v1/chat.
        A limit that cannot be read is not a limit; it is a wall.
        """
        script = """
        const { RateLimiter } = require(%s);
        const rl = new RateLimiter(null);   // local-first: no pool at all
        rl.checkLimit('somebody').then((r) => {
          const keys = ['requestsPerHour', 'requestsPerDay', 'requestsPerMonth',
                        'tokensPerHour', 'tokensPerDay', 'tokensPerMonth'];
          console.log(JSON.stringify({
            allowed: r.allowed,
            finite: keys.every((k) => Number.isFinite(r.limits[k])),
            month: r.limits.requestsPerMonth,
            remainingFinite: Number.isFinite(r.remaining.requestsPerMonth),
          }));
        });
        """ % json.dumps(str(REPO / "api" / "lib" / "rate-limiter.js"))
        out = _node(script)
        self.assertTrue(out["finite"],
                        "every default limit must be a number, got " + str(out))
        self.assertTrue(out["remainingFinite"],
                        "remaining.requestsPerMonth must not be NaN")
        self.assertTrue(out["allowed"],
                        "a user with no usage must be allowed — NaN blocked them")
        self.assertGreater(out["month"], 0)

    def test_the_panel_reads_the_same_object_the_gate_reads(self):
        """One source of truth: the Observatory quota block must be built
        from RateLimiter.DEFAULT_LIMITS, not a second typed copy."""
        routes = ROUTES.read_text(encoding="utf-8")
        self.assertIn("RateLimiter.DEFAULT_LIMITS", routes,
                      "the door must read the gate's own defaults")
        limiter = (REPO / "api" / "lib" / "rate-limiter.js").read_text(encoding="utf-8")
        self.assertIn("static DEFAULT_LIMITS", limiter)

    def test_the_quota_rejection_is_counted_where_it_is_refused(self):
        """A rejection the gate actually enforced is recorded AT the
        refusal — reconstructed counters drift from the truth."""
        src = SERVER.read_text(encoding="utf-8")
        self.assertIn("quota_rejections_total", src,
                      "the quota429 must record a counter")
        i = src.index("type: 'quota_exceeded'")
        window = src[max(0, i - 800):i]
        self.assertIn("quota_rejections_total", window,
                      "record at the moment of refusal, not elsewhere")


class RecordingPoints(unittest.TestCase):
    """The four places MEASURE's numbers come from must actually record."""

    def test_ttft_is_a_distribution_not_just_an_ewma(self):
        """TTFT had an EWMA per bee (routing reads it) but no distribution —
        no p50, no p95, nothing a panel could show as a wait. Both
        streaming paths must record ttft_ms, and only from a GENUINE first
        token: a non-stream reply has no first token, and folding it in
        would measure the wait under a name that overstates it."""
        src = (REPO / "api" / "lib" / "router.js").read_text(encoding="utf-8")
        self.assertGreaterEqual(
            src.count("histogram('ttft_ms'"), 2,
            "direct bee AND provider-key streaming paths both record TTFT")
        self.assertGreaterEqual(
            src.count("firstTokenAt ? firstTokenAt - startTime : 0"), 2,
            "TTFT comes from the first-token timestamp, never from duration")

    def test_relay_jobs_feed_the_availability_slo(self):
        """relay.availability has named relay_jobs_total since it shipped
        and nothing ever recorded it — the SLO read 'unknown' forever. The
        recording must follow the SLO convention telemetry.test.js pins:
        a bare total plus a status:'error' failure companion."""
        src = (REPO / "api" / "lib" / "relay.js").read_text(encoding="utf-8")
        self.assertIn("relay_jobs_total", src)
        self.assertIn("_relayCount({})", src, "the accepted total (bare series)")
        self.assertIn("status: error ? 'error' : 'ok'", src,
                      "completion outcomes split ok/error")
        self.assertIn("reason: 'expired'", src,
                      "an expired job is a relay that did NOT serve")
        tel = (REPO / "api" / "lib" / "telemetry.js").read_text(encoding="utf-8")
        self.assertIn("'relay_jobs_total'", tel, "the SLO still names this metric")

    def test_the_durable_window_carries_percentiles_without_inventing_zero(self):
        """The in-process histograms reset on every restart; the provenance
        window is the durable half. NO COALESCE on the percentiles: an
        empty window must stay null (no data), never a measured 0."""
        src = (REPO / "api" / "lib" / "request-provenance.js").read_text(encoding="utf-8")
        self.assertIn("percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms)", src)
        self.assertIn("percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)", src)
        self.assertIn("percentile_cont(0.95) WITHIN GROUP (ORDER BY ttfb_ms)", src)
        self.assertNotIn("COALESCE(percentile_cont", src,
                         "coalescing a percentile to 0 would fake an instant wait")


class DoorAndPage(unittest.TestCase):
    """The manifest, the door, and the page stay wired together."""

    def test_the_manifest_promises_measure_and_the_door_answers_it(self):
        routes = ROUTES.read_text(encoding="utf-8")
        self.assertIn("id: 'measure'", routes, "the manifest entry exists")
        self.assertIn("router.get('/measure'", routes, "the door exists")
        # count INSIDE the measure route — the other doors' sources would
        # make a whole-file count pass without measuring this one
        body = routes[routes.index("router.get('/measure'"):]
        self.assertGreaterEqual(
            body.count("source(sources, '"), 6,
            "each measuring stick is a wrapped source (law 9)")

    def test_the_page_wires_the_measure_tab_and_names_every_panel_source(self):
        page = PAGE.read_text(encoding="utf-8")
        js = JS.read_text(encoding="utf-8")
        self.assertIn('data-tab="measure"', page, "the tab exists")
        self.assertIn('data-panel="measure"', page, "the panel exists")
        self.assertIn("measure: 'measure'", js, "TAB_DOOR maps it to its door")
        self.assertIn("add('/api/observatory/measure'", js,
                      "the registry polls the door (law 3: a public door only)")
        self.assertIn("function renderMeasure", js)

        blocks = re.findall(
            r'<section class="obs-panel[^"]*" id="obs-measure-[^"]*"[^>]*>', page,
            re.S)
        self.assertEqual(len(blocks), 7, "seven measure panels, got "
                         + str(len(blocks)))
        for b in blocks:
            self.assertIn('title="source: /api/observatory/measure', b,
                          "law 5: every panel header names its source — " + b[:90])

    def test_measure_never_fetches_an_operator_endpoint(self):
        """The console law (PR #68): the page asks its door; the door
        assembles. No telemetry/guard/provenance/quota URL may appear here."""
        js = JS.read_text(encoding="utf-8")
        for gated in ("/api/telemetry/", "/api/provenance", "/api/guard/",
                      "/api/quota"):
            self.assertNotIn(gated, js, "law 3: never fetch " + gated)


if __name__ == "__main__":
    unittest.main()
