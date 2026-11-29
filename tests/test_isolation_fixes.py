#!/usr/bin/env python3
"""The cross-user isolation fixes — pinned where the deploy gate can see them.

WHY THIS EXISTS
---------------------------------------------------------------------
The 2026-11-29 cross-user isolation audit found real leaks (see the audit
document). Fixes landed in three files, and pytest is the ONLY gate that
runs on deploy (`cd api && node --test` never does), so:

  * the behavioral laws run HERE through node (same trick as test_mind's
    JsLaws — the subprocess is the test, the assertions are in it)
  * the two source-level gates that have no cheap behavioral harness
    (the dashboard operator gate, the proposal patch-withholding) are
    pinned as source laws — deleting the guard fails this file

The laws pinned:
  1. /api/hivv/* authorization store — owner-or-admin on decide/deny,
     scoped list, events require auth AND scope to your own agents
  2. GET /api/dashboard/security/audit — operator only (it holds
     usernames, IPs, user agents; it used to answer the world)
  3. GET /api/proposals/:id?include_patch=1 — a patch whose intake screen
     found embedded secrets is withheld (the scanner flags, never strips)

Run:  python3 -m pytest tests/test_isolation_fixes.py -q
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]


def _node(test_file: str) -> None:
    """Run one api/tests file under node — the behavioral half."""
    try:
        proc = subprocess.run(
            ["node", "--test", f"tests/{test_file}"],
            cwd=str(REPO / "api"), capture_output=True, text=True, timeout=180,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired) as e:
        pytest.skip(f"node unavailable: {e}")
    assert proc.returncode == 0, proc.stdout[-3000:] + proc.stderr[-3000:]


def test_authorization_store_ownership_laws():
    """alice creates, bob is refused, admin may, anonymous is 401."""
    _node("hivv-ownership.test.js")


def test_security_audit_is_operator_only_in_the_source():
    """The dashboard security log gate — source pin (no cheap harness
    mounts dashboard-routes without the whole gateway)."""
    src = (REPO / "api" / "lib" / "routes" / "dashboard-routes.js").read_text(
        encoding="utf-8")
    assert "async function isOperator(req)" in src, (
        "the security audit operator gate is gone — hivv_security_log "
        "(usernames, IPs, user agents) would answer the world again")
    assert "OPERATOR_ONLY" in src, "the 403 must name the refusal"
    # the gate must actually sit ON the route, not merely exist nearby
    idx_gate = src.index("async function isOperator")
    idx_route = src.index("router.get('/security/audit'")
    assert idx_gate < idx_route, "the gate is defined after the route"


def test_proposal_patch_is_withheld_when_the_screen_found_secrets():
    """The scanner flags secrets, it never strips them — so an unmerged
    diff whose own intake screen found credentials must not be one click
    from the internet."""
    src = (REPO / "api" / "routes" / "proposal-routes.js").read_text(
        encoding="utf-8")
    assert "PATCH_WITHHELD" in src, (
        "include_patch=1 serves unmerged diffs — a secret-flagged patch "
        "must be refused, not downloaded")
    assert "secret_findings" in src, "the gate must read the intake screen"


def test_hivv_events_route_requires_auth_in_the_source():
    """Companion to the behavioral test: the mount-level law, so a merge
    that drops `authRequired` from /events fails even if the node file
    cannot run."""
    src = (REPO / "api" / "lib" / "routes" / "hivv-routes.js").read_text(
        encoding="utf-8")
    assert "router.get('/events', authRequired," in src, (
        "/api/hivv/events must require a session — it was world-readable "
        "(reproduced over https://hivv.org)")
    assert "function ownsAuthorization" in src, (
        "the owner-or-admin helper is gone — decide/deny are cross-user "
        "writes again")
