#!/usr/bin/env python3
"""Regression tests: hardware fingerprinting — MAC digest + platform specs.

THE FAILURE THIS GUARDS AGAINST
───────────────────────────────
The hive wanted to track the MACHINE under each bee (its MAC set) and know
more about remote boxes (arch/os/kernel/distro/python) — without turning a
spoofable, hub-invisible identifier into an authentication factor, and
without raw MACs ever leaving the bee (node-privacy NEVER_PUBLIC lists
'mac'; the wire carries sha256 digests only, the same law guard's
relationship edges keep).

Pinned here:
  1. _mac_normalize — degenerate (all-zero/all-FF) and multicast addresses
     are never machine identity; normalization is total.
  2. _mac_fingerprint — deterministic, order-independent, and empty input
     is None (no data is not zero — a box whose only NICs are randomized
     reports honestly instead of flapping a fingerprint).
  3. _collect_metrics — platform specs present; mac_fp is a 64-hex digest
     or absent; NO raw MAC pattern ever appears in anything transmitted
     (register AND heartbeat both ride this function).
  4. Source-shape — register + heartbeat bodies carry mac_fp; both register
     sites cover it in the SIGNED identity statement (mirror of
     hw_id_sha256); the hub cross-checks statement vs body; the public node
     door strips it; orchestrator preserves it across the register rebuild;
     guard persists + detects it.
  5. THE NEVER-AUTH LAW — authorizeClaim and readBeeProof must not mention
     mac at all: a MAC is a detection signal, never proof of identity.

Run:
    python3 -m pytest tests/test_hw_fingerprint.py -q
"""

from __future__ import annotations

import importlib.util
import json
import os
import re
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"
BEE_IDENTITY = REPO / "api" / "lib" / "bee-identity.js"
CONTROL_ROUTES = REPO / "api" / "routes" / "control-routes.js"
SERVER_JS = REPO / "api" / "server.js"
ORCH_JS = REPO / "api" / "lib" / "orchestrator.js"
GUARD_JS = REPO / "api" / "lib" / "guard.js"

# Capture the originals BEFORE touching them — the import-time env-leaker
# lesson (2026-11-24): a test that sets HIVV_STATE_DIR at import and never
# restores it poisons every later subprocess in the suite.
_ORIG_ENV = {k: os.environ.get(k) for k in ("HIVV_STATE_DIR", "HIVV_HUB")}

MAC_RE = re.compile(r"\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b", re.I)


@pytest.fixture(scope="module", autouse=True)
def _isolated_state(tmp_path_factory):
    state = tmp_path_factory.mktemp("hwfp-state")
    os.environ["HIVV_STATE_DIR"] = str(state)
    # dead port: nothing in this suite may talk to a real hub
    os.environ["HIVV_HUB"] = "http://127.0.0.1:1"
    yield state
    for k, v in _ORIG_ENV.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v


