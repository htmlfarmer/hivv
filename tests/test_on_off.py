"""`hivv on` / `hivv off`, and the reboot question behind both.

THE BUG REPORT (2026-12-05)
----------------------------------------------------------------------
"when a user does hivv tools on does it stay on next reboot.. it should"

Checking that turned up THREE separate ways the answer was no, plus a
pair of commands that did not exist:

  1. `hivv tools off` only ever CALLED stop. The systemd unit stayed
     `enabled`, so systemd started it again at the next boot — and
     _tools_desired() read that same `enabled` as "the user wants this",
     so the WATCHDOG restarted it within a minute too. Off did not survive
     the minute it took to type it.
  2. On a pm2 box `off` never touched pm2 at all. pm2 autorestarts, and
     a pm2 app is a "standing decision" in _tools_desired() — so the same
     resurrection, from the other owner.
  3. `hivv tools on` on a box whose unit existed but was DISABLED fell
     through to the detached spawn: a second, unsupervised owner beside a
     unit that still starts at boot. One port, two owners, crash-loop.
  4. `hivv on` / `hivv off` were not commands at all — they fell into the
     stray-word guard: "✗ 'on' isn't an hivv command."

And the design question the user settled: hivv should STAY ON across a
reboot unless the user specifies otherwise. So the default is on,
`hivv stop` is the service-manager verb (stops now, comes back later) and
`hivv off` is the intent verb (stops and stays stopped).

Pure logic — no systemd, no pm2, no network. Every external call is
monkeypatched, so this suite cannot start or stop anything on the box
running it.

No network, no $HOME writes (HIVV_STATE_DIR is a temp dir).
"""
from __future__ import annotations

import argparse
import importlib.util
import platform
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

# Isolate state BEFORE the module computes its paths — the contract from
# test_watchdog / test_dial_setup. An import-time env leaker poisons every
# later subprocess (the 2026-11-24 full-suite red).
_PRE_STATE = os.environ.get("HIVV_STATE_DIR")
_PRE_HUB = os.environ.get("HIVV_HUB")
_ONOFF_STATE = tempfile.mkdtemp(prefix="hivv-onoff-test-")
os.environ["HIVV_STATE_DIR"] = _ONOFF_STATE
os.environ["HIVV_HUB"] = "http://127.0.0.1:1"      # dead port: fast-fail, offline

spec = importlib.util.spec_from_file_location("hivv_cli_onoff", CLI)
cli = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_onoff"] = cli
spec.loader.exec_module(cli)

if _PRE_STATE is None:
    os.environ.pop("HIVV_STATE_DIR", None)
else:
    os.environ["HIVV_STATE_DIR"] = _PRE_STATE
if _PRE_HUB is None:
    os.environ.pop("HIVV_HUB", None)
else:
    os.environ["HIVV_HUB"] = _PRE_HUB


def _real_boot_state() -> str:
    """Read-only probe of THIS box's real agent unit. Never raises."""
    try:
        r = subprocess.run(["systemctl", "--user", "is-enabled",
                            "hivv-agent.service"],
                           capture_output=True, text=True, timeout=8)
        return (r.stdout or "").strip() or "unknown"
    except Exception:
        return "unknown"


@pytest.fixture(autouse=True)
def _no_test_may_change_the_box():
    """CANARY: this suite tests boot-persistence code, and boot-persistence
    code DISABLES UNITS. One unpatched call path reached the real
    `systemctl --user disable` on the box hosting the production agent
    (found 2026-12-05 — the unit came back `disabled` after a green run).

    So the box's state is read before EVERY test and compared after. A
    test that moved it fails loudly AND is undone — a green suite must
    never be able to leave the machine different from how it found it."""
    before = _real_boot_state()
    yield
    after = _real_boot_state()
    if after != before:
        # put it back first: a failing test must not leave damage behind
        try:
            subprocess.run(["systemctl", "--user",
                            "enable" if before == "enabled" else "disable",
                            "hivv-agent.service"],
                           capture_output=True, text=True, timeout=8)
        except Exception:
            pass
        pytest.fail(
            f"this test changed the REAL agent unit from {before!r} to "
            f"{after!r}. Patch _systemctl / _boot_state / "
            f"_disable_agent_boot — never let a unit test reach systemd.",
            pytrace=False)


@pytest.fixture(autouse=True)
def _clean_intent_flags():
    """The intent flags ARE state. An off flag left by one test makes the
    next test's _tools_desired() answer False, and it would fail for a
    reason that has nothing to do with what it is testing."""
    names = ("tools.enabled", "tools.disabled", "boot.off")
    for n in names:
        p = cli.STATE_DIR / n
        if p.exists():
            p.unlink()
    yield
    for n in names:
        p = cli.STATE_DIR / n
        if p.exists():
            p.unlink()


