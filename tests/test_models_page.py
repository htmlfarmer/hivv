#!/usr/bin/env python3
"""tests/test_models_page.py — the MODELS hub (/models/).

The page is a discovery hub over EIGHT public doors plus six route dry-runs,
and pytest IS the deploy gate — so the laws it keeps have to live here, not
only in the node suite (api/tests/models-page.test.js runs the maths for
real; this file is what a deploy actually executes).

  law  ONE nav: the page loads hivv-nav.js and carries no <nav> element;
       the inventory lists /models/ as the MODELS section door AND as an
       item in the 🧠 MODELS panel group.
  law  local libs only: every <script src> and <link href> is same-origin,
       and the Chart.js file it references actually ships.
  law  no inline handler: no on*= attribute in the page or its composer —
       data-* plus ONE delegated listener (the database.html lesson).
  law  the fitness score is PRINTED: formula, six weights summing to 1.00,
       and the unknown-is-neutral law stated on the page.
  law  unknown is never 0: a model with no measurements scores 50, and the
       comparison is capped at 10 models — enforced, not hinted.
  law  console law: every door the composer fetches answers an anonymous
       caller, and the provenance door is asked for view=public.
  law  the new /api/provenance/by-model door returns AGGREGATES ONLY and
       degrades instead of 500ing.

No network, no browser, no $HOME writes.
"""
from __future__ import annotations

import json
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PUBLIC = REPO / "public_html"
PAGE = PUBLIC / "models" / "index.html"
JS = PUBLIC / "js" / "models.js"
NAV = PUBLIC / "js" / "hivv-nav.js"

PUBLIC_DOORS = {
    "/api/models",
    "/api/free/models",
    "/api/partner/models",
    "/api/control/nodes",
    "/api/hive/perf",
    "/api/control/costs/summary",
    "/api/provenance/by-model",
    "/v1/free/observatory/models",
    "/api/capabilities/route/dry-run",
    "/api/eval/board",
}


def _page() -> str:
    assert PAGE.exists(), "public_html/models/index.html is missing"
    return PAGE.read_text(encoding="utf-8")


def _js() -> str:
    assert JS.exists(), "public_html/js/models.js is missing"
    return JS.read_text(encoding="utf-8")


def _node(body: str) -> dict:
    """Run a body against the REAL composer and return its JSON result."""
    script = (
        "global.window = {};"
        + "require(" + json.dumps(str(JS)) + ");"
        + "const H = global.window.ModelsHub._helpers;"
        + "let out;"
        + "try { out = (function () {" + body + "})(); }"
        + "catch (e) { out = { __err: String((e && e.stack) || e) }; }"
        + "Promise.resolve(out).then("
        + "  (v) => console.log(JSON.stringify(v)),"
        + "  (e) => console.log(JSON.stringify({ __err: String((e && e.stack) || e) })));"
    )
    proc = subprocess.run(["node", "-e", script], capture_output=True,
                          text=True, timeout=120, cwd=str(REPO))
    assert proc.returncode == 0, proc.stderr[-2000:]
    out = json.loads(proc.stdout.strip().splitlines()[-1])
    assert "__err" not in out, "the composer threw: " + str(out.get("__err"))
    return out


