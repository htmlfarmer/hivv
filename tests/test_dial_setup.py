"""P2P default for OpenCode: the local dial shim, with the hub as the fallback.

WHY THIS EXISTS
---------------------------------------------------------------------
`hivv setup` used to write baseURL=https://hivv.org/v1 — EVERY chat request
then relayed through the hub. The dial shim (hivv dial) inverts that: one
local endpoint (127.0.0.1:3911/v1), the hub consulted only for route picks +
async telemetry, the data plane direct-to-bee. The ask: "migrate people to
P2P naturally — hivv setup should do the dial shim mode by default, and
almost never do direct requests."

Pinned here:
  1. THE ENDPOINT DECISION — the shim URL by default; the hub when the user
     opted out (--no-shim / dial off marker / HIVV_DIAL_OFF) or the shim
     cannot run (foreign app on the port, start failed). A config is NEVER
     written against a dead localhost URL.
  2. MIGRATION — a HIVV-OWNED baseURL (hub ↔ shim) moves to whatever this
     run decided, with a backup; a user's own proxy URL is never touched.
  3. PROBE — OUR shim (healthz marker + pid) vs a foreign app vs a free port.
  4. ENSURE — probe-only has NO side effects; the disabled marker is
     honored; the spawn path really starts/stops a shim. Tests NEVER install
     systemd/LaunchAgent units (service install is monkeypatched away, or
     never reached: already-running / disabled / HOME pointed at a tmp dir).
  5. _fwd_payload — a DIRECT candidate gets the real model name (ollama 404s
     on "auto", llama.cpp ignores the field); a HUB candidate keeps the
     alias — the hub routes on it. The body dict is never mutated.
  6. SERVICE TEXT — the systemd unit / LaunchAgent content is pinned as a
     pure string (crash-loop bounds, Restart=always, ExecStart with dial
     --port) without installing anything.
  7. CLI — `dial status` exit codes, `setup --json` carries a dial block,
     `setup --write` writes/migrates the config, --dry-run writes NOTHING.

No network (the hub is a dead localhost port), no $HOME writes
(HIVV_STATE_DIR is a temp dir; write tests point HOME at a tmp dir too),
no systemd. A real shim is spawned on a free port where the probe needs one.
"""
from __future__ import annotations

import http.server
import importlib.util
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

# Isolate state BEFORE the module computes its paths — the same contract as
# test_cli_install / test_failure_diagnostics (an import-time env leaker
# poisons every later subprocess; the 2026-11-24 full-suite red).
_PRE_STATE = os.environ.get("HIVV_STATE_DIR")
_PRE_HUB = os.environ.get("HIVV_HUB")
_DIAL_STATE = tempfile.mkdtemp(prefix="hivv-dial-test-")
_DIAL_HUB = "http://127.0.0.1:1"               # dead port: fast-fail, offline
os.environ["HIVV_STATE_DIR"] = _DIAL_STATE
os.environ["HIVV_HUB"] = _DIAL_HUB


@pytest.fixture(scope="module", autouse=True)
def _restore_env_after_this_module():
    # RE-assert the poison for the DURATION of our tests: an earlier module's
    # restore fixture (test_cli_install's — the leaker fix of 2026-11-24) may
    # have cleaned the env before we run, but these tests compare CHILD output
    # (env resolved at run time) against cli.HUB (frozen at import). Both must
    # agree no matter which order the suite executes in.
    os.environ["HIVV_STATE_DIR"] = _DIAL_STATE
    os.environ["HIVV_HUB"] = _DIAL_HUB
    yield
    if _PRE_STATE is None:
        os.environ.pop("HIVV_STATE_DIR", None)
    else:
        os.environ["HIVV_STATE_DIR"] = _PRE_STATE
    if _PRE_HUB is None:
        os.environ.pop("HIVV_HUB", None)
    else:
        os.environ["HIVV_HUB"] = _PRE_HUB


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_dialtest", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cli = _load_cli()


def _free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def _run(args, env_extra=None, timeout=120):
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    return subprocess.run([sys.executable, str(CLI), *args],
                          capture_output=True, text=True,
                          timeout=timeout, env=env)


@pytest.fixture(autouse=True)
def _clean_dial_marker():
    """The opt-out marker lives in the module's temp STATE_DIR — never let
    one test's `dial off` bleed into the next test's endpoint decision."""
    marker = cli._dial_off_marker()
    if marker.exists():
        marker.unlink()
    yield
    if marker.exists():
        marker.unlink()


@pytest.fixture
def shim(tmp_path):
    """A REAL dial shim on a free port (spawned, killed at teardown).
    healthz needs no hub — the dial happens lazily on the first chat.

    The shim's output is CAPTURED, not thrown away: this fixture was failing
    on the macOS CI runner for weeks with nothing but "never became healthy",
    and a blind failure is a failure nobody can fix. Whatever the shim said
    (or failed to say) now travels with the assertion.
    """
    port = _free_port()
    log = tmp_path / "shim.log"
    # PYTHONUNBUFFERED is the whole point of capturing this: stdout pointed at
    # a FILE is block-buffered in Python, so a shim that prints two lines and
    # then hangs shows an EMPTY log — and kill() throws the buffer away
    # entirely. Unbuffered, whatever it managed to say is on disk when we
    # read it, which is the only way this fixture can ever explain itself.
    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    with open(log, "wb") as fh:
        proc = subprocess.Popen(
            [sys.executable, str(CLI), "dial", "--port", str(port)],
            stdout=fh, stderr=subprocess.STDOUT, env=env)

    def _tail():
        try:
            return log.read_text(encoding="utf-8", errors="replace")[-1200:]
        except OSError:
            return "(no shim output captured)"

    try:
        deadline = time.time() + 10
        while time.time() < deadline:
            if cli._dial_health(port, timeout=0.5):
                break
            if proc.poll() is not None:
                pytest.fail(f"shim exited early rc={proc.returncode}\n--- shim output ---\n{_tail()}")
            time.sleep(0.2)
        else:
            # READ BEFORE KILL. SIGKILL discards anything still in a buffer,
            # so killing first and reading second returns an empty file even
            # when the shim said something. Report what the process was doing
            # (alive? how long?) alongside it, so the next failure is data and
            # not another shrug.
            tail = _tail()
            alive = proc.poll() is None
            proc.kill()
            pytest.fail(
                "shim never became healthy "
                f"(alive={alive} pid={proc.pid} waited=10s, "
                f"log_bytes={len(tail)})\n--- shim output ---\n" + tail)
        yield port
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


class _Foreign:
    """A plain HTTP server on a port — answers, but is NOT our shim."""

    def __init__(self):
        self.port = _free_port()

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                body = b'{"service": "something-else"}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", self.port), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


@pytest.fixture
def foreign():
    f = _Foreign()
    yield f
    f.close()


# ── 1. port / url / endpoint decision (pure) ─────────────────────────────
class TestEndpointPure:
    def test_port_default(self, monkeypatch):
        monkeypatch.delenv("HIVV_DIAL_PORT", raising=False)
        assert cli._dial_port() == 3911

    def test_port_env_override(self, monkeypatch):
        monkeypatch.setenv("HIVV_DIAL_PORT", "4444")
        assert cli._dial_port() == 4444
        assert cli._dial_url() == "http://127.0.0.1:4444/v1"

    def test_port_bad_env_falls_back(self, monkeypatch):
        monkeypatch.setenv("HIVV_DIAL_PORT", "not-a-number")
        assert cli._dial_port() == 3911

    def test_owned_urls_include_hub_and_shim(self, monkeypatch):
        monkeypatch.delenv("HIVV_DIAL_PORT", raising=False)
        urls = cli._hivv_owned_base_urls()
        assert "https://hivv.org/v1" in urls
        assert "http://hivv.org/v1" in urls
        assert "http://127.0.0.1:3911/v1" in urls
        assert "http://localhost:3911/v1" in urls

    def test_custom_proxy_is_never_owned(self):
        assert "https://my-proxy.example/v1" not in cli._hivv_owned_base_urls()

    def test_opencode_config_for_sets_url(self):
        cfg = cli._opencode_config_for("http://127.0.0.1:9999/v1")
        assert cfg["providers"]["hivv"]["settings"]["baseURL"] ==             "http://127.0.0.1:9999/v1"
        # Every ROUTE ALIAS must survive the rewrite - that is the contract
        # this helper exists for. It used to assert a bare len(...) == 5,
        # which pinned only the COUNT and would have blocked the pinned
        # model entries added 2026-12-10; a count says nothing about WHICH
        # entries are there.
        models = cfg["providers"]["hivv"]["models"]
        for alias in ("auto", "smart", "fast", "cheap", "private"):
            assert alias in models, f"route alias {alias} missing after rewrite"
        assert models["smart"]["modelID"] == "auto"
        assert models["smart"]["body"]["route"]["mode"] == "quality"
        # and the pinned entries ride along with the rewrite too
        assert models["gemma4"]["modelID"] == "gemma-4-E2B-it-Q4_K_M"

    def test_opencode_config_for_is_a_deep_copy(self):
        cfg = cli._opencode_config_for("http://mutated/v1")
        cfg["providers"]["hivv"]["settings"]["baseURL"] = "mutated"
        assert cli.OPENCODE_CONFIG["providers"]["hivv"]["settings"][
            "baseURL"] == "https://hivv.org/v1"


