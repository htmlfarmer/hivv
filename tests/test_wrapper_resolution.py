"""Which file does the `hivv` wrapper actually exec? (CLIENT_FILE resolution)

The bug this pins (and the one the launcher test on main spells out): on a
ROOT-OWNED install the agent self-heals into ~/.local/lib/hivv while the
operator's wrapper still runs the root copy — so the person and the agent run
DIFFERENT versions of the same tool, and the one you type is the stale one.

The wrapper now prefers the user-local copy when the install dir is not ours
to write. Four behaviours matter, and only the first three literals are pinned
elsewhere (tests/test_upgrade_review.py), so the BEHAVIOUR lives here:

  A  writable install dir        -> the install copy   (nothing to fix)
  B  root-owned dir + user copy  -> the USER copy      (the fix)
  C  HIVV_CLIENT_FILE set        -> that path, ALWAYS  (an override must win)
  D  root-owned dir, no user copy-> the install copy   (old path; the
     download branch still owns saying "cannot write")

Runs the REAL script with the post-resolution half cut away, so no network,
no download, no exec — and it is skipped as root, where -w is true for
everything and scenario B cannot exist.
"""
import os
import shutil
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
WRAPPER = REPO / "public_html" / "hivv"

# Everything AFTER the resolution block (need_python onward) is cut: the test
# is about which path is chosen, and the remainder would download or exec.
CUT = "\nneed_python\n"


def _harness() -> str:
    src = WRAPPER.read_text(encoding="utf-8")
    assert CUT in src, "the wrapper's structure changed — update this cut point"
    return src[:src.index(CUT)] + ' echo "RESOLVED=$CLIENT_FILE"\n'


def _run(tmp_path, *, writable: bool, user_copy: bool, env=None):
    bin_dir = tmp_path / "bin"
    lib = tmp_path / "lib" / "hivv"
    home = tmp_path / "home"
    bin_dir.mkdir(parents=True, exist_ok=True)
    lib.mkdir(parents=True, exist_ok=True)
    script = bin_dir / "hivv"
    script.write_text(_harness())
    script.chmod(0o755)
    if user_copy:
        uc = home / ".local" / "lib" / "hivv"
        uc.mkdir(parents=True, exist_ok=True)
        (uc / "hivv-cli.py").write_text("#!/usr/bin/env python3\n")
    if not writable:
        lib.chmod(0o555)          # the root-owned case: no write bit for us

    e = dict(os.environ)
    e.pop("HIVV_CLIENT_FILE", None)
    e["HIVV_USER_CLI"] = str(home / ".local" / "lib" / "hivv" / "hivv-cli.py")
    e["HOME"] = str(home)
    if env:
        e["HIVV_CLIENT_FILE"] = env
    try:
        r = subprocess.run(["bash", str(script)], capture_output=True,
                           text=True, env=e, timeout=20)
    finally:
        lib.chmod(0o755)
    line = [l for l in r.stdout.splitlines() if "RESOLVED=" in l]
    assert line, f"wrapper produced no resolution (rc={r.returncode}): {r.stderr[:300]}"
    return line[0].split("=", 1)[1]


@pytest.mark.skipif(os.geteuid() == 0,
                    reason="root can write anywhere — -w is always true, so "
                           "the root-owned scenario cannot be constructed")
def test_a_writable_install_dir_keeps_the_install_copy(tmp_path):
    got = _run(tmp_path, writable=True, user_copy=True)
    assert got == str(tmp_path / "lib" / "hivv" / "hivv-cli.py")


@pytest.mark.skipif(os.geteuid() == 0, reason="root can write anywhere")
def test_a_root_owned_dir_prefers_the_user_local_copy(tmp_path):
    """THE FIX: the agent self-heals into ~/.local/lib/hivv, so that is the
    version the operator must run too — otherwise person and agent diverge."""
    got = _run(tmp_path, writable=False, user_copy=True)
    assert got == str(tmp_path / "home" / ".local" / "lib" / "hivv" / "hivv-cli.py")


@pytest.mark.skipif(os.geteuid() == 0, reason="root can write anywhere")
def test_an_explicit_client_file_always_wins(tmp_path):
    """An override must never be silently overridden by the preference —
    that is how a configured install ends up running an unexpected file."""
    got = _run(tmp_path, writable=False, user_copy=True, env="/custom/cli.py")
    assert got == "/custom/cli.py"


@pytest.mark.skipif(os.geteuid() == 0, reason="root can write anywhere")
def test_without_a_user_copy_the_old_path_survives(tmp_path):
    """No user copy exists → do NOT point at a file that is not there; the
    download branch owns explaining why it cannot write."""
    got = _run(tmp_path, writable=False, user_copy=False)
    assert got == str(tmp_path / "lib" / "hivv" / "hivv-cli.py")


def test_the_wrapper_still_parses_and_resolves_in_one_place():
    """One resolution, no second CLIENT_FILE= below it that would overwrite
    the choice (the exact bug the first draft of this fix had)."""
    src = WRAPPER.read_text(encoding="utf-8")
    assert src.count("CLIENT_FILE=\"") == 2,         "exactly the two branches of the resolution if/else"
    r = subprocess.run(["bash", "-n", str(WRAPPER)], capture_output=True,
                       text=True)
    assert r.returncode == 0, r.stderr