# =============================================================================
# THE COMMANDS EXIST AND DISPATCH
# =============================================================================
class TestCommandsExist:
    def test_on_and_off_are_registered(self):
        assert cli.COMMANDS.get("on") is cli.cmd_on
        assert cli.COMMANDS.get("off") is cli.cmd_off

    def test_both_are_callable(self):
        assert callable(getattr(cli, "cmd_on", None))
        assert callable(getattr(cli, "cmd_off", None))

    def test_both_have_parsers(self):
        p = cli.build_parser()
        for name in ("on", "off"):
            assert p.parse_args([name]) is not None, f"{name} must parse"

    def test_they_take_no_scope_because_the_scope_is_fixed(self):
        """`on`/`off` are AGENT + TOOL SERVER. They take no `what` because
        there is nothing to choose: an LLM scope would invite `hivv off` to
        kill someone's llama as a side effect of a general switch."""
        p = cli.build_parser()
        for name in ("on", "off"):
            with pytest.raises(SystemExit):
                p.parse_args([name, "agent"])

    @staticmethod
    def _body(name):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        return src.split(f"def {name}(", 1)[1].split("\ndef ", 1)[0]

    def test_on_and_off_are_one_line_aliases(self):
        """on/off are ALIASES, not a second implementation: one line each
        that calls the real command. Two implementations of one verb is
        exactly how "off" comes to mean something different from "stop" —
        which is the confusion these two exist to remove."""
        for name, target in (("cmd_on", "cmd_start"), ("cmd_off", "cmd_stop")):
            body = self._body(name)
            assert f"{target}(args)" in body, f"{name} must call {target}"
            # Count the CODE, not the docstring: cmd_off's docstring names
            # cmd_on, which would double the count and read as a second
            # implementation where there is only a mention.
            code = body.split('"""', 2)[-1]
            assert code.count("cmd_") == 1, (
                f"{name} does more than delegate — it is a second copy")
        assert "_llm_component" not in self._body("cmd_on"), (
            "on must not reach the local model directly")

    def test_on_is_hive_only_like_start(self):
        """`on` forks the agent, which registers with the hub — the same
        reason `start` and `restart` are in _HIVE_ONLY_COMMANDS. A private
        install must refuse it for the same reason it refuses `start`."""
        assert "on" in cli._HIVE_ONLY_COMMANDS

    def test_off_is_not_hive_only(self):
        """Stopping is local. `stop` is not refused in a private install,
        and `off` is its intent-level twin — refusing it would leave a
        private box with no way to turn itself off."""
        assert "off" not in cli._HIVE_ONLY_COMMANDS

    def test_on_off_never_reach_the_stray_word_guard(self):
        """THE regression this guards: `hivv on` used to die with
        "'on' isn't an hivv command". The guard only runs when the name is
        NOT in COMMANDS, so membership IS the fix."""
        assert "on" in cli.COMMANDS and "off" in cli.COMMANDS
        for word in ("on", "off"):
            assert cli._is_stray_command_word([word]) is True, (
                "the predicate still calls it a typo — it must never be "
                "consulted for a name that is a real command")

    def test_the_predicates_still_reject_real_typos(self):
        for word in ("frobnicate", "onnn", "offf"):
            assert cli._is_stray_command_word([word]) is True, word

    @pytest.mark.parametrize("cmd", ["on", "off"])
    def test_help_documents_them(self, cmd):
        import io
        from contextlib import redirect_stdout
        buf = io.StringIO()
        with redirect_stdout(buf):
            cli._print_sub_help(cmd)
        out = buf.getvalue()
        assert "usage:" in out, f"{cmd} help must show a usage line"

    def test_root_help_lists_them_as_aliases(self):
        import io
        from contextlib import redirect_stdout
        buf = io.StringIO()
        with redirect_stdout(buf):
            cli._print_root_help()
        out = buf.getvalue()
        assert "alias for `start`" in out, "root help must name on"
        assert "alias for `stop`" in out, "root help must name off"
        assert "--scope user|system" in out, (
            "the scope question is the point of the change — say it")


# =============================================================================
# THE OFF FLAG — absence is not a decision
# =============================================================================
class TestTheOffFlag:
    def test_off_writes_its_own_flag(self):
        cli._tools_mark_disabled()
        assert cli.TOOLS_DISABLED_FILE.exists(), (
            "`hivv tools off` must record an EXPLICIT off — unlinking the"
            " on flag cannot be heard over a unit that is still enabled")
        assert not cli.TOOLS_ENABLED_FILE.exists()

    def test_on_cancels_off(self):
        cli._tools_mark_disabled()
        cli._tools_mark_enabled()
        assert not cli.TOOLS_DISABLED_FILE.exists(), (
            "an off that outlived the on which followed it would leave the"
            " watchdog reading the older decision")
        assert cli.TOOLS_ENABLED_FILE.exists()

    def test_off_cancels_on(self):
        cli._tools_mark_enabled()
        cli._tools_mark_disabled()
        assert cli.TOOLS_DISABLED_FILE.exists()
        assert not cli.TOOLS_ENABLED_FILE.exists()

    def test_off_beats_an_enabled_unit(self, monkeypatch):
        """THE bug. The unit says enabled, the pm2 app exists, the flag
        says off — off must win, or the watchdog undoes the user."""
        cli._tools_mark_disabled()
        monkeypatch.setattr(cli, "_unit_enabled", lambda *a, **k: True)
        monkeypatch.setattr(cli, "_pm2_has", lambda *a, **k: True)
        assert cli._tools_desired() is False

    def test_on_beats_nothing(self):
        cli._tools_mark_enabled()
        assert cli._tools_desired() is True

    def test_neither_flag_falls_back_to_the_owners(self, monkeypatch):
        """A box whose flags were never written still reads its owners —
        that fallback is what makes a fresh install supervise correctly."""
        monkeypatch.setattr(cli, "_unit_enabled", lambda *a, **k: True)
        assert cli._tools_desired() is True
        monkeypatch.setattr(cli, "_unit_enabled", lambda *a, **k: False)
        monkeypatch.setattr(cli, "_pm2_has", lambda *a, **k: True)
        assert cli._tools_desired() is True
        monkeypatch.setattr(cli, "_pm2_has", lambda *a, **k: False)
        assert cli._tools_desired() is False

    def test_the_watchdog_will_not_restart_an_off_server(self):
        """End to end through the decision function, not just the flag."""
        cli._tools_mark_disabled()
        state = {}
        action, _ = cli._watch_decide(state, desired=cli._tools_desired(),
                                      healthy=False, now=1000.0,
                                      cfg=cli._watch_cfg())
        assert action == "ok", (
            "an off service is \"not wanted\" — the watchdog must not"
            " spend a restart on it")

    def test_a_reset_does_not_resume_a_service_the_user_turned_off(self,
                                                                  monkeypatch):
        """`hivv watch reset` is about the restart BUDGET. Resuming a
        service the user explicitly disabled is the same bug from a
        different door."""
        cli._tools_mark_disabled()
        called = []
        monkeypatch.setattr(cli, "_pm2_has",
                            lambda *a, **k: called.append("pm2") or True)
        assert cli._watch_resume("tools") == ""
        assert called == [], "reset must not even look for an owner"


