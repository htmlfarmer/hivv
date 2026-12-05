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
# The page lives at public_html/observatory/index.html so the site serves it
# at /observatory/ (Caddy try_files), matching /map/ and /live/. The old
# path stays alive as a redirect stub (nav law: stubs are never listed).
PAGE = REPO / "public_html" / "observatory" / "index.html"   # served at /observatory/
STUB = REPO / "public_html" / "observatory.html"            # redirect stub -> /observatory/
JS = REPO / "public_html" / "js" / "observatory.js"
NAV = REPO / "public_html" / "js" / "hivv-nav.js"
ROUTES = REPO / "api" / "routes" / "observatory-routes.js"


def _page() -> str:
    assert PAGE.exists(), "public_html/observatory/index.html is missing"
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
        """law 3, door form — same guarantee the shipped form made, stronger.

        The shipped form asked for `?view=public` explicitly, because the
        page used to fetch guard/slo itself and a bare default 401'd for
        every non-loopback visitor (found live: guard 401 x3, slo 403 x2 in
        the console). Under the door architecture the page never reaches an
        operator endpoint AT ALL — it asks a /api/observatory/* door, and
        those doors only ever assemble public projections (plan §0 law 8).
        So there is nothing to upgrade to and nothing to suppress: the
        console stays clean because the page cannot touch a gated door."""
        src = _js()
        for gated in ("/api/guard/overview", "/api/telemetry/slo",
                      "/api/control/incidents"):
            self.assertNotIn(gated, src,
                             "law 8: never fetch " + gated + " directly")
        # the retry machinery is gone with it — no dead fallback paths
        self.assertNotIn("panelDegraded", src)
        self.assertNotIn("entry.fallback", src)
        # …and it does ask the doors instead
        self.assertIn("/api/observatory/understand", src)

    def test_no_failed_request_in_the_registry_law_3(self):
        """Every registered URL must be one an anonymous visitor can fetch
        with 200 — the console is part of the product.

        Under the door architecture that collapses to a single check worth
        more than the old one: the registry holds exactly the capability
        doors, and a door is public by construction, so NO registered URL
        can 401. One entry per capability — five, not ten."""
        src = _js()
        urls = re.findall(r"add\('(/api/[^']+)'", src)
        self.assertGreaterEqual(len(urls), 5, "one door per capability")
        for u in urls:
            self.assertTrue(u.startswith("/api/observatory/"),
                            "the registry must hold only public doors: " + u)
        self.assertNotIn("guard/overview", src)
        self.assertNotIn("telemetry/slo", src)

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
        # the five capability doors (HIVV_OBSERVATORY_PLAN §2)
        "observatory": "observatory-routes.js",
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
        """O3: the page is wired to HIVV-MEMORY and HIVV-MIND.

        When O3 shipped, the page fetched /api/memory/stats, /api/mind/cards
        and /api/mind/topics itself. The five-capability rework routes every
        panel through ONE door per capability (HIVV_OBSERVATORY_PLAN §2), so
        the guarantee moves with it: the page asks the UNDERSTAND door, and
        that door reads the memory and mind LIBS. Checking the old URLs in
        the page would pin a second copy of the assembly the plan exists to
        prevent — so what is asserted is the same end-to-end wiring, one hop
        further along.
        """
        js = _js()
        self.assertIn("/api/observatory/understand", js,
                      "the page must ask the UNDERSTAND door for knowledge")
        routes = ROUTES.read_text(encoding="utf-8")
        self.assertIn("mem.stats(", routes, "the door must read HIVV-MEMORY")
        self.assertIn("mind.list(", routes, "the door must read MIND cards")
        self.assertIn("mind.topics(", routes, "the door must read MIND topics")
        # …and the doors underneath must still exist.
        memory = (REPO / "api" / "routes" / "memory-routes.js").read_text(encoding="utf-8")
        self.assertIn("router.get('/stats'", memory)
        mind = (REPO / "api" / "routes" / "mind-routes.js").read_text(encoding="utf-8")
        self.assertIn("router.get('/mind/cards'", mind)
        self.assertIn("router.get('/mind/topics'", mind)

    def test_understand_door_keeps_memory_identity_law(self):
        """Memory law 2 rides the door: scopes are resolved PER REQUEST from
        the caller's verified identity, never frozen at boot — otherwise a
        signed-in reader would lose their own records, or (worse) a cached
        scope set could hand one visitor another's."""
        routes = ROUTES.read_text(encoding="utf-8")
        self.assertIn("_scopesOf(req)", routes,
                      "scopes must be resolved per request")
        self.assertIn("keyScopesOf", routes, "the verified-scope resolver is injected")
        self.assertIn("mem.stats({ scopes", routes, "memory stats take the caller's scopes")
        # an anonymous caller must still be able to reach the door at all
        self.assertIn("return []", routes, "no resolver -> empty scopes, never a widening")

    def test_stats_binding_endpoint_is_served(self):
        honey = (REPO / "api" / "routes" / "honey-routes.js").read_text(encoding="utf-8")
        self.assertIn("router.get('/stats'", honey)
        server = (REPO / "api" / "server.js").read_text(encoding="utf-8")
        self.assertIn("app.use('/api/hivv', HoneyRoutes)", server)
        self.assertIn("app.use('/api/hive', HoneyRoutes)", server)