class Page(unittest.TestCase):
    def test_loads_the_shared_nav_and_no_handwritten_nav(self):
        src = _page()
        self.assertIn("/js/hivv-nav.js", src)
        self.assertNotIn("<nav", src.lower().replace("<navy", ""),
                         "hivv-nav.js renders the one nav; the HTML must not")
        self.assertIn("/js/hivv-live.js", src, "the KPI strip uses the ONE binding")
        self.assertIn("ModelsHub.start()", src)
        self.assertLess(src.index("/js/models.js"), src.index("ModelsHub.start()"),
                        "models.js must load before the call that uses it")
        self.assertLess(src.index("/lib/chartjs/chart.umd.min.js"),
                        src.index("/js/models.js"),
                        "the Chart global must exist before the page logic loads")

    def test_every_panel_header_names_its_source(self):
        titles = re.findall(r'<section[^>]*title="(source: [^"]+)"', _page())
        self.assertGreaterEqual(len(titles), 3, "each panel names its doors")
        joined = " ".join(titles)
        for api in ("/api/models", "/api/free/models", "/api/hive/perf",
                    "/api/provenance/by-model", "/api/capabilities/route/dry-run"):
            self.assertIn(api, joined, "a panel source tooltip must cite " + api)

    def test_no_off_origin_script_or_link(self):
        src = _page()
        for attr in re.findall(r'<script[^>]+src="([^"]+)"', src):
            self.assertTrue(attr.startswith("/") or attr.startswith("./"),
                            "off-origin script: " + attr)
            self.assertNotIn("http", attr, "CDN script: " + attr)
        for attr in re.findall(r'<link[^>]+href="([^"]+)"', src):
            self.assertNotIn("http", attr, "off-origin stylesheet: " + attr)
        self.assertTrue((PUBLIC / "lib" / "chartjs" / "chart.umd.min.js").exists())
        self.assertTrue((PUBLIC / "js" / "hivv-live.js").exists())

    def test_no_inline_handler_in_page_or_composer(self):
        handler = re.compile(r"(?<![\w-])on[a-z]+\s*=\s*[\"']")
        for name, text in (("models/index.html", _page()), ("js/models.js", _js())):
            for i, line in enumerate(text.splitlines(), 1):
                s = line.strip()
                if s.startswith(("//", "*", "/*", "<!--", "#")):
                    continue
                self.assertIsNone(handler.search(line),
                                  "%s:%d builds an inline handler: %s" % (name, i, s[:120]))
        src = _js()
        self.assertIn("addEventListener('click', onGridClick)", src,
                      "ONE delegated listener on the grid")
        self.assertIn("data-md-toggle", src)
        self.assertIn("data-md-compare", src)

    def test_links_resolve_and_doors_are_allowlisted(self):
        refs = re.findall(r'(?:href|src)="([^"]+)"', _page())
        self.assertGreaterEqual(len(refs), 6)
        for ref in refs:
            if ref.startswith("#") or re.match(r"https?://", ref):
                continue
            if ref.startswith(("/api/", "/v1/")):
                self.assertIn(ref.split("?")[0], PUBLIC_DOORS,
                              "page links a door outside the allowlist: " + ref)
                continue
            clean = re.split(r"[?#]", ref)[0].lstrip("/")
            direct = PUBLIC / clean
            ok = (direct.is_file()
                  or (PUBLIC / (clean + ".html")).is_file()
                  or (direct / "index.html").is_file())
            self.assertTrue(ok, "dead link on /models/: " + ref)


class NavInventory(unittest.TestCase):
    def test_the_section_door_points_at_the_hub(self):
        src = NAV.read_text(encoding="utf-8")
        block = re.search(r"var SECTIONS = \[([\s\S]*?)\];", src)
        self.assertTrue(block, "SECTIONS must exist")
        m = re.search(r"\{ href: '([^']+)',[^}]*label: 'MODELS'", block.group(1))
        self.assertTrue(m, "the MODELS section must exist")
        self.assertEqual(m.group(1), "/models/")

    def test_the_panel_group_lists_the_hub_and_keeps_free_pools(self):
        src = NAV.read_text(encoding="utf-8")
        g = re.search(r"title: '🧠 MODELS',[\s\S]*?items: \[([\s\S]*?)\n      \]", src)
        self.assertTrue(g, "the 🧠 MODELS panel group must exist")
        self.assertIn("href: '/models/'", g.group(1))
        self.assertIn("href: '/free-pools/'", g.group(1),
                      "only the section door moved — free-pools stays listed")