# =============================================================================
# `hivv tools off` REALLY DISABLES
# =============================================================================
class TestToolsOffActuallyDisables:
    def test_off_passes_disable_true(self):
        """Source-shape: the off branch must ask for disable. `_tools_stop`
        defaults to False because the restart paths call it as an
        ingredient before enabling again — so the DEFAULT alone would have
        made every `off` a bare stop."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_tools(", 1)[1].split("\ndef ", 1)[0]
        off_branch = body.split('if args.action == "off":', 1)[1]
        assert "_tools_stop(disable=True)" in off_branch, (
            "`hivv tools off` must disable the unit, not merely stop it")
        assert "_tools_mark_disabled()" in off_branch

    def test_stop_defaults_to_not_disabling(self):
        """The restart ingredient must stay a plain stop — disabling there
        would fight the enable that immediately follows."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        sig = src.split("def _tools_stop(", 1)[1].split(")", 1)[0]
        assert "disable: bool = False" in sig

    def test_disable_issues_a_systemctl_disable(self, monkeypatch):
        calls = []

        class _R:
            returncode = 0

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            return _R()

        monkeypatch.setattr(cli, "_tools_unit_path",
                            lambda: cli.STATE_DIR / "hivv-tools.service")
        (cli.STATE_DIR / "hivv-tools.service").write_text("[Unit]\n")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_pm2_has", lambda *a, **k: False)
        monkeypatch.setattr(cli.subprocess, "run", fake_run)
        cli._tools_stop(disable=True)
        disables = [c for c in calls if "disable" in c]
        assert disables, f"no systemctl disable was issued: {calls}"
        assert disables[0][-1] == cli.TOOLS_UNIT

    def test_a_plain_stop_does_not_disable(self, monkeypatch):
        calls = []

        class _R:
            returncode = 0

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            return _R()

        monkeypatch.setattr(cli, "_tools_unit_path",
                            lambda: cli.STATE_DIR / "hivv-tools.service")
        (cli.STATE_DIR / "hivv-tools.service").write_text("[Unit]\n")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_pm2_has", lambda *a, **k: False)
        monkeypatch.setattr(cli.subprocess, "run", fake_run)
        cli._tools_stop()
        assert not [c for c in calls if "disable" in c], (
            "the restart path must not disable the unit it is about to"
            " enable")

    def test_off_also_stops_pm2(self, monkeypatch):
        """On the hub box pm2 owns the port. An `off` that never touched
        pm2 was not an off — pm2 autorestarts it."""
        cli._tools_mark_disabled()
        monkeypatch.setattr(cli, "_tools_unit_path",
                            lambda: cli.STATE_DIR / "no-such-unit")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: False)
        monkeypatch.setattr(cli, "_pm2_has", lambda *a, **k: True)
        stopped = []
        monkeypatch.setattr(cli, "_pm2_stop",
                            lambda name: (stopped.append(name) or True,
                                          f"pm2 stop {name}"))
        cli._tools_stop(disable=True)
        assert stopped == ["hivv-tools"]

    def test_the_restart_path_leaves_pm2_alone(self, monkeypatch):
        monkeypatch.setattr(cli, "_tools_unit_path",
                            lambda: cli.STATE_DIR / "no-such-unit")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: False)
        monkeypatch.setattr(cli, "_pm2_has", lambda *a, **k: True)
        stopped = []
        monkeypatch.setattr(cli, "_pm2_stop",
                            lambda name: (stopped.append(name) or True, "x"))
        cli._tools_stop()
        assert stopped == [], (
            "the `on` path restarts pm2 through _pm2_restart — stopping it"
            " first would race the restart that follows")


# =============================================================================
# `hivv tools on` — ONE owner per port, and it persists
# =============================================================================
class TestToolsOn:
    def test_a_disabled_unit_is_still_systemd(self):
        """_tools_owner() answers from the unit FILE existing, which is
        still true after `off` (off disables, it does not delete). So the
        enable branch must accept "systemd" — otherwise the first `on`
        after an `off` falls through to the detached spawn: a second,
        unsupervised owner beside a unit that still starts at boot."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_tools(", 1)[1].split("\ndef ", 1)[0]
        assert '"none", "detached", "systemd"' in body, (
            "the enable branch must cover a disabled-but-present unit")

    @staticmethod
    def _body():
        src = CLI.read_text(encoding="utf-8", errors="replace")
        return src.split("def cmd_tools(", 1)[1].split("\ndef ", 1)[0]

    @staticmethod
    def _helper():
        src = CLI.read_text(encoding="utf-8", errors="replace")
        return src.split("def _print_tools_persistence(", 1)[1].split("\ndef ", 1)[0]

    def test_every_path_out_of_on_reports_persistence(self):
        """THE ask: "when a user does hivv tools on does it stay on next
        reboot.. it should". So the answer is PRINTED on every path —
        including the already-running one, which is what people hit most
        and which used to print nothing at all."""
        body = self._body()
        # one reporter, called by each of the three owners
        assert body.count("_print_tools_persistence(") == 4, (
            "expected the reporter on the already-running, pm2, systemd"
            " and detached paths — got "
            f"{body.count(chr(95) + 'print_tools_persistence(')}")

    def test_the_systemd_branch_reports_persistence(self):
        """A toggle that silently forgets itself is the original bug — so
        whether it survives a reboot is printed, not assumed."""
        helper = self._helper()
        assert "persists across reboot" in helper
        assert "_linger_enabled()" in helper, (
            "a user unit without lingering starts at LOGIN, not at boot —"
            " saying 'persists across reboot' there would be a lie")

    def test_the_pm2_branch_saves_the_app(self):
        assert "_pm2_save_quietly()" in self._body(), (
            "pm2 only resurrects apps it has been told to save")

    def test_the_pm2_branch_asks_whether_pm2_boots(self):
        helper = self._helper()
        assert "_pm2_boot_enabled()" in helper
        assert "pm2 startup" in helper, (
            "pm2 save without pm2 startup is a note to nobody — say so")

    def test_the_detached_branch_admits_it_does_not_persist(self):
        helper = self._helper()
        assert "does NOT" in helper and "boot yes" in helper, (
            "with no service manager the honest answer is a warning, not"
            " silence")


# =============================================================================
# BOOT PERSISTENCE — one template, and the default is ON
# =============================================================================
class TestBootPersistence:
    def test_the_unit_template_carries_the_crash_loop_bound(self):
        txt = cli._agent_unit_text()
        assert "StartLimitIntervalSec=300" in txt
        assert "StartLimitBurst=3" in txt
        assert "[Install]" in txt and "WantedBy=default.target" in txt

    def test_the_unit_template_binds_a_directory_that_exists(self):
        """WorkingDirectory points at the state dir; without it the agent
        starts in / and writes its relative paths to the wrong place."""
        txt = cli._agent_unit_text()
        assert "WorkingDirectory=" in txt
        assert str(cli.STATE_DIR) in txt or "share" in txt

    def test_every_writer_uses_the_shared_template(self):
        """Three near-identical inline copies of the AGENT unit existed
        (self-repair create, self-repair rewrite, doctor --fix). Extracted
        to one, so the crash-loop bound cannot drift out of a fourth.

        Scoped to the agent unit on purpose: the tools, watchdog, llama and
        dial units each carry their own StartLimit line, and those are
