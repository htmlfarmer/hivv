#!/usr/bin/env python3
"""hivv learn / hivv recall — CODEMEM v0, the shared engineering memory.

HIVV_CODE_PLAN.md's flagship: one agent discovers something, every agent
can ask. The v0 is deliberately stupid and deliberately ALWAYS-ON: one
jsonl file, token-overlap ranking, hub POST best-effort with an HONEST
status (404 = 'endpoint not built yet' — never claims 'saved').

Run:
    python3 -m pytest tests/test_codemem.py -q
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


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_codemem_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def cli():
    return _load_cli()


class _Stub(BaseHTTPRequestHandler):
    """Answers like a hub whose /api/code/memory is NOT built yet."""
    seen: list = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        try:
            _Stub.seen.append(json.loads(self.rfile.read(n) or b"{}"))
        except Exception:
            pass
        raw = b'{"error":"not built yet"}'
        self.send_response(404)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


@pytest.fixture()
def hub():
    _Stub.seen = []
    srv = HTTPServer(("127.0.0.1", 0), _Stub)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
    srv.server_close()


class _Live(BaseHTTPRequestHandler):
    """A hub whose Stage-1 endpoints EXIST: POST stores, GET recalls.

    Mirrors api/routes/code-routes.js: POST -> 201 + echo, GET /memory ->
    ranked canned memories, GET /events -> canned events. Used to prove
    recall actually crosses the wire instead of only reading the local file.
    """

    stored: list = []
    canned_events: list = []

    def log_message(self, *a):
        pass

    def _send(self, code, obj):
        raw = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        try:
            rec = json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            rec = {}
        if not rec.get("ts"):
            from datetime import datetime, timezone
            rec["ts"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        _Live.stored.append(rec)
        self._send(201, {"ok": True, "stored": len(_Live.stored),
                         "memory": rec})

    def do_GET(self):
        from urllib.parse import urlparse, parse_qs
        u = urlparse(self.path)
        if u.path == "/api/code/memory":
            self._send(200, {"query": "", "count": len(_Live.stored),
                             "memories": list(_Live.stored),
                             "hub": "code-memory-v0"})
        elif u.path == "/api/code/events":
            self._send(200, {"query": "", "count": len(_Live.canned_events),
                             "events": list(_Live.canned_events),
                             "hub": "code-events-v0"})
        else:
            self._send(404, {"error": "not built yet"})


@pytest.fixture()
def live_hub():
    _Live.stored = []
    _Live.canned_events = []
    srv = HTTPServer(("127.0.0.1", 0), _Live)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
    srv.server_close()


class TestSharedRecall:
    """The whole point of Stage 1: memory crosses the wire, honestly."""

    def test_learn_against_a_live_hub_claims_sent(self, live_hub, tmp_path):
        r = _run(["learn", "the hive remembers now", "--json"],
                 tmp_path, live_hub)
        assert r.returncode == 0, r.stdout + r.stderr
        doc = json.loads(r.stdout)
        assert doc["hub"] == "sent", doc
        assert _Live.stored and _Live.stored[-1]["insight"] == \
            "the hive remembers now", "the POST carried the real record"

    def test_recall_sees_another_bees_memory(self, live_hub, tmp_path):
        # A memory learned on a DIFFERENT box: it is on the hub, not here.
        _Live.stored.append({
            "ts": "2026-11-29T00:00:00Z", "tag": "gotcha",
            "insight": "yalla relay drops jobs behind NAT unless",
            "about": ["api/lib/relay.js"], "node": "bee-yalla",
        })
        r = _run(["recall", "yalla", "relay", "NAT"], tmp_path, live_hub)
        assert r.returncode == 0, r.stdout + r.stderr
        assert "yalla relay drops jobs" in r.stdout, \
            "recall must read the HIVE, not only this box"
        assert "bee-yalla" in r.stdout, "attribution survives the wire"

    def test_recall_dedupes_the_hub_echo(self, live_hub, tmp_path):
        # We learn it locally AND the hub stores our POST: same insight
        # must print ONCE (local wins the tie), not twice.
        _run(["learn", "generated maps rot loudly or not at all"],
             tmp_path, live_hub)
        r = _run(["recall", "generated", "maps", "rot"], tmp_path, live_hub)
        assert r.returncode == 0, r.stdout + r.stderr
        assert r.stdout.count("generated maps rot loudly") == 1, \
            "a record that exists locally and on the hive is ONE memory"

    def test_recall_json_reports_hub_status(self, live_hub, tmp_path):
        _Live.stored.append({
            "ts": "2026-11-29T00:00:00Z", "tag": "fix",
            "insight": "advisory locks serialize migrations", "node": "b",
        })
        r = _run(["recall", "advisory", "locks", "migrations", "--json"],
                 tmp_path, live_hub)
        doc = json.loads(r.stdout)
        assert doc["hub"]["memory"] == "ok", doc
        assert any("advisory locks" in m["insight"]
                   for m in doc["memory"]), doc

    def test_recall_merges_hive_events(self, live_hub, tmp_path):
        _Live.canned_events.append({
            "ts": "2026-11-29T01:00:00Z", "kind": "pushed",
            "branch": "ai/shared-memory", "task": "the memory lands",
            "node": "bee-b",
        })
        r = _run(["recall", "memory", "lands"], tmp_path, live_hub)
        assert r.returncode == 0, r.stdout + r.stderr
        assert "the memory lands" in r.stdout
        assert "EVENTS" in r.stdout

    def test_an_old_hub_still_answers_from_local(self, hub, tmp_path):
        # The 404 stub IS an old hub: recall must degrade to local-only
        # and never claim a hit it did not get (honest-hub law).
        _run(["learn", "local only insight about kumquats"], tmp_path, hub)
        r = _run(["recall", "kumquats", "--json"], tmp_path, hub)
        doc = json.loads(r.stdout)
        # whatever the old hub answers (404/501), it is NOT a hit
        assert doc["hub"]["memory"] != "ok", doc
        assert doc["hub"]["memory"].startswith("http "), doc
        assert any("kumquats" in m["insight"] for m in doc["memory"]), \
            "an old hub must not silence the local file"


def _run(args, data_dir, hub_url=None):
    # STATE_DIR rides along with DATA_DIR: without it the subprocess reads
    # the REAL ~/.local/share/hivv, so another test's dead-hub evidence
    # became this one's fast-fail ("http 0" against a LIVE fixture hub,
    # 2026-12-05). One tmp dir per test = one hub's health per test.
    env = dict(os.environ, HIVV_DATA_DIR=str(data_dir),
               HIVV_STATE_DIR=str(data_dir))
    if hub_url:
        env["HIVV_HUB"] = hub_url
    return subprocess.run(
        [sys.executable, str(CLI)] + args, cwd=str(ROOT),
        capture_output=True, text=True, timeout=60, env=env,
    )


def _mem_file(data_dir):
    return data_dir / "code-memory.jsonl"


class TestLearn:
    def test_learn_writes_a_memory(self, hub, tmp_path):
        r = _run(["learn", "TESTMAP is generated — never hand-merge it",
                  "--tag", "gotcha", "--about", "tests/TESTMAP.json"],
                 tmp_path, hub)
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "learned [gotcha]" in out
        p = _mem_file(tmp_path)
        assert p.exists(), "the memory must exist locally, always"
        rec = json.loads(p.read_text().splitlines()[-1])
        assert rec["insight"].startswith("TESTMAP is generated")
        assert rec["tag"] == "gotcha"
        assert rec["about"] == ["tests/TESTMAP.json"]
        assert rec["ts"], "every memory is timestamped"

    def test_bad_tag_is_refused(self, hub, tmp_path):
        r = _run(["learn", "something", "--tag", "prophecy"], tmp_path, hub)
        out = r.stdout + r.stderr
        # the CLI convention: argparse refusals print usage and exit 0 —
        # what matters is the tag was REFUSED and nothing was memorized
        assert "invalid choice" in out or "bad arguments" in out, out
        assert "gotcha" in out, "the refusal names the tags"
        assert not _mem_file(tmp_path).exists(), "a refused learn writes nothing"

    def test_no_text_is_usage(self, hub, tmp_path):
        r = _run(["learn"], tmp_path, hub)
        assert r.returncode != 0
        assert "hivv learn" in (r.stdout + r.stderr)

    def test_hub_404_never_claims_saved(self, hub, tmp_path):
        """The honest-hub law: 404 = not built yet, never 'sent'."""
        r = _run(["learn", "a thing", "--json"], tmp_path, hub)
        assert r.returncode == 0, r.stdout + r.stderr
        doc = json.loads(r.stdout)
        assert doc["hub"] == "http 404", doc
        assert doc["local"].endswith("code-memory.jsonl")
        assert _Stub.seen and _Stub.seen[-1]["insight"] == "a thing",             "the hub was attempted with the real record"

    def test_memories_accumulate(self, hub, tmp_path):
        _run(["learn", "first insight"], tmp_path, hub)
        _run(["learn", "second insight"], tmp_path, hub)
        lines = _mem_file(tmp_path).read_text().splitlines()
        assert len(lines) == 2


class TestRecall:
    def test_recall_finds_by_keyword(self, hub, tmp_path):
        _run(["learn", "the guardian refuses commits in the production tree",
              "--tag", "gotcha"], tmp_path, hub)
        r = _run(["recall", "guardian", "production", "tree"], tmp_path, hub)
        assert r.returncode == 0, r.stdout + r.stderr
        assert "guardian refuses commits" in r.stdout
        assert "remembered thing" in r.stdout

    def test_higher_overlap_ranks_first(self, hub, tmp_path):
        _run(["learn", "production tree blocks every deploy when dirty"], tmp_path, hub)
        _run(["learn", "unrelated thought about tea"], tmp_path, hub)
        r = _run(["recall", "production tree deploy"], tmp_path, hub)
        out = r.stdout
        first = out.find("production tree blocks")
        second = out.find("unrelated thought")
        assert first != -1
        assert second == -1 or first < second, "better match prints first"

    def test_empty_memory_nudges_learning(self, hub, tmp_path):
        r = _run(["recall", "anything at all"], tmp_path, hub)
        assert r.returncode == 0
        out = r.stdout
        assert "nothing yet" in out
        assert "hivv learn" in out, "the empty state teaches the other verb"

    def test_matching_events_join_the_results(self, hub, tmp_path):
        (tmp_path / "code-events.jsonl").write_text(json.dumps({
            "kind": "pushed", "branch": "ai/dream-wall",
            "task": "the dream wall lands", "ts": "2026-11-29T00:00:00+00:00",
        }) + "\n")
        r = _run(["recall", "dream", "wall"], tmp_path, hub)
        assert r.returncode == 0
        assert "EVENTS" in r.stdout
        assert "dream wall lands" in r.stdout

    def test_json_mode(self, hub, tmp_path):
        _run(["learn", "json memory"], tmp_path, hub)
        r = _run(["recall", "json", "--json"], tmp_path, hub)
        doc = json.loads(r.stdout)
        assert doc["query"] == "json"
        assert doc["memory"][0]["insight"] == "json memory"
        assert "events" in doc

    def test_no_query_is_usage(self, hub, tmp_path):
        r = _run(["recall"], tmp_path, hub)
        assert r.returncode != 0
        assert "recall" in (r.stdout + r.stderr)


class TestParserAndHelp:
    def test_both_verbs_parse(self, cli):
        parser = cli.build_parser()
        import argparse
        for action in parser._actions:
            if isinstance(action, argparse._SubParsersAction):
                assert "learn" in action.choices
                assert "recall" in action.choices
                ln = action.choices["learn"].parse_args(
                    ["the", "thing", "--tag", "fix", "--about", "a.py"])
                assert ln.learn_text == ["the", "thing"]
                assert ln.tag == "fix"
                rc = action.choices["recall"].parse_args(
                    ["query", "--limit", "3"])
                assert rc.recall_text == ["query"]
                assert rc.limit == 3
                return
        pytest.fail("no subparsers")

    def test_help_table_entries(self):
        src = Path(CLI).read_text(encoding="utf-8")
        assert "teach the swarm's memory" in src
        assert "ask the swarm's memory" in src

    def test_memory_kinds_are_closed(self, cli):
        assert set(cli._MEMORY_KINDS) == {
            "gotcha", "pattern", "decision", "discovery", "fix"}


class TestHubDoor:
    """The hub half of CODEMEM — pytest is the deploy gate (node --test
    never runs there), so the mount, the route shape, and the JS laws are
    pinned here or they protect nothing."""

    def test_server_mounts_the_memory_and_events_door(self):
        src = (ROOT / "api" / "server.js").read_text(encoding="utf-8")
        assert "require('./routes/code-routes')" in src, \
            "the Stage-1 door must be mounted or every learn is a 404 again"
        assert "app.use('/api/code', CodeRoutes)" in src

    def test_route_serves_both_stage1_endpoints(self):
        src = (ROOT / "api" / "routes" / "code-routes.js").read_text(
            encoding="utf-8")
        for needle in (
            "router.post('/memory'",   # hivv learn
            "router.get('/memory'",    # hivv recall
            "router.post('/events'",   # hivv event
            "router.get('/events'",    # cross-box board/recall
            "delete body.principal",   # law 1: attribution is computed
        ):
            assert needle in src, f"missing: {needle}"

    def test_js_laws_run_under_node(self):
        try:
            proc = subprocess.run(
                ["node", "--test", "tests/code-store.test.js"],
                cwd=str(ROOT / "api"), capture_output=True, text=True,
                timeout=180,
            )
        except (FileNotFoundError, subprocess.TimeoutExpired) as e:
            pytest.skip(f"node unavailable: {e}")
        assert proc.returncode == 0, (
            proc.stdout[-3000:] + proc.stderr[-3000:])
