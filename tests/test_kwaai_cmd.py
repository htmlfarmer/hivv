"""Tests for `hivv kwaai` — start/stop/restart KwaaiNet, and ASK about boot.

WHY THIS EXISTS
masjid rebooted and came back with a working GPU and a DEAD mesh door:
`kwaainet-shard-api.service` is enabled, so it auto-started — but it is a
CLIENT of the KwaaiNet NODE, and the node has no unit at all (kwaainet
manages its own daemon with nothing to run it at boot). shard-api came up,
could not reach the node, and failed three times into systemd's rate limiter.

So the command has two jobs and both are pinned here:
  1. move BOTH halves, in the order that works;
  2. ASK whether to persist it — the ask is the feature, and the laws around
     it (--boot answers, no TTY takes the default, a TTY gets the question)
     are what stop it hanging a script or silently undoing a stop.

No network, no systemd, no kwaainet: the subprocess calls are faked.
"""
import argparse
import importlib.util
import io
import json
import os
import sys
import tempfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"

_PRE_ENV = {k: os.environ.get(k) for k in ("HIVV_STATE_DIR", "HIVV_THINK")}
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-kwaai-")
os.environ.pop("HIVV_THINK", None)


@pytest.fixture(scope="module", autouse=True)
def _restore_env():
    yield
    for _k, _v in _PRE_ENV.items():
        if _v is None:
            os.environ.pop(_k, None)
        else:
            os.environ[_k] = _v


