#!/usr/bin/env python3
"""tests/test_observatory.py — HIVV-OBSERVATORY (HIVV_OBSERVATORY_PLAN.md).

The observatory is a READ-ONLY page over EXISTING endpoints, so what gates
it is exactly the set of laws the plan declares:

  law 1  numbers are DECLARED (data-hivv-stat) or rendered from a fetch
         payload through the null helper (no data -> em dash, never 0);
         no Math.random anywhere (the command-center chart lesson)
  law 2  ONE nav: the page loads hivv-nav.js and the inventory lists
         /observatory.html (nav.test.js also pins this — belt and braces)
  law 4  local libs only: every <script src> is same-origin (/js/ /lib/) —
         no CDN tag may appear (CSP blocks it; a blocked script is a dead
         chart) — and the local Chart.js file must actually EXIST
  law 5  every endpoint the page fetches must exist in api/routes (a
         dashboard that fetches a door nobody mounts renders permanent
         dashes)
  law 6  read-only: no mutating method anywhere in observatory.js
  law 7  one shared tick registry + Observatory exported on window (the
         hivv-dashboard dead-button lesson: handlers must not be trapped
         in a closure)

No network, no browser, no $HOME writes — the checks are source-level plus
one node run of the null helper (pytest is the deploy gate).
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
PAGE = REPO / "public_html" / "observatory" / "index.html"   # served at /observatory/
STUB = REPO / "public_html" / "observatory.html"            # redirect stub -> /observatory/
JS = REPO / "public_html" / "js" / "observatory.js"
NAV = REPO / "public_html" / "js" / "hivv-nav.js"


def _page() -> str:
    assert PAGE.exists(), "public_html/observatory.html is missing"
    return PAGE.read_text(encoding="utf-8")


def _js() -> str:
    assert JS.exists(), "public_html/js/observatory.js is missing"
    return JS.read_text(encoding="utf-8")


class ObservatoryPage(unittest.TestCase):
    def test_loads_the_shared_nav_and_starts_the_page(self):
        src = _page()
        self.assertIn('/js/hivv-nav.js', src, "law 2: the ONE nav, never a hand-written one")
        self.assertIn('/js/hivv-live.js', src, "law 1: the ONE stats binding")
        self.assertIn('/js/observatory.js', src)
        self.assertIn('Observatory.start()', src)
        # script ORDER: the lib must load before the call that uses it
        self.assertLess(src.index('/js/observatory.js'),
                        src.index('Observatory.start()'),
                        "observatory.js must load before start() runs")
        self.assertLess(src.index('/lib/chartjs/chart.umd.min.js'),
                        src.index('/js/observatory.js'),
                        "Chart global must exist before the page logic loads")

    def test_no_cdn_scripts_law_4(self):
        for src_attr in re.findall(r'<script[^>]+src="([^"]+)"', _page()):
            self.assertTrue(src_attr.startswith('/') or src_attr.startswith('./'),
                            f"law 4: off-origin script tag: {src_attr}")
            self.assertNotIn('http', src_attr)

    def test_the_local_chart_lib_actually_exists(self):
        # a reference to a file that is not shipped is a dead chart on every page
        self.assertTrue((REPO / "public_html" / "lib" / "chartjs" / "chart.umd.min.js").exists())
        self.assertTrue((REPO / "public_html" / "js" / "hivv-live.js").exists())

    def test_vitals_are_declared_not_typed(self):
        """law 1: block A carries data-hivv-stat bindings; a typed count
        (data-hivv-default=0) would be the site's old lie reborn."""
        src = _page()
        binds = re.findall(r'data-hivv-stat="([^"]+)"', src)
        self.assertGreaterEqual(len(binds), 8, "the vitals row binds the stats endpoint")
        for path in ("bees.online", "performance.requests_today", "honey.total",
                     "gateway.uptime_seconds"):
            self.assertIn(path, binds, f"{path} must be declared, never typed")
        self.assertNotIn('data-hivv-default="0"', src,
                         "no data -> em dash; a 0 fallback invents a measurement")
        for b in binds:
            self.assertIn('data-hivv-format=', src, f"{b} must declare a format")

    def test_knowledge_panel_section_and_tiles_exist(self):
        src = _page()
        self.assertIn('id="obs-knowledge"', src)
        for tile in ("obs-k-total", "obs-k-verified", "obs-k-decisions",
                     "obs-k-commitments"):
            self.assertIn(tile, src, f"knowledge tile {tile} missing")
        self.assertIn('id="obs-mind-topic-list"', src)

    def test_every_panel_header_carries_its_source_law_5(self):
        # source tooltips: each section states where its numbers come from
        sections = re.findall(r'<section[^>]*title="(source: [^"]+)"', _page())
        self.assertGreaterEqual(len(sections), 5,
                                "each panel names its source endpoint in a tooltip")
        joined = " ".join(sections)
        for api in ("/api/hivv/stats", "/api/hive/timeline", "/api/guard/overview",
                    "/api/pulse/", "/api/hive/leaderboard"):
            self.assertIn(api, joined, f"panel source tooltip must cite {api}")

    def test_read_only_footer_tells_the_truth(self):
        src = _page()
        self.assertIn("every number on this page was measured", src)
        self.assertIn("read-only", src)


