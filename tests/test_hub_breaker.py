"""Hub circuit breaker — HIVV_FAILOVER_PLAN.md Phase 1A.

"Hub down, your keys still work" starts with KNOWING the hub is down.
Pinned here (the laws live in the plan doc):

  L1  two consecutive network failures trip a 60s window; every hub call
      then fast-fails with the `hub-down:` marker WITHOUT opening a
      socket — a blip (one failure) never trips.
  L4  a corrupt/missing state file reads as HEALTHY — fail-open, never a
      locked-out user.
  L5  HTTP errors are NOT hub-down: a 401/5xx proves the hub ANSWERED and
      must never trip the breaker (the 401 auto-degrade depends on it).
      Only socket-level failures count, only for the HUB — a local
      gateway call (base_url) neither consults nor feeds the breaker.
  L2  the state file carries counters only (never key material) and is
      0600.

Also pinned: the half-open probe (window expired → attempt once, failure
re-trips), attempts DURING a window never EXTEND it (a probing shim
would re-trip forever), force=True bypasses (hivv health = the manual
recovery lever), and the end-to-end UX: whoami run 1-2 attempt, run 3
fast-fails with the marker.

No network: the "hub" is a closed local port (instant ECONNREFUSED) and
the 401 case is an in-process HTTPServer.
"""
import importlib.util
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"

# Isolate state/config/HUB before the module computes its paths (the
# contract from test_failure_diagnostics / test_cli_install). The dirs are
# kept as MODULE VARS: another module's restore fixture may pop these env
# vars before our subprocess tests run, and reading the live env then
# raises KeyError (found running alongside test_chat_degrade, 2026-12-05).
_PRE = {v: os.environ.get(v) for v in
        ("HIVV_STATE_DIR", "HIVV_CONFIG_DIR", "HIVV_HUB")}
_OWN_STATE = tempfile.mkdtemp(prefix="hivv-test-breaker-")
_OWN_CONFIG = tempfile.mkdtemp(prefix="hivv-test-breaker-cfg-")
os.environ["HIVV_STATE_DIR"] = _OWN_STATE
os.environ["HIVV_CONFIG_DIR"] = _OWN_CONFIG
os.environ["HIVV_HUB"] = "http://127.0.0.1:9"   # closed port, never a real hub


@pytest.fixture(scope="module", autouse=True)
def _restore_env_after_this_module():
    yield
    for var, pre in _PRE.items():
        if pre is None:
            os.environ.pop(var, None)
        else:
            os.environ[var] = pre