# ── 2. the endpoint decision (P2P default, hub fallback) ─────────────────
class TestP2pEndpoint:
    def test_disabled_env_returns_hub(self, monkeypatch):
        monkeypatch.setenv("HIVV_DIAL_OFF", "1")
        url, info = cli._p2p_endpoint(want=True, install=True,
                                      port=_free_port())
        assert url == f"{cli.HUB}/v1"
        assert info["enabled"] is False and info["how"] == "disabled"

    def test_no_shim_flag_returns_hub(self):
        url, info = cli._p2p_endpoint(want=False, install=True,
                                      port=_free_port())
        assert url == f"{cli.HUB}/v1"
        assert info["enabled"] is False

    def test_running_shim_wins(self, shim):
        url, info = cli._p2p_endpoint(install=False, port=shim)
        assert url == f"http://127.0.0.1:{shim}/v1"
        assert info["running"] is True and info["how"] == "already"
        assert isinstance(info["pid"], int)

    def test_report_mode_states_the_intent_without_starting(self):
        port = _free_port()
        url, info = cli._p2p_endpoint(install=False, port=port)
        # what --write WOULD do — but nothing was started
        assert url == f"http://127.0.0.1:{port}/v1"
        assert info["how"] == "will-start" and info["running"] is False
        assert cli._dial_port_state(port) == "free"

    def test_write_mode_starts_the_shim(self, monkeypatch):
        monkeypatch.setattr(cli, "_dial_install_service",
                            lambda *a, **k: None)   # tests never touch systemd
        port = _free_port()
        url, info = cli._p2p_endpoint(install=True, port=port)
        try:
            assert info["running"] is True and info["how"] == "spawned"
            assert url == f"http://127.0.0.1:{port}/v1"
        finally:
            cli._dial_stop(port, service=False)

    def test_foreign_port_falls_back_to_hub_never_a_dead_url(self, monkeypatch,
                                                            foreign):
        monkeypatch.setattr(cli, "_dial_install_service",
                            lambda *a, **k: None)
        url, info = cli._p2p_endpoint(install=True, port=foreign.port)
        assert url == f"{cli.HUB}/v1", "must NEVER write a dead localhost URL"
        assert info["fallback"] == "hub"
        assert info["how"] == "foreign"
        assert "in use" in info["error"]


# ── 3. probe: our shim vs foreign vs free ────────────────────────────────
class TestProbe:
    def test_dead_port_is_free(self):
        port = _free_port()
        assert cli._dial_health(port, timeout=0.4) is None
        assert cli._dial_port_state(port) == "free"

    def test_foreign_server_is_foreign(self, foreign):
        assert cli._dial_health(foreign.port, timeout=1.0) is None
        assert cli._dial_port_state(foreign.port) == "foreign"

    def test_our_shim_is_ours(self, shim):
        h = cli._dial_health(shim)
        assert h is not None
        assert h["shim"] == "hivv-dial"
        assert isinstance(h.get("pid"), int) and h["pid"] > 0
        assert cli._dial_port_state(shim) == "ours"


# ── 4. ensure / stop (spawn path only — no systemd in tests) ─────────────
class TestEnsureStop:
    def test_probe_only_has_no_side_effects(self):
        port = _free_port()
        unit = Path.home() / ".config" / "systemd" / "user" / "hivv-dial.service"
        existed = unit.exists()
        info = cli._dial_ensure(port=port, install=False)
        assert info["running"] is False and info["how"] == "probe-only"
        assert unit.exists() == existed, "probe must not install anything"
        assert cli._dial_port_state(port) == "free"

    def test_disabled_marker_wins_over_install(self):
        port = _free_port()
        cli._dial_off_marker().write_text("off\n")
        info = cli._dial_ensure(port=port, install=True)
        assert info["how"] == "disabled" and info["running"] is False
        assert cli._dial_port_state(port) == "free",             "a disabled shim must not be started"

    def test_env_disabled(self, monkeypatch):
        monkeypatch.setenv("HIVV_DIAL_OFF", "yes")
        info = cli._dial_ensure(port=_free_port(), install=True)
        assert info["how"] == "disabled"

    def test_already_running_short_circuits(self, shim):
        info = cli._dial_ensure(port=shim, install=False)
        assert info["running"] is True and info["how"] == "already"
        assert info["endpoint"] == f"http://127.0.0.1:{shim}/v1"

    def test_a_requested_pin_is_applied_not_dropped(self, shim, monkeypatch):
        """'dial on --pin X' must actually PIN.

        THE BUG: the shim was already running, so _dial_ensure answered
        "already running" and the --pin was dropped on the floor. The
        command printed success while the shim kept serving the bee it had
        already picked, and the unit file still had no --pin in it
        (yalla 2026-11-27).
        """
        # a test must NEVER touch the real systemd unit
        monkeypatch.setattr(cli, "_service_state", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_dial_install_service",
                            lambda *a, **k: None)
        # The 8s budget _dial_ensure gives _dial_wait IS about a COLD START
        # on a loaded box — and this test needs it: a cold `hivv-cli.py dial`
        # is 0.4s on an idle box and over 4s mid-suite, so a faster budget
        # fails on load rather than on the --pin behaviour under test.
        def _fast_wait(port=None, seconds=8.0):
            # HONOUR the caller's budget. The old `min(seconds, 4.0)` threw
            # away _dial_ensure's 8s cold-start allowance, and that is what
            # made this flake: the shim measures 0.4s idle but exceeds 4s
            # while the full suite is running — so the test failed on LOAD,
            # never on the --pin behaviour it exists to check.
            deadline = time.time() + seconds
            while time.time() < deadline:
                if cli._dial_health(port, timeout=0.5):
                    return True
                time.sleep(0.25)
            return cli._dial_health(port, timeout=0.5) is not None

        monkeypatch.setattr(cli, "_dial_wait", _fast_wait)
        assert cli._dial_running_pin(shim) == "", "the fixture starts unpinned"
        try:
            info = cli._dial_ensure(port=shim, hub=cli.HUB, pin="yalla",
                                    install=True)
            assert info["running"] is True, info
            assert info.get("pin_replaced") == "", info
            assert cli._dial_running_pin(shim) == "yalla", \
                "the pin must be in the RUNNING shim argv"
        finally:
            cli._dial_stop(shim, service=False, marker=False)

    def test_the_same_pin_leaves_the_shim_alone(self, shim, monkeypatch):
        """Asking for the pin that is already in force must NOT bounce the
        shim -- a needless restart drops the requests in flight."""
        monkeypatch.setattr(cli, "_service_state", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_dial_install_service",
                            lambda *a, **k: None)

        def _fast_wait(port=None, seconds=8.0):
            # HONOUR the caller's budget. The old `min(seconds, 4.0)` threw
            # away _dial_ensure's 8s cold-start allowance, and that is what
            # made this flake: the shim measures 0.4s idle but exceeds 4s
            # while the full suite is running — so the test failed on LOAD,
            # never on the --pin behaviour it exists to check.
            deadline = time.time() + seconds
            while time.time() < deadline:
                if cli._dial_health(port, timeout=0.5):
                    return True
                time.sleep(0.25)
            return cli._dial_health(port, timeout=0.5) is not None

        monkeypatch.setattr(cli, "_dial_wait", _fast_wait)
        try:
            first = cli._dial_ensure(port=shim, hub=cli.HUB, pin="yalla",
                                     install=True)
            assert first["running"] is True, first
            assert cli._dial_running_pin(shim) == "yalla"
            pid_before = cli._dial_pid(shim)
            again = cli._dial_ensure(port=shim, hub=cli.HUB, pin="yalla",
                                     install=True)
            assert again["how"] == "already", again
            assert "pin_replaced" not in again, \
                "the same pin must not restart the shim"
            assert cli._dial_pid(shim) == pid_before, "no needless restart"
        finally:
            cli._dial_stop(shim, service=False, marker=False)

    def test_the_pin_is_read_out_of_an_argv(self):
        # pure: no process, no port
        assert cli._pin_from_argv(
            ["python", "hivv-cli.py", "dial", "--port", "3911"]) == ""
        assert cli._pin_from_argv(
            ["python", "hivv-cli.py", "dial", "--pin", "yalla"]) == "yalla"
        assert cli._pin_from_argv(
            ["python", "hivv-cli.py", "dial", "--pin=yalla"]) == "yalla"

    def test_spawn_and_stop_roundtrip(self, monkeypatch):
        monkeypatch.setattr(cli, "_dial_install_service",
                            lambda *a, **k: None)
        port = _free_port()
        info = cli._dial_ensure(port=port, install=True)
        try:
            assert info["running"] is True and info["how"] == "spawned"
            assert cli._dial_health(port) is not None
        finally:
            res = cli._dial_stop(port, service=False)
        assert res["running"] is False, "stop must actually kill the shim"
        assert cli._dial_health(port) is None
        assert res["stopped"], "stop should report what it stopped"