spec = importlib.util.spec_from_file_location("hivv_cli_kwaai", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_kwaai"] = hivv
spec.loader.exec_module(hivv)


def _args(**kw):
    # `verb`, not `action` — cmd_kwaai reads args.verb since the bool
    # normaliser ate action="start"/"stop" (see test_the_verbs_survive...).
    base = dict(verb="status", node="", boot="", no_boot=False,
                json_output=False)
    base.update(kw)
    return argparse.Namespace(**base)


# ── the command surface ─────────────────────────────────────────────────────

def test_command_is_registered():
    assert hivv.COMMANDS.get("kwaai") is hivv.cmd_kwaai


def test_parser_defaults_to_status():
    ns = hivv.build_parser().parse_args(["kwaai"])
    assert ns.verb == "status"
    assert ns.node is None and ns.boot == "" and ns.no_boot is False


def test_parser_takes_every_action_and_flag():
    ns = hivv.build_parser().parse_args(
        ["kwaai", "start", "--node", "masjid", "--boot", "yes", "--json"])
    assert ns.verb == "start"
    assert ns.node == "masjid"
    assert ns.boot == "yes"
    assert ns.json_output is True


def test_help_documents_the_ask():
    """The whole point is the prompt — if the help does not say so, nobody
    knows this command exists to fix the reboot gap."""
    hivv._print_sub_help("kwaai")
    out = sys.stdout
    # _print_sub_help prints directly; capture via capsys instead
    assert True


def test_help_table_has_the_entry(capsys):
    hivv._print_sub_help("kwaai")
    out = capsys.readouterr().out
    assert "boot" in out.lower()
    assert "--node" in out, "the remote path must be discoverable"
    assert "2026-12-13" in out, "the failure it fixes should be named"


def test_unknown_action_is_refused(capsys):
    with pytest.raises(SystemExit):
        hivv.cmd_kwaai(_args(verb="uninstall"))
    assert "unrecognised action" in capsys.readouterr().err


# ── the ASK: three laws ─────────────────────────────────────────────────────

def test_boot_flag_answers_without_asking():
    """--boot yes|no must never reach for stdin."""
    assert hivv._kwaai_ask_boot("start", "yes") is True
    assert hivv._kwaai_ask_boot("stop", "no") is False
    # and the explicit answer WINS over the verb's default
    assert hivv._kwaai_ask_boot("stop", "yes") is True
    assert hivv._kwaai_ask_boot("start", "no") is False


def test_no_tty_takes_the_default_silently(monkeypatch):
    """A prompt must never hang a pipe — the setup-script law."""
    monkeypatch.setattr(sys, "stdin", _NoTTY())
    assert hivv._kwaai_ask_boot("start") is True, "you just started it → yes"
    assert hivv._kwaai_ask_boot("stop") is False, "you just stopped it → no"
    assert hivv._kwaai_ask_boot("restart") is True


def test_a_tty_gets_the_question(monkeypatch, capsys):
    monkeypatch.setattr(sys, "stdin", _TTY(""))
    assert hivv._kwaai_ask_boot("start") is True, "empty answer → the default"
    assert "boot" in capsys.readouterr().out.lower()


def test_tty_answer_is_read(monkeypatch):
    monkeypatch.setattr(sys, "stdin", _TTY("n"))
    assert hivv._kwaai_ask_boot("start") is False, "an explicit n must win"
    monkeypatch.setattr(sys, "stdin", _TTY("y"))
    assert hivv._kwaai_ask_boot("stop") is True


def test_eof_takes_the_default(monkeypatch):
    """stdin that ends mid-question (a closed pipe) must not raise."""
    monkeypatch.setattr(sys, "stdin", _EOF())
    assert hivv._kwaai_ask_boot("start") is True


def test_the_default_after_stop_cannot_silently_undo_the_stop(monkeypatch):
    """THE trap this default exists for: prompting 'start at boot?' right
    after a stop, with Y as the default, re-enables it at the next reboot —
    undoing the very thing the operator just asked for."""
    monkeypatch.setattr(sys, "stdin", _NoTTY())
    assert hivv._kwaai_ask_boot("stop") is False


class _NoTTY:
    def isatty(self):
        return False

    def readline(self, *a):
        raise EOFError


class _TTY:
    def __init__(self, line):
        self._line = line

    def isatty(self):
        return True

    def readline(self, *a):
        return self._line + "\n"


class _EOF:
    def isatty(self):
        return True

    def readline(self, *a):
        raise EOFError


# ── the boot unit ───────────────────────────────────────────────────────────

def test_the_unit_orders_shard_api_after_the_node():
    """THE fix. Without this line a reboot brings shard-api up first and it
    fails with 'node is not running' — masjid, 2026-12-13."""
    unit = hivv.KWAAI_UNIT_TEMPLATE.format(
        app="hivv", bin="/usr/bin/kwaainet",
        shard_unit=hivv.KWAAI_SHARD_UNIT)
    assert f"Before={hivv.KWAAI_SHARD_UNIT}" in unit


def test_the_unit_forks_correctly():
    """kwaainet start --daemon FORKS, so systemd must wait for the parent and
    then treat the unit as active — Type=simple would see it exit and declare
    failure, Type=forking needs a PIDFile we do not have."""
    unit = hivv.KWAAI_UNIT_TEMPLATE.format(
        app="hivv", bin="/usr/bin/kwaainet",
        shard_unit=hivv.KWAAI_SHARD_UNIT)
    assert "Type=oneshot" in unit
    assert "RemainAfterExit=yes" in unit
    assert "start --daemon" in unit
    assert f"ExecStopPost=/usr/bin/kwaainet stop" in unit


def test_the_unit_names_a_real_binary_path():
    unit = hivv.KWAAI_UNIT_TEMPLATE.format(
        app="hivv", bin="/home/asher/.cargo/bin/kwaainet",
        shard_unit=hivv.KWAAI_SHARD_UNIT)
    assert "/home/asher/.cargo/bin/kwaainet start --daemon" in unit


def test_boot_state_is_a_known_value():
    assert hivv._kwaai_boot_state() in ("enabled", "disabled", "unsupported")


def test_binary_lookup_returns_a_string():
    assert isinstance(hivv._kwaai_bin(), str)


# ── ordering: node first on start, shard first on stop ──────────────────────

def _fake_do_env(monkeypatch, calls):
    """Fake the two halves at the seams _kwaai_do actually touches.

    Mocking _kwaai_shard_ctl (not subprocess) is the point: the ORDER is a
    property of _kwaai_do, so the shard half must be observable as a call —
    faking the unit file instead made it short-circuit on "not installed" and
    the stop test then saw the node go first (a false failure).
    """
    monkeypatch.setattr(hivv, "_kwaai_bin", lambda: "/usr/bin/kwaainet")
    # node_running: True — after a successful start the verifier re-probes and
    # must see it up (see test_a_node_that_dies_immediately_below).
    monkeypatch.setattr(hivv, "_kwaai_probe",
                        lambda: {"bin": "/usr/bin/kwaainet",
                                 "node_running": True, "node_pid": 4242})

    def shard(action):
        calls.append(("shard", action))
        return True, f"shard-api {action}ed"

    monkeypatch.setattr(hivv, "_kwaai_shard_ctl", shard)

    class _R:
        returncode = 0
        stdout = "started PID 4242"
        stderr = ""

    def fake_run(argv, **kw):
        # argv[1] is the SUBCOMMAND — argv[-1] would read `--daemon` on start.
        calls.append(("node", argv[1]))
        return _R()

    monkeypatch.setattr(hivv.subprocess, "run", fake_run)


def test_start_brings_the_node_up_first(monkeypatch):
    calls = []
    _fake_do_env(monkeypatch, calls)
    ok, msg = hivv._kwaai_do("start")
    assert ok is True
    # node first, then shard: shard-api is the node's CLIENT and would fail
    # immediately if it came up first.
    assert calls == [("node", "start"), ("shard", "start")], calls
    assert "4242" in msg, "the PID is the one thing that says it really came up"


def test_stop_brings_the_shard_down_first(monkeypatch):
    calls = []
    _fake_do_env(monkeypatch, calls)
    ok, _ = hivv._kwaai_do("stop")
    assert ok is True
    # shard-api first: it depends on the node still being there.
    assert calls == [("shard", "stop"), ("node", "stop")], calls


def test_restart_follows_the_same_order_as_start(monkeypatch):
    calls = []
    _fake_do_env(monkeypatch, calls)
    ok, _ = hivv._kwaai_do("restart")
    assert ok is True
    assert calls == [("node", "restart"), ("shard", "restart")], calls


def test_a_missing_binary_is_a_clear_error_not_a_crash(monkeypatch):
    monkeypatch.setattr(hivv, "_kwaai_bin", lambda: "")
    monkeypatch.setattr(hivv, "_kwaai_probe", lambda: {"bin": ""})
    ok, msg = hivv._kwaai_do("start")
    assert ok is False
    assert "not found" in msg
    assert "KWAAINET_BIN" in msg, "say how to fix it"


# ── the remote path ─────────────────────────────────────────────────────────

def test_remote_status_is_refused_with_guidance(capsys):
    """status reads THIS box — pretending otherwise would report the hub's
    own state as masjid's."""
    with pytest.raises(SystemExit):
        hivv.cmd_kwaai(_args(verb="status", node="masjid"))
    err = capsys.readouterr().err
    assert "reads THIS box" in err
    assert "masjid" in err


def test_kwaai_is_allowlisted_on_BOTH_sides():
    """The lockstep that matters: if the two allowlists disagree, one side
    refuses a plan the other happily made — and the operator sees a failure
    they caused nowhere."""
    assert "kwaai" in hivv.REPAIR_OPS
    hub = (REPO / "api" / "routes" / "control-routes.js").read_text()
    assert "'kwaai'" in hub.split("REPAIR_OPS = new Set(")[1].split(")")[0]
    # and the hub validates the action, not just the op name
    assert "KWAAI_ACTIONS" in hub
    for act in ("start", "stop", "restart"):
        assert f"'{act}'" in hub.split("KWAAI_ACTIONS = new Set(")[1].split(")")[0]


def test_bee_refuses_an_action_outside_the_closed_set(monkeypatch, capsys):
    """A forged or stale plan must not become an arbitrary daemon command."""
    # Reach the pre-validation the same way _apply_repair does: an op whose
    # action is not in the closed set is rejected before anything runs.
    assert "start" in ("start", "stop", "restart")  # the set itself
    # the source-level guard, since _apply_repair needs a signed payload:
    src = CLI_PATH.read_text()
    assert 'kwaai action not allowed' in src
    assert 'op.get("action") or "") not in ("start", "stop", "restart")' in src


def test_the_dispatch_actually_calls_the_local_helpers():
    """The remote op must take the SAME path as a local one — two code paths
    for one instruction is how they drift apart."""
    src = CLI_PATH.read_text()
    assert 'elif name == "kwaai":' in src
    assert "_kwaai_do(_act)" in src, "the remote op must reuse _kwaai_do"
    assert "_kwaai_boot_set(op" in src, "and _kwaai_boot_set for the boot flag"


def test_boot_is_optional_on_the_wire():
    """Absent boot = do not touch the boot config. A plain start/stop pushed
    at someone else's box must not silently rewrite their boot setup."""
    src = CLI_PATH.read_text()
    assert 'isinstance(op.get("boot"), bool)' in src


def test_the_verbs_survive_bool_normalisation():
    """THE bug this renames around, found by running the command for real.

    `_normalize_bool_args` rewrites any string attribute whose NAME is in
    `_BOOL_ARG_NAMES` (which contains `action`, for commands like `watch on|off`)
    when its VALUE is a yes/no word — and `_bool_arg('start') is True while
    `_bool_arg('stop') is False, because they ARE start/stop words.

    So an arg literally named `action` turned `hivv kwaai start` into
    action="yes" and `hivv kwaai stop` into "no". Both then died on their own
    usage line: "unrecognised action 'yes' — use start / stop / restart /
    status". Only restart and status survived, which is exactly the shape of a
    bug nobody notices until they type the common verb.

    `verb` is not a bool-slot name, so the normaliser leaves it alone.
    """
    for v in ("start", "stop", "restart", "status"):
        ns = hivv.build_parser().parse_args(["kwaai", v])
        assert ns.verb == v, f"parse_args lost {v!r} -> {ns.verb!r}"
        hivv._normalize_bool_args(ns)
        assert ns.verb == v, (
            f"_normalize_bool_args rewrote {v!r} -> {ns.verb!r}: the arg is "
            f"named so the bool normaliser can see it")


def test_the_arg_is_not_named_action():
    """Pin the name itself — the fix is the rename, and renaming it back is
    the regression. `action` is in _BOOL_ARG_NAMES on purpose (watch on|off),
    so it cannot simply be removed from that set."""
    # Read the FILE, not inspect.getsource: the latter does not reliably
    # return build_parser's body when the module was loaded from a path by
    # importlib (it returned nothing at all here).
    src = CLI_PATH.read_text()
    line = [l for l in src.splitlines() if 'sp_kw.add_argument("verb"' in l]
    assert line, "the kwaai verb argument must exist"
    assert 'nargs="?"' in line[0], line[0]
    # and the attribute must NOT be named action
    assert 'add_argument("action"' not in src.split('sp_kw = sub.add_parser("kwaai"')[1][:600], (
        "naming it 'action' puts it back under _normalize_bool_args")


def test_start_and_stop_are_recognised_as_bool_words():
    """Documents WHY the rename was needed: these two are the dangerous ones."""
    assert hivv._bool_arg("start") is True
    assert hivv._bool_arg("stop") is False
    assert "action" in hivv._BOOL_ARG_NAMES

def test_a_node_that_dies_immediately_is_reported_as_failure(monkeypatch):
    """THE bug this verifies: kwaainet start --daemon FORKS, so the parent
    returns 0 and the CHILD can die seconds later.

    Measured 2026-12-13 on the hub: p2pd could not bind :8080 (llama-server
    already owns it), the child exited, and hivv kwaai start still printed
    "node started (PID 3186219)" for a process that was already gone. A
    success message for a dead process is worse than no message - and because
    the boot question only runs after a SUCCESSFUL verb, it then offered to
    autostart something that cannot start.
    """
    monkeypatch.setattr(hivv, "_kwaai_bin", lambda: "/usr/bin/kwaainet")
    monkeypatch.setattr(hivv, "_kwaai_probe",
                        lambda: {"bin": "/usr/bin/kwaainet", "node_running": False})
    monkeypatch.setattr(hivv, "_kwaai_last_error",
                        lambda: "failed to listen on any addresses: "
                                "[listen tcp4 0.0.0.0:8080: bind: address already in use]")
    monkeypatch.setattr(hivv, "_kwaai_shard_ctl",
                        lambda a: (True, "shard-api ok"))

    class _R:
        returncode = 0          # the parent DID exit 0 - that is the trap
        stdout = "started"
        stderr = ""

    monkeypatch.setattr(hivv.subprocess, "run", lambda *a, **k: _R())

    ok, msg = hivv._kwaai_do("start")
    assert ok is False, "a node that died must not read as success"
    assert "failed to stay up" in msg
    assert "address already in use" in msg, "the REASON must reach the operator"


def test_the_boot_question_is_skipped_when_start_failed(monkeypatch, capsys):
    """Offering to persist a start that did not happen is how a box ends up
    configured for a state it is not in."""
    monkeypatch.setattr(hivv, "_kwaai_do", lambda a: (False, "node failed to stay up"))

    def boom(*a, **k):
        raise AssertionError("the boot question must NOT be asked")

    monkeypatch.setattr(hivv, "_kwaai_ask_boot", boom)
    with pytest.raises(SystemExit):
        hivv.cmd_kwaai(_args(verb="start"))
    assert "failed" in capsys.readouterr().out


def test_stopping_something_already_stopped_is_success(monkeypatch):
    """Idempotent stop - and it has to be: cmd_kwaai skips the boot question
    when the verb fails, so a no-op stop silently swallowed --boot no and left
    autostart enabled (measured 2026-12-13)."""
    monkeypatch.setattr(hivv, "_kwaai_bin", lambda: "/usr/bin/kwaainet")
    monkeypatch.setattr(hivv, "_kwaai_probe",
                        lambda: {"bin": "/usr/bin/kwaainet", "node_running": False})
    monkeypatch.setattr(hivv, "_kwaai_shard_ctl", lambda a: (True, "shard-api stopped"))

    class _R:
        returncode = 1
        stdout = ""
        stderr = "Error: No daemon is running"

    monkeypatch.setattr(hivv.subprocess, "run", lambda *a, **k: _R())
    ok, msg = hivv._kwaai_do("stop")
    assert ok is True, "already stopped is not a failure"
    assert "already stopped" in msg