class ObservatoryJs(unittest.TestCase):
    def test_exported_on_window_law_7(self):
        src = _js()
        self.assertIn('global.Observatory = {', src)
        self.assertIn('start,', src)
        # the dead-button lesson: inline handlers must reach the export
        self.assertIn('_helpers', src)

    def test_no_fabricated_numbers(self):
        """law 1 (the command-center Math.random chart): nothing on a
        measured page may invent a value."""
        self.assertNotIn('Math.random', _js())

    def test_read_only_law_6(self):
        src = _js()
        for verb in ("method: 'POST'", 'method: "POST"', "method: 'PUT'",
                     "method: 'PATCH'", "method: 'DELETE'", "method: 'DELETE'"):
            self.assertNotIn(verb, src, f"law 6: the page must never {verb}")
        self.assertNotIn(".send(", src)
        self.assertNotIn("body:", src)

    def test_shared_tick_registry_pauses_when_hidden(self):
        src = _js()
        self.assertIn("visibilitychange", src, "law 7: pause polling on a hidden tab")
        self.assertIn("BUCKETS", src, "one tick per interval bucket, not per panel")

    def test_operator_gated_endpoints_request_the_public_projection(self):
        """law 3, shipped form: request the projection you HAVE credentials
        for — a first request that always 401/403s for non-loopback visitors
        is a console error every refresh cycle (found live: guard 401 x3,
        slo 403 x2 in the user's console). No operator credential exists in
        a browser here, there is nothing to upgrade to, and both panels
        render the same fields either way."""
        src = _js()
        self.assertIn("'/api/guard/overview?view=public'", src,
                      "guard must be requested public from the start")
        self.assertIn("'/api/telemetry/slo?view=public'", src,
                      "slo must be requested public from the start")
        # and the bare operator defaults must NEVER be fetched
        self.assertNotIn("add('/api/guard/overview'", src)
        self.assertNotIn("add('/api/telemetry/slo'", src)
        # the retry machinery is gone with it — no dead fallback paths
        self.assertNotIn("panelDegraded", src)
        self.assertNotIn("entry.fallback", src)

    def test_no_failed_request_in_the_registry_law_3(self):
        """Every registered URL must be one an anonymous visitor can fetch
        with 200 — the console is part of the product."""
        src = _js()
        urls = re.findall(r"add\('(/api/[^']+)'", src)
        self.assertGreaterEqual(len(urls), 10, "the registry should be full")
        for u in urls:
            self.assertNotIn("guard/overview'", u + "'")  # bare default
            self.assertNotIn("telemetry/slo'", u + "'")    # bare default

    def test_null_law_helper_via_node(self):
        """num(null) -> em dash; num(0) -> 0 (no data and measured zero are
        different truths) — run for real, not by reading the source."""
        script = r"""
        global.window = {};
        global.document = { addEventListener(){}, getElementById(){ return null; },
                            querySelector(){ return null; } };
        require('%s');
        const h = global.window.Observatory._helpers;
        console.log(JSON.stringify([h.num(null), h.num(undefined), h.num(NaN),
                                    h.num(0), h.num(1234), h.compact(null), h.pct(null)]));
        """ % str(JS).replace("\\", "/")
        env = dict(os.environ)
        proc = subprocess.run(["node", "-e", script], capture_output=True,
                              text=True, timeout=60, env=env)
        self.assertEqual(proc.returncode, 0, proc.stderr[-1500:])
        out = json.loads(proc.stdout.strip())
        self.assertEqual(out[0], "—", "no data renders an em dash")
        self.assertEqual(out[1], "—")
        self.assertEqual(out[2], "—")
        self.assertEqual(out[3], "0", "a MEASURED zero is still zero")
        self.assertEqual(out[4], "1,234")
        self.assertEqual(out[5], "—")
        self.assertEqual(out[6], "—")


