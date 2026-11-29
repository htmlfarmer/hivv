#!/usr/bin/env python3
"""hivv work — WHERE to work, and the guardian that keeps the production tree clean.

THE PROBLEM (study 2026-11-28, HIVV_SWARM_PLAN.md risk #1)
The production tree doubles as a scratch space. scripts/deploy.sh REFUSES a
dirty tree, so one session's uncommitted file blocks EVERY other session's
deploy — observed live with 5 dirty files from a concurrent session.

THE FIX
  * hivv work <topic>   one command → a clean worktree on its own branch
  * hivv work           list them all (branch, clean/dirty, which is prod)
  * hivv work --remove  refuses to delete uncommitted work
  * the guardian        hivv git commit inside the production tree refuses
                        (override: --force, path: HIVV_PRODUCTION_TREE)

Run:
    python3 -m pytest tests/test_work_cmd.py -q
"""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "public_html" / "hivv-cli.py"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_work_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def cli():
    return _load_cli()


def _run(args, cwd, env_extra=None):
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(CLI)] + args, cwd=str(cwd),
        capture_output=True, text=True, timeout=120, env=env,
    )


def _git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd)] + list(args),
                          capture_output=True, text=True, timeout=60)


@pytest.fixture()
def repo(tmp_path):
    """A real git repo with one commit, its own data dir, no globals."""
    r = tmp_path / "repo"
    r.mkdir()
    _git(r, "init", "-q", "-b", "main")
    _git(r, "config", "user.email", "test@hivv.org")
    _git(r, "config", "user.name", "hivv test")
    (r / "a.txt").write_text("one\n")
    _git(r, "add", "-A")
    _git(r, "commit", "-q", "-m", "chore: init")
    return r


@pytest.fixture()
def data_dir(tmp_path):
    d = tmp_path / "hivv-data"
    d.mkdir(exist_ok=True)
    return d


class TestWorkCreates:
    def test_creates_worktree_on_branch(self, repo, data_dir, tmp_path):
        r = _run(["work", "feat-thing"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        wt = data_dir / "worktrees" / "feat-thing"
        assert wt.exists(), "worktree directory was not created"
        br = _git(wt, "branch", "--show-current")
        assert br.stdout.strip() == "feat-thing"
        assert "cd " in r.stdout, "must print how to get there"

    def test_second_run_attaches_instead_of_failing(self, repo, data_dir):
        _run(["work", "feat-thing"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        r = _run(["work", "feat-thing"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "already" in (r.stdout + r.stderr)

    def test_slashed_topic_gets_a_flat_directory(self, repo, data_dir):
        r = _run(["work", "feat/flat"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert (data_dir / "worktrees" / "feat-flat").exists()
        br = _git(data_dir / "worktrees" / "feat-flat",
                  "branch", "--show-current")
        assert br.stdout.strip() == "feat/flat", "the BRANCH keeps its slash"

    def test_existing_local_branch_is_reused(self, repo, data_dir):
        _git(repo, "branch", "already-here")
        r = _run(["work", "already-here"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        wt = data_dir / "worktrees" / "already-here"
        br = _git(wt, "branch", "--show-current")
        assert br.stdout.strip() == "already-here"


class TestWorkListAndRemove:
    def test_list_shows_the_worktree(self, repo, data_dir):
        _run(["work", "listed"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        r = _run(["work"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "listed" in r.stdout
        assert "clean" in r.stdout

    def test_remove_deletes_a_clean_worktree(self, repo, data_dir):
        _run(["work", "goner"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        r = _run(["work", "--remove", "goner"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert not (data_dir / "worktrees" / "goner").exists()

    def test_remove_refuses_uncommitted_work(self, repo, data_dir):
        _run(["work", "precious"], repo, {"HIVV_DATA_DIR": str(data_dir)})
        wt = data_dir / "worktrees" / "precious"
        (wt / "scratch.txt").write_text("uncommitted!\n")
        r = _run(["work", "--remove", "precious"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode != 0, "uncommitted work must never be deleted"
        assert "uncommitted" in (r.stdout + r.stderr)
        assert wt.exists()

    def test_no_repo_is_a_clear_error(self, tmp_path):
        r = _run(["work", "x"], tmp_path, {})
        assert r.returncode != 0
        assert "repo" in (r.stdout + r.stderr).lower()


class TestProductionTreeGuardian:
    def test_commit_in_production_tree_refuses(self, repo, data_dir):
        (repo / "b.txt").write_text("scratch\n")
        _git(repo, "add", "-A")
        r = _run(["git", "commit", "-m", "chore: scratch"], repo,
                 {"HIVV_DATA_DIR": str(data_dir),
                  "HIVV_PRODUCTION_TREE": str(repo)})
        assert r.returncode != 0, "the production tree must refuse commits"
        out = r.stdout + r.stderr
        assert "PRODUCTION tree" in out
        assert "hivv work" in out, "the refusal must name the way out"
        # nothing was committed
        st = _git(repo, "status", "--porcelain")
        assert st.stdout.strip(), "the file must still be uncommitted"

    def test_force_overrides_the_guardian(self, repo, data_dir):
        (repo / "b.txt").write_text("scratch\n")
        _git(repo, "add", "-A")
        r = _run(["git", "commit", "-m", "chore: scratch", "--force"], repo,
                 {"HIVV_DATA_DIR": str(data_dir),
                  "HIVV_PRODUCTION_TREE": str(repo)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "committed" in r.stdout

    def test_normal_repos_are_untouched(self, repo, data_dir):
        """No HIVV_PRODUCTION_TREE, default path is elsewhere → no refusal."""
        (repo / "b.txt").write_text("fine\n")
        _git(repo, "add", "-A")
        r = _run(["git", "commit", "-m", "chore: fine"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "committed" in r.stdout

    def test_marker_file_declares_production_without_any_env(self, repo, data_dir):
        """The box-local .hivv-production marker — no path in shipped code."""
        (repo / ".hivv-production").write_text("deploy source\n")
        (repo / "b.txt").write_text("scratch\n")
        _git(repo, "add", "-A")
        r = _run(["git", "commit", "-m", "chore: scratch"], repo,
                 {"HIVV_DATA_DIR": str(data_dir)})
        assert r.returncode != 0, "a marked tree must refuse commits"
        assert "PRODUCTION tree" in (r.stdout + r.stderr)
        # ...and the file stays uncommitted
        assert _git(repo, "status", "--porcelain").stdout.strip()

    def test_shipped_code_never_names_the_deployment_path(self, cli):
        """The repo MOVES — no /var/www/vhosts literal in the guardian."""
        import inspect
        src = (inspect.getsource(cli._is_production_tree)
               + inspect.getsource(cli._production_tree_refusal))
        import re
        assert re.search(r"/var/www/vhosts/", src) is None, (
            "shipped code must derive the production tree, not write it down"
        )


class TestParser:
    def test_work_subcommand_exists(self, cli):
        parser = cli.build_parser()
        import argparse
        for action in parser._actions:
            if isinstance(action, argparse._SubParsersAction):
                assert "work" in action.choices, "hivv work must be parseable"
                return
        pytest.fail("no subparsers found")

    def test_git_has_force_flag(self, cli):
        parser = cli.build_parser()
        import argparse
        for action in parser._actions:
            if isinstance(action, argparse._SubParsersAction):
                git_p = action.choices.get("git")
                if git_p is not None:
                    r = git_p.parse_args(["commit", "-m", "fix(x): y", "--force"])
                    assert r.force is True
                    return
        pytest.fail("git subparser not found")