class FitnessScore(unittest.TestCase):
    def test_formula_and_weights_are_printed(self):
        src = _page()
        self.assertIn("score = 100 · Σ(wᵢ · fᵢ) / Σ(wᵢ)", src)
        self.assertIn('id="md-weights"', src)
        self.assertIn("NEUTRAL 0.5", src)
        self.assertRegex(src, re.compile("coverage", re.I))

    def test_weights_sum_to_one_and_run_for_real(self):
        out = _node("return { w: H.FITNESS.weights, v: H.FITNESS.version,"
                    " f: H.FITNESS.formula, m: H.MAX_COMPARE, n: H.NEUTRAL };")
        self.assertEqual(sorted(out["w"]),
                         ["capability", "context", "cost", "latency",
                          "reliability", "speed"])
        self.assertAlmostEqual(sum(out["w"].values()), 1.0, places=9)
        self.assertEqual(out["v"], "v1")
        self.assertEqual(out["f"], "score = 100 · Σ(wᵢ · fᵢ) / Σ(wᵢ)")
        self.assertEqual(out["m"], 10)
        self.assertEqual(out["n"], 0.5)

    def test_unknown_is_neutral_never_zero(self):
        out = _node(
            'const g = { key: "g", name: "g", provider: null, bees: [],'
            ' partnerSource: null, perf: null, workload: null, pool: null,'
            ' cost: { kind: "unknown", f: H.NEUTRAL, label: null, source: null },'
            ' ctx: null, ctxSource: null, fc: null, vision: null,'
            ' reasoning: null, coding: null };'
            "const s = H.fitness(g);"
            "return { score: s.score,"
            " known: s.components.filter((c) => c.known).length,"
            " fs: s.components.map((c) => c.f),"
            " cs: s.components.map((c) => c.contribution),"
            " num0: H.num(0), numNull: H.num(null), numNaN: H.num(NaN) };")
        self.assertEqual(out["known"], 0)
        self.assertEqual(out["score"], 50, "no data is NEUTRAL, never 0")
        self.assertTrue(all(f == 0.5 for f in out["fs"]))
        self.assertTrue(all(c > 0 for c in out["cs"]),
                        "absence must never contribute 0")
        self.assertEqual(out["num0"], "0", "a MEASURED zero still prints 0")
        self.assertEqual(out["numNull"], "—")
        self.assertEqual(out["numNaN"], "—")

    def test_comparison_is_capped_at_ten(self):
        src = _js()
        self.assertRegex(src, re.compile(r"var MAX_COMPARE = 10;"))
        self.assertIn("state.compare.length >= MAX_COMPARE", src)
        self.assertIn("capped at ", src)
        out = _node("return { max: H.MAX_COMPARE,"
                    " labels: H.ROWS.map((r) => r.label),"
                    ' bench: H.ROWS.find((r) => r.label === "Coding benchmark").get({}) };')
        self.assertEqual(out["max"], 10)
        for need in ("Fitness score", "Response latency", "Time to first token",
                     "Tokens / second", "Success rate", "Context capacity",
                     "Cost per 1M tokens", "Tool-call success",
                     "Coding benchmark", "HIVV workload"):
            self.assertTrue(any(need in x for x in out["labels"]),
                            "comparison row missing: " + need)
        self.assertEqual(out["bench"]["v"], "—",
                         "no coding benchmark is recorded — say so, never invent one")


class ConsoleLaw(unittest.TestCase):
    def test_only_public_doors_are_fetched(self):
        src = _js()
        urls = set(re.findall("['\"](/api/[a-z0-9/-]+|/v1/[a-z0-9/-]+)['\"]", src))
        self.assertGreaterEqual(len(urls), 8, "the composer must fetch real doors")
        for u in sorted(urls):
            self.assertIn(u.rstrip("/"), PUBLIC_DOORS,
                          "not on the public allowlist: " + u)
        self.assertIn("/api/provenance/by-model?view=public", src,
                      "the ledger's default view is operator — ask for public")
        for gated in ("/api/guard/overview", "/api/telemetry/slo",
                      "/api/provenance/requests", "/api/control/logs",
                      "/api/control/incidents"):
            self.assertNotIn(gated, src, "never fetch an operator-only door: " + gated)

    def test_read_only_and_no_fabricated_measurement(self):
        src = _js()
        for verb in ("method: 'POST'", 'method: "POST"', "method: 'PUT'",
                     "method: 'PATCH'", "method: 'DELETE'"):
            self.assertNotIn(verb, src, "the page must never " + verb)
        self.assertNotIn(".send(", src)
        self.assertNotIn("body:", src)
        self.assertNotIn("Math.random", src,
                         "Math.random must never appear where a measurement flows")