class EndpointsExist(unittest.TestCase):
    """law 5: every URL the page fetches must exist in api/routes."""

    ROUTE_FILES = {
        "hive": "honey-routes.js", "hivv": "honey-routes.js",
        "guard": "guard-routes.js", "control": "control-routes.js",
        "telemetry": "telemetry-routes.js", "pulse": "pulse-routes.js",
        "memory": "memory-routes.js", "mind": "mind-routes.js",
    }

    def _extract_urls(self):
        urls = set(re.findall(r"['\"](/api/[^'\"\s]+)['\"]", _js()))
        # strip query strings -> path segments
        out = set()
        for u in urls:
            out.add(u.split("?")[0])
        return sorted(out)

    def test_every_fetched_endpoint_is_defined_in_its_route_file(self):
        for url in self._extract_urls():
            parts = url.strip("/").split("/")   # api, <mount>, <handler...>
            self.assertGreaterEqual(len(parts), 3, f"unexpected url shape: {url}")
            mount, handler = parts[1], parts[2]
            route_file = self.ROUTE_FILES.get(mount)
            self.assertIsNotNone(route_file, f"no route file known for /api/{mount}")
            src = (REPO / "api" / "routes" / route_file).read_text(encoding="utf-8")
            # two mount styles exist: app.use('/api/x', R) with routes '/y'
            # (honey/guard/…), and app.use('/api', R) with routes '/x/y' (mind)
            candidates = [f"/{handler}", f"/{mount}/{handler}"]
            found = any(
                re.search(rf"router\.(get|post)\(['\"]{re.escape(c)}['\"]", src)
                for c in candidates)
            self.assertTrue(
                found,
                f"{url} is fetched by the page but {route_file} defines neither "
                f"{' nor '.join(candidates)}")

    def test_knowledge_panel_endpoints_exist(self):
        """O3: the page also fetches HIVV-MEMORY and HIVV-MIND doors."""
        urls = self._extract_urls()
        for url in ("/api/memory/stats", "/api/mind/cards", "/api/mind/topics"):
            self.assertIn(url, urls, f"the knowledge panel must fetch {url}")
        memory = (REPO / "api" / "routes" / "memory-routes.js").read_text(encoding="utf-8")
        self.assertIn("router.get('/stats'", memory)
        mind = (REPO / "api" / "routes" / "mind-routes.js").read_text(encoding="utf-8")
        self.assertIn("router.get('/mind/cards'", mind)
        self.assertIn("router.get('/mind/topics'", mind)

    def test_stats_binding_endpoint_is_served(self):
        honey = (REPO / "api" / "routes" / "honey-routes.js").read_text(encoding="utf-8")
        self.assertIn("router.get('/stats'", honey)
        server = (REPO / "api" / "server.js").read_text(encoding="utf-8")
        self.assertIn("app.use('/api/hivv', HoneyRoutes)", server)
        self.assertIn("app.use('/api/hive', HoneyRoutes)", server)


class NavInventory(unittest.TestCase):
    def test_inventory_lists_the_page_at_the_directory_url(self):
        """The canonical URL is /observatory/ — the directory page, listed
        under the All-pages panel (GROUPS), never the redirect stub."""
        src = NAV.read_text(encoding="utf-8")
        self.assertIn("href: '/observatory/'", src)
        self.assertIn("Observatory", src)
        self.assertNotIn("href: '/observatory.html'",
                         src, "stubs are never listed — the TARGET is")

    def test_nav_component_is_the_only_nav(self):
        self.assertNotIn("<nav", _page().lower().replace("<navy", ""))


class RedirectStub(unittest.TestCase):
    """The old URL keeps working: /observatory.html bounces to /observatory/."""

    def test_stub_exists_and_redirects(self):
        self.assertTrue(STUB.exists(), "the redirect stub is missing")
        src = STUB.read_text(encoding="utf-8")
        self.assertIn("url=/observatory/", src)
        self.assertIn("location.replace('/observatory/')", src)

    def test_stub_is_registered_as_a_stub_in_nav_test(self):
        # nav.test.js skips REDIRECT_STUBS when demanding every page be
        # listed — without this entry the stub would fail that suite
        nav_test = (REPO / "api" / "tests" / "nav.test.js").read_text(encoding="utf-8")
        self.assertIn("'observatory.html'", nav_test)

    def test_directory_page_is_the_real_one(self):
        # the moved page is the full observatory, not a stub
        src = _page()
        self.assertIn("Observatory.start()", src)
        self.assertIn('id="obs-knowledge"', src)


if __name__ == "__main__":
    unittest.main()
