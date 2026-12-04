"""K3 — the no-bypass invariant, in code instead of prose (HIVV_BACKLOG §K3).

AGENTS.md lists where the policy gate sits (routeWithFailover · execToolCall ·
/api/tools/:tool/invoke · /api/sandbox/exec) — a list in prose DRIFTS, which
is exactly how six doors ended up wide open while every document claimed the
gate was everywhere:

  POST /api/think/submit      unauthenticated queue → dispatches to a bee
  POST /api/stream/create     same spend, same door policy
  POST /api/nodes/configure   unauthenticated ip:port probe + roster mutation
  POST /api/nodes/:id/tools   anyone rewrote a bee's advertised tools
  POST /api/nodes/:id/results anyone could fake a bee's task results
  POST /api/nodes/:id/dispatch anyone could fake task completions

All six were FIXED in the same change that added this test (gated / node-auth /
requireAdmin — no callers existed, verified before gating). This file is the
tripwire for the NEXT such door: an AST scan (acorn, already a dependency)
over every mutating route in api/routes/*.js + api/server.js, where a
registration counts as covered only if its source — or a same-file helper it
names, TRANSITIVELY — or the file's mount-level middleware mentions a known
gate/auth mechanism.

The ALLOWLIST below is the review artifact: every entry was read and carries
its reason. An entry that stops being a finding (someone gated it) FAILS the
test, so the list can never rot stale; a finding with no entry fails too.
"""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SCANNER = REPO / "tests" / "policy_scan.js"