class ByModelDoor(unittest.TestCase):
    def test_aggregates_only_and_never_projects_an_identity(self):
        lib = (REPO / "api" / "lib" / "request-provenance.js").read_text(encoding="utf-8")
        at = lib.index("async function byModel")
        fn = lib[at:lib.index("module.exports", at)]
        self.assertGreater(len(fn), 400)
        self.assertRegex(fn, re.compile(r"GROUP BY model"))
        for leak in ("principal", "user_id", "anonymous_visitor_id",
                     "ip_address", "answered_by_node", "request_sha256"):
            self.assertNotIn(leak, fn, "byModel() must never project " + leak)
        self.assertRegex(fn, re.compile(r"avg\(ttfb_ms\)"))
        self.assertNotRegex(fn, re.compile(r"COALESCE\(avg\(ttfb_ms\)"),
                            "a null average stays null — 0 would invent a measurement")
        self.assertNotRegex(fn, re.compile(r"COALESCE\(avg\(tokens_per_sec\)"))

    def test_the_route_degrades_instead_of_500ing(self):
        routes = (REPO / "api" / "routes" / "provenance-routes.js").read_text(
            encoding="utf-8")
        at = routes.index("router.get('/by-model'")
        body = routes[at:routes.index("\n});", at)]
        self.assertIn("resolveView", body, "resolve the audience like every sibling")
        self.assertIn("absent", body,
                      "a box with no database degrades to rows: [] with a reason")
        self.assertNotIn("status(500)", body, "never 500 on a dead source")