# ── 5. migration: HIVV-owned URLs move, user URLs never ──────────────────
class TestMigration:
    def _target(self, tmp_path, existing=None) -> Path:
        t = tmp_path / "opencode.jsonc"
        if existing is not None:
            t.write_text(json.dumps(existing, indent=2), encoding="utf-8")
        return t

    def test_hub_to_shim(self, tmp_path):
        t = self._target(tmp_path, {"providers": {"hivv": {"settings": {
            "baseURL": "https://hivv.org/v1"}}}})
        cfg = cli._opencode_config_for("http://127.0.0.1:3911/v1")
        info = cli._setup_write_config(t, cfg)
        assert info["action"] == "merged"
        assert info["migrated_base_url"] == [
            "https://hivv.org/v1", "http://127.0.0.1:3911/v1"]
        on_disk = json.loads(t.read_text())
        assert on_disk["providers"]["hivv"]["settings"]["baseURL"] ==             "http://127.0.0.1:3911/v1"
        assert info["backup"] and Path(info["backup"]).exists(),             "a migration must leave a backup"

    def test_shim_to_hub_opt_out(self, tmp_path):
        t = self._target(tmp_path, {"providers": {"hivv": {"settings": {
            "baseURL": "http://127.0.0.1:3911/v1"}}}})
        cfg = cli._opencode_config_for(f"{cli.HUB}/v1")
        info = cli._setup_write_config(t, cfg)
        assert info["migrated_base_url"] == [
            "http://127.0.0.1:3911/v1", f"{cli.HUB}/v1"]
        on_disk = json.loads(t.read_text())
        assert on_disk["providers"]["hivv"]["settings"]["baseURL"] ==             f"{cli.HUB}/v1"

    def test_user_proxy_url_is_never_touched(self, tmp_path):
        custom = "https://my-proxy.example/v1"
        t = self._target(tmp_path, {"providers": {"hivv": {"settings": {
            "baseURL": custom}}}})
        cfg = cli._opencode_config_for("http://127.0.0.1:3911/v1")
        info = cli._setup_write_config(t, cfg)
        assert "migrated_base_url" not in info,             "a URL we do not own must never be migrated"
        on_disk = json.loads(t.read_text())
        assert on_disk["providers"]["hivv"]["settings"]["baseURL"] == custom

    def test_identical_config_is_already_up_to_date(self, tmp_path):
        cfg = cli._opencode_config_for("http://127.0.0.1:3911/v1")
        t = self._target(tmp_path, json.loads(json.dumps(cfg)))
        info = cli._setup_write_config(t, cfg)
        assert info["action"] == "already up to date"
        assert info["backup"] is None

    def test_missing_file_is_created(self, tmp_path):
        t = self._target(tmp_path, None)
        cfg = cli._opencode_config_for("http://127.0.0.1:3911/v1")
        info = cli._setup_write_config(t, cfg)
        assert info["action"] == "created"
        assert json.loads(t.read_text())["providers"]["hivv"]["settings"][
            "baseURL"] == "http://127.0.0.1:3911/v1"


# ── 6. service text is pinned without installing anything ────────────────
class TestServiceText:
    def test_systemd_unit_contract(self):
        txt = cli._dial_unit_text(3911, hub="https://hivv.org")
        assert "ExecStart=" in txt
        assert " dial --port 3911" in txt
        assert "--hub https://hivv.org" in txt
        assert "Restart=always" in txt
        assert "StartLimitIntervalSec=300" in txt, "crash-loop bound"
        assert "StartLimitBurst=3" in txt, "crash-loop bound"
        assert "WantedBy=default.target" in txt
        assert "dial.log" in txt

    def test_systemd_unit_carries_pin(self):
        txt = cli._dial_unit_text(4000, pin="masjid")
        assert "--pin masjid" in txt
        assert "--port 4000" in txt

    def test_launchd_plist_contract(self):
        txt = cli._dial_plist_text(3911, hub="https://hivv.org")
        assert "<string>org.hivv.dial</string>" in txt
        assert "<key>RunAtLoad</key>" in txt
        assert "<key>KeepAlive</key>" in txt
        assert "<string>dial</string>" in txt
        assert "<string>--port</string>" in txt
        assert "<string>3911</string>" in txt
        assert "<string>--hub</string>" in txt


# ── 7. model rewrite for direct candidates ───────────────────────────────
class TestFwdPayload:
    RAW = json.dumps({"model": "auto", "messages": []}).encode()
    BODY = {"model": "auto", "messages": []}

    def test_hub_candidate_keeps_the_alias(self):
        out = cli._fwd_payload(self.RAW, dict(self.BODY),
                               {"transport": "hub", "model": "auto"})
        assert out == self.RAW
        assert json.loads(out)["model"] == "auto"

    def test_direct_candidate_gets_the_real_model(self):
        real = "Qwen/Qwen2.5-0.5B-Instruct-GGUF"
        out = cli._fwd_payload(self.RAW, dict(self.BODY),
                               {"transport": "direct", "model": real})
        assert json.loads(out)["model"] == real

    def test_body_dict_is_never_mutated(self):
        body = dict(self.BODY)
        cli._fwd_payload(self.RAW, body,
                         {"transport": "direct", "model": "real-name"})
        assert body["model"] == "auto", "purity: the caller's body survives"

    def test_placeholder_models_stay_verbatim(self):
        for m in ("auto", "local", "pinned", "fast", ""):
            out = cli._fwd_payload(self.RAW, dict(self.BODY),
                                   {"transport": "direct", "model": m})
            assert out == self.RAW, f"placeholder {m!r} must not rewrite"

    def test_already_correct_model_is_verbatim(self):
        body = {"model": "real-name"}
        raw = json.dumps(body).encode()
        out = cli._fwd_payload(raw, body,
                               {"transport": "direct", "model": "real-name"})
        assert out == raw

    def test_missing_model_key_gets_filled(self):
        body = {"messages": []}
        out = cli._fwd_payload(b'{"messages": []}', body,
                               {"transport": "direct", "model": "real-name"})
        assert json.loads(out)["model"] == "real-name"


# ── 8. CLI surface ───────────────────────────────────────────────────────
class TestCliDialStatus:
    def test_status_not_running_exits_1(self):
        p = _run(["dial", "status", "--port", str(_free_port())])
        assert p.returncode == 1, "scripts rely on the exit code"
        assert "NOT running" in p.stdout

    def test_status_running_exits_0(self, shim):
        p = _run(["dial", "status", "--port", str(shim)])
        assert p.returncode == 0
        assert "running on 127.0.0.1" in p.stdout
        assert "candidate(s)" in p.stdout

    def test_help_lists_the_lifecycle_verbs(self):
        p = _run(["dial", "--help"])
        assert p.returncode == 0
        assert "run|on|off|status" in p.stdout


class TestCliSetupJson:
    def test_json_carries_a_dial_block(self):
        p = _run(["setup", "--json"])
        assert p.returncode == 0, p.stderr[-300:]
        d = json.loads(p.stdout)
        assert "dial" in d, "AI consumers need the dial decision in JSON"
        for k in ("enabled", "running", "port", "how", "error", "endpoint"):
            assert k in d["dial"], f"dial.{k} missing"

    def test_off_env_writes_the_hub_endpoint(self):
        p = _run(["setup", "--json"], {"HIVV_DIAL_OFF": "1"})
        d = json.loads(p.stdout)
        assert d["dial"]["enabled"] is False
        assert d["config"]["providers"]["hivv"]["settings"]["baseURL"] ==             f"{cli.HUB}/v1"

    def test_no_shim_flag_writes_the_hub_endpoint(self):
        p = _run(["setup", "--json", "--no-shim"])
        d = json.loads(p.stdout)
        assert d["dial"]["how"] == "disabled"
        assert d["config"]["providers"]["hivv"]["settings"]["baseURL"] ==             f"{cli.HUB}/v1"

    def test_running_shim_gets_the_shim_endpoint(self, shim):
        p = _run(["setup", "--json"], {"HIVV_DIAL_PORT": str(shim)})
        d = json.loads(p.stdout)
        assert d["dial"]["running"] is True
        assert d["dial"]["how"] == "already"
        assert d["config"]["providers"]["hivv"]["settings"]["baseURL"] ==             f"http://127.0.0.1:{shim}/v1"


class TestCliSetupWrite:
    def test_write_migrates_a_hub_config_to_the_running_shim(self, shim,
                                                             tmp_path):
        target = tmp_path / "opencode.jsonc"
        target.write_text(json.dumps({"providers": {"hivv": {"settings": {
            "baseURL": "https://hivv.org/v1"}}}}), encoding="utf-8")
        p = _run(["setup", "--write", str(target), "--json"],
                 {"HIVV_DIAL_PORT": str(shim), "HOME": str(tmp_path)})
        assert p.returncode == 0, p.stderr[-300:]
        d = json.loads(p.stdout)
        assert d["dial"]["running"] is True
        assert d["write"]["action"] == "merged"
        assert d["write"]["migrated_base_url"] == [
            "https://hivv.org/v1", f"http://127.0.0.1:{shim}/v1"]
        on_disk = json.loads(target.read_text())
        assert on_disk["providers"]["hivv"]["settings"]["baseURL"] ==             f"http://127.0.0.1:{shim}/v1"
        assert list(tmp_path.glob("opencode.jsonc.bak-*")), "backup first"

    def test_write_never_installs_a_service_for_a_running_shim(self, shim,
                                                               tmp_path):
        target = tmp_path / "opencode.jsonc"
        p = _run(["setup", "--write", str(target), "--json"],
                 {"HIVV_DIAL_PORT": str(shim), "HOME": str(tmp_path)})
        assert p.returncode == 0, p.stderr[-300:]
        unit = tmp_path / ".config" / "systemd" / "user" / "hivv-dial.service"
        assert not unit.exists(),             "already-running must not install (and HOME is a tmp dir anyway)"

    def test_write_off_env_writes_hub_url(self, tmp_path):
        target = tmp_path / "opencode.jsonc"
        p = _run(["setup", "--write", str(target), "--json"],
                 {"HIVV_DIAL_OFF": "1", "HOME": str(tmp_path)})
        d = json.loads(p.stdout)
        assert d["write"]["action"] == "created"
        on_disk = json.loads(target.read_text())
        assert on_disk["providers"]["hivv"]["settings"]["baseURL"] ==             f"{cli.HUB}/v1"
        unit = tmp_path / ".config" / "systemd" / "user" / "hivv-dial.service"
        assert not unit.exists(), "disabled must never install anything"

    def test_dry_run_writes_nothing(self, tmp_path):
        target = tmp_path / "opencode.jsonc"
        p = _run(["setup", "--write", str(target), "--dry-run", "--json"],
                 {"HIVV_DIAL_OFF": "1", "HOME": str(tmp_path)})
        assert p.returncode == 0, p.stderr[-300:]
        d = json.loads(p.stdout)
        assert d["write"]["action"].startswith("dry run")
        assert not target.exists(), "--dry-run must not write"
        unit = tmp_path / ".config" / "systemd" / "user" / "hivv-dial.service"
        assert not unit.exists(), "--dry-run must not install"


