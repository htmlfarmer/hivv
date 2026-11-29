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


def _run(args, data_dir, hub_url=None):
    env = dict(os.environ, HIVV_DATA_DIR=str(data_dir))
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
