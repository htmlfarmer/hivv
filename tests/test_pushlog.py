#!/usr/bin/env python3
"""tests/test_pushlog.py — the cross-session push channel.

WHY THIS EXISTS
Commit messages explain the CODE; they rarely explain the SESSION. Several
AIs push to this repo at once, and the thing that hurts is not a bad diff —
it is not knowing that someone else is MID-WORK in the same files, that a
migration rides the push, or that a dead end was already walked. PUSHLOG.md
(MOVES.md's philosophy, applied to every push) + `hivv ship --note` is the
channel; the `knowledge` mirror makes it findable BEFORE the next pull.

What is pinned here:
  * PUSHLOG.md exists, states its rules, entries are newest-first with the
    three required fields (Shipping / Touching / Heads-up)
  * AGENTS.md rule 7 tells sessions to use it; the PR template carries the
    same session-notes shape for PR-flow AIs
  * the CLI parses --note, and _pushlog_append prepends under the Entries
    marker (or creates the file from the header), fills migration heads-up,
    preserves multi-line notes, and refuses an empty note
  * END TO END: ship --note stages the entry WITH the commit, pushes it to
    origin, and — when the hub is DEAD (HIVV_HUB to a closed port) — still
    exits 0 with "knowledge: skipped". A down hub never blocks a push; the
    PUSHLOG entry is the source of truth.
  * a dry run writes NOTHING (the rails: --dry-run changes nothing)

No network (hub is a dead local port), no $HOME writes (tmp data dirs).
"""
from __future__ import annotations

import importlib.util
import re
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent
CLI = REPO / "public_html" / "hivv-cli.py"
PUSHLOG = REPO / "PUSHLOG.md"
TEMPLATE = REPO / ".github" / "PULL_REQUEST_TEMPLATE.md"
DEAD_HUB = "http://127.0.0.1:9"   # closed port: instant refusal, no network


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivvcli_pushlog", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["hivvcli_pushlog"] = mod
    spec.loader.exec_module(mod)
    return mod


def _run(args, cwd, env_extra=None):
    import os
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        [sys.executable, str(CLI)] + args, cwd=str(cwd),
        capture_output=True, text=True, timeout=300, env=env)


