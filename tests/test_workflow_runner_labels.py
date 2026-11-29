"""tests/test_workflow_runner_labels.py — retired runner labels must never
enter .github/workflows.

THE BUG THIS PINS: the first-ever execution of build-cli-binaries.yml (tag
v0.3.0, 2026-11-29) queued FOREVER on macos-13 (retired 2025-12-04) and had
its macos-14 job force-cancelled (retired 2026-11-02 — 27 days earlier),
while the ubuntu/windows builds went green. The workflow had never run
before the first tag, so nothing had ever executed its labels: a job queued
35+ minutes is what an untested matrix looks like. This test IS the check,
permanent.

Only labels whose retirement dates are KNOWN are listed — the test must
never guess (a wrong entry would block every PR for nothing). Moving labels
(*-latest) are always fine; matrix os: entries and runs-on scalars are both
scanned, comma-lists included.
"""

from __future__ import annotations

import re
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
WORKFLOWS = sorted((REPO / ".github" / "workflows").glob("*.yml"))

# label -> retirement date (GitHub actions/runner-images announcements)
RETIRED = {
    "macos-12": "2024-12-03",
    "macos-13": "2025-12-04",
    "macos-14": "2026-11-02",
    "ubuntu-20.04": "2025-04-01",
}

GHA_EXPR = "$" + "{"   # built at runtime: a literal dollar-brace


def _labels(text: str) -> set:
    """Every runner label the file names: matrix os: entries + runs-on."""
    out = set()
    for m in re.finditer(r"^\s*(?:os|runs-on):\s*(.+)$", text, re.MULTILINE):
        raw = m.group(1).split("#", 1)[0].strip()
        for part in raw.strip("[]").split(","):
            part = part.strip().strip("'\"")
            if part and not part.startswith(GHA_EXPR):
                out.add(part)
    return out


def test_at_least_the_three_workflows_exist():
    # a vacuous pass (empty glob) would hide the whole point
    names = [p.name for p in WORKFLOWS]
    assert "build-cli-binaries.yml" in names
    assert len(names) >= 3


def test_no_workflow_names_a_retired_runner_label():
    findings = []
    for wf in WORKFLOWS:
        for label in sorted(_labels(wf.read_text(encoding="utf-8"))):
            if label in RETIRED:
                findings.append(f"{wf.name}: {label} (retired {RETIRED[label]})")
    assert not findings, (
        "retired GitHub runner labels — these queue forever or get force-"
        "cancelled: " + "; ".join(findings)
    )


def test_the_binaries_matrix_still_covers_five_real_targets():
    text = (REPO / ".github" / "workflows" / "build-cli-binaries.yml").read_text(
        encoding="utf-8")
    for target in ("linux-x86_64", "linux-arm64", "macos-x86_64",
                   "macos-arm64", "windows-x86_64"):
        assert f"target: {target}" in text, target
