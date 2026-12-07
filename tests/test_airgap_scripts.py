"""Static pins for the two air-gap scripts.

WHY STATIC: the real runs need a network namespace and take ~40s each, so
they live in `.github/workflows/no-egress.yml`. But both scripts have already
been WRONG in ways a full run only catches late — so the specific assertions
that were wrong are pinned here, cheaply, where the pytest deploy gate will
trip over a regression immediately.

Bugs these pins exist for (both found by RUNNING V1, 2026-12-06):

1. `no-egress-check.sh` listed `/mcp` among doors that must 404. Q4 moved
   /mcp from PRIVATE_DROP to PRIVATE_KEEP, so it answers 405 to a GET —
   correct behaviour the script called a failure. A kept door and a dropped
   door must never be asserted by the same loop.

2. `airgap-e2e.sh` grepped the OUTER archive for `hivv-mem/store.json`.
   The archive is two layers (outer: `./etc/hivv.env` + `./data.tar.gz`; the
   data lives in the inner one), so the check reported "the memory would be
   lost" while the restore was quietly succeeding. A test that fails while the
   thing under test works is worse than no test.
"""

import shutil
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
NO_EGRESS = REPO / "scripts" / "no-egress-check.sh"
AIRGAP = REPO / "scripts" / "airgap-e2e.sh"


def _read(p: Path) -> str:
    return p.read_text(encoding="utf-8")


def test_both_scripts_exist_and_are_valid_bash():
    for p in (NO_EGRESS, AIRGAP):
        assert p.is_file(), f"{p.name} missing — the air-gap proof is gone"
    if not shutil.which("bash"):
        import pytest
        pytest.skip("bash not available")
    for p in (NO_EGRESS, AIRGAP):
        r = subprocess.run(["bash", "-n", str(p)], capture_output=True, text=True)
        assert r.returncode == 0, f"{p.name} has a syntax error: {r.stderr}"


def test_mcp_is_asserted_as_KEPT_not_dropped():
    # Regression pin for bug 1. /mcp must NOT sit in the "must 404" loop, and
    # the script must actively assert it answers — otherwise a future edit can
    # put it back and Q4 silently reverts.
    src = _read(NO_EGRESS)
    dropped = [l for l in src.splitlines() if "for p in" in l and "/mcp" in l]
    assert not dropped, (
        "/mcp is back in a must-404 loop — Q4 KEEPS it on a company install. "
        f"offending line: {dropped[0].strip()}"
    )
    # Assert BEHAVIOUR, not wording. This pin originally demanded my own
    # literal string ("/mcp kept, not 404") and went RED the moment another
    # session independently fixed the same block with better prose — a pin
    # that couples to phrasing fails on a rewording while missing a real
    # regression. What matters: the probe exists and it is a REAL protocol
    # exchange, because "not 404" alone also matches a mounted-but-broken door.
    # Pin the PAYLOAD, not a keyword. The first attempt asserted the word
    # "jsonrpc" and passed under a canary that had deleted the whole probe —
    # because my own explanatory COMMENT above it still contained the word. A
    # pin satisfied by prose about the code is not a pin. The quoted payload
    # form appears only in the request actually sent.
    assert '"jsonrpc":"2.0"' in src, (
        "the script no longer SENDS a JSON-RPC initialize — 'not 404' also "
        "matches a door that is mounted but broken"
    )
    assert "MCP_BODY=" in src, "the probe no longer captures the reply"


