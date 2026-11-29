"""Tests for FILE_INDEX.md — the map of every file, and the hivv.zip manifest.

WHY THIS EXISTS
Two questions get asked constantly: "what is going on in all the files?"
(humans) and "where do I start?" (AIs handed the repo or the zip). The
index answers both — one line per file, grouped by directory, with a
60-second tour up top. It doubles as the MANIFEST of hivv.zip: files the
bundle skips are tagged with the reason, so nothing vanishes silently.

THE FRESHNESS CONTRACT (the same law as tests/test_testmap.py)
An index that silently goes stale is worse than no index: it describes
files that no longer exist and misses files that do. The committed index
is compared byte-for-byte against a fresh regeneration — add a file,
rename one, change a header the extractor reads — and this suite fails
with "run python3 scripts/gen_file_index.py". The index rots loudly or
not at all.

Also pinned: every file carries a real description (never the
"_(no description yet)_" placeholder), and every file excluded from the
zip carries a human-readable reason.
"""
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
GEN = REPO / "scripts" / "gen_file_index.py"
INDEX = REPO / "FILE_INDEX.md"


def _render() -> str:
    """Regenerate the index in-process (no writes) and return it."""
    sys.path.insert(0, str(REPO / "scripts"))
    try:
        import gen_file_index
        return gen_file_index.render()
    finally:
        sys.path.pop(0)


class TestIndexIsFresh:
    def test_committed_index_matches_regeneration(self):
        """THE contract: add, rename, or re-describe a file without regenerating → red."""
        fresh = _render()
        committed = INDEX.read_text(encoding="utf-8") if INDEX.exists() else ""
        assert committed == fresh, (
            "FILE_INDEX.md is STALE — regenerate it:\n"
            "    python3 scripts/gen_file_index.py"
        )

    def test_check_mode_agrees(self):
        """--check (the human-facing door) must reach the same verdict."""
        r = subprocess.run(
            [sys.executable, str(GEN), "--check"],
            capture_output=True, text=True, cwd=REPO,
        )
        assert r.returncode == 0, r.stdout + r.stderr


class TestIndexContent:
    @pytest.fixture(scope="class")
    def text(self) -> str:
        return INDEX.read_text(encoding="utf-8")

    def test_every_git_file_is_listed(self, text):
        """Coverage: the index is the repo's inventory, not a sample."""
        tracked = subprocess.run(
            ["git", "ls-files", "-z"], cwd=REPO,
            capture_output=True, text=True, check=True,
        ).stdout.split("\0")
        missing = [p for p in tracked if p and f"`{p}`" not in text]
        assert not missing, (
            f"{len(missing)} tracked file(s) missing from FILE_INDEX.md: "
            f"{missing[:10]}\nrun: python3 scripts/gen_file_index.py"
        )

    def test_no_placeholder_descriptions(self, text):
        """Every file gets a real description — the placeholder is a to-do."""
        assert "no description yet" not in text, (
            "FILE_INDEX.md has placeholder descriptions — add them to EXTRA "
            "in scripts/gen_file_index.py, then regenerate"
        )

    def test_zip_exclusions_carry_a_reason(self, text):
        """A file skipped by the zip must say WHY, right in the index."""
        for line in text.splitlines():
            if "not in hivv.zip:" in line:
                reason = line.split("not in hivv.zip:", 1)[1].strip()
                assert reason.endswith(")*"), line
                assert len(reason) > 6, f"vague zip-exclusion reason: {line}"

    def test_tour_and_manifest_header_present(self, text):
        """The entry points an AI/human reader relies on."""
        assert "## The 60-second tour" in text
        assert "Received `hivv.zip`?" in text
        assert "AGENTS.md" in text.split("## The 60-second tour", 1)[1]

    def test_no_session_paths(self, text):
        """The index travels inside the zip — it must not name this session's
        checkout. (/var/www/vhosts/hivv.org is allowed: the repo's own file
        headers mention it, and it is the production path, not a temp path.)"""
        # The docstring's carve-out, made real: on this box REPO *is* the
        # production tree (deploy.sh's own header names it, and the index
        # quotes file headers), so asserting it away fails only here while CI
        # — whose REPO is a temp checkout — passes. Guard the thing the
        # docstring actually promises: no TEMP/session checkout path.
        if str(REPO) != "/var/www/vhosts/hivv.org":
            assert str(REPO) not in text
        assert "opencode/worktree" not in text
        assert "/tmp/opencode" not in text


class TestZipSelection:
    def test_zip_excludes_dumps_logs_and_images(self):
        sys.path.insert(0, str(REPO / "scripts"))
        try:
            import gen_file_index as gen
        finally:
            sys.path.pop(0)
        for path in (
            "nohup.out",
            "backups/hivv_pre_changes_20260823_204028.dump",
            "logo/hivv-logo-1024.png",
            "public_html/lib/d3/d3.v7.min.js",
        ):
            reason = gen.zip_reason(path)
            assert reason, f"{path} should be excluded from hivv.zip"
        # …and the real source files stay IN.
        for path in ("AGENTS.md", "api/server.js", "public_html/hivv-cli.py"):
            assert gen.zip_reason(path) is None, f"{path} must be in hivv.zip"

    def test_zip_obeys_its_own_manifest(self):
        """Every file IN the zip is listed untagged; every tagged file is out."""
        sys.path.insert(0, str(REPO / "scripts"))
        try:
            import gen_file_index as gen
        finally:
            sys.path.pop(0)
        text = INDEX.read_text(encoding="utf-8")
        tagged = {
            line.split("`", 2)[1]
            for line in text.splitlines()
            if "not in hivv.zip:" in line and "`" in line
        }
        for p in gen.all_files():
            reason = gen.zip_reason(p)
            if reason is None:
                assert p not in tagged, f"{p} is in the zip but tagged as excluded"
            else:
                assert p in tagged, f"{p} is excluded but not tagged in the index"