spec = importlib.util.spec_from_file_location("hivv_cli_breaker", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_breaker"] = hivv
spec.loader.exec_module(hivv)


@pytest.fixture(autouse=True)
def _clean_health_file():
    """Every test starts from no breaker state at all."""
    try:
        hivv.HUB_HEALTH_FILE.unlink()
    except OSError:
        pass
    yield
    try:
        hivv.HUB_HEALTH_FILE.unlink()
    except OSError:
        pass


def _trip():
    """Two refused attempts → the window is open."""
    hivv._hub_health_note_netfail("connection refused")
    hivv._hub_health_note_netfail("connection refused")


def _expire_window():
    """Simulate the 60s window running out (state → half-open probe)."""
    st = hivv._hub_health_load()
    st["down_until"] = time.time() - 1
    hivv._hub_health_save(st)


# ── the state machine ───────────────────────────────────────────────────
class TestBreakerState:
    def test_one_blip_is_a_blip_two_failures_trip(self):
        hivv._hub_health_note_netfail("connection refused")
        assert hivv._hub_health_state()[0] == "up"
        hivv._hub_health_note_netfail("connection refused")
        state, left = hivv._hub_health_state()
        assert state == "down"
        assert 55 <= left <= 60

    def test_a_success_clears_everything(self):
        _trip()
        assert hivv._hub_health_state()[0] == "down"
        hivv._hub_health_note_ok()
        assert hivv._hub_health_state()[0] == "up"
        st = hivv._hub_health_load()
        assert int(st["failures"]) == 0 and float(st["down_until"]) == 0.0

    def test_healthy_box_keeps_no_file(self, tmp_path):
        hivv._hub_health_note_ok()
        assert not hivv.HUB_HEALTH_FILE.exists()

    def test_attempts_during_an_open_window_never_extend_it(self):
        # The shim's background probes fire WHILE the window is open —
        # if each re-tripped, the breaker would never recover.
        _trip()
        du0 = float(hivv._hub_health_load()["down_until"])
        hivv._hub_health_note_netfail("connection refused")
        hivv._hub_health_note_netfail("connection refused")
        st = hivv._hub_health_load()
        assert float(st["down_until"]) == du0, "window must not slide forward"
        assert int(st["failures"]) == 4   # failures still COUNT, they just
                                          # don't re-arm the window

    def test_half_open_probe_failure_retrips(self):
        _trip()
        _expire_window()
        assert hivv._hub_health_state()[0] == "probe"
        hivv._hub_health_note_netfail("connection refused")
        state, left = hivv._hub_health_state()
        assert state == "down" and 55 <= left <= 60

    def test_corrupt_state_file_reads_healthy_and_http_attempts(self):
        # L4: our own broken bookkeeping must never lock the user out.
        hivv.HUB_HEALTH_FILE.write_text("{definitely not json")
        assert hivv._hub_health_load() == {}
        assert hivv._hub_health_state()[0] == "up"
        code, p = hivv.http("GET", "/api/health")
        assert code == 0
        assert not str(p).startswith(hivv.HUB_DOWN_MSG), (
            "a corrupt file must mean ATTEMPT, not fast-fail")

    def test_notes_record_which_hub_failed(self):
        hivv._hub_health_note_netfail("connection refused")
        st = hivv._hub_health_load()
        assert st["hub"] == hivv.HUB.rstrip("/"), (
            "state must name the hub it describes")

    def test_state_for_another_hub_never_applies(self, monkeypatch):
        # THE CODEMEM LESSON (2026-12-05): a dead fixture's record said
        # 'down' and a LIVE fixture on another port answered 'http 0'.
        # Evidence about hub A must never fast-fail hub B.
        _trip()                                  # keyed to the module HUB
        assert hivv._hub_health_state()[0] == "down"

        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        other = s.getsockname()[1]
        s.close()
        monkeypatch.setattr(hivv, "HUB", f"http://127.0.0.1:{other}")
        assert hivv._hub_health_state()[0] == "up", (
            "another hub's breaker must not apply to this one")
        code, p = hivv.http("GET", "/api/health")
        assert not str(p).startswith(hivv.HUB_DOWN_MSG), (
            "a different target must ATTEMPT, not inherit the fast-fail")

        # and notes under the new hub start THAT hub's own state
        hivv._hub_health_note_netfail("connection refused")
        hivv._hub_health_note_netfail("connection refused")
        st = hivv._hub_health_load()
        assert st["hub"] == f"http://127.0.0.1:{other}".rstrip("/")
        assert hivv._hub_health_state()[0] == "down"


# ── http(): the fast-fail, the probe, the bypasses ─────────────────────
class TestHttpIntegration:
    def test_fast_fail_is_instant_and_carries_the_marker(self):
        _trip()
        t0 = time.monotonic()
        code, p = hivv.http("GET", "/api/health")
        elapsed = time.monotonic() - t0
        assert code == 0
        assert str(p).startswith(hivv.HUB_DOWN_MSG)
        assert "retry in" in str(p)
        assert elapsed < 0.5, "fast-fail must not open a socket (L1)"

    def test_fast_fail_honors_with_headers_three_tuple(self):
        # Callers unpack 2 OR 3 values — a 2-tuple here would crash them.
        _trip()
        out = hivv.http("GET", "/api/health", with_headers=True)
        assert len(out) == 3
        code, p, hdrs = out
        assert code == 0 and str(p).startswith(hivv.HUB_DOWN_MSG)
        assert hdrs == {}

    def test_probe_state_attempts_and_a_failed_probe_retrips(self):
        _trip()
        _expire_window()
        assert hivv._hub_health_state()[0] == "probe"
        code, p = hivv.http("GET", "/api/health")   # HUB = closed port
        assert code == 0
        assert "network error" in str(p), "probe must actually dial"
        assert not str(p).startswith(hivv.HUB_DOWN_MSG)
        assert hivv._hub_health_state()[0] == "down", (
            "a failed half-open probe re-trips immediately")

    def test_local_gateway_target_neither_consults_nor_feeds(self):
        # L5 scope: base_url elsewhere is not the public hub's health. The
        # target must DIFFER from HUB (both on a closed port would be the
        # hub by definition) — grab a closed ephemeral port for it.
        _trip()
        s = socket.socket()
        s.bind(("127.0.0.1", 0))
        dead = s.getsockname()[1]
        s.close()
        code, p = hivv.http("GET", "/api/health",
                            base_url=f"http://127.0.0.1:{dead}")
        assert code == 0
        assert not str(p).startswith(hivv.HUB_DOWN_MSG), (
            "a local-gateway call must ATTEMPT even while the breaker is open")
        assert int(hivv._hub_health_load()["failures"]) == 2, (
            "a local-gateway failure must not feed the hub breaker")

    def test_force_bypasses_the_breaker(self):
        # hivv health is THE probe — and its 200 clears the breaker.
        _trip()
        code, p = hivv.http("GET", "/api/health", force=True)
        assert code == 0
        assert not str(p).startswith(hivv.HUB_DOWN_MSG)


# ── L5: the hub ANSWERING is not the hub BEING DOWN ────────────────────
class _RejectHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'{"error":"nope"}'
        self.send_response(401)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


class TestHttpErrorsNeverTrip:
    def test_401_does_not_trip_and_still_degrades(self, monkeypatch):
        srv = HTTPServer(("127.0.0.1", 0), _RejectHandler)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            monkeypatch.setattr(hivv, "HUB",
                                f"http://127.0.0.1:{srv.server_address[1]}")
            code, p = hivv.http("GET", "/api/health")
            assert code == 401, "the auto-degrade path must still run (L5)"
        finally:
            srv.shutdown()
        assert hivv._hub_health_state()[0] == "up", (
            "an ANSWERING hub (unhappy or not) never trips the breaker")
        assert not hivv.HUB_HEALTH_FILE.exists()


# ── L2: the state file is 0600 and carries counters only ───────────────
class TestStateFileDiscipline:
    def test_0600_and_no_secret_shaped_values(self):
        _trip()
        raw = hivv.HUB_HEALTH_FILE.read_bytes()
        assert oct(hivv.HUB_HEALTH_FILE.stat().st_mode & 0o777) == "0o600"
        st = json.loads(raw)
        assert set(st) <= {"failures", "down_until", "last_error_class",
                           "last_ok", "last_fail", "hub"}
        # no bearer tokens, no key-shaped strings, ever
        assert b"Bearer" not in raw and b"sk-" not in raw


# ── end to end: what a human actually sees ──────────────────────────────
def _run_whoami(state_dir: str) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    env["HIVV_STATE_DIR"] = state_dir
    env["HIVV_CONFIG_DIR"] = _OWN_CONFIG       # ours, not the live env's
    env["HIVV_HUB"] = "http://127.0.0.1:9"     # closed port
    return subprocess.run(
        [sys.executable, str(CLI_PATH), "whoami"],
        capture_output=True, text=True, env=env, timeout=30)


class TestEndToEnd:
    def test_third_whoami_fast_fails_with_the_marker(self, tmp_path):
        state = str(tmp_path / "state")
        r1 = _run_whoami(state)
        r2 = _run_whoami(state)
        out12 = r1.stdout + r1.stderr + r2.stdout + r2.stderr
        assert "network error" in out12, "runs 1-2 must ATTEMPT the hub"
        assert "hub-down" not in out12

        t0 = time.monotonic()
        r3 = _run_whoami(state)
        elapsed = time.monotonic() - t0
        out3 = r3.stdout + r3.stderr
        assert "hub-down" in out3, out3
        assert "network error" not in out3, "run 3 must not dial at all"
        assert r3.returncode == 2
        assert elapsed < 10, "fast-fail must not hang (L1)"

        st = json.loads((tmp_path / "state" / "hub-health.json").read_text())
        assert st["failures"] >= 2 and st["down_until"] > time.time()