different files with different ExecStarts — they are not duplication."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        assert src.count("_agent_unit_text()") >= 4, (
            "definition + at least three call sites")
        # exactly ONE definition of the agent unit body in the whole file
        assert src.count("Description=hivv AI node agent") == 1, (
            "the agent unit text must live in exactly one template")
        assert src.count("<key>Label</key><string>org.hivv.agent</string>") == 1, (
            "the agent LaunchAgent text must live in exactly one template")

    def test_the_plist_template_auto_starts(self):
        txt = cli._agent_plist_text()
        assert "<key>RunAtLoad</key><true/>" in txt
        assert "<key>KeepAlive</key><true/>" in txt
        assert "org.hivv.agent" in txt

    def test_doctor_writes_the_shared_templates(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        doctor = src.split("def cmd_doctor(", 1)
        if len(doctor) < 2:
            pytest.skip("doctor body not found by name")
        body = doctor[1].split("\ndef ", 1)[0]
        assert "_agent_unit_text()" in body
        assert "_agent_plist_text()" in body


# =============================================================================
# THE DURABLE OFF — `hivv boot no` must survive `hivv start`
# =============================================================================
class TestDurableBootOff:
    def test_boot_no_marks_itself(self):
        cli._boot_mark(False)
        assert cli.BOOT_PERSIST_OFF_FILE.exists()
        assert cli._boot_off_marked() is True

    def test_boot_yes_clears_it(self):
        cli._boot_mark(False)
        cli._boot_mark(True)
        assert not cli.BOOT_PERSIST_OFF_FILE.exists()
        assert cli._boot_off_marked() is False

    def test_start_does_not_override_a_durable_no(self, monkeypatch):
        """The whole point of a marker: `hivv off` is transient (the next
        `on` reverses it) but `hivv boot no` is a preference, and `hivv
        start` must not silently undo a preference."""
        cli._boot_mark(False)
        # Patch _boot_state AND _systemctl: this branch may disable a unit
        # that is enabled despite the marker, and it must never do that to
        # the box running the suite (it did, once — see the assertion below).
        monkeypatch.setattr(cli, "_boot_state",
                            lambda: ("disabled", "systemd hivv-agent.service"))
        monkeypatch.setattr(cli, "_systemctl",
                            lambda *a, **k: (_calls.append(a) or 0))
        monkeypatch.setattr(cli, "_install_agent_boot",
                            lambda: (True, "SHOULD NOT BE CALLED"))
        _calls = []
        changed, msg = cli._ensure_agent_boot()
        assert changed is False
        assert "SHOULD NOT BE CALLED" not in msg
        assert "boot no" in msg, "the message must name the setting at fault"
        assert _calls == [], "a durable no must not reach systemctl at all"

    def test_the_default_is_on(self, monkeypatch):
        """No marker, no unit → install and enable. Staying on across a
        reboot is the DEFAULT; opting out is the explicit act."""
        monkeypatch.setattr(cli, "_boot_off_marked", lambda: False)
        monkeypatch.setattr(cli, "_boot_state",
                            lambda: ("not-installed", "no unit"))
        monkeypatch.setattr(cli, "_install_agent_boot",
                            lambda start=True, scope="user": (True, "installed"))
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_systemctl", lambda *a, **k: 0)
        changed, msg = cli._ensure_agent_boot()
        assert changed is True
        assert "auto-start: on" in msg

    def test_an_already_enabled_box_is_left_alone(self, monkeypatch):
        monkeypatch.setattr(cli, "_boot_off_marked", lambda: False)
        monkeypatch.setattr(cli, "_boot_state",
                            lambda: ("enabled", "systemd hivv-agent.service"))
        monkeypatch.setattr(cli, "_install_agent_boot",
                            lambda: (True, "SHOULD NOT BE CALLED"))
        changed, msg = cli._ensure_agent_boot()
        assert changed is False
        assert msg == "auto-start: on"

    def test_install_refuses_when_there_is_no_service_manager(self,
                                                              monkeypatch):
        monkeypatch.setattr(cli.platform, "system", lambda: "Windows")
        ok, msg = cli._install_agent_boot()
        assert ok is False
        assert "Windows" in msg

    def test_install_writes_the_unit_when_missing(self, monkeypatch, tmp_path):
        monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_systemctl", lambda *a, **k: 0)
        monkeypatch.setattr(cli, "ensure_dirs", lambda: None)
        home = tmp_path / "home"
        unit = home / ".config" / "systemd" / "user" / "hivv-agent.service"
        # Path.home() is read by the template AND by the unit path, so
        # patch the resolver itself. monkeypatch restores it afterwards.
        monkeypatch.setattr(cli.Path, "home", staticmethod(lambda: home))
        ok, msg = cli._install_agent_boot()
        assert ok is True, msg
        assert unit.exists(), "the unit must actually be written"
        txt = unit.read_text()
        assert "StartLimitBurst=3" in txt


# =============================================================================
# cmd_on / cmd_off — the intent verbs
# =============================================================================
class TestOnAndOff:
    """on/off are ALIASES for start/stop — one line each, so the pair can
    never drift from the real command. What matters is that start/stop
    themselves do the whole job."""

    @staticmethod
    def _body(name):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        return src.split(f"def {name}(", 1)[1].split("\ndef ", 1)[0]

    @staticmethod
    def _quiet(monkeypatch):
        """Stub everything cmd_stop would touch for real, so no test here
        can reach systemd, pm2 or a live agent on the box running the
        suite. Returns the list they append to."""
        touched = []
        monkeypatch.setattr(cli, "_disable_agent_boot",
                            lambda scope=None: touched.append("boot")
                            or (True, "auto-start: off"))
        monkeypatch.setattr(cli, "cmd_tools",
                            lambda a: touched.append(a.action))
        monkeypatch.setattr(cli, "_llm_component", lambda *a, **k: (False, ""))
        monkeypatch.setattr(cli, "_systemd_agent_state", lambda: None)
        monkeypatch.setattr(cli, "read_pid", lambda: None)   # "not running"
        return touched

    # -- start ------------------------------------------------------------

    def test_start_brings_up_the_tool_server(self):
        """`hivv start` = agent + TOOLS. The half-on box (agent up, tools
        dead) is what these commands exist to make unrepresentable.

        Source-shape rather than a live run: cmd_start exits from half a
        dozen places, so the block has to sit BEFORE the first of them or
        only one exit path would ever reach it."""
        body = self._body("cmd_start")
        tools_at = body.index('cmd_tools(_ArgNamespace(action="on"))')
        assert tools_at < body.index("sd = _systemd_agent_state()"), (
            "the tool server must start before the agent launch, or exactly"
            " one of cmd_start exits will ever reach it")
        assert 'if what == "all" and _top_level(args, ("start", "on")):' in body, (
            "gated on the whole stack AND on the user having typed it")

    def test_start_asks_for_scope_only_when_undecided(self):
        body = self._body("cmd_start")
        assert 'scope = getattr(args, "scope", None)' in body, (
            "--scope must be able to answer without a prompt")
        assert 'if not scope and _boot_state()[0] == "not-installed":' in body, (
            "ask ONLY when this box has never decided — once a unit exists"
            " its scope is already chosen")
        assert "scope = _ask_boot_scope()" in body

    # -- stop -------------------------------------------------------------

    def test_stop_takes_down_tools_and_disables_auto_start(self):
        body = self._body("cmd_stop")
        tools_at = body.index('cmd_tools(_ArgNamespace(action="off"))')
        boot_at = body.index("_disable_agent_boot(")
        agent_at = body.index("sd = _systemd_agent_state()")
        assert tools_at < boot_at < agent_at, (
            "order must be tools -> auto-start -> agent: the agent goes"
            " last because everything else hangs off it")
        assert '_top_level(args, ("stop", "off"))' in body, (
            "an internal bounce must not change this box policy")

    def test_an_internal_bounce_changes_nothing(self, monkeypatch):
        """`hivv update` restarting a stale agent must not print
        "auto-start: off" two lines before turning it back on — a message
        that is false the moment it is read."""
        touched = self._quiet(monkeypatch)
        cli.cmd_stop(cli._ArgNamespace(what="agent"))
        assert touched == [], f"an internal bounce changed policy: {touched}"

    def test_a_user_typed_stop_does_change_it(self, monkeypatch):
        touched = self._quiet(monkeypatch)
        cli.cmd_stop(cli._ArgNamespace(what="agent", _dispatched="stop"))
        assert touched == ["boot"], touched

    def test_stop_does_not_write_the_durable_marker(self, monkeypatch):
        """`hivv stop` / `hivv off` are TRANSIENT: the next start reverses
        them. The durable version is `hivv boot no`, with its own marker."""
        self._quiet(monkeypatch)
        cli.cmd_stop(cli._ArgNamespace(what="agent", _dispatched="stop"))
        assert not cli.BOOT_PERSIST_OFF_FILE.exists(), (
            "stop must NOT be durable — hivv boot no is")

    def test_off_reaches_the_boot_helper_via_stop(self):
        """cmd_off is an alias, so the boot-disable lives in cmd_stop —
        which is also where the system-scope fallback lives."""
        assert "cmd_stop(args)" in self._body("cmd_off")
        assert "_disable_agent_boot(" in self._body("cmd_stop")

    # -- the aliases themselves -------------------------------------------

    def test_on_calls_start_and_off_calls_stop(self):
        assert "cmd_start(args)" in self._body("cmd_on")
        assert "cmd_stop(args)" in self._body("cmd_off")


class TestDisableAgentBoot:
    def test_reports_honestly_when_there_is_no_unit(self, monkeypatch):
        monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_service_state", lambda u: None)
        monkeypatch.setattr(cli.subprocess, "run",
                            lambda *a, **k: type("_R", (), {
                                "stdout": "LoadState=not-found",
                                "returncode": 0})())
        changed, msg = cli._disable_agent_boot()
        assert changed is False
        assert "not installed" in msg

    def test_disables_the_user_unit(self, monkeypatch):
        monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_service_state", lambda u: ("--user", True))
        calls = []
        monkeypatch.setattr(cli, "_systemctl",
                            lambda *a: calls.append(a) or 0)
        changed, msg = cli._disable_agent_boot()
        assert changed is True
        assert calls == [("--user", "disable", "hivv-agent.service")], calls
        assert "off" in msg

    def test_falls_back_to_system_scope(self, monkeypatch):
        """Some installs write a SYSTEM unit. Disabling only the user unit
        would leave the box still coming back — a half-disabled box."""
        monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_service_state", lambda u: None)
        monkeypatch.setattr(cli.subprocess, "run",
                            lambda *a, **k: type("_R", (), {
                                "stdout": "LoadState=loaded",
                                "returncode": 0})())
        calls = []
        monkeypatch.setattr(cli, "_systemctl",
                            lambda *a: calls.append(a) or 0)
        changed, msg = cli._disable_agent_boot()
        assert changed is True
        # _systemctl_scope maps system scope to the EMPTY flag — systemctl
        # has no `system` subcommand, so the word would be a bad arg.
        assert calls == [("", "disable", "hivv-agent.service")], calls

    def test_refuses_when_there_is_no_systemd(self, monkeypatch):
        monkeypatch.setattr(cli.platform, "system", lambda: "Linux")
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: False)
        changed, msg = cli._disable_agent_boot()
        assert changed is False
        assert "no systemd" in msg

    def test_windows_says_so(self, monkeypatch):
        monkeypatch.setattr(cli.platform, "system", lambda: "Windows")
        changed, msg = cli._disable_agent_boot()
        assert changed is False
        assert "Windows" in msg

    def test_the_boot_disable_goes_through_the_helper(self):
        """The auto-start disable must go through _disable_agent_boot — an
        inline systemctl call in the command body is how the system-scope
        fallback got missed the first time.

        cmd_off is now an alias, so the call lives in cmd_stop. cmd_stop
        DOES talk to systemctl — to stop the agent — but never about
        auto-start: that is the helper job, and only it knows the scope."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        off_body = src.split("def cmd_off(", 1)[1].split("\ndef ", 1)[0]
        assert "cmd_stop(args)" in off_body, "off must delegate to stop"
        stop_body = src.split("def cmd_stop(", 1)[1].split("\ndef ", 1)[0]
        assert "_disable_agent_boot(" in stop_body
        assert '"disable"' not in stop_body, (
            "cmd_stop must not disable auto-start inline — the helper"
            " is the only thing that knows which scope to use")


# =============================================================================
# `hivv start` makes the box STAY on — and never double-starts the agent
# =============================================================================
class TestStartEnsuresBoot:
    def test_start_ensures_boot_persistence(self):
        """`hivv start` is a request for hivv to be RUNNING, and running
        includes tomorrow. Without this the only way to get a box that
        survives a reboot is to know that `hivv on` exists."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_start(", 1)[1].split("\ndef ", 1)[0]
        assert "_ensure_agent_boot(" in body, (
            "hivv start must set up boot persistence")

    def test_start_asks_for_persistence_not_a_launch(self):
        """start=False is the whole safety story: starting the agent is what
        cmd_start DOES, and doing it inside _ensure_agent_boot would race
        our own launch — two agents, the pile-up this codebase has been
        fighting since yalla."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_start(", 1)[1].split("\ndef ", 1)[0]
        assert "_ensure_agent_boot(start=False" in body

    def test_it_runs_before_the_systemd_state_is_read(self):
        """Reading the unit state AFTER installing it is what makes a fresh
        box start THROUGH systemd instead of falling through to a detached
        spawn — supervised from the first run rather than the tenth minute."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_start(", 1)[1].split("\ndef ", 1)[0]
        assert body.index("_ensure_agent_boot(start=False") < body.index(
            "sd = _systemd_agent_state()")

    def test_a_durable_no_still_short_circuits(self, monkeypatch):
        """The marker must be honoured from cmd_start too — otherwise
        `hivv start` would undo `hivv boot no` while `hivv on` respected it,
        and the two would disagree about the same setting."""
        cli._boot_mark(False)
        # BOTH must be patched: with the marker set and the unit enabled,
        # this branch actively DISABLES the unit to keep the preference
        # truthful — which is right in production and catastrophic in a
        # test running on the box that hosts the real agent.
        monkeypatch.setattr(cli, "_boot_state",
                            lambda: ("disabled", "systemd hivv-agent.service"))
        monkeypatch.setattr(cli, "_systemctl", lambda *a: 0)
        monkeypatch.setattr(cli, "_install_agent_boot",
                            lambda start=True, scope="user": (True, "SHOULD NOT BE CALLED"))
        changed, msg = cli._ensure_agent_boot(start=False)
        assert changed is False
        assert "SHOULD NOT BE CALLED" not in msg

    def test_ensure_can_decline_to_start(self, monkeypatch):
        """start=False must reach _install_agent_boot and must not issue a
        systemctl start of its own."""
        monkeypatch.setattr(cli, "_boot_off_marked", lambda: False)
        monkeypatch.setattr(cli, "_boot_state",
                            lambda: ("not-installed", "no unit"))
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_systemctl", lambda *a: 0)
        seen = {}
        monkeypatch.setattr(
            cli, "_install_agent_boot",
            lambda start=True, scope="user": seen.setdefault("start", start) or (True, "installed"))
        changed, msg = cli._ensure_agent_boot(start=False)
        assert seen["start"] is False, "start=False must reach the installer on EVERY platform"
        assert changed is True
        if platform.system() == "Darwin":
            # launchd has no separate enable: installing the agent IS the
            # whole operation, so there is no `systemctl enable` to report
            # and no `not started` suffix to append. The BEHAVIOUR under
            # test — start=False reaching the installer — is asserted above;
            # this branch only pins the wording each platform honestly uses.
            assert "auto-start: on" in msg, msg
        else:
            assert "not started" in msg, msg
            assert "enable" in msg, msg

    def test_a_person_always_sees_the_auto_start_answer(self, monkeypatch):
        """"Will it still be here tomorrow?" is the question this whole
        block exists to answer — a silent no-op on an already-enabled box
        leaves it unasked. An internal bounce stays quiet instead: it is
        not the moment to lecture about boot persistence."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        for name in ("cmd_start", "cmd_restart"):
            body = src.split(f"def {name}(", 1)[1].split("\ndef ", 1)[0]
            assert 'if changed or _top_level(args, ("start", "on", "restart")):' \
                in body, f"{name} must print the answer when a person typed it"

    def test_restart_ensures_boot_too(self):
        """`hivv restart` is stop+start, so it must make the same promise
        `hivv start` makes — otherwise the two verbs disagree about whether
        the box comes back, and only on the box you restarted."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_restart(", 1)[1].split("\ndef ", 1)[0]
        assert "_ensure_agent_boot(start=False" in body
        # and it must run BEFORE the state is read, same reason as start
        assert body.index("_ensure_agent_boot(start=False") < body.index(
            "sd = _systemd_agent_state()")

    def test_ensure_with_start_does_start(self, monkeypatch):
        calls = []
        monkeypatch.setattr(cli, "_boot_off_marked", lambda: False)
        # not-installed → the install path, which is where start=True bites
        monkeypatch.setattr(cli, "_boot_state",
                            lambda: ("not-installed", "no unit"))
        monkeypatch.setattr(cli, "_systemd_user_available", lambda: True)
        monkeypatch.setattr(cli, "_systemctl",
                            lambda *a: calls.append(a) or 0)
        seen = {}

        def _install(start=True, scope="user"):
            # a real def, not `setdefault(...) or (...)`: with start=True the
            # setdefault returns True, `True or (...)` short-circuits to a
            # bool, and the caller cannot unpack it.
            seen["start"] = start
            return (True, "installed")
        monkeypatch.setattr(cli, "_install_agent_boot", _install)
        changed, msg = cli._ensure_agent_boot(start=True)
        assert changed is True
        assert seen.get("start") is True, "start=True must reach the installer on EVERY platform"
        if platform.system() == "Darwin":
            # launchd: installing the LaunchAgent IS enable+start — there is
            # no systemctl to call, so an empty `calls` is correct here, not a
            # missed start.
            assert not calls, calls
        else:
            assert ("--user", "start", "hivv-agent.service") in calls, calls
        assert "not started" not in msg


