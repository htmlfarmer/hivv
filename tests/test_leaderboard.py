"""tests/test_leaderboard.py — THE AI LEADERBOARD (hivv.org/leaderboard/).

Nine honest rankings of the hive's AIs, built in api/lib/leaderboard.js and
served at GET /api/hive/ai-leaderboard, rendered by
public_html/leaderboard/index.html.

pytest is the deploy gate (node --test never runs there), so the JS laws
below ride through `node -e` — the same pattern as test_mind.py /
test_hivv_net.py. What we pin:

  the nine categories      every promised category exists, in order, each
                           with a title, question, method and source
  the no-fabrication law   builders compute from inputs; Math.random and
                           typed totals appear nowhere
  the anti-fluke law       min-sample thresholds actually filter (a 1-sample
                           row never tops a board)
  the honesty law          an empty source yields rows:[] + a note that says
                           what would fill it — never a zero, never a fake row
  the evidence law         every rendered row carries rank/subject/display/why
  the mount                the route exists in honey-routes.js and the page
                           fetches THAT endpoint
  the page                 title, shared nav, no bespoke <nav>, XSS escape
"""

import json
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
API = REPO / "api"
LIB = API / "lib" / "leaderboard.js"
ROUTES = API / "routes" / "honey-routes.js"
PAGE = REPO / "public_html" / "leaderboard" / "index.html"
NAV = REPO / "public_html" / "js" / "hivv-nav.js"


