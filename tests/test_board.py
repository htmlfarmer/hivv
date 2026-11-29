#!/usr/bin/env python3
"""hivv board + claims (MERGEWISE v0) + OWNERS — the swarm's visibility layer.

WHY (HIVV_SWARM_PLAN.md, risk #1 and the CODE plan)
12 agents cannot coordinate what none of them can see. board shows
worktrees, live claims and recent pushes in one read-only screen; ship
warns when your staged files overlap another session's unexpired claim —
the first, honest version of conflict PREDICTION (HIVV-MERGEWISE).

Claims are SOFT by law: warn, never block. A crashed claimer must not
stall the swarm (the task queue has the same law: leases, not locks).

OWNERS.md is the written map of the hot zones the Phase-0 study measured.

Run:
    python3 -m pytest tests/test_board.py -q
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "public_html" / "hivv-cli.py"
OWNERS = ROOT / "OWNERS.md"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_board_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


def _run(args, cwd, env_extra=None):
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(CLI)] + args, cwd=str(cwd),
        capture_output=True, text=True, timeout=300, env=env,
    )


def _git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd)] + list(args),
                          capture_output=True, text=True, timeout=60)


def _iso(offset_seconds: float = 0.0) -> str:
    from datetime import timedelta
    return (datetime.now(timezone.utc) + timedelta(seconds=offset_seconds)) \
        .isoformat(timespec="seconds")


@pytest.fixture(scope="module")
def cli():
    return _load_cli()


@pytest.fixture()
def data_dir(tmp_path):
    d = tmp_path / "hivv-data"
    d.mkdir(exist_ok=True)
    return d


def _write_events(data_dir, records):
    p = data_dir / "code-events.jsonl"
    with open(p, "a", encoding="utf-8") as f:
        for r in records:
            f.write(json.dumps(r) + "\n")
    return p


@pytest.fixture()
def repo(tmp_path):
    r = tmp_path / "repo"
    r.mkdir()
    _git(r, "init", "-q", "-b", "main")
    _git(r, "config", "user.email", "test@hivv.org")
    _git(r, "config", "user.name", "hivv test")
    (r / "a.txt").write_text("one\n")
    _git(r, "add", "-A")
    _git(r, "commit", "-q", "-m", "chore: init")
    return r


def _on_topic(repo, name="topic"):
    _git(repo, "checkout", "-q", "-b", name)


class TestEventsAndAges:
    def test_empty_dataset_is_empty_list(self, cli, data_dir, monkeypatch):
        monkeypatch.setenv("HIVV_DATA_DIR", str(data_dir))
        assert cli._events_load() == []

    def test_events_load_parses_jsonl(self, cli, data_dir, monkeypatch):
        monkeypatch.setenv("HIVV_DATA_DIR", str(data_dir))
        _write_events(data_dir, [
            {"kind": "pushed", "branch": "x", "ts": _iso()},
            {"kind": "nonsense", "ts": _iso()},
        ])
        (data_dir / "code-events.jsonl").open("a").write("not-json\n")
        evs = cli._events_load()
        assert len(evs) == 2          # 2 good records; bad line skipped
        assert evs[0]["kind"] == "pushed"

    def test_age_is_friendly(self, cli):
        assert cli._age(_iso(-30)).endswith("s ago")
        assert cli._age(_iso(-300)).endswith("m ago")
        assert cli._age(_iso(-7200)).endswith("h ago")
        assert cli._age(None) == "?"
        assert cli._age("garbage") == "?"

    def test_claims_respect_the_window(self, cli, data_dir, monkeypatch):
        monkeypatch.setenv("HIVV_DATA_DIR", str(data_dir))
        _write_events(data_dir, [
            {"kind": "files_claimed", "branch": "fresh",
             "files": ["a.js"], "ts": _iso(-600)},        # 10 min ago
            {"kind": "files_claimed", "branch": "stale",
             "files": ["b.js"], "ts": _iso(-5 * 3600)},   # 5 h ago
            {"kind": "pushed", "branch": "other", "ts": _iso(-60)},
        ])
        claims = cli._active_claims(hours=4.0)
        assert [c["branch"] for c in claims] == ["fresh"]
        assert claims[0]["_age_h"] < 4


class TestBoard:
    def test_board_lists_worktrees_and_claims(self, repo, data_dir):
        _write_events(data_dir, [{
            "kind": "files_claimed", "branch": "other-branch",
            "files": ["api/server.js"], "note": "mount band",
            "ts": _iso(-120),
        }])
        r = _run(["board"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "WORKTREES" in r.stdout
        assert "CLAIMS" in r.stdout
        assert "api/server.js" in r.stdout
        assert "other-branch" in r.stdout
        assert "mount band" in r.stdout

    def test_board_json_is_machine_readable(self, repo, data_dir):
        _write_events(data_dir, [{
            "kind": "pushed", "branch": "b", "task": "t", "ts": _iso()}])
        r = _run(["board", "--json"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        doc = json.loads(r.stdout)
        assert "worktrees" in doc and "claims" in doc and "pushes" in doc
        assert doc["events_total"] >= 1
        assert doc["pushes"][0]["branch"] == "b"

    def test_board_on_empty_dataset_nudges(self, repo, data_dir):
        r = _run(["board"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0
        assert "event task_started" in r.stdout, "an empty board must say how to fill it"

    def test_board_never_mutates(self, repo, data_dir):
        before = _git(repo, "status", "--porcelain").stdout
        head_before = _git(repo, "rev-parse", "HEAD").stdout
        _run(["board"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert _git(repo, "status", "--porcelain").stdout == before
        assert _git(repo, "rev-parse", "HEAD").stdout == head_before


class TestMergeWiseV0:
    """ship warns on another session's live claim — and ONLY on live ones."""

    def _ship_dry(self, repo, data_dir):
        (repo / "target.js").write_text("edit\n")
        return _run(["ship", "-m", "feat(x): touch target", "--dry-run",
                     "--file", "target.js"],
                    repo, {"HIVV_DATA_DIR": str(data_dir)})

    def test_foreign_live_claim_warns(self, repo, data_dir):
        _on_topic(repo)
        _write_events(data_dir, [{
            "kind": "files_claimed", "branch": "other",
            "files": ["target.js"], "ts": _iso(-60)}])
        r = self._ship_dry(repo, data_dir)
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "claimed by ANOTHER session" in out, out
        assert "target.js" in out
        assert "hivv board" in out

    def test_own_branch_claim_never_warns(self, repo, data_dir):
        _on_topic(repo)
        _write_events(data_dir, [{
            "kind": "files_claimed", "branch": "topic",
            "files": ["target.js"], "ts": _iso(-60)}])
        r = self._ship_dry(repo, data_dir)
        assert "claimed by ANOTHER" not in (r.stdout + r.stderr)

    def test_claim_released_by_a_push(self, repo, data_dir):
        _on_topic(repo)
        _write_events(data_dir, [
            {"kind": "files_claimed", "branch": "other",
             "files": ["target.js"], "ts": _iso(-300)},
            {"kind": "pushed", "branch": "other",
             "task": "done", "ts": _iso(-60)},
        ])
        r = self._ship_dry(repo, data_dir)
        assert "claimed by ANOTHER" not in (r.stdout + r.stderr), (
            "a push after claiming must release the claim")

    def test_expired_claim_does_not_warn(self, repo, data_dir):
        _on_topic(repo)
        _write_events(data_dir, [{
            "kind": "files_claimed", "branch": "other",
            "files": ["target.js"], "ts": _iso(-5 * 3600)}])
        r = self._ship_dry(repo, data_dir)
        assert "claimed by ANOTHER" not in (r.stdout + r.stderr)

    def test_disjoint_files_never_warn(self, repo, data_dir):
        _on_topic(repo)
        _write_events(data_dir, [{
            "kind": "files_claimed", "branch": "other",
            "files": ["somewhere/else.py"], "ts": _iso(-60)}])
        r = self._ship_dry(repo, data_dir)
        assert "claimed by ANOTHER" not in (r.stdout + r.stderr)

    def test_warnings_never_block(self, repo, data_dir):
        """The law: soft reservations. A warning still exits 0."""
        _on_topic(repo)
        _write_events(data_dir, [{
            "kind": "files_claimed", "branch": "other",
            "files": ["target.js"], "ts": _iso(-60)}])
        r = self._ship_dry(repo, data_dir)
        assert r.returncode == 0


class TestOwnersDoc:
    def test_owners_exists(self):
        assert OWNERS.exists(), "OWNERS.md is the map of every hot zone"

    def test_owners_covers_the_measured_hot_files(self):
        src = OWNERS.read_text(encoding="utf-8")
        for hot in ("hivv-cli.py", "TESTMAP", "server.js",
                    "api/migrations", "AGENTS.md", "deploy.sh"):
            assert hot in src, f"OWNERS.md must map the hot zone: {hot}"

    def test_owners_states_the_soft_claim_law(self):
        src = OWNERS.read_text(encoding="utf-8")
        assert "SOFT" in src
        assert "files_claimed" in src, "owners must name how to claim"


class TestParserAndHelp:
    def test_board_is_parseable(self, cli):
        parser = cli.build_parser()
        import argparse
        for action in parser._actions:
            if isinstance(action, argparse._SubParsersAction):
                assert "board" in action.choices
                r = action.choices["board"].parse_args(["--json"])
                assert r.json_output is True
                return
        pytest.fail("no subparsers")

    def test_help_entry_exists(self):
        src = Path(CLI).read_text(encoding="utf-8")
        assert "the swarm status screen" in src
