#!/usr/bin/env python3
"""hivv dream — the terminal half of the Dream Wall.

Even if it's impossible, we can do it. The wall itself is
/api/party/dream{,s,/heart} (tested in node by dream-routes.test.js);
this file pins the CLI against a STUB HUB: post → read → heart, the
empty state, the failure mode, and the page/nav wiring that makes
/dreams/ a real door.

Run:
    python3 -m pytest tests/test_dreams.py -q
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "public_html" / "hivv-cli.py"
DREAMS_PAGE = ROOT / "public_html" / "dreams" / "index.html"
NAV = ROOT / "public_html" / "js" / "hivv-nav.js"
ROUTES = ROOT / "api" / "routes" / "party-routes.js"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_dream_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def cli():
    return _load_cli()


class _StubHub(BaseHTTPRequestHandler):
    """The hub, simulated: records every call, answers like the wall."""
    dreams: list = []
    posts: list = []
    hearts: list = []
    fail_next = False

    def log_message(self, *a):        # quiet
        pass

    def _json(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _body(self):
        n = int(self.headers.get("content-length") or 0)
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            return {}

    def do_POST(self):
        b = self._body()
        if self.fail_next:
            self.fail_next = False
            return self._json(500, {"error": "boom"})
        if self.path.endswith("/api/party/dream/heart"):
            _StubHub.hearts.append(b)
            return self._json(200, {"ok": True, "id": b.get("id"),
                                    "hearts": 7})
        if self.path.endswith("/api/party/dream"):
            _StubHub.posts.append(b)
            _StubHub.dreams.append({"id": len(_StubHub.dreams) + 1,
                                    "dream": b.get("dream"),
                                    "name": b.get("name"),
                                    "tag": b.get("tag"),
                                    "src": b.get("src"),
                                    "hearts": 0, "ts": 1764000000000})
            return self._json(200, {"ok": True,
                                    "count": len(_StubHub.dreams)})
        if self.path.endswith("/api/code/events"):
            return self._json(200, {"ok": True})
        return self._json(404, {"error": "no"})

    def do_GET(self):
        if self.path.rstrip("/").endswith("/api/party/dreams"):
            return self._json(200, {
                "count": len(_StubHub.dreams),
                "tags": ["wow", "future", "life", "earth",
                         "impossible", "together"],
                "items": list(_StubHub.dreams),
            })
        return self._json(404, {"error": "no"})


@pytest.fixture()
def hub():
    _StubHub.dreams = []
    _StubHub.posts = []
    _StubHub.hearts = []
    _StubHub.fail_next = False
    srv = HTTPServer(("127.0.0.1", 0), _StubHub)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
    srv.server_close()


def _run(args, hub_url, data_dir=None):
    env = dict(os.environ, HIVV_HUB=hub_url)
    if data_dir:
        env["HIVV_DATA_DIR"] = str(data_dir)
    return subprocess.run(
        [sys.executable, str(CLI)] + args, cwd=str(ROOT),
        capture_output=True, text=True, timeout=60, env=env,
    )


class TestPost:
    def test_post_a_dream(self, hub, tmp_path):
        r = _run(["dream", "What if every bee could vote on the future?",
                  "--tag", "future", "--as", "Dreamer"], hub, tmp_path)
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "on the wall" in out
        assert len(_StubHub.posts) == 1
        p = _StubHub.posts[0]
        assert p["dream"].startswith("What if every bee")
        assert p["tag"] == "future"
        assert p["src"] == "ai", "a bee's dream is marked as a bee's"
        assert p["name"] == "Dreamer"

    def test_default_name_comes_from_the_bee(self, hub, tmp_path):
        r = _run(["dream", "A quiet impossible thing"], hub, tmp_path)
        assert r.returncode == 0, r.stdout + r.stderr
        p = _StubHub.posts[0]
        assert p["name"], "the dream carries a name (bee id or 'a bee')"
        assert p["tag"] == "wow", "wow is the default sky"

    def test_hub_down_is_an_honest_error(self, hub, tmp_path):
        _StubHub.fail_next = True
        r = _run(["dream", "a dream into the void"], hub, tmp_path)
        assert r.returncode != 0
        assert "HTTP 500" in (r.stdout + r.stderr)


class TestRead:
    def test_read_the_wall(self, hub, tmp_path):
        _run(["dream", "first dream", "--as", "A"], hub, tmp_path)
        _run(["dream", "second dream", "--as", "B", "--tag", "life"],
             hub, tmp_path)
        r = _run(["dream"], hub, tmp_path)
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "2 dream(s)" in out
        assert "first dream" in out and "second dream" in out
        assert "heart one" in out, "the reader must say how to heart"

    def test_empty_wall_invites_the_impossible(self, hub, tmp_path):
        r = _run(["dream"], hub, tmp_path)
        assert r.returncode == 0
        out = r.stdout
        assert "the wall is waiting" in out
        assert "impossible is welcome" in out
        assert "hivv dream" in out, "the empty state teaches posting"

    def test_json_mode_is_machine_readable(self, hub, tmp_path):
        _run(["dream", "json dream"], hub, tmp_path)
        r = _run(["dream", "--json"], hub, tmp_path)
        doc = json.loads(r.stdout)
        assert doc["count"] == 1
        assert doc["items"][0]["dream"] == "json dream"


class TestHeart:
    def test_heart_by_id(self, hub, tmp_path):
        r = _run(["dream", "--heart", "7"], hub, tmp_path)
        assert r.returncode == 0, r.stdout + r.stderr
        assert "7 hearts" in r.stdout
        assert _StubHub.hearts[0]["id"] == 7


class TestPageAndNav:
    def test_page_exists_and_carries_the_law(self):
        src = DREAMS_PAGE.read_text(encoding="utf-8")
        assert "impossible" in src
        assert "/api/party/dreams" in src, "the page reads the wall"
        assert "hivv-nav.js" in src, "the page wears THE nav"

    def test_page_sanitizes_rendered_text(self):
        src = DREAMS_PAGE.read_text(encoding="utf-8")
        assert "function esc(" in src, "dream text is escaped on render"

    def test_nav_lists_the_dream_wall(self):
        src = NAV.read_text(encoding="utf-8")
        assert "'/dreams/'" in src, "the inventory knows the wall"
        assert "Dreams" in src

    def test_routes_expose_the_three_endpoints(self):
        src = ROUTES.read_text(encoding="utf-8")
        for ep in ("'/dream'", "'/dreams'", "'/dream/heart'"):
            assert ep in src, f"missing endpoint {ep}"
        assert "DREAM_TAGS" in src, "the tag vocabulary is closed"


class TestParser:
    def test_dream_parses(self, cli):
        parser = cli.build_parser()
        import argparse
        for action in parser._actions:
            if isinstance(action, argparse._SubParsersAction):
                assert "dream" in action.choices
                r = action.choices["dream"].parse_args(
                    ["hello", "--tag", "life", "--as", "X"])
                assert r.dream_text == ["hello"]
                assert r.tag == "life"
                assert r.as_name == "X"
                h = action.choices["dream"].parse_args(["--heart", "3"])
                assert h.heart == 3
                return
        pytest.fail("no subparsers")