def _node(script: str) -> dict:
    """Run a node snippet in api/ and parse its JSON stdout."""
    proc = subprocess.run(
        ["node", "-e", script],
        cwd=str(API), capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, f"node failed: {proc.stderr[:800]}"
    return json.loads(proc.stdout)


def _lib_call(expr: str) -> dict:
    return _node(f"const lb = require('./lib/leaderboard'); console.log(JSON.stringify({expr}));")


class Categories(unittest.TestCase):
    """The nine promised categories exist, each with its study material."""

    def test_all_nine_categories_in_order(self):
        out = _lib_call("lb.build({})")
        keys = [c["key"] for c in out["categories"]]
        self.assertEqual(keys, [
            "fastest", "reliable", "reviewer", "researcher", "tooluser",
            "reasoning", "value", "localmodel", "collaborative",
        ])

    def test_every_category_states_method_and_source(self):
        out = _lib_call("lb.build({})")
        for c in out["categories"]:
            self.assertTrue(c["title"], c["key"])
            self.assertTrue(c["question"], c["key"])
            self.assertGreater(len(c["method"]), 40,
                               f"{c['key']} must explain HOW it measures")
            self.assertTrue(c["source"], f"{c['key']} must cite its source")

    def test_empty_input_is_a_note_not_a_zero(self):
        """law 3: no data → rows [] + a note saying what would fill it."""
        out = _lib_call("lb.build({})")
        for c in out["categories"]:
            self.assertEqual(c["rows"], [], c["key"])
            self.assertTrue(c["note"], f"{c['key']} must carry an empty-state note")
            self.assertGreater(len(c["note"]), 15, c["key"])


class AntiFluke(unittest.TestCase):
    """law 4: thresholds filter — a lucky 1-sample row never tops a board."""

    def test_fastest_ignores_thin_samples(self):
        out = _lib_call("""lb.fastest([
            {node_id:'lucky', model:'m', via:'direct', ewma_tps:999, samples:1, ok_count:1, err_count:0},
            {node_id:'steady', model:'m', via:'direct', ewma_tps:50, samples:200, ok_count:199, err_count:1}
        ])""")
        self.assertEqual([r["subject"] for r in out["rows"]], ["steady"])
        self.assertIsNone(out["note"], "a populated category carries no empty-state note")

    def test_fastest_prefers_direct_over_relay(self):
        out = _lib_call("""lb.fastest([
            {node_id:'nat', model:'m', via:'relay', ewma_tps:500, samples:100, ok_count:100, err_count:0},
            {node_id:'lan', model:'m', via:'direct', ewma_tps:50, samples:100, ok_count:100, err_count:0}
        ])""")
        self.assertEqual([r["subject"] for r in out["rows"]], ["lan"])

    def test_reliable_requires_attempts(self):
        out = _lib_call("""lb.reliable([
            {node_id:'newbee', model:'m', via:'direct', samples:1, ok_count:1, err_count:0},
            {node_id:'veteran', model:'m', via:'direct', samples:60, ok_count:59, err_count:1}
        ], null)""")
        self.assertEqual([r["subject"] for r in out["rows"]], ["veteran"])

    def test_local_model_groups_normalized_names_and_skips_aliases(self):
        out = _lib_call("""lb.localModels([
            {node_id:'a', model:'/home/x/models/gemma-4-E2B-it-Q4_K_M.gguf', via:'direct',
             ewma_tps:50, samples:100, ok_count:99, err_count:1},
            {node_id:'b', model:'gemma-4-E2B-it-Q4_K_M', via:'direct',
             ewma_tps:50, samples:100, ok_count:99, err_count:1},
            {node_id:'c', model:'auto', via:'direct',
             ewma_tps:900, samples:100, ok_count:100, err_count:0}
        ])""")
        self.assertEqual(len(out["rows"]), 1, "path + bare name must group as one model")
        self.assertEqual(out["rows"][0]["subject"], "gemma-4-E2B-it-Q4_K_M")
        self.assertEqual(out["rows"][0]["detail"], "on 2 bees")

    def test_reviewer_merges_confirm_rounds_and_skips_fixtures(self):
        # 10 decisive votes clear MIN_REVIEW_VOTES; "(confirm)" merges into
        # the same brain; the "e2e" brain and __fixture__ nodes never rank.
        out = _lib_call("""lb.codeReviewers([
            {node_id:'real', action:'applied', votes:
                Array.from({length: 9}, (_, i) =>
                    ({brain:'bee:x/gemma', verdict:'ok', ms:100 + i}))
                .concat([
                    {brain:'bee:x/gemma (confirm)', verdict:'ok', ms:120},
                    {brain:'e2e', verdict:'ok', ms:10},
                    {brain:'bee:x/gemma', verdict:null, ms:50}
                ])},
            {node_id:'__ghost__', action:'applied', votes:
                Array.from({length: 20}, () =>
                    ({brain:'bee:y/gemma', verdict:'ok', ms:10}))}
        ])""")
        self.assertEqual(len(out["rows"]), 1)
        self.assertEqual(out["rows"][0]["subject"], "bee:x/gemma")
        self.assertEqual(out["rows"][0]["value"], 100.0)
        self.assertIn("10/10", out["rows"][0]["why"])


class Honesty(unittest.TestCase):
    """law 5: nothing is fabricated — no randomness, no typed totals."""

    def test_no_random_anywhere(self):
        # strip comments first: the header docstring NAMES the law
        src = "\n".join(
            ln for ln in LIB.read_text().splitlines()
            if not ln.lstrip().startswith("//"))
        self.assertNotIn("Math.random", src,
                         "a leaderboard must be deterministic, not lucky")

    def test_value_free_ranks_above_priced(self):
        out = _lib_call("""lb.value({
            'paid':   {requests: 100, successes: 100, total_cost_usd: '1.00'},
            'donated':{requests: 50,  successes: 50,  total_cost_usd: '0'}
        })""")
        self.assertEqual([r["subject"] for r in out["rows"]], ["donated", "paid"])
        self.assertEqual(out["rows"][0]["display"], "free")

    def test_value_ignores_thin_success_counts(self):
        out = _lib_call("""lb.value({
            'tiny': {requests: 3, successes: 3, total_cost_usd: '0'},
            'big':  {requests: 40, successes: 40, total_cost_usd: '0'}
        })""")
        self.assertEqual([r["subject"] for r in out["rows"]], ["big"])

    def test_researcher_needs_web_tools(self):
        out = _lib_call("""lb.researchers([
            {node: 'thinker', requests: 50, ok: 50, tools: new Set(['calculator']),
             research: 0, researchOk: 0, researchTools: new Set()},
            {node: 'goatsee', requests: 5, ok: 4, tools: new Set(['web_search']),
             research: 4, researchOk: 3, researchTools: new Set(['web_search'])}
        ])""")
        self.assertEqual([r["subject"] for r in out["rows"]], ["goatsee"])
        self.assertIn("3/4", out["rows"][0]["why"])

    def test_broken_source_degrades_one_category_not_the_board(self):
        # samples that throw in one builder must not kill the other eight
        out = _node("""
          const lb = require('./lib/leaderboard');
          const bad = { get length() { throw new Error('boom'); } };
          const out = lb.build({ samples: [null, undefined, 42, 'x'] });
          console.log(JSON.stringify({ n: out.categories.length, ok: out.ok }));
        """)
        self.assertEqual(out["n"], 9)
        self.assertEqual(out["ok"], True)


class Evidence(unittest.TestCase):
    """law 2: every rendered row carries the evidence behind its rank."""

    def test_sample_fastest_row_shape(self):
        out = _lib_call("""lb.fastest([
            {node_id:'m', model:'qwen', via:'direct', ewma_tps:65.5,
             ewma_ttfb_ms:1837, samples:11409, ok_count:10075, err_count:1334}
        ])""")
        row = out["rows"][0]
        for k in ("rank", "subject", "detail", "value", "display", "why"):
            self.assertIn(k, row)
        self.assertIn("11409", row["why"], "sample count must be visible")
        self.assertIn("88.3%", row["why"], "ok rate must be visible")
        self.assertIn("1837", row["why"], "ttfb must be visible")

    def test_ttfb_null_when_never_measured(self):
        out = _lib_call("""lb.fastest([
            {node_id:'m', model:'qwen', via:'direct', ewma_tps:40,
             ewma_ttfb_ms:0, samples:50, ok_count:50, err_count:0}
        ])""")
        self.assertNotIn("first token", out["rows"][0]["why"],
                         "an unmeasured TTFT must not print as 0 ms")


class Mount(unittest.TestCase):
    """The route exists and the page fetches THAT endpoint."""

    def test_route_is_mounted_in_honey_routes(self):
        src = ROUTES.read_text()
        self.assertIn("require('../lib/leaderboard')", src)
        self.assertIn("router.get('/ai-leaderboard'", src)

    def test_page_fetches_the_endpoint(self):
        src = PAGE.read_text()
        self.assertIn("/api/hive/ai-leaderboard", src)

    def test_page_degrades_honestly_on_fetch_failure(self):
        src = PAGE.read_text()
        # a failed fetch says so — it never leaves stale numbers on screen
        self.assertIn("could not be loaded", src)


class Page(unittest.TestCase):
    """The page itself: identity, the shared nav, and XSS safety."""

    def test_title_present(self):
        # FILE_INDEX takes an HTML file's description from <title>
        self.assertRegex(PAGE.read_text(), r"<title>.{10,}</title>")

    def test_loads_the_shared_nav_and_no_bespoke_nav(self):
        src = PAGE.read_text()
        self.assertIn("/js/hivv-nav.js", src)
        self.assertIsNone(re.search(r"<nav\b", src, re.I),
                          "pages must not carry a hand-written nav")

    def test_nav_inventory_lists_the_leaderboard(self):
        src = NAV.read_text()
        self.assertIn("href: '/leaderboard/'", src)

    def test_live_bindings_load_the_binding(self):
        src = PAGE.read_text()
        if "data-hivv-stat=" in src:
            self.assertIn("/js/hivv-live.js", src,
                          "data-hivv-stat pages must load hivv-live.js")

    def test_row_content_is_escaped_before_dom(self):
        # node names and model strings come from other people's machines
        src = PAGE.read_text()
        self.assertIn("function esc(", src)
        for field in ("r.subject", "r.display", "r.why", "r.detail"):
            self.assertIn(f"esc({field})", src,
                          f"{field} must be escaped before it touches the DOM")


if __name__ == "__main__":
    unittest.main()