# ── the reviewed exceptions: "<file>|<METHOD path>" → why it is honest ─────
ALLOWLIST = {
    # stop-only actions on ids the work itself already authenticated
    "api/routes/a2a-routes.js|POST /tasks/:id/cancel":
        "stop-only cancel by task id — no resource is spent; the intake gates at execution",
    "api/routes/bridge-routes.js|POST /requests/:id/cancel":
        "stop-only cancel by task id — the work itself was peer-authed at POST /requests",
    # bridge: public by design, append-only, or stop-only
    "api/routes/bridge-routes.js|POST /bridges":
        "public bridge proposal by design — always attempts, records every outcome, failures go public",
    "api/routes/bridge-routes.js|POST /receipts":
        "append-only aggregate receipts from peers, capped at 500 — stats, never authority",
    # per-visitor scoped writes: the identity IS the boundary
    "api/routes/code-routes.js|POST /memory":
        "per-visitor store (principal = visitorDigest(req), law-1 sanitize) — notes, no spend",
    "api/routes/code-routes.js|POST /events":
        "per-visitor store (principal = visitorDigest(req), law-1 sanitize) — counters, no spend",
    "api/routes/policy-routes.js|POST /delegations":
        "parent is ALWAYS the caller's own verified principal (_principal: session→signed cookie→header) — you can only delegate FROM yourself",
    "api/routes/files-routes.js|POST /upload":
        "chat-attachment intake — multer size-limited, part of the per-visitor upload flow",
    "api/routes/files-routes.js|DELETE /:id":
        "capability-URL model: the 128-bit random id IS the authority (possession = ownership)",
    # secret-verified callbacks (the verification is inside the helper)
    "api/routes/coding-routes.js|POST /jobs/:id/result":
        "verified by the per-job secret in the body — same door the coder bee posts its patch to",
    "api/routes/relay-routes.js|POST /jobs/:id/result":
        "timing-safe per-job secret (relay.completeJob → timingSafeEq) — a thief without the secret gets 'bad secret'",
    # dial: executes nothing / telemetry only
    "api/routes/dial-routes.js|POST /dial":
        "selection only — getAllEndpoints + _orderByMode; the anti-single-protocol planner never executes",
    "api/routes/dial-routes.js|POST /report":
        "measurement telemetry (rate-limited), keyed to known nodes — no authority",
    # public participation writes: capped, cleaned, no spend
    "api/routes/dog-routes.js|POST /sightings":
        "public lost-dog intake with a honeypot field — capped, no spend",
    "api/routes/honey-routes.js|POST /iq/rate":
        "public human ratings — last-20 window, score clamped 1..10",
    "api/routes/honey-routes.js|POST /security-report":
        "bee-reported advisory scores — clamped 0..100, no authority",
    "api/routes/honey-routes.js|POST /log-feature":
        "anonymous usage logging — counters only",
    "api/routes/match-routes.js|POST /match/:id/feedback":
        "rate-limited feedback on a match id — settles a scoring signal, no spend",
    "api/routes/music-routes.js|POST /vote":
        "public vote — closed vocabulary, no spend",
    "api/routes/party-routes.js|POST /rsvp":
        "public party wall — capacity-capped, cleaned strings, file-backed, no spend",
    "api/routes/party-routes.js|POST /recommend":
        "public jukebox — capped, safeUrl-validated, file-backed, no spend",
    "api/routes/party-routes.js|POST /wish":
        "public wish list — capped, cleaned, file-backed, no spend",
    "api/routes/party-routes.js|POST /dream":
        "public dream wall — capped, closed tag vocabulary, file-backed",
    "api/routes/party-routes.js|POST /dream/heart":
        "counter increment on a public wall — honest v0, no spend",
    "api/routes/purpose-routes.js|POST /flag":
        "public flagging intake — cleaned, capped",
    "api/routes/tips-routes.js|POST /log":
        "tip shown/click counters — event validated against a closed set",
    "api/routes/telemetry-routes.js|POST /observe":
        "bees push their own metrics — Prometheus-name validated, counters only",
    # api/server.js|POST /api/problems/submit — DROPPED 2026-12-04: the
    # door no longer writes its own table. Commit 89bf466 forwards it into
    # feedbackLedger.submit (rate-limited per principal, audited via
    # hivv_feedback_events), and the route now calls getVisitorId — whose
    # body carries the signedCookies marker — so the scanner reads it as
    # covered. The test failed on the stale entry the moment that landed
    # (main was red from #124's merge until this line); re-add it with a
    # reason ONLY if the scanner starts flagging the route again.
    # cryptographic verification doors: accept/reject IS the work
    "api/routes/identity-routes.js|POST /verify":
        "signature verification — read-only",
    "api/routes/identity-routes.js|POST /rotate":
        "mutates the identity ledger ONLY when the rotation signature verifies",
    "api/routes/identity-routes.js|POST /receipts":
        "mutates ONLY when the receipt signature verifies",
    "api/routes/identity-routes.js|POST /endorse":
        "mutates ONLY when the endorsement signature verifies",
    "api/routes/partner-routes.js|POST /verify":
        "signature verification — read-only",
    "api/routes/lyrz-routes.js|POST /link":
        "verifies the lyrz key against the node before linking",
    # allow-tier local computation: the policy's OWN verdict is allow
    "api/routes/partner-routes.js|POST /fast-scan":
        "deterministic scan — no model, no spend (free by contract)",
    "api/routes/partner-routes.js|POST /review":
        "scanForPartner = scanSource — the DETERMINISTIC fast-scan; despite the stale doc line, no model runs",
    "api/routes/scan-routes.js|POST /fast":
        "deterministic scan — no model, no spend (allow-tier local.computation)",
    "api/routes/scan-routes.js|POST /fast/summary":
        "deterministic scan — no model, no spend (allow-tier local.computation)",
    "api/routes/tool-routes.js|POST /time-context":
        "allow-tier local.computation (place-tz) — no model, no spend",
    "api/routes/stt-routes.js|POST /":
        "proxy to the local STT service — 50MB cap, allow-tier local.computation",
    "api/routes/tts-routes.js|POST /":
        "proxy to the local TTS service — text clamped to 5000 chars, allow-tier",
    "api/routes/transcriptions-routes.js|POST /transcriptions":
        "proxy to the local transcription service — size-capped, allow-tier",
    # explicit refusals
    "api/routes/mcp-routes.js|DELETE /": "_notAllowed — explicit method refusal",
    "api/routes/mcp-routes.js|PUT /": "_notAllowed — explicit method refusal",
    "api/routes/mcp-routes.js|PATCH /": "_notAllowed — explicit method refusal",
    # session establishment / caller's own key
    "api/server.js|POST /api/auth/register": "session establishment — credential validation IS the gate",
    "api/server.js|POST /api/auth/login": "session establishment — credential validation IS the gate",
    "api/server.js|POST /api/auth/reset-password": "session establishment — identity proof against username+email",
    "api/server.js|POST /api/local-ip": "the caller's OWN users.api_key checked (x-api-key)",
    # dead ends
    "api/server.js|POST /api/query": "no-op legacy stub — returns {rows:[]} and touches nothing",
    # self-reported measurement (documented design, NOT silently accepted):
    "api/routes/honey-routes.js|POST /perf-report":
        "bee self-reported measurements (documented design) — clamped, node must exist+online. FOLLOW-UP: no node-secret check; guard.js anomaly-detects forgeries",
}


def _findings(scan_dir: str | None = None) -> list[dict]:
    env = dict(os.environ)
    if scan_dir:
        env["HIVV_SCAN_DIR"] = scan_dir
    proc = subprocess.run(["node", str(SCANNER)], capture_output=True, text=True,
                          env=env, timeout=60, cwd=REPO)
    assert proc.returncode == 0, f"scanner failed: {proc.stderr}"
    return json.loads(proc.stdout)


def _key(f: dict) -> str:
    return f"{f['file']}|{f['method']} {f['path']}"


# ── the invariant ───────────────────────────────────────────────────────────