class PrivacyDoor(unittest.TestCase):
    """A9.5 — the Privacy Observatory panel.

    The contract, the matrix and the log each answer ONE question. This door
    gives a human a single verdict with the evidence under it, and tells an
    agent whether this box is safe for company data without joining three
    dots by hand.

    Two laws are asserted here because they are the ones that quietly rot:
      * assembled from LIBS, never by HTTP self-fetch — a loopback request is
        an operator (proposal-routes.js:169), so a self-fetching door would
        turn a public read into an admin read;
      * never claim PASS for a control it did not observe — the verdict comes
        from the same gates the router enforces, not from a hope.
    """

    def test_the_door_is_registered(self):
        src = ROUTES.read_text(encoding="utf-8")
        self.assertRegex(src, r"router\.get\('/privacy'",
                         "the privacy door must exist in observatory-routes.js")

    def test_it_is_in_the_manifest_so_an_agent_can_find_it(self):
        """The manifest IS the agent contract — a door not in CAPABILITIES is
        invisible to anything that reads /api/observatory/manifest first."""
        src = ROUTES.read_text(encoding="utf-8")
        cap = src[src.index("const CAPABILITIES"):src.index("router.get('/manifest'")]
        self.assertIn("id: 'privacy'", cap,
                      "CAPABILITIES must advertise the privacy door")
        self.assertIn("GET /api/observatory/privacy", cap,
                      "the manifest must carry the exact door URL")

    def test_assembles_from_libs_never_by_self_fetch(self):
        """Law: a door never HTTP-self-fetches. See proposal-routes.js:169 for
        why — a loopback request counts as an operator, so a self-fetching
        door would silently elevate a public read to an admin one."""
        src = ROUTES.read_text(encoding="utf-8")
        door = src[src.index("router.get('/privacy'"):]
        door = door[:door.index("router.use(")]
        self.assertIn("privacyMode.status()", door,
                      "the door must read the privacy LIB, not a URL")
        self.assertIn("egressPolicy.", door,
                      "the door must read the egress LIB, not a URL")
        self.assertNotIn("fetch(", door, "no HTTP self-fetch")
        self.assertNotIn("/api/privacy/", door,
                         "the door must not call its own siblings over HTTP")

    def test_the_verdict_is_derived_from_gates_not_hardcoded(self):
        src = ROUTES.read_text(encoding="utf-8")
        self.assertIn("function verdictOf(", src, "a verdict must be computed")
        self.assertIn("p.hive.enabled", src, "the verdict reads the hive gate")
        self.assertIn("p.cloud.enabled", src, "the verdict reads the cloud gate")
        self.assertIn("p.egress.mode", src, "the verdict reads the egress mode")
        # 'locked_down' must be reachable only when strict AND closed.
        self.assertIn("p.privacyMode === 'strict'", src,
                      "locked_down requires strict, not merely 'no cloud'")

    def test_every_claim_carries_evidence(self):
        """A check that cannot say WHERE it came from is indistinguishable
        from a guess — and a privacy panel full of unattributed PASSes is
        exactly the marketing this edition exists to avoid."""
        src = ROUTES.read_text(encoding="utf-8")
        self.assertIn("evidence:", src, "each check must name its source")
        self.assertIn("'privacy-mode.status()'", src,
                      "the evidence must be the real resolver")

    def test_blocked_attempts_never_carry_content(self):
        """egress-policy law E4: host + purpose + time only. An audit that
        contains what it was protecting is worse than none."""
        src = ROUTES.read_text(encoding="utf-8")
        door = src[src.index("router.get('/privacy'"):]
        door = door[:door.index("router.use(")]
        self.assertIn("excludes:", door, "the door must say what it omits")
        self.assertIn("URL paths", door)

        # Assert the SHAPE of what is emitted rather than searching the whole
        # door for the word "body" — the first version of this test split the
        # source on the wrong marker and failed on its own comment.
        # The block runs from "recent:" to the "excludes:" line that follows it.
        recent = door[door.index("recent:"):door.index("excludes:")]
        for field in ("host", "purpose", "category", "at"):
            self.assertIn(f"{field}: b.{field}", recent,
                          f"a blocked attempt may carry {field}")
        for forbidden in ("body:", "path:", "url:", "prompt:", "query:"):
            self.assertNotIn(forbidden, recent,
                             f"a blocked attempt must never carry {forbidden}")

    def test_the_source_map_is_populated(self):
        """Law 9: one dead source never 500s a door — every source must go
        through the helper that records health under sources[name]."""
        src = ROUTES.read_text(encoding="utf-8")
        door = src[src.index("router.get('/privacy'"):]
        door = door[:door.index("router.use(")]
        for name in ("posture", "egress", "blocked"):
            self.assertIn(f"sources, '{name}'", door,
                          f"the {name} source must be recorded in sources")