# ── 9. the update nudge: TTY-only discovery for the installed base ───────
class TestP2pNudge:
    """`hivv update` points existing users at the migration door — but only
    on a TTY (the 5-min auto-loop captures output) and only when a config
    still points at a HUB endpoint."""

    def _cfg(self, tmp_path, url) -> Path:
        p = tmp_path / "opencode.jsonc"
        p.write_text(json.dumps({"providers": {"hivv": {"settings": {
            "baseURL": url}}}}), encoding="utf-8")
        return p

    def test_nudges_a_hub_config_on_a_tty(self, monkeypatch, capsys, tmp_path):
        p = self._cfg(tmp_path, f"{cli.HUB}/v1")
        monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
        assert cli._p2p_nudge(paths=[p]) is True
        assert "setup --write" in capsys.readouterr().out

    def test_silent_when_not_a_tty(self, monkeypatch, capsys, tmp_path):
        p = self._cfg(tmp_path, f"{cli.HUB}/v1")
        monkeypatch.setattr(sys.stdout, "isatty", lambda: False)
        assert cli._p2p_nudge(paths=[p]) is False
        assert capsys.readouterr().out == "", "the auto-loop must stay clean"

    def test_silent_when_already_on_the_shim(self, monkeypatch, capsys,
                                             tmp_path):
        p = self._cfg(tmp_path, "http://127.0.0.1:3911/v1")
        monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
        assert cli._p2p_nudge(paths=[p]) is False
        assert capsys.readouterr().out == ""

    def test_silent_for_a_user_proxy(self, monkeypatch, capsys, tmp_path):
        p = self._cfg(tmp_path, "https://my-proxy.example/v1")
        monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
        assert cli._p2p_nudge(paths=[p]) is False
        assert capsys.readouterr().out == ""

    def test_garbage_config_never_raises(self, monkeypatch, capsys, tmp_path):
        p = tmp_path / "opencode.jsonc"
        p.write_text("{not json", encoding="utf-8")
        monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
        assert cli._p2p_nudge(paths=[p]) is False

    def test_missing_file_is_fine(self, monkeypatch, capsys, tmp_path):
        monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
        assert cli._p2p_nudge(paths=[tmp_path / "nope.jsonc"]) is False


