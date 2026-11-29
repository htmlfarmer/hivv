"""tests/test_release_version.py — a tagged release must report its tag.

THE BUG THIS PINS: v0.3.0 was tagged, five binaries were built and the
frozen linux binary ran --healthcheck green... and printed version 0.2.0.
Nobody bumps CLI_VERSION automatically; the server reads it for /api/version
(server.js parses CLI_VERSION out of the source with a fallback to 0.2.0),
so the whole fleet would have answered with the OLD number under the NEW
release.

The floor assertion is deliberately a FLOOR (>= 0.3.0), not equality with a
hand-typed string: the next release must bump it, but this test can never
silently regress below the version already published. Line-scan instead of
regex on purpose: quoting-sensitive patterns break in too many layers.
"""

from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

RELEASED = (0, 3, 0)          # the first tagged release (v0.3.0, 2026-11-29)


def _version_raw() -> str:
    for line in CLI.read_text(encoding="utf-8").splitlines():
        if line.startswith("CLI_VERSION"):
            raw = line.split("=", 1)[1].strip()
            return raw.strip(chr(34) + chr(39))   # strip double or single quote
    raise AssertionError("CLI_VERSION constant missing from hivv-cli.py")


def _version() -> tuple:
    parts = tuple(int(p) for p in _version_raw().split("."))
    assert len(parts) == 3, f"CLI_VERSION must be semver X.Y.Z, got {_version_raw()!r}"
    return parts


def test_cli_version_is_at_least_the_published_release():
    assert _version() >= RELEASED, (
        f"CLI_VERSION {_version()} is below the PUBLISHED v0.3.0 — "
        "a released tag must never be answered by an older number"
    )


def test_server_reads_the_same_constant():
    # server.js parses CLI_VERSION from this exact line; the constant must
    # exist, start the line, and carry a value (the regex there falls back
    # to 0.2.0 on any miss — a silent stale version)
    src = CLI.read_text(encoding="utf-8")
    lines = [ln for ln in src.splitlines() if ln.startswith("CLI_VERSION")]
    assert lines, "server.js would silently fall back to the old version"
    assert "=" in lines[0] and _version_raw(), "CLI_VERSION must carry a value"
    srv = (REPO / "api" / "server.js").read_text(encoding="utf-8")
    assert "CLI_VERSION" in srv, "server.js no longer reads the CLI constant"