def test_every_mutating_route_is_gated_or_reasoned():
    """The whole point: no finding without a reason, no reason without a finding."""
    findings = {_key(f): f for f in _findings()}
    unlisted = sorted(set(findings) - set(ALLOWLIST))
    stale = sorted(set(ALLOWLIST) - set(findings))
    assert not unlisted, (
        "MUTATING ROUTE WITH NO GATE AND NO REVIEWED REASON — gate it, or "
        "read it and add it to ALLOWLIST with why it is honest:\n  "
        + "\n  ".join(unlisted))
    assert not stale, (
        "allowlist entries that are no longer findings (gate them and drop "
        "the entry — the list must not rot):\n  " + "\n  ".join(stale))


def test_every_allowlist_entry_carries_a_reason():
    for key, reason in ALLOWLIST.items():
        assert len(reason) >= 20, f"{key}: a bare label is not a review"
        assert "|" in key and ("POST " in key or "PUT " in key or "PATCH " in key or "DELETE " in key), key


# ── the canaries: prove the tripwire can go red ────────────────────────────

@pytest.fixture()
def scan_dir(tmp_path):
    return str(tmp_path)


def test_canary_an_ungated_route_is_caught(scan_dir):
    Path(scan_dir, "bad.js").write_text(
        "const router = require('express').Router();\n"
        "router.post('/spend', (req, res) => { res.json({ ok: true }); });\n"
        "module.exports = router;\n", encoding="utf-8")
    findings = _findings(scan_dir)
    assert [(_key(f)) for f in findings] == ["bad.js|POST /spend"], findings


def test_canary_a_gated_route_passes(scan_dir):
    Path(scan_dir, "good.js").write_text(
        "const router = require('express').Router();\n"
        "async function runGate(req) { return policy.gate({ capability: 'reasoning' }); }\n"
        "router.post('/spend', async (req, res) => { await runGate(req); res.json({ ok: true }); });\n"
        "module.exports = router;\n", encoding="utf-8")
    assert _findings(scan_dir) == []


def test_canary_mount_level_middleware_covers_the_file(scan_dir):
    # control-routes' shape: the gate is in router.use(...), not the route
    Path(scan_dir, "mount.js").write_text(
        "const router = require('express').Router();\n"
        "router.use((req, res, next) => requireControlAuth(req, res, next));\n"
        "router.post('/thing', (req, res) => res.json({}));\n"
        "module.exports = router;\n", encoding="utf-8")
    assert _findings(scan_dir) == []


def test_canary_transitive_helper_chain_reaches_the_gate(scan_dir):
    # mind-routes' shape: route → _writeGate → _gate → policy.gate (TWO hops)
    Path(scan_dir, "chain.js").write_text(
        "const router = require('express').Router();\n"
        "function inner() { return policy.gate({}); }\n"
        "async function outer(req) { return inner(); }\n"
        "router.post('/cards', async (req, res) => { await outer(req); res.json({}); });\n"
        "module.exports = router;\n", encoding="utf-8")
    assert _findings(scan_dir) == []


# ── the other two halves of K3 ─────────────────────────────────────────────

def test_donor_endpoints_pass_through_the_ssrf_guard():
    """K3: a donated provider endpoint URL must hit lib/ssrf before any fetch."""
    src = (REPO / "api" / "lib" / "key-donation.js").read_text(encoding="utf-8")
    assert "require('./ssrf')" in src or 'require("./ssrf")' in src
    assert "ssrf.checkUrl(" in src, "every donated endpoint is checked by lib/ssrf.js"


def test_telemetry_labels_carry_no_key_material():
    """K3: the label allow-list is the privacy boundary — no credential names."""
    src = (REPO / "api" / "lib" / "telemetry.js").read_text(encoding="utf-8")
    start = src.index("const LABEL_ALLOW")
    end = src.index("]", start)
    block = src[start:end]
    banned = ("api_key", "apikey", "secret", "password", "authorization", "bearer", "token")
    hits = [b for b in banned if f"'{b}'" in block or f'"{b}"' in block]
    assert not hits, f"credential-shaped labels in LABEL_ALLOW: {hits} (token COUNT fields are named differently and stay out too)"


def test_the_six_fixed_doors_stay_fixed():
    """The findings that started this — pinned so a revert fails loudly even
    if someone also edits the allowlist in the same change."""
    src = (REPO / "api" / "server.js").read_text(encoding="utf-8")
    # the two spend doors carry the gate
    assert src.count("think/submit (queued inference)") == 1
    assert src.count("stream/create (queued streaming task)") == 1
    # the operator door carries the admin middleware
    assert "app.post('/api/nodes/configure', requireAdmin," in src
    # the three node-state doors carry node-auth (same pattern as heartbeat)
    for door in ("tools", "results", "dispatch"):
        i = src.index(f"app.post('/api/nodes/:id/{door}'")
        window = src[i:i + 900]
        assert "readBeeProof" in window and "node-auth" in window, f"/api/nodes/:id/{door} lost its node-auth"