@pytest.fixture(scope="module")
def cli(_isolated_state):
    """Import the CLI module WITHOUT running main()."""
    spec = importlib.util.spec_from_file_location("hivv_cli_hwfp_under_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    # Hermetic: the gate is no-network. _location_info curls ip-api.com —
    # orthogonal to fingerprinting, so it never runs here.
    mod._location_info = lambda: {}
    return mod


# ═══════════════════ 1. normalize ═══════════════════════════════════════════

class TestNormalize:
    def test_valid_lowercase_passthrough(self, cli):
        assert cli._mac_normalize("aa:bb:cc:dd:ee:ff") == "aa:bb:cc:dd:ee:ff"

    def test_uppercase_and_dashes_normalize(self, cli):
        assert cli._mac_normalize("AA-BB-CC-DD-EE-FF") == "aa:bb:cc:dd:ee:ff"

    def test_all_zero_rejected(self, cli):
        assert cli._mac_normalize("00:00:00:00:00:00") is None

    def test_all_ff_rejected(self, cli):
        assert cli._mac_normalize("ff:ff:ff:ff:ff:ff") is None

    def test_multicast_rejected(self, cli):
        # I/G bit set (01:…) — a group address is not hardware identity
        assert cli._mac_normalize("01:00:5e:00:00:01") is None

    def test_garbage_rejected(self, cli):
        assert cli._mac_normalize("not-a-mac") is None
        assert cli._mac_normalize("") is None
        assert cli._mac_normalize(None) is None

    def test_short_and_long_rejected(self, cli):
        assert cli._mac_normalize("aa:bb:cc") is None
        assert cli._mac_normalize("aa:bb:cc:dd:ee:ff:11") is None


# ═══════════════════ 2. fingerprint ═════════════════════════════════════════

class TestFingerprint:
    def test_order_independent(self, cli):
        a = ["aa:bb:cc:dd:ee:ff", "11:22:33:44:55:66"]
        b = ["11:22:33:44:55:66", "aa:bb:cc:dd:ee:ff"]
        assert cli._mac_fingerprint(a) == cli._mac_fingerprint(b)

    def test_different_sets_different_digests(self, cli):
        a = cli._mac_fingerprint(["aa:bb:cc:dd:ee:ff"])
        b = cli._mac_fingerprint(["aa:bb:cc:dd:ee:00"])
        assert a != b

    def test_empty_is_none_not_zero(self, cli):
        # no data is not zero — a randomized-NIC box reports absence
        assert cli._mac_fingerprint([]) is None
        assert cli._mac_fingerprint(None) is None
        assert cli._mac_fingerprint(["", None]) is None

    def test_digest_is_sha256_hex(self, cli):
        fp = cli._mac_fingerprint(["aa:bb:cc:dd:ee:ff"])
        assert fp and re.fullmatch(r"[0-9a-f]{64}", fp)


# ═══════════════════ 3. interfaces ══════════════════════════════════════════

class TestInterfaces:
    def test_real_box_normalized_sorted_deduped(self, cli):
        ifs = cli._mac_interfaces()
        assert isinstance(ifs, list)
        macs = []
        for name, mac in ifs:
            assert name, "every interface carries a name"
            assert cli._mac_normalize(mac) == mac, f"{mac} not normalized"
            macs.append(mac)
        assert len(macs) == len(set(macs)), "digest input must be deduped"
        assert [n for n, _ in ifs] == sorted(n for n, _ in ifs),             "stable display order (sorted by interface name)"

    def test_fingerprint_of_real_box_matches_metrics(self, cli):
        ifs = cli._mac_interfaces()
        m = cli._collect_metrics()
        fp = m.get("mac_fp")
        if ifs:
            assert fp == cli._mac_fingerprint([mac for _n, mac in ifs])
        else:
            # no stable NICs on this box → honestly absent, never a fake
            assert fp is None


# ═══════════════════ 4. collect_metrics: specs + the wire law ═══════════════

class TestCollectMetrics:
    def test_platform_specs_present(self, cli):
        m = cli._collect_metrics()
        assert m.get("arch"), "arch must populate on any platform"
        assert m.get("os"), "os must populate on any platform"
        assert m.get("python"), "python version must populate"

    def test_mac_fp_is_digest_or_absent(self, cli):
        m = cli._collect_metrics()
        fp = m.get("mac_fp")
        if fp is not None:
            assert re.fullmatch(r"[0-9a-f]{64}", fp), "mac_fp must be sha256 hex"
            assert isinstance(m.get("mac_count"), int) and m["mac_count"] >= 1
        else:
            # absence, never zero: no stable NIC → no key at all
            assert "mac_count" not in m

    def test_no_raw_mac_leaves_the_box(self, cli):
        """THE WIRE LAW: register AND heartbeat both ride _collect_metrics().
        A raw MAC must never appear anywhere in the transmitted payload —
        the digest is the only form that leaves the bee."""
        m = cli._collect_metrics()
        blob = json.dumps(m, default=str)
        hits = MAC_RE.findall(blob)
        assert hits == [], f"raw MAC(s) leaked into metrics: {hits}"

    def test_raw_macs_are_readable_locally(self, cli):
        # ...and they are not lost: the box itself can always read them
        # (hivv info prints them) — local-only, by design.
        ifs = cli._mac_interfaces()
        for name, mac in ifs:
            assert MAC_RE.fullmatch(mac)


# ═══════════════════ 5. wiring (source shape) ═══════════════════════════════

def test_register_and_heartbeat_bodies_carry_mac_fp():
    src = CLI.read_text()
    assert '"mac_fp": metrics.get("mac_fp")' in src,         "register body must carry mac_fp top-level"
    assert '"mac_fp": _hb_metrics.get("mac_fp")' in src,         "heartbeat body must carry mac_fp (existing bees never re-register)"
    assert '"mac_count": _hb_metrics.get("mac_count")' in src, \
        "heartbeat body must carry mac_count too — a resumed bee never " \
        "re-registers, so the heartbeat is its only path (found live: " \
        "ashy's record had mac_fp but no mac_count after a resume)"


def test_mac_fp_covered_by_signed_statement_at_both_register_sites():
    src = CLI.read_text()
    n = src.count('_ident_extra["mac_fp"]')
    assert n == 2, f"both register sites must sign mac_fp (found {n})"


def test_mac_never_an_auth_factor():
    """THE LAW: authorizeClaim accepts secret or hw_id — never a MAC.
    readBeeProof never extracts one either. Detection, not authorization:
    the hub cannot verify a remote MAC (L2 stops at the router), so
    accepting it as proof would be accepting a spoofable claim."""
    src = BEE_IDENTITY.read_text()
    for fn in ("authorizeClaim", "readBeeProof"):
        m = re.search(rf"function {fn}\([\s\S]*?\n\}}", src)
        assert m, f"{fn} not found in bee-identity.js"
        body = m.group(0)
        assert "mac_fp" not in body and "macFp" not in body and "mac_fp" not in body,             f"{fn} must never read a MAC as proof"


def test_public_node_door_strips_mac_fp():
    src = CONTROL_ROUTES.read_text()
    assert "mac_fp: _mf" in src, "the PUBLIC /nodes/:id door must strip mac_fp"
    assert "mac_count: _mc" in src, "...and mac_count"


def test_hub_cross_checks_statement_mac_fp():
    src = SERVER_JS.read_text()
    assert "mac_fp mismatch" in src,         "register must refuse a statement whose mac_fp doesn't match the body"


def test_orchestrator_stores_and_preserves_mac_fp():
    src = ORCH_JS.read_text()
    assert "mac_fp: nodeData.mac_fp" in src, "registerNode must store mac_fp"
    assert "existing?.mac_fp" in src,         "the register rebuild must PRESERVE mac_fp (the hw_id/tools trap)"
    assert "if (data.mac_fp) node.mac_fp = data.mac_fp;" in src,         "heartbeat must refresh mac_fp (existing bees never re-register)"


def test_guard_detects_and_persists_mac_change():
    src = GUARD_JS.read_text()
    assert "mac_fp changed" in src, "registration_churn must fire on mac change"
    assert "macFp: st.macFp" in src, "saveState must persist macFp"
    assert "macFp: s.macFp || null" in src, "loadState must restore macFp"
    assert "macFp: node.mac_fp || node.metrics?.mac_fp || null" in src,         "extractRow must read the fingerprint from the roster"


def test_never_public_list_carries_the_digest():
    src = (REPO / "api" / "lib" / "node-privacy.js").read_text()
    assert "'mac_fp'" in src, "NEVER_PUBLIC must list the digest too"
