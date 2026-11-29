"""tests/test_binary_contract.py — packaging/check_deps.py is the gate that
keeps the frozen binary honest, and its FIRST EVER run (the v0.3.0 tag)
proved the old version wrong: it failed on cryptography and pytest — both
properly guarded behind try/except ImportError with real fallbacks (openssl
for identity signing, unittest for verify) — imports a stdlib-only binary
degrades from, never crashes on.

Pinned here: the real CLI passes; an UNGUARDED non-stdlib import fails; a
GUARDED one passes; and a non-stdlib import in a HANDLER body fails (a
fallback that needs a package is not a fallback).
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CHECK = REPO / "packaging" / "check_deps.py"


def _run(src: str) -> subprocess.CompletedProcess:
    import tempfile
    p = Path(tempfile.mkdtemp(prefix="bincontract-")) / "cli.py"
    p.write_text(src, encoding="utf-8")
    return subprocess.run([sys.executable, str(CHECK), str(p)],
                          capture_output=True, text=True, timeout=30)


def test_the_real_cli_passes():
    p = subprocess.run([sys.executable, str(CHECK),
                        str(REPO / "public_html" / "hivv-cli.py")],
                       capture_output=True, text=True, timeout=60)
    assert p.returncode == 0, p.stdout + p.stderr
    assert "OK:" in p.stdout


def test_unguarded_non_stdlib_fails():
    p = _run("import requests\nprint('hi')\n")
    assert p.returncode == 1
    assert "unguarded non-stdlib" in p.stdout
    assert "requests" in p.stdout


def test_guarded_non_stdlib_passes():
    p = _run(
        "try:\n"
        "    import requests\n"
        "except ImportError:\n"
        "    requests = None\n"
        "print('degrades honestly')\n")
    assert p.returncode == 0, p.stdout + p.stderr
    assert "requests" in p.stdout          # reported as guarded-optional


def test_handler_body_imports_are_still_checked():
    # a FALLBACK that itself needs a package is not a fallback
    p = _run(
        "try:\n"
        "    import requests\n"
        "except ImportError:\n"
        "    import urllib3\n"
        "print('fake fallback')\n")
    assert p.returncode == 1
    assert "urllib3" in p.stdout
