"""The LAN address is the HEARTBEAT'S TRUTH — on both sides of the wire.

WHY THIS EXISTS (khoji, 2026-12-09 — "why does hivv nodes always show
khoji down? I'm on it right now.")
----------------------------------------------------------------------------
`lan_ip` was written ONLY at register time, and a bee never re-registers
again: the CLI resumes from state and heartbeats forever after. So the
address in the roster was a snapshot of the day the bee joined. khoji's
DHCP lease moved 192.168.1.217 → 192.168.1.201 while it heartbeated every
minute, and every reader that trusted the roster dialled .217:

  * `hivv nodes` with the hub unreachable re-derives status by probing the
    roster — .217 answers nothing, so the box RUNNING the command painted
    ITSELF offline while its own agent heartbeated 20s earlier;
  * `hivv balance` counted the busiest bee on the hive unreachable;
  * peers fell back to RELAY for a bee whose tunnel answered in 5ms.

The heartbeat already carried the truth (`metrics.lan_ip`, from the CLI's
`_collect_metrics()`, on every beat). Nothing read it.

Pinned here:
  1. the CLI SENDS the address on every heartbeat (register-only would
     strand every already-registered bee — the same law as `name`),
  2. the hub READS it back, and moves the register-time `ip` copy with it,
  3. an empty read never wipes a working address (a failed detection is
     not a move),
  4. the offline LAN view can no longer paint THIS box dead, and
  5. a dead registered address cannot eat the probe budget before the
     tunnel behind it is tried.

No network: the sockets are faked, the roster is a dict.
"""
import importlib.util
import os
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"
ORCH = REPO / "api" / "lib" / "orchestrator.js"

# Isolate EVERY state write before the module computes its paths — same
# contract as test_nodes_offline.py.
_PRE_STATE = os.environ.get("HIVV_STATE_DIR")
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-state-")

import pytest  # noqa: E402  (env must be set before the CLI is imported)


@pytest.fixture(scope="module", autouse=True)
def _restore_state_after_this_module():
    yield
    if _PRE_STATE is None:
        os.environ.pop("HIVV_STATE_DIR", None)
    else:
        os.environ["HIVV_STATE_DIR"] = _PRE_STATE


spec = importlib.util.spec_from_file_location("hivv_cli_lan_ip", CLI)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_lan_ip"] = hivv
spec.loader.exec_module(hivv)


def _heartbeat_block() -> str:
    """The source between `hb_body = {` and the send — one heartbeat."""
    src = CLI.read_text(encoding="utf-8", errors="replace")
    return src.split('hb_body = {"hostname"')[1].split("code, payload")[0]


# ── 1. the bee SENDS it ─────────────────────────────────────────────────────
def test_the_heartbeat_carries_the_lan_address():
    assert '"lan_ip": _hb_metrics.get("lan_ip") or ""' in _heartbeat_block(), (
        "register-only strands every already-registered bee: the roster would "
        "keep the address the box joined with for ever"
    )


def test_the_register_body_still_sends_it_too():
    src = CLI.read_text(encoding="utf-8", errors="replace")
    reg = src.split('body = {"id": stable_id')[1].split("if _known_node_id:")[0]
    assert '"lan_ip": metrics.get("lan_ip") or ""' in reg


# ── 2. the hub READS it ─────────────────────────────────────────────────────
def test_the_hub_reads_the_address_off_the_heartbeat():
    orch = ORCH.read_text(encoding="utf-8")
    assert "typeof m.lan_ip === 'string'" in orch, (
        "the hub ignores metrics.lan_ip — the truth the bee sends every "
        "60s and the reason the roster went stale"
    )
    assert "node.ip = _hb_lan" in orch, (
        "`ip` is the register-time copy of lan_ip; leave it behind and "
        "every endpoint that reads n.ip keeps dialling the dead address"
    )


def test_the_hub_never_wipes_the_address_on_an_empty_read():
    orch = ORCH.read_text(encoding="utf-8")
    block = orch.split("const _hb_lan =")[1].split("if (m.tailscale_ip")[0]
    # truthy-guarded: `if (_hb_lan && ...)` — an empty read is a failed
    # detection, not a move.
    assert "if (_hb_lan &&" in block
    assert "node.lan_ip = ''" not in block


# ── 3. the offline view can no longer paint THIS box dead ───────────────────
def test_the_offline_view_knows_which_box_it_is_running_on():
    src = CLI.read_text(encoding="utf-8", errors="replace")
    assert "def _is_this_box(" in src
    # called from exactly one place: the LAN re-derivation (never the hub
    # path — hub truth is hub truth).
    assert src.count("_is_this_box(n)") == 1


# ── 4. a dead address cannot eat the probe budget ───────────────────────────
def test_a_dead_address_cannot_eat_the_whole_probe_budget(monkeypatch):
    """The tunnel fallback only works if the probe REACHES it.

    One deadline for the whole node let a dead lan_ip burn all of it
    waiting out its timeout, so the address behind it was never tried —
    khoji's stale .217 timed out while 100.86.132.95 answered in 5ms, and
    the fallback that would have saved it could not fire."""
    DEAD, LIVE = "192.0.2.1", "100.64.0.9"
    attempts = []

    class _Conn:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def fake_create_connection(addr, timeout=None):
        ip = addr[0]
        attempts.append(ip)
        if ip == DEAD:
            time.sleep(timeout or 0)        # a real dead host burns its slice
            raise OSError("no route to host")
        return _Conn()

    monkeypatch.setattr(hivv.socket, "create_connection", fake_create_connection)
    monkeypatch.setattr(hivv, "_tailscale_ip", lambda: "100.64.1.2")

    pings = hivv._measure_pings(
        [{"id": "khoji", "lan_ip": DEAD, "tailscale_ip": LIVE,
          "tools_port": 18789}],
        budget=0.4)

    assert LIVE in attempts, (
        "the tunnel candidate was never tried — the dead address ate the "
        "whole budget first"
    )
    assert pings.get("khoji") is not None, "the address that ANSWERS must win"