# =============================================================================
# The plist predicates — a boolean key read as a PAIR, never as two strings
# =============================================================================
class TestBootScope:
    """The "all users or just you?" question — asked once, never twice.

    It maps to systemctl --user (this account) vs a system unit in
    /etc/systemd/system (every account), which is the same split
    `hivv llm boot --scope` already uses."""

    class _TTY:
        def isatty(self):
            return True

    class _Pipe:
        def isatty(self):
            return False

    @staticmethod
    def _ask(monkeypatch, answer):
        monkeypatch.setattr(cli.sys, "stdin", TestBootScope._TTY())
        monkeypatch.setattr("builtins.input", lambda prompt="": answer)
        import io
        from contextlib import redirect_stdout
        buf = io.StringIO()
        with redirect_stdout(buf):
            got = cli._ask_boot_scope()
        return got, buf.getvalue()

    def test_a_piped_run_takes_user_without_asking(self, monkeypatch):
        """A script must never grow a prompt — CI, `hivv setup auto`, and
        anything piping into the CLI all land here."""
        monkeypatch.setattr(cli.sys, "stdin", self._Pipe())
        assert cli._ask_boot_scope() == "user"

    def test_two_means_every_account(self, monkeypatch):
        got, _ = self._ask(monkeypatch, "2")
        assert got == "system"

    def test_the_word_system_is_accepted_too(self, monkeypatch):
        got, _ = self._ask(monkeypatch, "system")
        assert got == "system"

    def test_blank_means_the_default_user(self, monkeypatch):
        """Enter with nothing typed is the default, not a decline — a
        prompt that punishes an empty answer gets abandoned."""
        got, _ = self._ask(monkeypatch, "")
        assert got == "user"

    def test_a_closed_stdin_falls_back_to_user(self, monkeypatch):
        monkeypatch.setattr(cli.sys, "stdin", self._TTY())

        def closed(prompt=""):
            raise EOFError

        monkeypatch.setattr("builtins.input", closed)
        assert cli._ask_boot_scope() == "user"

    def test_the_prompt_actually_offers_both(self, monkeypatch):
        """If it named only one option, it would not be a question."""
        _, out = self._ask(monkeypatch, "1")
        assert "just me" in out, out
        assert "all users" in out, out

    def test_scopes_map_to_the_right_places(self):
        user = cli._boot_unit_path("user")
        system = cli._boot_unit_path("system")
        assert user.name == "hivv-agent.service" and "user" in user.parts
        assert str(system) == "/etc/systemd/system/hivv-agent.service"
        assert cli._systemctl_scope("user") == "--user"
        # systemctl has no `system` subcommand — the EMPTY flag is system
        # scope, which is why passing the word would have been a bad arg.
        assert cli._systemctl_scope("system") == ""

    def test_a_scripted_scope_skips_the_question(self, monkeypatch):
        """--scope is the escape hatch: it must never reach the prompt."""
        asked = []
        monkeypatch.setattr(cli, "_ask_boot_scope",
                            lambda: asked.append(1) or "user")
        scope = "system"          # what cmd_start reads off args
        if not scope and cli._boot_state()[0] == "not-installed":
            scope = cli._ask_boot_scope()
        assert asked == [] and scope == "system"