def _git(cwd, *args):
    return subprocess.run(
        ["git", "-C", str(cwd)] + list(args),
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
    _git(r, "checkout", "-q", "-b", "topic")
    return r


@pytest.fixture()
def data_dir(tmp_path):
    d = tmp_path / "hivv-data"
    d.mkdir(exist_ok=True)
    return d


# ── the file itself ─────────────────────────────────────────────────────────

class TestPushlogFile:
    def test_exists_and_states_its_rules(self):
        assert PUSHLOG.exists(), "PUSHLOG.md is the cross-session channel"
        text = PUSHLOG.read_text(encoding="utf-8")
        assert "## Entries (newest first)" in text
        assert "hivv ship" in text and "--note" in text
        assert "No secrets" in text

    def test_every_heading_is_a_recognised_entry(self):
        """A heading the date regex does not match is SILENTLY SKIPPED —
        the entry is never validated, never ordered, and effectively lost,
        while the suite stays green.

        Found 2026-11-30: an entry I appended came out as
        `### 026-11-30` (a slice off-by-one stripped the leading digit).
        `grep -c` for the pattern returned one fewer than the number of
        `### ` headings, and nothing failed. Count them against each other.
        """
        lines = PUSHLOG.read_text(encoding="utf-8").splitlines()
        headings = [l for l in lines if l.startswith("### ")]
        assert headings, "at least one entry"
        recognised = [l for l in headings
                      if re.match(r"^### \d{4}-\d{2}-\d{2} — ", l)]
        dropped = [l[:70] for l in headings if l not in recognised]
        assert not dropped, (
            f"{len(dropped)} heading(s) do not match the entry pattern and "
            f"would be silently skipped: {dropped}")

    def test_entries_are_newest_first_with_required_fields(self):
        lines = PUSHLOG.read_text(encoding="utf-8").splitlines()
        heads = [(i, l) for i, l in enumerate(lines)
                 if re.match(r"^### \d{4}-\d{2}-\d{2} — ", l)]
        assert heads, "at least one seed entry"
        # dates must not go backwards
        dates = [l[4:14] for _i, l in heads]
        assert dates == sorted(dates, reverse=True), "newest first"
        # every entry carries the three required fields
        for idx, (i, _l) in enumerate(heads):
            end = heads[idx + 1][0] if idx + 1 < len(heads) else len(lines)
            block = "\n".join(lines[i:end])
            for field in ("**Shipping:**", "**Touching:**", "**Heads-up:**"):
                assert field in block, f"entry {i} missing {field}"


# ── the rule and the PR shape ───────────────────────────────────────────────

class TestRuleAndTemplate:
    def test_agents_rule7_points_at_the_channel(self):
        text = (REPO / "AGENTS.md").read_text(encoding="utf-8")
        assert "Announce your push" in text
        assert "PUSHLOG.md" in text and "--note" in text
        assert "never blocks a push" in text

    def test_pr_template_carries_session_notes(self):
        text = TEMPLATE.read_text(encoding="utf-8")
        for sec in ("## What ships", "## Why",
                    "## Session notes (for the other AIs)",
                    "## How it was verified"):
            assert sec in text, f"template missing {sec}"
        assert "Touching:" in text and "Heads-up:" in text


# ── CLI wiring ──────────────────────────────────────────────────────────────

class TestCliWiring:
    def test_note_flag_parses(self, cli):
        args = cli.build_parser().parse_args(
            ["ship", "-m", "docs(x): t", "--note", "shipping something"])
        assert args.note == "shipping something"

    def test_helpers_exist(self, cli):
        assert callable(cli._pushlog_append)
        assert callable(cli._pushlog_announce)
        assert "## Entries (newest first)" in cli._PUSHLOG_HEADER

    def test_ship_help_mentions_the_flag(self):
        out = _run(["ship", "--help"], REPO)
        assert "--note" in (out.stdout + out.stderr)


# ── _pushlog_append: the writer ─────────────────────────────────────────────

class TestAppend:
    @pytest.fixture()
    def root(self, tmp_path):
        return tmp_path

    def test_creates_from_header_when_missing(self, cli, root):
        ok = cli._pushlog_append(root, "ai-x", "feat(x): first",
                                 "shipping the first thing", ["api/lib/x.js"])
        assert ok
        text = (root / "PUSHLOG.md").read_text(encoding="utf-8")
        assert "PUSHLOG.md — what each push" in text
        assert "## Entries (newest first)" in text
        assert "**Shipping:** shipping the first thing" in text
        assert "**Touching:** api/lib/x.js" in text
        assert "**Heads-up:** tier 2" in text and "no migration" in text

    def test_newest_first_and_multiline_body(self, cli, root):
        cli._pushlog_append(root, "ai-x", "feat(x): first", "first note",
                            ["a.txt"])
        cli._pushlog_append(root, "ai-y", "feat(y): second",
                            "second note\n\nLearned: the lesson", ["b.txt"])
        text = (root / "PUSHLOG.md").read_text(encoding="utf-8")
        assert text.index("second note") < text.index("first note")
        assert "Learned: the lesson" in text
        assert text.count("## Entries (newest first)") == 1

    def test_migration_push_gets_the_heads_up(self, cli, root):
        cli._pushlog_append(root, "ai-x", "feat(x): schema",
                            "new table", ["api/migrations/043_z.sql"])
        text = (root / "PUSHLOG.md").read_text(encoding="utf-8")
        assert "1 migration(s) — deploy applies them" in text

    def test_empty_note_refuses(self, cli, root):
        assert cli._pushlog_append(root, "ai-x", "m", "   ", ["a.txt"]) is False
        assert not (root / "PUSHLOG.md").exists()

    def test_failure_never_raises(self, cli, tmp_path):
        # a directory where the file should be -> write fails -> False, no raise
        blocker = tmp_path / "PUSHLOG.md"
        blocker.mkdir()
        assert cli._pushlog_append(tmp_path, "ai-x", "m", "note",
                                   ["a.txt"]) is False


# ── end to end through the real ship ────────────────────────────────────────

class TestShipEndToEnd:
    def test_note_rides_the_commit_and_push(self, repo, data_dir):
        (repo / "b.txt").write_text("two\n")
        r = _run(["ship", "-m", "docs(x): pushlog e2e",
                  "--note", "shipping the e2e proof\n\nLearned: it works",
                  "--no-tests"], repo,
                 {"HIVV_DATA_DIR": str(data_dir), "HIVV_HUB": DEAD_HUB})
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "PUSHLOG: entry staged" in out
        assert "pushed topic" in out
        # the entry is IN the commit that reached origin
        show = _git(repo, "show", "HEAD", "--name-only")
        assert "PUSHLOG.md" in show.stdout
        committed = _git(repo, "show", "HEAD:PUSHLOG.md")
        assert "shipping the e2e proof" in committed.stdout
        assert "Learned: it works" in committed.stdout
        assert re.search(r"### \d{4}-\d{2}-\d{2} — topic", committed.stdout)
        remote = subprocess.run(
            ["git", "--git-dir", str(repo.parent / "origin.git"),
             "show", "refs/heads/topic:PUSHLOG.md"],
            capture_output=True, text=True, timeout=30)
        assert "shipping the e2e proof" in remote.stdout,             "the entry must reach origin with the push"

    def test_dead_hub_never_blocks_the_push(self, repo, data_dir):
        """THE law: the knowledge mirror is best-effort. HIVV_HUB points at
        a closed port — the push must still succeed and SAY it skipped."""
        (repo / "c.txt").write_text("three\n")
        r = _run(["ship", "-m", "docs(x): offline mirror",
                  "--note", "hub will be down here", "--no-tests"], repo,
                 {"HIVV_DATA_DIR": str(data_dir), "HIVV_HUB": DEAD_HUB})
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "knowledge: skipped" in out
        assert "pushed topic" in out
        # and the PUSHLOG entry is still there — the source of truth
        committed = _git(repo, "show", "HEAD:PUSHLOG.md")
        assert "hub will be down here" in committed.stdout

    def test_dry_run_writes_nothing(self, repo, data_dir):
        (repo / "d.txt").write_text("four\n")
        r = _run(["ship", "-m", "docs(x): dry note", "--note", "nope",
                  "--dry-run"], repo,
                 {"HIVV_DATA_DIR": str(data_dir), "HIVV_HUB": DEAD_HUB})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "dry run" in r.stdout
        assert not (repo / "PUSHLOG.md").exists(),             "a dry run must not write the entry"

    def test_ship_without_note_leaves_pushlog_alone(self, repo, data_dir):
        (repo / "e.txt").write_text("five\n")
        r = _run(["ship", "-m", "docs(x): quiet", "--no-tests"], repo,
                 {"HIVV_DATA_DIR": str(data_dir), "HIVV_HUB": DEAD_HUB})
        assert r.returncode == 0, r.stdout + r.stderr
        assert not (repo / "PUSHLOG.md").exists(),             "no note = no entry (PUSHLOG is never padded with noise)"


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
