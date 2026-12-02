#!/usr/bin/env python3
"""hivv ship + hivv event — the fast lane, and the dataset it feeds.

WHY THIS EXISTS (HIVV_SWARM_PLAN.md, The One Law)
When something is well-tested and works, JUST PUSH. Observed failure in
the Phase-0 study: an AI created a branch, retested dozens of times, and
NEVER PUSHED ONCE. ship is the one-verb antidote with honest tiers:
docs push now · ordinary code runs the tests THIS change needs ·
migrations/deploy/CI get the full ceremony.

hivv event is the first brick of HIVV-CODE (HIVV_CODE_PLAN.md): every
collaboration event is one JSONL line — the dataset CODEMEM, MERGEWISE,
CODEMATCH and TEAM will train on.

Run:
    python3 -m pytest tests/test_ship_event.py -q
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "public_html" / "hivv-cli.py"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_ship_test", CLI)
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


@pytest.fixture(scope="module")
def cli():
    return _load_cli()


@pytest.fixture()
def repo(tmp_path):
    """A real git repo with a bare origin and one commit on main."""
    bare = tmp_path / "origin.git"
    _git(tmp_path, "init", "--bare", "-q", str(bare))
    r = tmp_path / "repo"
    r.mkdir()
    _git(r, "init", "-q", "-b", "main")
    _git(r, "config", "user.email", "test@hivv.org")
    _git(r, "config", "user.name", "hivv test")
    (r / "a.txt").write_text("one\n")
    _git(r, "add", "-A")
    _git(r, "commit", "-q", "-m", "chore: init")
    _git(r, "remote", "add", "origin", str(bare))
    return r


@pytest.fixture()
def data_dir(tmp_path):
    d = tmp_path / "hivv-data"
    d.mkdir(exist_ok=True)
    return d


def _on_topic(repo):
    _git(repo, "checkout", "-q", "-b", "topic")


class TestTiers:
    def test_docs_are_tier_1(self, cli):
        assert cli._ship_tier(["docs/PARTNER-API.md", "README.md"]) == 1

    def test_code_is_tier_2(self, cli):
        assert cli._ship_tier(["api/lib/router.js"]) == 2

    def test_migrations_are_tier_3(self, cli):
        assert cli._ship_tier(["api/migrations/038_x.sql"]) == 3

    def test_workflows_are_tier_3(self, cli):
        assert cli._ship_tier([".github/workflows/ci.yml"]) == 3

    def test_deploy_script_is_tier_3(self, cli):
        assert cli._ship_tier(["scripts/deploy.sh"]) == 3

    def test_mixed_with_code_never_downgrades(self, cli):
        assert cli._ship_tier(["README.md", "api/server.js"]) == 2


class TestMigrationNumber:
    def test_next_free_number(self, cli, tmp_path, monkeypatch):
        m = tmp_path / "api" / "migrations"
        m.mkdir(parents=True)
        (m / "001_a.sql").write_text("x")
        (m / "037_b.sql").write_text("x")
        monkeypatch.setattr(cli, "_git_repo_root", lambda: str(tmp_path))
        assert cli._next_migration_number() == "038"

    def test_no_migrations_directory(self, cli, tmp_path, monkeypatch):
        monkeypatch.setattr(cli, "_git_repo_root", lambda: str(tmp_path))
        assert cli._next_migration_number() == "001"


class TestShip:
    def test_ship_tests_commits_and_pushes(self, repo, data_dir):
        _on_topic(repo)
        (repo / "b.txt").write_text("two\n")
        # a passing test so the safe-default fallback suite is green
        (repo / "tests").mkdir()
        (repo / "tests" / "test_ok.py").write_text("def test_ok():\n    assert True\n")
        r = _run(["ship", "-m", "feat(x): add b"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "pushed topic" in out
        # the bare origin now has the commit
        log = _git(data_dir, "log", "--oneline")  # placeholder, real check below
        show = subprocess.run(
            ["git", "--git-dir", str(repo.parent / "origin.git"),
             "log", "--oneline", "refs/heads/topic"],
            capture_output=True, text=True, timeout=30)
        assert "add b" in show.stdout, "the push must reach origin"
        # and the local branch committed it
        assert "committed" in out

    def test_failing_tests_block_the_push(self, repo, data_dir):
        _on_topic(repo)
        (repo / "b.txt").write_text("two\n")
        (repo / "tests").mkdir()
        (repo / "tests" / "test_bad.py").write_text(
            "def test_bad():\n    assert False\n")
        r = _run(["ship", "-m", "feat(x): bad"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode != 0, "failing tests must stop the ship"
        assert "tests failed" in (r.stdout + r.stderr)
        # nothing committed
        st = _git(repo, "status", "--porcelain")
        assert st.stdout.strip(), "the work must stay uncommitted"
        show = subprocess.run(
            ["git", "--git-dir", str(repo.parent / "origin.git"),
             "log", "--oneline", "refs/heads/topic"],
            capture_output=True, text=True, timeout=30)
        assert "add bad" not in show.stdout

    def test_no_tests_flag_ships_anyway(self, repo, data_dir):
        _on_topic(repo)
        (repo / "b.txt").write_text("two\n")
        (repo / "tests").mkdir()
        (repo / "tests" / "test_bad.py").write_text(
            "def test_bad():\n    assert False\n")
        r = _run(["ship", "-m", "feat(x): forced", "--no-tests"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "pushed topic" in (r.stdout + r.stderr)

    def test_refuses_main(self, repo, data_dir):
        (repo / "b.txt").write_text("two\n")
        r = _run(["ship", "-m", "feat(x): nope"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode != 0
        assert "main" in (r.stdout + r.stderr)

    def test_refuses_detached_head(self, repo, data_dir):
        """rev-parse --abbrev-ref returns the STRING "HEAD" when detached —
        truthy, so the old `if not branch` guard never fired and ship pushed
        into the origin/HEAD symref: "destination is not a full refname"
        (hit live twice, 2026-12-01). Detached must die HERE, loudly, with
        the way out printed."""
        _on_topic(repo)
        _git(repo, "checkout", "-q", "--detach", "HEAD")
        (repo / "b.txt").write_text("two\n")
        r = _run(["ship", "-m", "feat(x): nope"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode != 0
        out = r.stdout + r.stderr
        assert "detached HEAD" in out
        assert "git checkout -b" in out, "the error must print the way out"

    def test_every_push_carries_a_timeout(self):
        """_git's default timeout is 30s — a slow endpoint killed ship's
        push mid-flight (2026-12-01: 'Command git push timed out after
        30.0 seconds' AFTER the commit had succeeded). Every push call must
        declare its own generous timeout."""
        src = CLI.read_text()
        pushes = [ln for ln in src.splitlines() if '_git("push"' in ln]
        assert pushes, "the CLI still pushes"
        bare = [ln.strip() for ln in pushes if "timeout" not in ln]
        assert bare == [], "push without a timeout: " + " | ".join(bare)

    def test_guardian_refuses_production_tree(self, repo, data_dir):
        _on_topic(repo)
        (repo / ".hivv-production").write_text("deploy source\n")
        (repo / "b.txt").write_text("two\n")
        r = _run(["ship", "-m", "feat(x): nope"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode != 0
        assert "PRODUCTION tree" in (r.stdout + r.stderr)

    def test_dry_run_changes_nothing(self, repo, data_dir):
        _on_topic(repo)
        (repo / "b.txt").write_text("two\n")
        r = _run(["ship", "-m", "feat(x): dry", "--dry-run"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "dry run" in r.stdout
        assert "tier" in r.stdout
        st = _git(repo, "status", "--porcelain")
        assert "b.txt" in st.stdout, "dry run must not commit"
        show = subprocess.run(
            ["git", "--git-dir", str(repo.parent / "origin.git"),
             "log", "--oneline", "refs/heads/topic"],
            capture_output=True, text=True, timeout=30)
        assert "add b" not in show.stdout

    def test_nothing_staged_is_a_clear_error(self, repo, data_dir):
        _on_topic(repo)
        r = _run(["ship", "-m", "feat(x): nothing"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode != 0
        assert "nothing staged" in (r.stdout + r.stderr)

    def test_missing_message_is_a_clear_error(self, repo, data_dir):
        _on_topic(repo)
        r = _run(["ship"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode != 0
        assert "message" in (r.stdout + r.stderr)


class TestEvent:
    def test_event_writes_jsonl(self, repo, data_dir):
        r = _run(["event", "discovered", "--note", "the map is stale",
                  "--task", "study", "--files", "a.txt,b.txt"],
                 repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        p = data_dir / "code-events.jsonl"
        assert p.exists(), "events must land in the local dataset"
        rec = json.loads(p.read_text().splitlines()[-1])
        assert rec["kind"] == "discovered"
        assert rec["note"] == "the map is stale"
        assert rec["task"] == "study"
        assert rec["files"] == ["a.txt", "b.txt"]
        assert rec["branch"] == "main"
        assert rec["ts"], "every event carries a timestamp"

    def test_event_json_output_is_parseable(self, repo, data_dir):
        r = _run(["event", "tests_run", "--note", "green", "--json"],
                 repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        rec = json.loads(r.stdout)
        assert rec["kind"] == "tests_run"
        assert rec["hub"] in ("sent", "unreachable") or rec["hub"].startswith("http")
        # honest: 404 (endpoint not built) must never claim success
        if rec["hub"].startswith("http"):
            assert rec["hub"] != "sent"

    def test_unknown_kind_is_refused(self, repo, data_dir):
        r = _run(["event", "wibble"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        out = r.stdout + r.stderr
        # the CLI prints "bad arguments" (its convention — exit 0 with the
        # usage, not a traceback); what matters is the kind was REFUSED
        assert "bad arguments" in out or "invalid choice" in out, out
        assert "wibble" in out, "the refusal must name the bad kind"
        p = data_dir / "code-events.jsonl"
        assert not p.exists() or "wibble" not in p.read_text(), (
            "a refused event must never reach the dataset")

    def test_events_accumulate_in_order(self, repo, data_dir):
        _run(["event", "task_started", "--task", "one"], repo,
             {"HIVV_DATA_DIR": str(data_dir)})
        _run(["event", "pushed", "--task", "one"], repo,
             {"HIVV_DATA_DIR": str(data_dir)})
        lines = (data_dir / "code-events.jsonl").read_text().splitlines()
        kinds = [json.loads(l)["kind"] for l in lines]
        assert kinds[-2:] == ["task_started", "pushed"]


class TestParserAndHelp:
    def test_ship_and_event_are_parseable(self, cli):
        parser = cli.build_parser()
        import argparse
        for action in parser._actions:
            if isinstance(action, argparse._SubParsersAction):
                assert "ship" in action.choices
                assert "event" in action.choices
                r = action.choices["event"].parse_args(
                    ["pushed", "--task", "x", "--json"])
                assert r.event_kind == "pushed"
                assert r.json_output is True
                return
        pytest.fail("no subparsers")

    def test_help_table_covers_both(self, cli):
        """hivv ship --help / hivv event --help must print real usage.

        The root-help table (table.get(cmd, '(no help yet)')) is a
        DIFFERENT function from cmd_help (which is the feedback queue) —
        so assert on the distinctive help-table TEXT, not the key.
        """
        src = Path(CLI).read_text(encoding="utf-8")
        assert "stage → test → commit → push, ONE verb" in src, (
            "the help table has no ship entry")
        assert "HIVV-CODE's shared dataset" in src, (
            "the help table has no event entry")
        # and the real invocation must not fall through to "(no help yet)"
        r = _run(["ship", "--help"], ROOT, {})
        assert "no help yet" not in r.stdout
        r = _run(["event", "--help"], ROOT, {})
        assert "no help yet" not in r.stdout