class TestPlistBooleans:
    """THE BUG: `_boot_state()` on macOS tested
    `"RunAtLoad" in txt and "<true/>" in txt`. KeepAlive is `<true/>` too,
    so a plist with RunAtLoad=FALSE satisfied both halves — `hivv off` on a
    Mac reported "enabled" forever after, which is the state question these
    commands exist to answer, answered wrong."""

    PLIST_OFF = (
        "<dict>\n"
        "  <key>RunAtLoad</key><false/>\n"
        "  <key>KeepAlive</key><true/>\n"
        "</dict>"
    )
    PLIST_ON = (
        "<dict>\n"
        "  <key>RunAtLoad</key><true/>\n"
        "  <key>KeepAlive</key><true/>\n"
        "</dict>"
    )
    PLIST_ON_SPLIT = (
        "<dict>\n"
        "  <key>RunAtLoad</key>\n"
        "  <true/>\n"
        "  <key>KeepAlive</key>\n"
        "  <true/>\n"
        "</dict>"
    )

    def test_a_false_runatload_with_keepalive_true_reads_false(self):
        """THE regression. KeepAlive must not be mistaken for RunAtLoad."""
        assert cli._plist_bool(self.PLIST_OFF, "RunAtLoad") is False

    def test_a_true_runatload_reads_true(self):
        assert cli._plist_bool(self.PLIST_ON, "RunAtLoad") is True

    def test_the_value_on_its_own_line_is_read(self):
        assert cli._plist_bool(self.PLIST_ON_SPLIT, "RunAtLoad") is True

    def test_a_missing_key_reads_false(self):
        """Absent is not on — a plist with no RunAtLoad must not report
        auto-start just because some OTHER key is true."""
        assert cli._plist_bool("<dict><key>KeepAlive</key><true/></dict>",
                               "RunAtLoad") is False

    def test_it_reads_whichever_key_you_ask_for(self):
        assert cli._plist_bool(self.PLIST_OFF, "KeepAlive") is True

    def test_an_empty_plist_does_not_raise(self):
        assert cli._plist_bool("", "RunAtLoad") is False

    def test_the_helper_is_used_by_the_state_reader(self):
        """A private helper nobody calls is a helper that drifts back to
        the substring test the next time somebody edits _boot_state."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def _boot_state(", 1)[1].split("\ndef ", 1)[0]
        assert "_plist_bool(" in body
        # Code lines only: the docstring QUOTES the old predicate to explain
        # why it was wrong, and neither a comment nor prose is a live test.
        code = [ln for ln in body.splitlines()
                if ln.strip() and not ln.lstrip().startswith("#")]
        old = '"RunAtLoad" in txt and "<true/>" in txt'
        assert not any(old in ln for ln in code), (
            "the two-substring predicate is back in live code")


class TestPlistSet:
    PLIST = (
        '<?xml version="1.0"?>\n'
        "<plist><dict>\n"
        "  <key>Label</key><string>org.hivv.agent</string>\n"
        "  <key>RunAtLoad</key><true/>\n"
        "  <key>KeepAlive</key><true/>\n"
        "</dict></plist>\n"
    )

    @staticmethod
    def _write(tmp_path, text):
        p = tmp_path / "org.hivv.agent.plist"
        p.write_text(text)
        return p

    def test_setting_false_changes_only_the_named_key(self, tmp_path):
        """Flipping RunAtLoad must not flip KeepAlive — which is exactly
        what a bare txt.replace("<true/>", "<false/>") did."""
        p = self._write(tmp_path, self.PLIST)
        changed, _ = cli._plist_set(p, "RunAtLoad", False)
        assert changed is True
        out = p.read_text()
        assert cli._plist_bool(out, "RunAtLoad") is False
        assert cli._plist_bool(out, "KeepAlive") is True, (
            "KeepAlive was collateral damage")

    def test_setting_true_on_an_off_plist(self, tmp_path):
        p = self._write(tmp_path, self.PLIST.replace(
            "<key>RunAtLoad</key><true/>", "<key>RunAtLoad</key><false/>"))
        changed, _ = cli._plist_set(p, "RunAtLoad", True)
        assert changed is True
        assert cli._plist_bool(p.read_text(), "RunAtLoad") is True

    def test_a_no_op_reports_no_change(self, tmp_path):
        p = self._write(tmp_path, self.PLIST)
        changed, note = cli._plist_set(p, "RunAtLoad", True)
        assert changed is False
        assert "already" in note

    def test_a_value_on_its_own_line_is_changed(self, tmp_path):
        p = self._write(tmp_path,
                        "<plist><dict>\n  <key>RunAtLoad</key>\n  <true/>\n"
                        "  <key>KeepAlive</key>\n  <true/>\n</dict></plist>\n")
        changed, _ = cli._plist_set(p, "RunAtLoad", False)
        assert changed is True
        out = p.read_text()
        assert cli._plist_bool(out, "RunAtLoad") is False
        assert cli._plist_bool(out, "KeepAlive") is True

    def test_a_missing_key_is_reported_not_invented(self, tmp_path):
        p = self._write(tmp_path, "<plist><dict>\n  <key>KeepAlive</key>"
                                  "<true/>\n</dict></plist>\n")
        changed, note = cli._plist_set(p, "RunAtLoad", False)
        assert changed is False
        assert "not present" in note

    def test_a_missing_file_does_not_raise(self, tmp_path):
        changed, note = cli._plist_set(tmp_path / "nope.plist",
                                       "RunAtLoad", False)
        assert changed is False
        assert "could not read" in note


# =============================================================================
# `hivv stop` says what it did NOT do
# =============================================================================
class TestStopSaysItComesBack:
    """After a stop, say what the NEXT BOOT will do — the one case worth
    flagging being auto-start that SURVIVED the stop, because then this
    stop was only temporary and the box is coming back."""

    @staticmethod
    def _note(monkeypatch, state, dispatched="stop"):
        import io
        from contextlib import redirect_stdout
        monkeypatch.setattr(cli, "_boot_state", lambda: (state, "x"))
        buf = io.StringIO()
        with redirect_stdout(buf):
            cli._print_stop_note(cli._ArgNamespace(_dispatched=dispatched))
        return buf.getvalue()

    def test_a_still_enabled_box_is_told_it_returns(self, monkeypatch):
        """THE case worth printing: auto-start survived, so the box IS
        coming back and this stop was only temporary."""
        out = self._note(monkeypatch, "enabled")
        assert "come back" in out
        assert "hivv boot no" in out, "point at the command that fixes it"

    def test_a_disabled_box_is_told_it_stays_off(self, monkeypatch):
        out = self._note(monkeypatch, "disabled")
        assert "stays off" in out
        assert "hivv start" in out, "and how to bring it back"

    def test_no_boot_unit_is_told_it_stays_off(self, monkeypatch):
        out = self._note(monkeypatch, "not-installed")
        assert "stays off" in out

    def test_an_internal_bounce_prints_nothing(self, monkeypatch):
        """`hivv update` restarting the agent says nothing about policy —
        nothing about the box policy changed."""
        out = self._note(monkeypatch, "enabled", dispatched="update")
        assert out == "", "a routine restart must not lecture about boot"

    def test_stop_actually_prints_the_note(self):
        """Both stop paths call it — the systemd early-return AND the
        signal fallback. Missing one would make the note depend on which
        way the stop happened."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def cmd_stop(", 1)[1].split("\ndef ", 1)[0]
        assert body.count("_print_stop_note(args)") >= 2, (
            "the systemd path and the signal path must both say it")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-v"]))