class Assembly(unittest.TestCase):
    FIXTURE = {
        "catalog": [
            {"id": "gpt-4o", "provider": "openai", "name": "GPT-4o",
             "function_calling": True, "context_window": 128000,
             "model_size": "~20B", "speed": "~150 t/s",
             "description": "flagship vision + code model", "vision": True},
            {"id": "mystery", "provider": None, "name": "Mystery",
             "function_calling": None, "context_window": 0,
             "model_size": None, "speed": None, "description": "", "vision": False},
        ],
        "registry": [
            {"id": "qwen-test", "provider_id": "qwen", "display_name": "Qwen Test",
             "context_length": 32768, "max_output_tokens": 8192,
             "tool_calling": True, "vision": False, "streaming": True,
             "capabilities": ["reasoning", "coding"], "modality": "text",
             "license": "Apache-2.0", "quality": 9, "access_type": "free",
             "privacy_tier": "opt_in"},
        ],
        "partner": [
            {"id": "vllm", "owned_by": "vllm", "source": "local",
             "display_name": "vLLM", "context_window": None,
             "license_hint": None, "open": None},
            {"id": "/x/gemma-4-E2B-it-Q4_K_M.gguf", "owned_by": "llamacpp",
             "source": "local", "display_name": "llamacpp @ 8090",
             "context_window": None,
             "license_hint": "Gemma Terms (NOT OSI-open)", "open": False},
        ],
        "nodes": [
            {"name": "ashy", "status": "online",
             "local_models": [{"provider": "llama.cpp:8090",
                               "model": "gemma-4-E2B-it-Q4_K_M.gguf",
                               "loaded": True, "port": 8090,
                               "ctx_slot": 16384, "slots": 4}]},
            {"name": "gone", "status": "offline", "local_models": []},
        ],
        "perf": [
            {"node_id": "ashy", "model": "gemma-4-E2B-it-Q4_K_M",
             "via": "direct", "ewma_tps": 41.7, "ewma_latency_ms": 6363,
             "ewma_ttfb_ms": 0, "samples": 100, "ok_count": 97,
             "err_count": 3, "updated_at": "2026-12-01T00:00:00Z"},
        ],
        "unitPrices": {"openai": {"input": 2.5, "output": 10},
                       "general": {"input": 0.5, "output": 2}},
        "workload": [
            {"model": "gemma-4-E2B-it-Q4_K_M", "requests": 100,
             "successes": 97, "failures": 3, "avg_duration_ms": "1500",
             "avg_ttfb_ms": None, "avg_tokens_per_sec": "41.7",
             "tool_requests": 4, "tool_successes": 3,
             "input_tokens": "1000", "output_tokens": "50",
             "cost_usd": "0.0000000000",
             "last_success_at": "2026-12-01T00:00:00Z"},
        ],
        "pools": [],
        "dryruns": {"balanced": {"direct": [
            {"node": "ashy", "model": "gemma-4-E2B-it-Q4_K_M", "score": 70}]}},
        "cloudByMode": {"balanced": ["openai"]},
    }

    def test_every_card_renders_without_leaking(self):
        out = _node(
            "const d = " + json.dumps(self.FIXTURE) + ";"
            "const models = H.build(d);"
            "const bad = [];"
            "for (const m of models) {"
            "  let c, t;"
            '  try { c = H.cardHtml(m); } catch (e) { bad.push(m.key + " card"); continue; }'
            "  if (/undefined|NaN|\\[object Object\\]/.test(c)) bad.push(m.key + ' card');"
            '  try { t = H.detailHtml(m); } catch (e) { bad.push(m.key + " detail"); continue; }'
            "  if (/undefined|NaN|\\[object Object\\]/.test(t)) bad.push(m.key + ' detail');"
            "}"
            'const by = (k) => models.find((m) => m.key === k);'
            'const s = by("gemma-4-e2b-it-q4_k_m");'
            'const p = by("gpt-4o");'
            "return { n: models.length, bad,"
            " keys: models.map((m) => m.key).sort(),"
            " served: { ctx: s.ctx, ctxSrc: s.ctxSource, src: s.partnerSource,"
            "  cost: s.cost.kind, ttft: s.perf && s.perf.ttft,"
            "  modes: s.modes.map((x) => x.mode + ':' + x.kind) },"
            " priced: { cost: p.cost.kind, f: p.cost.f, cloud: p.cloudOk } };")
        self.assertEqual(out["bad"], [], "cards that leak: " + str(out["bad"]))
        self.assertNotIn("vllm", out["keys"],
                         "a provider name must never become a model card")
        self.assertIn("gemma-4-e2b-it-q4_k_m", out["keys"])
        self.assertIn("qwen-test", out["keys"])
        self.assertEqual(out["served"]["ctx"], 16384, "a bee ctx_slot beats a list")
        self.assertEqual(out["served"]["ctxSrc"], "bee ctx_slot")
        self.assertEqual(out["served"]["src"], "local")
        self.assertEqual(out["served"]["cost"], "donated")
        self.assertIsNone(out["served"]["ttft"],
                          "ttfb_ms 0 means never measured — null, not 0")
        self.assertIn("balanced:ranked", out["served"]["modes"])
        self.assertFalse(any(m.startswith("private") for m in out["served"]["modes"]),
                         "only balanced was run — an absent mode is absent")
        self.assertEqual(out["priced"]["cost"], "priced")
        self.assertTrue(0 < out["priced"]["f"] < 1)
        self.assertTrue(out["priced"]["cloud"])

    def test_a_hostile_model_name_cannot_break_the_markup(self):
        out = _node(
            'const evil = H.build({ catalog: [{ id: "x" + String.fromCharCode(34)'
            ' + "><img src=x onerror=alert(1)>", name: "<script>bad</script>",'
            ' provider: "p" }] });'
            "const h = H.cardHtml(evil[0]);"
            'return { script: h.includes("<script>"), img: h.includes("<img>"),'
            ' amp: h.includes("&quot;") };')
        self.assertFalse(out["script"], "the name must be escaped")
        self.assertFalse(out["img"], "the attribute must be escaped")
        self.assertTrue(out["amp"], "quotes become entities")


if __name__ == "__main__":
    unittest.main()
