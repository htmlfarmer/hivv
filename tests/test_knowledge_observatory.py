#!/usr/bin/env python3
"""tests/test_knowledge_observatory.py — the CROSS-CUTTING laws of
HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md §0/§10, pinned where the deploy gate
lives (pytest), because a law nobody's test defends is a preference.

  1. PREDICTIONS NEVER AUTHORIZE — policy.js imports none of the eval
     surfaces, and the eval doors are GET-only. An advisory number must
     not be able to reach the gate; the gate must not be able to read one.
  2. NO WRITE-ONLY STORES — hivv_mem_feedback has a reader that produces
     an aggregate with n (the K1.9 law; the store's founding bug was an
     INSERT and no query anywhere in the repo).
  3. EVAL NUMBERS CARRY n — settleStats reports rate=null at n=0, never a
     confident 0 (law 2), and the edge never writes the router's metric
     names (two emitters, one name = a corrupted SLO).
  4. THE REGISTRY'S LAW LINE rides its payload — predictions inform, never
     authorize, said out loud where a reader will see it.

No network, no $HOME writes, no database.
"""
import json
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
API = REPO / "api"


def _node(script: str):
    proc = subprocess.run(
        ["node", "-e", script],
        cwd=str(API), capture_output=True, text=True, timeout=60,
    )
    if proc.returncode != 0:
        raise AssertionError(f"node failed ({proc.returncode}): {proc.stderr[-2000:]}")
    out = proc.stdout.strip()
    if not out:
        raise AssertionError("node produced no output")
    return json.loads(out)


def _strip_comments(src: str) -> str:
    src = re.sub(r"/\*[\s\S]*?\*/", "", src)
    return re.sub(r"(^|[^:])//.*$", r"\1", src, flags=re.M)


class PredictionsNeverAuthorize(unittest.TestCase):
    """Plan §0 law 1. The GUARD law, applied to every eval surface this
    plan introduced — enforced by source scan, not by hope."""

    # Every module that PRODUCES an advisory number.
    EVAL_SURFACES = [
        "obs-advice", "obs-correlate", "obs-deps", "graph",
        "match", "hivv-net", "hivv-pulse", "guard",
        "eval-runs", "eval-grade", "model-board",
    ]

    def test_policy_imports_no_eval_surface(self):
        src = _strip_comments((API / "lib" / "policy.js").read_text())
        for mod in self.EVAL_SURFACES:
            self.assertNotIn(
                f"require('./{mod}')", src,
                f"policy.js must never import {mod} — a prediction that can "
                "reach the gate has become an authorization",
            )
        # and the gate never NAMES them either (a dynamic require would)
        for mod in self.EVAL_SURFACES:
            self.assertNotIn(f"'{mod}'", src, f"policy.js must not even name {mod}")

    def test_eval_doors_are_get_only(self):
        # A POST would be an action surface; these observe.
        for route_file, doors in [
            ("routes/observatory-routes.js", ["/models", "/intelligence", "/improve"]),
            ("routes/match-routes.js", ["/match/settle-stats", "/match/retrieval-eval"]),
            ("routes/pulse-routes.js", ["/backtest"]),
            ("routes/guard-routes.js", ["/dismiss-stats"]),
        ]:
            src = (API / route_file).read_text()
            for door in doors:
                # find the handler for this door and assert it registers GET
                pat = re.compile(
                    r"router\.(get|post|put|delete)\(\s*'" + re.escape(door) + r"'")
                m = pat.search(src)
                self.assertIsNotNone(m, f"{route_file} must register {door}")
                self.assertEqual(m.group(1), "get",
                                 f"{door} must be GET — eval doors observe, never act")

    def test_the_registry_states_the_law(self):
        src = (API / "routes" / "observatory-routes.js").read_text()
        self.assertIn("predictions inform, never authorize", src,
                      "the /models payload carries its law where a reader sees it")


class NoWriteOnlyStores(unittest.TestCase):
    """Plan §0 law 3 — hivv_mem_feedback's founding bug was an INSERT with
    no query anywhere in the repo."""

    def test_the_feedback_store_has_a_reader_that_aggregates(self):
        src = (API / "lib" / "hivv-mem.js").read_text()
        # a SELECT over the table (the reader)…
        self.assertRegex(src, r"SELECT[\s\S]{0,400}FROM hivv_mem_feedback",
                         "hivv_mem_feedback must have a SELECT — a reader, not just an INSERT")
        # …that produces the aggregate stats() publishes
        self.assertIn("feedback", src)
        self.assertIn("rate:", src, "the reader computes a rate, not just a count")

    def test_the_local_store_reader_exists_too(self):
        # the file-backed twin must answer the same question
        src = (API / "lib" / "hivv-mem.js").read_text()
        self.assertIn("_countFeedback", src, "the write path counts")
        self.assertIn("mem.feedback", src, "the local path reads what it wrote")

    def test_stats_carries_feedback_n_and_null_rate(self):
        out = _node(r"""
process.env.HIVV_DATA_DIR = require('os').tmpdir() + '/hivv-mem-pytest-' + Date.now();
const mem = require('./lib/hivv-mem');
(async () => {
  mem.init(null);
  const empty = await mem.stats({ scopes: [], admin: false });
  console.log(JSON.stringify({
    has_feedback: !!(empty.feedback),
    n: empty.feedback && empty.feedback.n,
    rate: empty.feedback ? empty.feedback.rate : 'MISSING',
    health: !!empty.health,
  }));
})().catch((e) => { console.error(e); process.exit(1); });
""")
        self.assertTrue(out["has_feedback"], "stats() publishes the feedback block")
        self.assertEqual(out["n"], 0, "no feedback yet is a measured 0 of n")
        self.assertIsNone(out["rate"], "rate at n=0 is NULL — never a confident 0")
        self.assertTrue(out["health"], "the K2.3 health block rides too")


class EvalNumbersCarryN(unittest.TestCase):
    """Plan §0 law 2, at the two aggregates that started the plan."""

    def test_settle_stats_null_rate_at_zero(self):
        out = _node(r"""
process.env.HIVV_DATA_DIR = require('os').tmpdir() + '/hivv-match-pytest-' + Date.now();
const match = require('./lib/match');
(async () => {
  match.init(null);
  const s = await match.settleStats({ days: 7 });
  console.log(JSON.stringify({ ok: s.ok, n: s.n, rate: s.rate,
                               has_n: 'n' in s, pending: s.pending }));
})().catch((e) => { console.error(e); process.exit(1); });
""")
        self.assertTrue(out["ok"])
        self.assertTrue(out["has_n"], "settleStats carries n")
        self.assertIsNone(out["rate"], "nothing settled → null rate, not 0")
        self.assertEqual(out["n"], 0)

    def test_the_edge_never_writes_the_routers_metric_names(self):
        # Two emitters sharing requests_total/request_duration_ms would
        # either be invisible to the SLO or become the series it reads
        # (telemetry's lookups are exact label-key matches).
        src = _strip_comments((API / "lib" / "edge.js").read_text())
        self.assertNotIn("counter('requests_total'", src,
                         "the edge must not write the router's counter")
        self.assertNotIn("histogram('request_duration_ms'", src,
                         "the edge must not write the router's histogram")
        self.assertIn("http_requests_total", src, "the edge has its own names")


if __name__ == "__main__":
    unittest.main()