class TestSpawnWaitIsHumanSized:
    """The spawned shim is THIS 27k-line file — import, bind, answer.

    The deploy gate runs the whole suite while other suites are running.
    At load avg 9-14 a 3.0s budget reported "could not start" over a shim
    that had simply not finished starting, failed the gate, and ROLLED BACK
    a good deploy (2026-11-28). The test that caught it monkeypatches the
    service path away, so ONLY this spawn wait applies.

    Waiting longer costs only the genuinely-dead case (8s instead of 3s,
    once, on a path that already failed). Giving up early costs a real
    deploy — so pin the budget rather than trusting it.
    """

    def test_spawn_wait_is_at_least_eight_seconds(self, monkeypatch):
        seen = []
        monkeypatch.setattr(cli, "_dial_install_service", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_dial_spawn", lambda *a, **k: 4242)
        monkeypatch.setattr(cli, "_dial_health", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_dial_port_state", lambda *a, **k: "free")
        monkeypatch.setattr(cli, "_dial_disabled", lambda: False)

        def _wait(*a, **k):
            seen.append(k.get("seconds"))
            # call 1 is the SERVICE wait, call 2 the SPAWN wait; only the
            # spawn one is the path this test pins (the service install is
            # monkeypatched away, so it can never succeed here)
            return len(seen) > 1

        monkeypatch.setattr(cli, "_dial_wait", _wait)
        cli._dial_ensure(port=_free_port(), install=True)
        assert len(seen) >= 2, (
            "expected a service wait THEN a spawn wait, saw %r" % seen)
        assert seen[-1] >= 8.0, (
            "spawn wait is %ss — too short to import this file under load; "
            "a short budget fails the gate and rolls back a good deploy"
            % seen[-1])

    def test_giving_up_still_happens_when_the_shim_never_answers(self,
                                                                 monkeypatch):
        # the budget must not become "wait forever": a shim that never
        # answers still reports failure and falls back to the hub
        monkeypatch.setattr(cli, "_dial_install_service", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_dial_spawn", lambda *a, **k: 4242)
        monkeypatch.setattr(cli, "_dial_health", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_dial_port_state", lambda *a, **k: "free")
        monkeypatch.setattr(cli, "_dial_disabled", lambda: False)
        monkeypatch.setattr(cli, "_dial_wait", lambda *a, **k: False)
        st = cli._dial_ensure(port=_free_port(), install=True)
        assert st["running"] is False and st["how"] == "failed", st
        assert st["error"], "a dead shim must say why it gave up"


# ── Phase 1B (HIVV_FAILOVER_PLAN): last_good survives a restart ─────────
# The route list used to be memory-only, so a shim restart DURING a hub
# outage forgot every route it knew and answered 502 on cold start. Now it
# is persisted (0600) and reloaded at startup; a corrupt file is a clean
# cold start (L4), never a crash.
class TestLastGoodPersistence:
    def test_roundtrip_and_0600(self, tmp_path, monkeypatch):
        f = tmp_path / "dial-routes.json"
        monkeypatch.setattr(cli, "DIAL_ROUTES_FILE", f)
        routes = {"dial_id": "d1", "candidates": [
            {"transport": "direct", "node_id": "bee1", "model": "m1",
             "endpoint": "http://10.0.0.5:8080/v1/chat/completions"}]}
        cli._dial_routes_save(routes)
        assert f.exists()
        assert oct(f.stat().st_mode & 0o777) == "0o600", (
            "routes carry HMAC tickets — never group/world readable")
        assert cli._dial_routes_load() == routes

    def test_no_candidates_writes_nothing(self, tmp_path, monkeypatch):
        f = tmp_path / "dial-routes.json"
        monkeypatch.setattr(cli, "DIAL_ROUTES_FILE", f)
        cli._dial_routes_save({"dial_id": "", "candidates": []})
        assert not f.exists(), "an empty list is nothing to remember"

    def test_corrupt_file_is_a_clean_cold_start(self, tmp_path, monkeypatch):
        f = tmp_path / "dial-routes.json"
        f.write_text("{torn write", encoding="utf-8")
        monkeypatch.setattr(cli, "DIAL_ROUTES_FILE", f)
        assert cli._dial_routes_load() == {}

    def test_missing_file_is_a_clean_cold_start(self, tmp_path, monkeypatch):
        monkeypatch.setattr(cli, "DIAL_ROUTES_FILE", tmp_path / "absent.json")
        assert cli._dial_routes_load() == {}

    def test_non_dict_candidates_are_dropped(self, tmp_path, monkeypatch):
        f = tmp_path / "dial-routes.json"
        monkeypatch.setattr(cli, "DIAL_ROUTES_FILE", f)
        f.write_text(json.dumps({
            "dial_id": "d", "candidates": [
                "junk", None, {"transport": "direct",
                               "endpoint": "http://10.0.0.5/v1/x"}]}),
            encoding="utf-8")
        loaded = cli._dial_routes_load()
        assert loaded["candidates"] == [
            {"transport": "direct", "endpoint": "http://10.0.0.5/v1/x"}]


class TestShimRestartDuringOutage:
    """A REAL shim, spawned cold with a DEAD hub and a seeded routes file.

    This is the whole point of Phase 1B: the previous shim session
    remembered a living route, the hub is gone, the new process must still
    serve the request from disk instead of answering 502.
    """

    def test_persisted_last_good_serves_when_the_hub_is_dead(self, tmp_path):
        # the "bee": answers chat completions with a marked string
        marked = "from-persisted-route"

        class Bee(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.dumps({
                    "id": "x", "choices": [{"message": {
                        "role": "assistant", "content": marked}}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        bee_port = _free_port()
        bee = http.server.HTTPServer(("127.0.0.1", bee_port), Bee)
        threading.Thread(target=bee.serve_forever, daemon=True).start()

        # a dedicated STATE_DIR: the shim's breaker + routes files must not
        # bleed into the shared module temp dir other tests read.
        state = tmp_path / "state"
        state.mkdir()
        (state / "dial-routes.json").write_text(json.dumps({
            "saved_at": int(time.time()), "dial_id": "seeded",
            "candidates": [{"transport": "direct", "node_id": "bee-fake",
                            "model": "fake-1", "stick_key": None,
                            "endpoint": f"http://127.0.0.1:{bee_port}"
                                        f"/v1/chat/completions"}]}),
            encoding="utf-8")

        dead_hub = _free_port()          # closed → ECONNREFUSED, instantly
        shim_port = _free_port()
        log = tmp_path / "shim.log"
        env = dict(os.environ)
        env["PYTHONUNBUFFERED"] = "1"
        env["HIVV_STATE_DIR"] = str(state)
        env["HIVV_HUB"] = f"http://127.0.0.1:{dead_hub}"

        def _tail():
            try:
                return log.read_text(encoding="utf-8",
                                     errors="replace")[-1200:]
            except OSError:
                return "(no shim output captured)"

        with open(log, "wb") as fh:
            proc = subprocess.Popen(
                [sys.executable, str(CLI), "dial", "--port", str(shim_port)],
                stdout=fh, stderr=subprocess.STDOUT, env=env)
        try:
            deadline = time.time() + 10
            while time.time() < deadline:
                if cli._dial_health(shim_port, timeout=0.5):
                    break
                if proc.poll() is not None:
                    pytest.fail(f"shim exited early rc={proc.returncode}\n"
                                f"--- shim output ---\n{_tail()}")
                time.sleep(0.2)
            else:
                pytest.fail("shim never became healthy\n"
                            f"--- shim output ---\n{_tail()}")

            req = urllib.request.Request(
                f"http://127.0.0.1:{shim_port}/v1/chat/completions",
                data=json.dumps({"model": "auto", "stream": False,
                                 "messages": [{"role": "user",
                                               "content": "ping"}]}).encode(),
                headers={"Content-Type": "application/json"},
                method="POST")
            with urllib.request.urlopen(req, timeout=15) as resp:
                assert resp.status == 200
                out = json.loads(resp.read().decode("utf-8", "replace"))
            content = out["choices"][0]["message"]["content"]
            assert content == marked, (
                "the request must be served from the PERSISTED route — "
                "a dead hub cannot take the shim's memory with it")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            bee.shutdown()
            bee.server_close()


# ── Phase 3 (HIVV_FAILOVER_PLAN): the stored-keys tier ────────────────────
#
# OpenCode keeps ONE baseURL (the shim). This tier is what makes that URL
# survive a TOTAL outage: hub dead AND every bee dead → the shim still
# answers from the keys on this box, straight to the provider. The law it
# keeps (L2): candidates carry NAMES and endpoints — key material is read
# from the file at request time and never written to a route cache, a log
# line or healthz.

class TestLocalKeyTier:
    def test_candidates_carry_no_key_material(self, tmp_path, monkeypatch):
        keys_dir = tmp_path / "keys"
        keys_dir.mkdir()
        (keys_dir / "mykey.json").write_text(json.dumps({
            "api_key": "zz9", "api_endpoint": "http://10.0.0.9/v1",
            "format": "openai", "model": "real-model", "provider": "mimo",
        }), encoding="utf-8")
        monkeypatch.setattr(cli, "_key_store_dir", lambda: keys_dir)
        cands = cli._local_key_candidates()
        assert len(cands) == 1
        c = cands[0]
        assert c["transport"] == "local-key"
        assert c["node_id"] == "key:mykey"
        assert c["endpoint"] == "http://10.0.0.9/v1/chat/completions"
        assert c["model"] == "real-model"
        assert c["dialect"] == "openai"
        dumped = json.dumps(cands)
        assert "zz9" not in dumped, "L2: a route candidate must never carry the key"

    def test_keyless_files_are_skipped(self, tmp_path, monkeypatch):
        keys_dir = tmp_path / "keys"
        keys_dir.mkdir()
        (keys_dir / "broken.json").write_text(json.dumps(
            {"api_endpoint": "http://10.0.0.9/v1"}), encoding="utf-8")
        monkeypatch.setattr(cli, "_key_store_dir", lambda: keys_dir)
        assert cli._local_key_candidates() == []

    def test_totally_dead_hub_serves_from_the_key_tier(self, tmp_path):
        """Dead hub + dead bee + one stored key → the shim STILL answers."""
        served = {"headers": {}, "body": None}

        class Provider(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("content-length") or 0)
                served["body"] = json.loads(self.rfile.read(n) or b"{}")
                served["headers"] = dict(self.headers)
                out = json.dumps({
                    "choices": [{"message": {"role": "assistant",
                                             "content": "from-the-key-tier"}}]
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *a):
                pass

        prov = http.server.HTTPServer(("127.0.0.1", 0), Provider)
        prov_port = prov.server_address[1]
        threading.Thread(target=prov.serve_forever, daemon=True).start()

        state = tmp_path / "state"
        (state / "keys").mkdir(parents=True)
        (state / "keys" / "mykey.json").write_text(json.dumps({
            "api_key": "zz9",
            "api_endpoint": f"http://127.0.0.1:{prov_port}/v1",
            "format": "openai", "model": "real-model", "provider": "mimo",
        }), encoding="utf-8")
        # a PRIOR session's routes: a bee that is now dead — the key tier
        # must be tried AFTER it and still win (rotation order).
        dead = _free_port()
        (state / "dial-routes.json").write_text(json.dumps({
            "saved_at": int(time.time()), "dial_id": "stale",
            "candidates": [{"transport": "direct", "node_id": "deadbee",
                            "model": "m", "stick_key": None,
                            "endpoint": f"http://127.0.0.1:{dead}/v1/x"}],
        }), encoding="utf-8")

        dead_hub = _free_port()
        shim_port = _free_port()
        log = tmp_path / "shim.log"
        env = dict(os.environ, PYTHONUNBUFFERED="1",
                   HIVV_STATE_DIR=str(state),
                   HIVV_HUB=f"http://127.0.0.1:{dead_hub}")

        def _tail():
            try:
                return log.read_text(encoding="utf-8", errors="replace")[-1500:]
            except OSError:
                return "(no shim output captured)"

        with open(log, "wb") as fh:
            proc = subprocess.Popen(
                [sys.executable, str(CLI), "dial", "--port", str(shim_port)],
                stdout=fh, stderr=subprocess.STDOUT, env=env)
        try:
            deadline = time.time() + 10
            while time.time() < deadline:
                if cli._dial_health(shim_port, timeout=0.5):
                    break
                if proc.poll() is not None:
                    pytest.fail(f"shim exited early rc={proc.returncode}\n"
                                f"--- shim output ---\n{_tail()}")
                time.sleep(0.2)
            else:
                pytest.fail("shim never became healthy\n"
                            f"--- shim output ---\n{_tail()}")

            req = urllib.request.Request(
                f"http://127.0.0.1:{shim_port}/v1/chat/completions",
                data=json.dumps({"model": "auto", "stream": False,
                                 "messages": [{"role": "user",
                                               "content": "ping"}]}).encode(),
                headers={"Content-Type": "application/json",
                         "Authorization": "Bearer client-hivv-junk"},
                method="POST")
            with urllib.request.urlopen(req, timeout=20) as resp:
                assert resp.status == 200
                answered_by = resp.headers.get("X-Hivv-Answered-By", "")
                out = json.loads(resp.read().decode("utf-8", "replace"))
            assert out["choices"][0]["message"]["content"] == "from-the-key-tier"
            assert answered_by == "mimo/real-model (direct, local-key)", (
                "L3: the receipt must name the provider and the path")

            # the request that reached the provider: OUR key, OUR dialect,
            # the REAL model — never the client's HIVV credential, never 'auto'
            assert served["headers"].get("Authorization") == "Bearer zz9"
            assert served["body"]["model"] == "real-model"
            assert served["body"]["messages"][0]["content"] == "ping"

            # healthz counts the tier (labels only) ...
            with urllib.request.urlopen(
                    f"http://127.0.0.1:{shim_port}/healthz", timeout=5) as h:
                hz = json.loads(h.read().decode())
            assert hz.get("provider_keys") == 1

            # ... and the key value never appears in the log (L2)
            assert "zz9" not in _tail(), "L2: the key must never reach the log"
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            prov.shutdown()
            prov.server_close()

# ── THE DIAL-SHIM 404 (found 2026-12-10) ─────────────────────────────────────
#
# Every OpenCode request through the shim answered llama.cpp's
# *File Not Found*: the hub's dial door handed out
# http://localhost:8090/v1/models (the RAW HIVV_LOCAL_ENDPOINTS value,
# seeded verbatim by the router's constructor while discovery registered the
# CORRECT chat url for the same server — both coexisted), and the shim
# passed a 404 straight through to the client, LOGGED it as ok and REPORTED
# it as a success — so the broken endpoint accumulated perfect scores and
# ranked UP while real endpoints with slow generations ranked DOWN.
#
# Three layers, each independently wrong, each pinned here:
#   A  the constructor normalizes the env url      (api/lib/dial.js)
#   B  the dial door refuses a non-chat candidate  (api/routes/dial-routes.js)
#   C  the shim rotates on a path miss and never reports one as a success


class TestDialEndpointNormalization:
    """Layer C's half: what the SHIM does with the endpoint it was given."""

    def test_a_models_path_is_rewritten_to_chat(self):
        # The persisted last_good route file and a --pin URL both outlive
        # the hub's fix — the shim must heal them itself, or a poisoned
        # cache keeps 404ing after every layer above it is correct.
        assert cli._dial_chat_path("/v1/models") == "/v1/chat/completions"
        assert cli._dial_chat_path("/models") == "/chat/completions"
        assert cli._dial_chat_path("/v1/") == "/v1/chat/completions"
        assert cli._dial_chat_path("/") == "/v1/chat/completions"
        assert cli._dial_chat_path("") == "/v1/chat/completions"
        assert cli._dial_chat_path(
            "/v1/chat/completions") == "/v1/chat/completions"
        # ?delegated=1 marks a delegate — the query must survive
        assert cli._dial_chat_path(
            "/v1/models?delegated=1") == "/v1/chat/completions?delegated=1"
        # an unknown path is NEVER invented into a chat path
        assert cli._dial_chat_path("/api/tags") == "/api/tags"

    def test_only_a_path_miss_rotates_and_only_when_there_is_a_next(self):
        assert cli._dial_should_rotate(404, True) is True
        assert cli._dial_should_rotate(405, True) is True
        assert cli._dial_should_rotate(410, True) is True
        # >=500 keeps rotating exactly as it always did
        assert cli._dial_should_rotate(500, True) is True
        assert cli._dial_should_rotate(503, False) is True
        # a lone candidate (--pin) has nowhere to GO: its own answer is
        # passed through, never swallowed into a vague 502
        assert cli._dial_should_rotate(404, False) is False
        # a bad BODY is the caller's problem — never spin the ladder
        assert cli._dial_should_rotate(400, True) is False
        assert cli._dial_should_rotate(401, True) is False
        assert cli._dial_should_rotate(429, True) is False

    def test_a_4xx_is_never_a_success_for_ranking(self):
        # The poisoning: ok = status < 500 made a 404 a fast success.
        assert cli._dial_outcome(200, None) == ("ok", True)
        assert cli._dial_outcome(201, None) == ("ok", True)
        assert cli._dial_outcome(404, None) == ("404", None)
        assert cli._dial_outcome(400, None) == ("400", None)
        assert cli._dial_outcome(429, None) == ("429", None)
        # None = report NOTHING: the caller (or the path) was wrong, so the
        # hub learns neither a success nor a failure about this candidate.
        assert cli._dial_outcome(500, None) == ("fail", False)
        assert cli._dial_outcome(503, None) == ("fail", False)
        assert cli._dial_outcome(200, OSError("reset")) == ("fail", False)


class TestDial404Rotation:
    """A REAL shim, a REAL bad bee, a faked hub — rotation observed where it
    matters: in the client's response AND in the perf report that ranks
    candidates."""

    def _spawn(self, tmp_path, candidates, hub_reports):
        """(shim_port, hub, procs) — a shim whose dial comes from OUR fake
        hub, which also records every /api/route/report it receives."""
        state = tmp_path / "state"
        state.mkdir(exist_ok=True)

        class Hub(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(n) if n > 0 else b""
                if self.path == "/api/route/dial":
                    body = json.dumps({
                        "v": 1, "dial_id": "test-dial",
                        "candidates": candidates}).encode()
                    code = 200
                elif self.path == "/api/route/report":
                    try:
                        hub_reports.append(json.loads(raw.decode("utf-8")))
                    except Exception:
                        hub_reports.append({})
                    body = b"{}"
                    code = 200
                else:
                    body = b'{"error":"nope"}'
                    code = 404
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        hub_port = _free_port()
        hub = http.server.HTTPServer(("127.0.0.1", hub_port), Hub)
        threading.Thread(target=hub.serve_forever, daemon=True).start()

        shim_port = _free_port()
        log = tmp_path / "shim.log"
        env = dict(os.environ)
        env["PYTHONUNBUFFERED"] = "1"
        env["HIVV_STATE_DIR"] = str(state)
        env["HIVV_HUB"] = f"http://127.0.0.1:{hub_port}"
        with open(log, "wb") as fh:
            proc = subprocess.Popen(
                [sys.executable, str(CLI), "dial", "--port", str(shim_port)],
                stdout=fh, stderr=subprocess.STDOUT, env=env)
        try:
            deadline = time.time() + 10
            while time.time() < deadline:
                if cli._dial_health(shim_port, timeout=0.5):
                    break
                if proc.poll() is not None:
                    pytest.fail(f"shim exited early rc={proc.returncode}")
                time.sleep(0.2)
            else:
                proc.kill()
                pytest.fail("shim never became healthy")
        except Exception:
            proc.kill()
            hub.shutdown()
            hub.server_close()
            raise

        def _tail():
            try:
                return log.read_text(encoding="utf-8",
                                     errors="replace")[-1600:]
            except OSError:
                return "(no shim output captured)"

        return shim_port, hub, proc, _tail, state

    @staticmethod
    def _chat(shim_port, timeout=20):
        req = urllib.request.Request(
            f"http://127.0.0.1:{shim_port}/v1/chat/completions",
            data=json.dumps({"model": "auto", "stream": False,
                             "messages": [{"role": "user",
                                           "content": "ping"}]}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST")
        return urllib.request.urlopen(req, timeout=timeout)

    @staticmethod
    def _bee(port, status, content, paths):
        """A one-endpoint upstream that RECORDS the path it was asked for."""
        class Bee(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(n) if n > 0 else None
                paths.append(urllib.parse.urlparse(self.path).path)
                if status == 200:
                    body = json.dumps({
                        "id": "x",
                        "choices": [{"message": {"role": "assistant",
                                                 "content": content}}]}).encode()
                else:
                    # llama.cpp's exact answer for a wrong path
                    body = json.dumps({"error": {
                        "message": "File Not Found"}}).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", port), Bee)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        return srv

    def test_a_404_candidate_rotates_and_is_not_reported_as_success(
            self, tmp_path):
        bad_port, good_port = _free_port(), _free_port()
        bad_paths, hub_reports = [], []
        bad_srv = self._bee(bad_port, 404, None, bad_paths)
        good_srv = self._bee(good_port, 200, "from-the-second-candidate",
                             [])
        # A poisoned route, exactly as a pre-fix persisted last_good file
        # carries it: a models url.
        candidates = [
            {"transport": "direct", "node_id": "bad-bee", "model": "m",
             "stick_key": None, "ticket": "",
             "endpoint": f"http://127.0.0.1:{bad_port}/v1/models"},
            {"transport": "direct", "node_id": "good-bee", "model": "m",
             "stick_key": None, "ticket": "",
             "endpoint": f"http://127.0.0.1:{good_port}/v1/chat/completions"},
        ]
        shim_port, hub, proc, tail, _state = self._spawn(
            tmp_path, candidates, hub_reports)
        try:
            with self._chat(shim_port) as resp:
                assert resp.status == 200, (
                    "a 404 candidate must ROTATE, not reach the client: "
                    + tail())
                out = json.loads(resp.read().decode("utf-8", "replace"))
            assert out["choices"][0]["message"]["content"] == \
                "from-the-second-candidate", tail()

            # the poisoned endpoint was healed on the way out (layer C), so
            # even a persisted pre-fix route file asks for the CHAT path
            assert bad_paths == ["/v1/chat/completions"], (
                "a /v1/models route must be rewritten before it is dialled, "
                f"got {bad_paths}")

            # THE RANKING: exactly one report, and it is the candidate that
            # actually answered. The 404 must never count as a success.
            deadline = time.time() + 6
            while time.time() < deadline and not hub_reports:
                time.sleep(0.1)
            time.sleep(1.0)   # let any late (wrong) report land too
            assert hub_reports, "the shim must report the answer it gave"
            assert [r.get("node_id") for r in hub_reports] == ["good-bee"], (
                "only the candidate that ANSWERED may be reported — a 404 "
                f"must not rank anything: {hub_reports}")
            assert hub_reports[0].get("ok") is True
            log = tail()
            assert "bad-bee" not in log, (
                "the broken candidate must never be the chosen one: " + log)
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            bad_srv.shutdown()
            bad_srv.server_close()
            good_srv.shutdown()
            good_srv.server_close()
            hub.shutdown()
            hub.server_close()

    def test_a_lone_candidate_keeps_its_own_answer(self, tmp_path):
        # --pin has exactly one candidate and nowhere to rotate to: its 404
        # is what the caller asked for, and a vague 502 would hide the cause.
        bad_port = _free_port()
        bad_paths = []
        bad_srv = self._bee(bad_port, 404, None, bad_paths)
        candidates = [
            {"transport": "direct", "node_id": "pinned-bee", "model": "m",
             "stick_key": None, "ticket": "",
             "endpoint": f"http://127.0.0.1:{bad_port}/v1/models"}]
        shim_port, hub, proc, tail, _state = self._spawn(
            tmp_path, candidates, [])
        try:
            try:
                self._chat(shim_port)
            except urllib.error.HTTPError as e:
                assert e.code == 404, (
                    f"a lone candidate must pass its own status through: "
                    f"{e.code}\n{tail()}")
            else:
                pytest.fail("a 404 from the only candidate must not be "
                            "rewritten into a 200\n" + tail())
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
            bad_srv.shutdown()
            bad_srv.server_close()
            hub.shutdown()
            hub.server_close()

# ── CONTEXT OVERFLOW on the direct path (the 16k bee vs the trimming hub) ──
#
# The shim is a dumb forwarder: it does NOT trim, and a direct bee serves a
# 16k context. A repo-dir run (150KB AGENTS.md + project context ≈ 52,300
# tokens) therefore gets llama.cpp's 400
#     {"type":"exceed_context_size_error","n_prompt_tokens":52300,"n_ctx":16384}
# while the HUB trims the very same payload and answers in seconds. The shim
# passed that 400 straight through ("4xx is the client's problem") even
# though a dial ALWAYS ends with a transport:hub candidate that would have
# served it — so every big-context run died on the shim path and lived on the
# hub path.
#
# The law this pins: an OVERFLOW 4xx is a CANDIDATE problem (rotate); every
# other 4xx stays the client's problem (pass through, never re-roll).

_OVERFLOW_BODY = json.dumps({
    "error": {"code": 400, "type": "exceed_context_size_error",
              "message": "request (52300 tokens) exceeds the available "
                         "context size (16384 tokens)",
              "n_prompt_tokens": 52300, "n_ctx": 16384}}).encode()


class _Bee400:
    """A bee that answers EVERY chat POST with a fixed 4xx body."""

    def __init__(self, body: bytes = _OVERFLOW_BODY, status: int = 400):
        self.body = body
        self.status = status
        self.hits = 0
        self.port = _free_port()
        owner = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(h_self):
                owner.hits += 1
                n = int(h_self.headers.get("content-length") or 0)
                h_self.rfile.read(n)
                h_self.send_response(owner.status)
                h_self.send_header("Content-Type", "application/json")
                h_self.send_header("Content-Length", str(len(owner.body)))
                h_self.end_headers()
                h_self.wfile.write(owner.body)

            def log_message(h_self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", self.port), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    @property
    def endpoint(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1/chat/completions"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class _FakeHub:
    """The hub half of the dial: /api/route/dial 404s (the routes are
    SEEDED on disk, exactly like the persisted-last_good tests) and
    /v1/chat/completions answers — the trimming fallback that has to catch
    the overflow."""

    def __init__(self):
        self.hits = 0
        self.port = _free_port()
        owner = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(h_self):
                n = int(h_self.headers.get("content-length") or 0)
                h_self.rfile.read(n)
                if not h_self.path.startswith("/v1/chat/completions"):
                    h_self.send_response(404)
                    h_self.send_header("Content-Length", "0")
                    h_self.end_headers()
                    return
                owner.hits += 1
                body = json.dumps({"choices": [{"message": {
                    "role": "assistant",
                    "content": "trimmed-by-the-hub"}}]}).encode()
                h_self.send_response(200)
                h_self.send_header("Content-Type", "application/json")
                h_self.send_header("Content-Length", str(len(body)))
                h_self.end_headers()
                h_self.wfile.write(body)

            def log_message(h_self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", self.port), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def _spawn_shim(state, hub_url, tmp_path):
    """A REAL shim on a free port with seeded state and captured output."""
    port = _free_port()
    log = tmp_path / "shim.log"
    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"      # a block-buffered log is an empty log
    env["HIVV_STATE_DIR"] = str(state)
    env["HIVV_HUB"] = hub_url
    fh = open(log, "wb")
    proc = subprocess.Popen(
        [sys.executable, str(CLI), "dial", "--port", str(port)],
        stdout=fh, stderr=subprocess.STDOUT, env=env)

    def tail():
        try:
            return log.read_text(encoding="utf-8",
                                 errors="replace")[-2000:]
        except OSError:
            return "(no shim output captured)"

    deadline = time.time() + 10
    while time.time() < deadline:
        if cli._dial_health(port, timeout=0.5):
            break
        if proc.poll() is not None:
            pytest.fail(f"shim exited early rc={proc.returncode}\n"
                        f"--- shim output ---\n{tail()}")
        time.sleep(0.2)
    else:
        pytest.fail("shim never became healthy\n"
                    f"--- shim output ---\n{tail()}")
    return proc, port, tail, fh


def _stop_shim(proc, fh):
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
    fh.close()


def _post(port):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=json.dumps({"model": "auto", "stream": False,
                         "messages": [{"role": "user",
                                       "content": "big"}]}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    return urllib.request.urlopen(req, timeout=25)


def _seed_routes(state, candidates):
    state.mkdir(parents=True, exist_ok=True)
    (state / "dial-routes.json").write_text(json.dumps({
        "saved_at": int(time.time()), "dial_id": "seeded",
        "candidates": candidates}), encoding="utf-8")


def _direct(endpoint, node="bee-16k", model="m"):
    return {"transport": "direct", "node_id": node, "model": model,
            "stick_key": None, "ticket": "", "endpoint": endpoint}


class TestContextOverflowRotation:
    def test_detector_matches_the_hubs_regex(self):
        # the exact body llama.cpp produced on this box (2026-12-10 run)
        assert cli._is_context_overflow(400, _OVERFLOW_BODY)
        assert cli._is_context_overflow(413, b"prompt exceeds context size")
        assert cli._is_context_overflow(422, b"n_ctx is 16384")
        # a 4xx that is NOT an overflow keeps passing through untouched
        assert not cli._is_context_overflow(
            400, b'{"error":{"message":"invalid json"}}')
        assert not cli._is_context_overflow(
            401, b"unauthorized exceed_context_size")
        assert not cli._is_context_overflow(500, b"exceed_context_size")
        assert not cli._is_context_overflow(400, b"")
        assert not cli._is_context_overflow(400, None)

    def test_overflow_rotates_to_the_hub_candidate(self, tmp_path):
        """THE fix: a 16k bee 400s → the always-last hub candidate trims."""
        bee = _Bee400()
        hub = _FakeHub()
        state = tmp_path / "state"
        _seed_routes(state, [_direct(bee.endpoint),
                             {"transport": "hub", "node_id": "hub",
                              "model": "auto", "stick_key": None,
                              "ticket": ""}])
        proc, port, tail, fh = _spawn_shim(state, hub.url, tmp_path)
        try:
            with _post(port) as resp:
                assert resp.status == 200, tail()
                out = json.loads(resp.read().decode("utf-8", "replace"))
            assert out["choices"][0]["message"]["content"] == \
                "trimmed-by-the-hub"
            assert bee.hits == 1, "the overflowing bee is asked exactly once"
            assert hub.hits == 1, "the hub candidate must have served it"
            assert "context overflow" in tail(), tail()
        finally:
            _stop_shim(proc, fh)
            bee.close()
            hub.close()

    def test_one_candidate_keeps_the_truthful_400(self, tmp_path):
        """A --pin / a lone candidate has nowhere to rotate: the ORIGINAL
        400 reaches the client — a specific error never becomes a 502."""
        bee = _Bee400()
        state = tmp_path / "state"
        _seed_routes(state, [_direct(bee.endpoint)])
        dead_hub = f"http://127.0.0.1:{_free_port()}"
        proc, port, tail, fh = _spawn_shim(state, dead_hub, tmp_path)
        try:
            with pytest.raises(urllib.error.HTTPError) as ei:
                _post(port)
            assert ei.value.code == 400, tail()
            assert b"exceed_context_size_error" in ei.value.read()
            assert bee.hits == 1
        finally:
            _stop_shim(proc, fh)
            bee.close()

    def test_a_plain_400_still_passes_through(self, tmp_path):
        """The rotation is for OVERFLOW only: a bad body must not re-roll
        the ladder (a client error would be asked of every candidate)."""
        bee = _Bee400(body=b'{"error":{"message":"invalid request"}}')
        hub = _FakeHub()
        state = tmp_path / "state"
        _seed_routes(state, [_direct(bee.endpoint),
                             {"transport": "hub", "node_id": "hub",
                              "model": "auto", "stick_key": None,
                              "ticket": ""}])
        proc, port, tail, fh = _spawn_shim(state, hub.url, tmp_path)
        try:
            with pytest.raises(urllib.error.HTTPError) as ei:
                _post(port)
            assert ei.value.code == 400, tail()
            assert b"invalid request" in ei.value.read()
            assert bee.hits == 1
            assert hub.hits == 0, "a client error must not reach the hub"
        finally:
            _stop_shim(proc, fh)
            bee.close()
            hub.close()

    def test_overflow_rotates_past_every_16k_bee_to_the_hub(self, tmp_path):
        """MULTI-HOP (the production shape): the ladder is 6 directs (all
        8k/16k ctx) + hub LAST, so a big prompt overflows EVERY direct.
        EVERY overflow must rotate while a later dialable candidate exists
        — not just the first one — or candidate #2's truthful 400 is
        surfaced and the trimming hub is never reached."""
        bee_a = _Bee400()
        bee_b = _Bee400()
        hub = _FakeHub()
        state = tmp_path / "state"
        _seed_routes(state, [_direct(bee_a.endpoint, node="beeA16k"),
                             _direct(bee_b.endpoint, node="beeB16k"),
                             {"transport": "hub", "node_id": "hub",
                              "model": "auto", "stick_key": None,
                              "ticket": ""}])
        proc, port, tail, fh = _spawn_shim(state, hub.url, tmp_path)
        try:
            with _post(port) as resp:
                assert resp.status == 200, tail()
                out = json.loads(resp.read().decode("utf-8", "replace"))
            assert out["choices"][0]["message"]["content"] == \
                "trimmed-by-the-hub"
            assert bee_a.hits == 1, "the first overflowing bee is asked once"
            assert bee_b.hits == 1, "the SECOND overflow must also rotate"
            assert hub.hits == 1, "the hub candidate must have served it"
            log = tail()
            assert log.count("context overflow") >= 2, log
            assert "beeA16k" in log, log
            assert "beeB16k" in log, log
        finally:
            _stop_shim(proc, fh)
            bee_a.close()
            bee_b.close()
            hub.close()

    def test_all_overflowing_replay_the_FIRST_truthful_400(self, tmp_path):
        """No hub candidate: after rotating through every overflow the
        client gets the FIRST overflow's truthful 400 — never a later
        candidate's body, never a vague 502."""
        first = _Bee400(body=b'{"error":{"type":"exceed_context_size_error",'
                              b'"who":"FIRST"}}')
        second = _Bee400(body=b'{"error":{"type":"exceed_context_size_error",'
                               b'"who":"SECOND"}}')
        third = _Bee400(body=b'{"error":{"type":"exceed_context_size_error",'
                              b'"who":"THIRD"}}')
        state = tmp_path / "state"
        _seed_routes(state, [_direct(first.endpoint, node="beeA"),
                             _direct(second.endpoint, node="beeB"),
                             _direct(third.endpoint, node="beeC")])
        dead_hub = f"http://127.0.0.1:{_free_port()}"
        proc, port, tail, fh = _spawn_shim(state, dead_hub, tmp_path)
        try:
            with pytest.raises(urllib.error.HTTPError) as ei:
                _post(port)
            assert ei.value.code == 400, tail()
            body = ei.value.read()
            assert b'"who":"FIRST"' in body, body
            assert b'"who":"SECOND"' not in body, body
            assert b'"who":"THIRD"' not in body, body
            assert first.hits == 1, tail()
            assert second.hits == 1, tail()
            assert third.hits == 1, tail()
            assert "rotated; nothing else served it" in tail(), tail()
        finally:
            _stop_shim(proc, fh)
            first.close()
            second.close()
            third.close()

    def test_overflow_then_plain_400_passes_through_untouched(
            self, tmp_path):
        """THE LAW, pinned so nobody 'fixes' it wrong later: an overflow
        rotates (any overflow, every hop), a NON-overflow 400 passes
        through — [overflow-bee, plain-400-bee, hub] surfaces the plain
        400 and the hub stays untouched (a client error is never re-rolled
        to every candidate)."""
        over = _Bee400()                       # overflow body
        plain = _Bee400(body=b'{"error":{"message":"invalid request"}}')
        hub = _FakeHub()
        state = tmp_path / "state"
        _seed_routes(state, [_direct(over.endpoint, node="bee-overflow"),
                             _direct(plain.endpoint, node="bee-plain"),
                             {"transport": "hub", "node_id": "hub",
                              "model": "auto", "stick_key": None,
                              "ticket": ""}])
        proc, port, tail, fh = _spawn_shim(state, hub.url, tmp_path)
        try:
            with pytest.raises(urllib.error.HTTPError) as ei:
                _post(port)
            assert ei.value.code == 400, tail()
            assert b"invalid request" in ei.value.read(), tail()
            assert over.hits == 1, tail()
            assert plain.hits == 1, tail()
            assert hub.hits == 0, "a client error must not reach the hub"
        finally:
            _stop_shim(proc, fh)
            over.close()
            plain.close()
            hub.close()



# ── N. THE STREAM CONTRACT through the shim (2026-12-15) ────────────────────
#
# THE BUG: OpenCode died on every tool turn with "OpenAI Chat received
# content after the finish reason". The hub served
#     content → finish_reason → tool_calls → [DONE]
# and the shim was a RAW BYTE PUMP, so it forwarded that verbatim.
# Reproduced 2/2 live against https://hivv.org on 2026-12-15.
#
# THE FIX lives in SseFinishGuard: hold the finish, flush it right before
# [DONE]. These tests come in two halves on purpose —
#   · the PURE half runs the guard against the exact broken bytes;
#   · the END-TO-END half drives a REAL shim against a fake bee, because a
#     guard that is correct in isolation but never called by the pump would
#     pass every unit test and fix nothing.
# The fixture itself is asserted to be BROKEN: a fake bee serving a legal
# stream would make the end-to-end gate pass against broken code.

_SSE_C = (b'data: {"choices":[{"index":0,"delta":{"content":'
          b'"Let me run that."},"finish_reason":null}]}\n\n')
_SSE_T = (b'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,'
          b'"id":"c1","type":"function","function":{"name":"execute",'
          b'"arguments":"{}"}}]},"finish_reason":null}]}\n\n')
_SSE_F = (b'data: {"choices":[{"index":0,"delta":{},'
          b'"finish_reason":"tool_calls"}]}\n\n')
_SSE_U = b'data: {"choices":[],"usage":{"total_tokens":9}}\n\n'
_SSE_D = b'data: [DONE]\n\n'
_SSE_S = (b'data: {"choices":[{"index":0,"delta":{},'
          b'"finish_reason":"stats","hivv_stats":{"total_tokens":3}}]}\n\n')

# THE ORDER hivv actually served: the finish BEFORE the tools it describes.
_SSE_BROKEN = [_SSE_C, _SSE_F, _SSE_U, _SSE_T, _SSE_D]
# The legal order: the tools BEFORE the finish.
_SSE_LEGAL = [_SSE_C, _SSE_T, _SSE_F, _SSE_U, _SSE_D]


def _sse_kinds(blob: bytes) -> list:
    """D / F(inish) / T(ool) / U(sage+stats) / C(ontent), in wire order."""
    out = []
    for f in blob.split(b"\n\n"):
        if not f.strip():
            continue
        if b"[DONE]" in f:
            out.append("D")
        elif b'"finish_reason":"stats"' in f:
            out.append("U")
        elif b'"finish_reason":' in f and b'"finish_reason":null' not in f:
            out.append("F")
        elif b"tool_calls" in f:
            out.append("T")
        elif b'"usage"' in f:
            out.append("U")
        elif b'"content"' in f:
            out.append("C")
        else:
            out.append("?")
    return out


class TestSseFinishGuard:
    """The repair pass itself — no sockets, no subprocesses."""

    @staticmethod
    def _run(chunks, flush=True):
        g = cli.SseFinishGuard()
        out = b""
        for c in chunks:
            out += g.feed(c)
        if flush:
            out += g.flush()
        return out

    def test_the_broken_order_is_repaired(self):
        kinds = _sse_kinds(self._run(_SSE_BROKEN))
        assert kinds.index("T") < kinds.index("F"), (
            "the tool frames must precede the finish: " + str(kinds))
        assert kinds[-1] == "D", kinds

    def test_a_legal_stream_passes_through_byte_identical(self):
        """The guard must be invisible on a good stream — a repair pass that
        rewrites healthy bytes is a repair pass nobody can trust."""
        assert self._run(_SSE_LEGAL) == b"".join(_SSE_LEGAL)

    def test_frame_boundaries_split_across_reads_are_handled(self):
        """A TCP read can split a frame in half — the SSE rule the whole
        shim is built on. Feed it one byte at a time."""
        blob = b"".join(_SSE_BROKEN)
        got = self._run([blob[i:i + 1] for i in range(len(blob))])
        kinds = _sse_kinds(got)
        assert kinds.index("T") < kinds.index("F"), kinds
        # not a single byte is lost or duplicated
        assert got.count(b"[DONE]") == 1
        assert got.count(b'"finish_reason":"tool_calls"') == 1

    def test_eof_without_done_still_flushes_the_finish(self):
        """An upstream that dies after the finish must not leave the client
        with a stream that ended without one — that is the OTHER strict-
        client failure ("stream ended without finish_reason")."""
        assert _sse_kinds(self._run([_SSE_C, _SSE_F])) == ["C", "F"]

    def test_a_second_finish_keeps_arrival_order_and_done_stays_last(self):
        assert _sse_kinds(self._run([_SSE_F, _SSE_S, _SSE_D])) == [
            "F", "U", "D"]

    def test_content_after_the_finish_is_spliced_in_front_of_it(self):
        kinds = _sse_kinds(self._run([_SSE_F, _SSE_C, _SSE_D]))
        assert kinds.index("C") < kinds.index("F"), kinds

    def test_only_an_sse_content_type_arms_the_guard(self):
        assert cli.SseFinishGuard.is_sse("text/event-stream")
        assert cli.SseFinishGuard.is_sse("text/event-stream; charset=utf-8")
        assert not cli.SseFinishGuard.is_sse("application/json")
        assert not cli.SseFinishGuard.is_sse("")

    def test_the_pathological_buffer_escapes_rather_than_holds_for_ever(self):
        g = cli.SseFinishGuard(max_buf=16)
        assert len(g.feed(b"x" * 64)) == 64


class _SseBee:
    """A bee that serves a FIXED SSE stream — the broken order by default.

    The payload it put on the wire is recorded, so a test can assert the
    FIXTURE was broken before asserting the shim repaired it.
    """

    def __init__(self, frames=None):
        self.frames = list(_SSE_BROKEN if frames is None else frames)
        self.payload = b"".join(self.frames)
        self.served = None
        self.hits = 0
        self.port = _free_port()
        owner = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(h_self):
                owner.hits += 1
                n = int(h_self.headers.get("content-length") or 0)
                h_self.rfile.read(n)
                owner.served = owner.payload
                h_self.send_response(200)
                h_self.send_header("Content-Type", "text/event-stream")
                h_self.send_header("Content-Length", str(len(owner.payload)))
                h_self.end_headers()
                h_self.wfile.write(owner.payload)

            def log_message(h_self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", self.port), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    @property
    def endpoint(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1/chat/completions"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def _post_stream(port):
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/v1/chat/completions",
        data=json.dumps({"model": "auto", "stream": True,
                         "messages": [{"role": "user", "content": "hi"}],
                         "tools": [{"type": "function", "function": {
                             "name": "execute",
                             "parameters": {"type": "object"}}}]}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


class TestTheShimRepairsTheStream:
    """END TO END: fake bee → REAL shim → the bytes a client receives."""

    def test_a_finish_before_the_tools_never_reaches_the_client(
            self, tmp_path):
        bee = _SseBee()
        try:
            # THE FIXTURE MUST BE BROKEN, or this gate proves nothing.
            upstream = _sse_kinds(bee.payload)
            assert upstream.index("F") < upstream.index("T"), (
                "the fake bee is serving a legal stream — the gate would "
                "pass against broken code: " + str(upstream))

            state = tmp_path / "state"
            _seed_routes(state, [_direct(bee.endpoint)])
            proc, port, tail, fh = _spawn_shim(state, "http://127.0.0.1:1",
                                               tmp_path)
            try:
                kinds = _sse_kinds(_post_stream(port))
                assert kinds.index("T") < kinds.index("F"), (
                    "the shim forwarded the broken order: " + str(kinds)
                    + "\n--- shim output ---\n" + tail())
                assert kinds[-1] == "D", kinds
                assert bee.hits == 1, tail()
            finally:
                _stop_shim(proc, fh)
        finally:
            bee.close()

    def test_a_legal_stream_is_forwarded_untouched(self, tmp_path):
        bee = _SseBee(frames=_SSE_LEGAL)
        try:
            state = tmp_path / "state"
            _seed_routes(state, [_direct(bee.endpoint)])
            proc, port, tail, fh = _spawn_shim(state, "http://127.0.0.1:1",
                                               tmp_path)
            try:
                got = _post_stream(port)
                assert got == bee.payload, (
                    "a good stream must arrive byte-identical\n"
                    "--- shim output ---\n" + tail())
            finally:
                _stop_shim(proc, fh)
        finally:
            bee.close()