def test_the_archive_check_looks_at_the_INNER_layer():
    # Regression pin for bug 2. The data lives in ./data.tar.gz inside the
    # archive; grepping the outer listing can never see it.
    src = _read(AIRGAP)
    assert "hivv-mem/store.json" in src, "the archive check no longer looks for the memory"
    # The CORRECT shape: extract ./data.tar.gz to a scratch dir, then list THAT.
    assert "'./data.tar.gz'" in src, "the archive check no longer opens the inner layer"
    assert "$TMPX/data.tar.gz" in src, "the archive check no longer lists the inner layer"

    # The BUGGY shape: listing the OUTER archive for a file that only exists
    # inside it. Pinned as a whole-line pattern rather than a same-line
    # coincidence with store.json — the original bug had them on ADJACENT
    # lines, which is exactly how the first version of this test failed to
    # catch its own canary. Found by canary-proving this pin (2026-12-06).
    outer = [l for l in src.splitlines()
             if 'tar -tzf "$ARCHIVE"' in l]
    assert not outer, (
        "this lists the OUTER archive for content, which is never there "
        "(the data lives in ./data.tar.gz inside it): "
        f"{outer[0].strip()}"
    )


def test_v1_actually_proves_the_whole_cycle():
    # The four phases must all be present, or "V1 done" is a claim about a
    # script that no longer does what A8.5 asks for.
    src = _read(AIRGAP)
    for needle, why in (
        ("/api/memory/remember", "write a memory"),
        ("backup create", "back it up"),
        ("backup restore", "restore it"),
        ("MUST SURVIVE A RESTORE", "read it back and compare the body"),
        ("egress-blocked.log", "assert nothing ever tried to leave"),
        ("unshare", "run inside a network namespace"),
    ):
        assert needle in src, f"V1 lost its '{why}' step ({needle})"


def test_v1_sends_both_auth_layers():
    # Writing a memory in private mode needs BOTH the bearer token (the
    # private-mode data-door gate) and a signed hivv_visitor cookie (the
    # memory identity law). Dropping either yields a 401/403 that looks like a
    # product bug but is correct behaviour — so pin that the script sends both.
    src = _read(AIRGAP)
    assert "Authorization: Bearer" in src, "the private-mode bearer gate is not satisfied"
    assert "cookie_for" in src, "the memory identity (signed cookie) is not satisfied"

def test_the_bundle_cleanup_matches_the_REAL_layout():
    """Regression pin for a no-op cleanup that leaked 102 gateways.

    The bundle test kills its gateway by matching cwd against "$2/api". The
    installer actually lays the app out at "$2/app/api", so the equality NEVER
    matched: the elaborate six-pass loop was a no-op, every run leaked a full
    gateway plus the installer waiting on it, and the suite eventually timed
    out (found live: 102 orphaned gateways, 95 hung installers).

    The lesson worth pinning is the SHAPE of the bug: a cleanup that compares
    against a path it ASSUMED rather than one it MEASURED. Match by suffix, so
    a layout change cannot silently re-break it.
    """
    src = (REPO / "tests" / "test_airgap_bundle.py").read_text(encoding="utf-8")
    assert "*/api" in src, (
        "the gateway kill loop no longer matches by suffix - it will only work "
        "if the installer layout stays exactly $2/api, which is the assumption "
        "that made it a no-op"
    )
    # the exact-equality form IS the bug; it must not come back
    naive = [l for l in src.splitlines()
             if '= "$2/api"' in l and "cwd" in l]
    assert not naive, (
        "the kill loop compares cwd for EQUALITY with $2/api again - the "
        "installer puts the app at $2/app/api, so this never matches: "
        f"{naive[0].strip()}"
    )


def test_the_installer_layout_the_cleanup_must_match():
    """The other half: pin the layout the cleanup is written against.

    If the installer stops nesting under app/, the suffix match still works
    (it is a suffix) - but this documents the actual shape, and fails loudly
    if someone reads the stale comment ("cwd == prefix/api") and "fixes" the
    test back to equality.
    """
    installer = (REPO / "public_html" / "companies" / "install-hivv.sh").read_text(
        encoding="utf-8"
    )
    assert "APP_DIR=" in installer, "the installer no longer defines APP_DIR"
    assert "prefix" in installer, "cannot tell how --prefix maps to APP_DIR anymore"
    # the gateway START line must still background the process (if it ever
    # runs in the FOREGROUND, the installer blocks forever and every caller
    # hangs waiting for it - which is the other half of the original hang)
    assert "nohup node server.js" in installer, (
        "the installer no longer backgrounds the gateway - it would block" 
    )
