#!/usr/bin/env python3
"""tests/test_company_privacy.py — the network-isolation suite.

WHY THIS EXISTS
---------------
We shipped a "Company Private" edition whose whole promise is *100% local,
100% private*: company data never leaves company-controlled infrastructure.
That promise is worth exactly nothing if it lives only in a doc, so this suite
proves it from the SOURCE rather than from the marketing.

Two kinds of check, both offline, neither touching $HOME or a database:

  * behavioural — the JavaScript laws run through `node -e`, because pytest is
    the deploy gate and the rules themselves live in JS. A substring search
    for "company" would pass on a comment; calling resolve() and watching it
    THROW does not.
  * structural  — file contents, for the wiring that has no callable surface
    (which routes are mounted, what the installer writes, what a doc claims).

The rule every assertion keeps: a failing test must say what to do about it.
"assert x" teaches nobody at 3am.

Coverage originates from khoji's ten-point checklist (2026-12-03); the
assertions here are the rigorous version of it.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parent.parent


def read(rel: str) -> str:
    """Read a repo file as utf-8, failing with the path if it is missing."""
    p = REPO / rel
    assert p.exists(), (
        f"{rel} is missing. It is part of the Company Private contract — "
        f"if it moved, update this test to follow it (see tests/TESTMAP.json)."
    )
    return p.read_text(encoding="utf-8")


def node(expr: str) -> str:
    """Run a JS expression against the repo's own modules and return stdout.

    No network, no database: these modules are pure resolvers. A non-zero exit
    is a real failure, surfaced verbatim so the JS traceback is readable.
    """
    r = subprocess.run(
        ["node", "-e", expr],
        cwd=REPO, capture_output=True, text=True, timeout=60,
    )
    assert r.returncode == 0, (
        "the JavaScript law failed to run — this is usually a real bug in the "
        "module, not in the test:\n" + (r.stderr or r.stdout)[-1500:]
    )
    return r.stdout.strip()


def node_throws(expr: str) -> str:
    """Run JS that must THROW, and return the error message."""
    r = subprocess.run(
        ["node", "-e", expr], cwd=REPO, capture_output=True, text=True, timeout=60,
    )
    assert r.returncode != 0, (
        "this configuration was supposed to be REJECTED (fail closed) but "
        "resolved happily. A privacy rule that cannot fail is not a rule — "
        "check privacy-mode.js for a silent fallback."
    )
    return (r.stderr + r.stdout).strip()


# ── 1 · the contract is exported ────────────────────────────────────────────
def test_privacy_mode_exports_the_whole_contract():
    out = node(
        "const m=require('./api/lib/privacy-mode');"
        "console.log(JSON.stringify(Object.keys(m).sort()))"
    )
    keys = set(json.loads(out))
    need = {"EDITIONS", "PRIVACY_MODES", "MESH_MODES", "PrivacyConfigError",
            "resolve", "resolveSafe", "current", "status"}
    missing = need - keys
    assert not missing, (
        f"privacy-mode.js no longer exports {sorted(missing)}. The router, the "
        "API doors and the installer all read these — re-add them, or update "
        "every caller listed in HIVV_COMPANY_PRIVATE_TODO.md."
    )


# ── 2 · the flagship profile ────────────────────────────────────────────────
def test_company_strict_resolves_to_the_company_private_profile():
    out = node(
        "const m=require('./api/lib/privacy-mode');"
        "const p=m.resolve({HIVV_EDITION:'company',HIVV_PRIVACY_MODE:'strict'});"
        "console.log(JSON.stringify({"
        "profile:p.profile, hive:p.hive.enabled, cloud:p.cloud.enabled,"
        "telemetry:p.telemetry.enabled, egress:p.egress.mode,"
        "routing:p.routing.mode, db:p.database.required}))"
    )
    d = json.loads(out)
    assert d["profile"] == "Company Private", (
        f"expected profile 'Company Private', got {d['profile']!r} — check the "
        "PROFILES table in api/lib/privacy-mode.js."
    )
    for gate in ("hive", "cloud", "telemetry"):
        assert d[gate] is False, (
            f"Company Private must not enable {gate} (got {d[gate]}). A company "
            "edition that can reach the public hive is the exact failure this "
            "edition exists to prevent — see the L3/L4 rejections."
        )
    assert d["egress"] == "deny", f"egress must be deny-by-default, got {d['egress']}"
    assert d["routing"] == "company_private"
    assert d["db"] is True, "a company keeps its own PostgreSQL (accounts, usage, audit)"


# ── 3 · fail closed ─────────────────────────────────────────────────────────
FAIL_CLOSED = [
    ("company+open", "{HIVV_EDITION:'company',HIVV_PRIVACY_MODE:'open'}"),
    ("global+strict", "{HIVV_EDITION:'global',HIVV_PRIVACY_MODE:'strict'}"),
    ("company+hive-join", "{HIVV_EDITION:'company',HIVV_HIVE_JOIN:'1'}"),
    ("strict+cloud", "{HIVV_EDITION:'company',HIVV_CLOUD_MODE:'enabled'}"),
    ("strict+telemetry", "{HIVV_EDITION:'company',HIVV_TELEMETRY:'enabled'}"),
    ("unknown edition", "{HIVV_EDITION:'bogus'}"),
    ("unknown mode", "{HIVV_PRIVACY_MODE:'loose'}"),
]


@pytest.mark.parametrize("label,env", FAIL_CLOSED, ids=[c[0] for c in FAIL_CLOSED])
def test_unsafe_combinations_are_rejected(label, env):
    node_throws(
        "try{require('./api/lib/privacy-mode').resolve(" + env + ");"
        "process.exit(0)}catch(e){console.error(e.message);process.exit(1)}"
    )


# ── 4 · egress is deny-by-default ───────────────────────────────────────────
def test_egress_denies_by_default_and_carves_out_cloud_metadata():
    src = read("api/lib/egress-policy.js")
    assert "169.254.169.254" in src, (
        "egress-policy.js no longer carves out the cloud metadata endpoint. "
        "Without it 169.254.169.254 is just another address, and a box on a "
        "cloud host can leak to its own metadata service."
    )
    out = node(
        "const pm=require('./api/lib/privacy-mode');"
        "const eg=require('./api/lib/egress-policy');"
        "const p=pm.resolve({HIVV_EDITION:'company',HIVV_PRIVACY_MODE:'strict'});"
        "const v=['https://api.openai.com/v1','https://hivv.org/api/health',"
        "'http://169.254.169.254/latest/meta-data']"
        ".map(u=>eg.allowed(u,{policy:p}).allowed);"
        "console.log(JSON.stringify(v))"
    )
    allowed = json.loads(out)
    assert allowed == [False, False, False], (
        f"strict egress must refuse all three external destinations, got {allowed}. "
        "Check the SERVICE_CLASSES table and the isCompanyIPv4 carve-outs."
    )


# ── 5 · the router cannot silently fall back ────────────────────────────────
def test_router_clamps_and_refuses_to_leak():
    src = read("api/lib/router.js")
    assert "_clampPrivacy" in src, (
        "router.js lost _clampPrivacy. Without it a client sending "
        "route.privacy:'any' reaches the cloud from a strict box — the whole "
        "point of the edition."
    )
    assert "LOCAL_ONLY_VIOLATION" in src, (
        "router.js lost LOCAL_ONLY_VIOLATION. When no local model answers, the "
        "request must be REFUSED, never quietly sent to an external AI."
    )
    relay = src[src.index("async _tryRelay"):]
    relay = relay[: relay.index("\n    }")]
    assert "company_private" in relay, (
        "_tryRelay no longer refuses privacy=company_private. A relay bee is "
        "another machine by definition — it is never a company machine."
    )


# ── 6 · the installer writes the contract ───────────────────────────────────
def test_installer_writes_the_strict_contract():
    src = read("public_html/companies/install-hivv.sh")
    for line in ("HIVV_EDITION=company", "HIVV_PRIVACY_MODE=strict",
                 "HIVV_CLOUD_MODE=disabled", "HIVV_TELEMETRY=disabled"):
        assert line in src, (
            f"the company installer no longer writes {line}. That line IS the "
            "privacy contract — re-add it to the hivv.env heredoc."
        )
    assert not re.search(r"^HIVV_HIVE_JOIN=1", src, re.M), (
        "the installer writes HIVV_HIVE_JOIN=1. Under strict that is a startup "
        "rejection, so the install would fail on first boot — and the file is "
        "deliberately written WITHOUT the key (absent means off)."
    )


# ── 7 · the installer cannot hurt the box ───────────────────────────────────
def test_installer_is_safe_to_run():
    src = read("public_html/companies/install-hivv.sh")
    assert "sudo -S" not in src, (
        "the installer reads a sudo password from stdin. That hangs CI and cron "
        "— use sudo -n (passwordless) or print the exact command instead."
    )
    assert not re.search(r"DROP\s+DATABASE", src, re.I), (
        "the installer contains DROP DATABASE. It must be idempotent: running "
        "it twice may never destroy existing company data."
    )


# ── 8 · the doors are actually mounted ──────────────────────────────────────
def test_privacy_doors_are_mounted_and_health_carries_the_posture():
    src = read("api/server.js")
    for mount in ("'/api/privacy'", "'/api/company'"):
        assert mount in src, (
            f"api/server.js no longer mounts {mount}. The verification doors "
            "would 404 and no operator could check their own posture."
        )
    assert "privacyPosture" in src or "privacy:" in src, (
        "/api/health no longer carries a privacy block. Every client already "
        "calls /api/health — losing it hides the posture from monitors."
    )


# ── 9 · no doc sends company data to the public hive ───────────────────────
def test_company_docs_never_recommend_the_public_endpoint():
    offenders = []
    for p in sorted((REPO / "public_html" / "companies").glob("*")):
        if not p.is_file():
            continue
        text = p.read_text(encoding="utf-8", errors="replace")
        if "hivv.org/v1" not in text:
            continue
        # Mentioning it to WARN is right; recommending it is the bug.
        if not re.search(r"never|not\s+the|instead", text, re.I):
            offenders.append(p.name)
    assert not offenders, (
        "these company docs mention https://hivv.org/v1 without warning against "
        f"it: {offenders}. A company's inference endpoint is its own "
        "(http://<server>:3011/v1) — the public hive must never be recommended "
        "for company data."
    )


# ── 10 · the mesh fails closed too ──────────────────────────────────────────
def test_private_mesh_with_an_empty_allowlist_is_rejected():
    node_throws(
        "try{require('./api/lib/privacy-mode').resolve("
        "{HIVV_EDITION:'company',HIVV_MESH_MODE:'private-mesh'});"
        "process.exit(0)}catch(e){console.error(e.message);process.exit(1)}"
    )


def test_private_mesh_never_joins_the_public_hive():
    node_throws(
        "try{require('./api/lib/privacy-mode').resolve("
        "{HIVV_EDITION:'company',HIVV_MESH_MODE:'private-mesh',"
        "HIVV_ALLOWED_PEERS:'a.corp',HIVV_HIVE_JOIN:'1'});"
        "process.exit(0)}catch(e){console.error(e.message);process.exit(1)}"
    )