class NavInventory(unittest.TestCase):
    def test_inventory_lists_the_page_at_the_directory_url(self):
        """The canonical URL is /observatory/ — the directory page, listed
        under the All-pages panel (GROUPS), never the redirect stub."""
        src = NAV.read_text(encoding="utf-8")
        # the href FORM, not just the string — the directory URL is canonical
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


class RendererTargetsExist(unittest.TestCase):
    """A renderer that writes to an id the page does not have leaves the
    panel stuck at "loading..." forever — and NOTHING catches it.

    The observatory's tests either execute the DOOR over HTTP (so a crash in
    assembly is caught) or read the SOURCE of observatory.js (so a mutating
    method is caught). Neither executes the render functions: they only run
    in a browser. So a typo like writing 'obs-crypto-algo-body' when the
    page ships 'obs-crypto-algos' is invisible to every existing test — the
    door answers 200, the source looks fine, and a human sees loading.

    This closes that gap statically: every id a render function WRITES to
    must exist as id="..." in the page. Same lesson as A9.5's live-door
    test, applied one layer down to the code that displays it.
    """

    WRITE_CALLS = ("setHtml", "setText", "panelError", "clearError", "markSources")

    def _ids_written_by_renderer(self, js: str, fn_name: str) -> set:
        # grab the function body: from its declaration to the next top-level
        # "  function " at the same indent (renderers are 2-space indented).
        start = js.find("function " + fn_name + "(")
        if start < 0:
            return set()
        rest = js[start:]
        # the body ends at the next line that starts with exactly two spaces
        # + "function " (a sibling renderer) or the wiring comment block.
        m = re.search(r"\n  function [a-zA-Z]", rest[1:])
        body = rest[: m.start() + 1] if m else rest
        ids = set()
        for call in self.WRITE_CALLS:
            for mm in re.finditer(re.escape(call) + r"\(\s*['\"]([a-zA-Z0-9_-]+)['\"]", body):
                ids.add(mm.group(1))
        return ids

    def test_every_id_a_renderer_writes_to_exists_in_the_page(self):
        js = _js()
        page = _page()
        page_ids = set(re.findall(r'id="([a-zA-Z0-9_-]+)"', page))

        renderers = re.findall(r"function (render[A-Za-z]+)\(", js)
        self.assertGreater(len(renderers), 5,
            "expected the observatory's renderers to be discoverable")

        missing = {}
        for fn in renderers:
            for target in self._ids_written_by_renderer(js, fn):
                if target not in page_ids:
                    missing.setdefault(fn, []).append(target)

        self.assertEqual(missing, {},
            "these renderers write to ids the page does not ship — the panel "
            "would stay on 'loading...' with no error anywhere: " + json.dumps(missing))

    def test_the_crypto_renderer_is_reached_by_its_panel(self):
        """C9 specifically: the new door's renderer must be wired to the tab
        it belongs to, or the tab shows a static page forever."""
        js = _js()
        self.assertIn("function renderCrypto(", js, "the renderer exists")
        self.assertIn("crypto: 'crypto'", js, "TAB_DOOR maps the tab")
        self.assertIn("/api/observatory/crypto", js, "REG pulls the door")
        page = _page()
        self.assertIn('data-tab="crypto"', page, "the tab button ships")
        self.assertIn('data-panel="crypto"', page, "the panel container ships")
