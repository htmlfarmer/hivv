"""hivv setup auto — one command that tries to set everything up.

Why this exists
---------------
The pieces existed but were scattered across five commands (setup.sh, "llm
setup", "setup --write", "doctor --fix", "start") plus a static "welcome"
that explains them and does nothing — so a fresh box needed a human who
already knew the ORDER.

Two laws make it safe to run unattended:

  1. a detector may choose for the MACHINE, never for the PERSON. Steps are
     split: "safe" (idempotent, no consent) are run; "consent" (multi-GB
     download, opening ports, sharing compute) are NAMED with their command
     and only run under --yes.
  2. dependency installation is never done from here — setup.sh owns that,
     because it is interactive and OS-aware (tests/test_setup_scripts.py).

THE TRAP THIS FILE PINS FIRST: the positional was originally named "action",
and the CENTRAL bool normalizer owns that name — _BOOL_ARG_NAMES contains
"action" and _TRUE_WORDS contains "auto", so argparse handed cmd_setup the
literal string "yes" and "hivv setup auto" died with
"unknown setup action 'yes'". The typed word is still "auto"; only the dest
changed to "plan".

No network, no service changes: STATE_DIR/CONFIG_DIR are redirected before
the module loads, and every step takes an injected probe/do.
"""
import contextlib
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

# BEFORE the import (the same reason test_cli_install does it): STATE_DIR and
# CONFIG_DIR are read at module load, so a real "volunteer on" would otherwise
# write the actual ~/.config/hivv/contribute.json.
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-setup-test-")
os.environ["HIVV_CONFIG_DIR"] = tempfile.mkdtemp(prefix="hivv-setup-cfg-")

spec = importlib.util.spec_from_file_location("hivv_cli_setup", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_setup"] = hivv
spec.loader.exec_module(hivv)

SRC = CLI_PATH.read_text()


def run(fn, *a, **kw):
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        result = fn(*a, **kw)
    return buf.getvalue(), result


# An EXISTING config path, so the default probe is a box that needs nothing.
_CFG_PRESENT = Path(tempfile.mkdtemp(prefix="hivv-setup-cfg-")) / "opencode.jsonc"
_CFG_PRESENT.write_text("{}")


def probe(**over):
    """A box where everything is already fine — override to break one thing."""
    base = {
        "python3": True, "downloader": True, "agent_running": True,
        "local_llm": [{"port": 8080, "model": "m"}],
        "llm_runtimes": [{"name": "llama.cpp"}],
        "opencode": True,
        "opencode_cfg": _CFG_PRESENT,
        "volunteer": True, "tools_up": True, "firewall": True,
        "hub_reachable": True,
    }
    base.update(over)
    return base


def recorder():
    ran = []
    return ran, (lambda sid, *a, **k: ran.append(sid))


# ── 1. THE TRAP: a positional named "action" cannot hold "auto" ─────────────
class TestTheActionDestTrap:
    def test_setup_auto_parses_as_auto(self):
        ns = hivv.build_parser().parse_args(["setup", "auto"])
        assert ns.plan == "auto", ns
        assert ns.yes is False

    def test_setup_auto_yes_parses(self):
        ns = hivv.build_parser().parse_args(["setup", "auto", "--yes"])
        assert ns.plan == "auto" and ns.yes is True

    def test_plain_setup_still_works(self):
        """hivv setup (the report) must not have gained a required arg."""
        ns = hivv.build_parser().parse_args(["setup"])
        assert ns.plan is None, ns

    def test_why_the_dest_cannot_be_called_action(self):
        """Documents the bug rather than letting it come back: the central
        normalizer owns the name "action" and turns "auto" into "yes"."""
        ns = hivv.build_parser().parse_args(["setup", "auto"])
        assert "action" in hivv._BOOL_ARG_NAMES
        assert "auto" in hivv._TRUE_WORDS
        # prove the mechanism on a namespace that DOES use the old name
        victim = hivv._ArgNamespace(action="auto")
        hivv._normalize_bool_args(victim)
        assert victim.action == "yes", "the trap no longer fires — update this"

    def test_the_dispatch_reads_plan_not_action(self):
        body = SRC.split("def cmd_setup(")[1].split("\ndef ")[0]
        assert 'getattr(args, "plan", None)' in body
        assert 'getattr(args, "action", None)' not in body

    def test_auto_dispatches_to_the_auto_command(self):
        called = []
        real = hivv.cmd_setup_auto
        hivv.cmd_setup_auto = lambda a: called.append(a)
        try:
            out, _ = run(hivv.cmd_setup, hivv._ArgNamespace(plan="auto"))
        finally:
            hivv.cmd_setup_auto = real
        assert called, "setup auto did not reach cmd_setup_auto"

    def test_an_unknown_action_dies_with_a_hint(self):
        with pytest.raises(SystemExit):
            run(hivv.cmd_setup, hivv._ArgNamespace(plan="frobnicate"))


# ── 2. consent is NEVER taken automatically ─────────────────────────────────
class TestConsentIsNeverAuto:
    NEEDS = probe(python3=False, agent_running=False, local_llm=[],
                  llm_runtimes=[], opencode=False, volunteer=False,
                  tools_up=False, firewall=False)

    def test_nothing_consent_runs_without_yes(self):
        """THE LAW. Installing a multi-GB model, opening ports and sharing
        compute are the person's decisions — auto may only NAME them."""
        ran, do = recorder()
        steps = hivv._setup_auto(yes=False, probe=dict(self.NEEDS), do=do)
        assert [r for r in ran if r in hivv._SETUP_CONSENT_IDS] == [], (
            "a consent step ran without --yes")
        pending = [s["id"] for s in steps
                   if s["kind"] == "consent" and s["state"] == "needs-you"]
        assert pending, "nothing was even offered"
        for sid in pending:
            assert sid in hivv._SETUP_CONSENT_IDS

    def test_yes_runs_the_pending_consent_steps(self):
        ran, do = recorder()
        steps = hivv._setup_auto(yes=True, probe=dict(self.NEEDS), do=do,
                                 check=lambda name: True)
        for sid in hivv._SETUP_CONSENT_IDS:
            if sid == "llm-install":      # only when there is no LLM at all
                assert sid in ran
            else:
                assert sid in ran, sid
        assert all(s["state"] == "fixed" for s in steps
                   if s["kind"] == "consent"), steps

    def test_verification_is_injected_not_taken_from_the_machine(self):
        """THE BUG THIS SEAM FIXES. An action is re-probed after it runs
        (never trusted on its own report) — but a recorder performs no real
        action, so the re-probe judged WHATEVER MACHINE THE TESTS RAN ON.
        It passed on a box with an active firewall + tool server and failed
        on a CI runner where both were off: a test that only passes in one
        configuration is a test waiting to block a deploy."""
        fixed = hivv._setup_auto(yes=True, probe=dict(self.NEEDS),
                                 do=lambda *a, **k: None,
                                 check=lambda name: True)
        assert all(s["state"] == "fixed" for s in fixed
                   if s["kind"] == "consent"), fixed

        refused = hivv._setup_auto(yes=True, probe=dict(self.NEEDS),
                                   do=lambda *a, **k: None,
                                   check=lambda name: False)
        still = [s["id"] for s in refused
                 if s["kind"] == "consent" and s["state"] == "needs-you"]
        assert "firewall" in still and "tools" in still, still

    def test_the_consent_loop_reaches_the_seam_not_the_machine(self):
        """No direct re-probe inside _setup_auto — or the injection above
        stops working and the machine's state leaks back in."""
        body = SRC.split("def _setup_auto(")[1].split("def cmd_setup_auto")[0]
        assert "_verify(" in body
        assert "now = _firewall_active()" not in body
        assert "if _tools_running()" not in body
        assert 'live = _verify("agent")' in body

    def test_the_consent_set_is_exactly_the_four_decisions(self):
        assert set(hivv._SETUP_CONSENT_IDS) == {
            "llm-install", "firewall", "volunteer", "tools"}

    def test_safe_steps_still_run_without_yes(self):
        ran, do = recorder()
        hivv._setup_auto(yes=False,
                         probe=probe(agent_running=False), do=do)
        assert "agent" in ran, "the safe steps did not run"


# ── 3. classification ───────────────────────────────────────────────────────
class TestClassification:
    def _one(self, sid, **over):
        ran, do = recorder()
        steps = hivv._setup_auto(yes=False, probe=probe(**over), do=do)
        return [s for s in steps if s["id"] == sid], ran

    def test_missing_deps_are_reported_never_installed(self):
        steps, ran = self._one("deps", python3=False, downloader=False)
        assert steps[0]["state"] == "needs-you"
        assert "python3" in steps[0]["note"]
        assert steps[0]["cmd"] == "bash setup.sh"
        assert "deps" not in ran, "auto tried to install a dependency"

    def test_present_deps_are_ok(self):
        steps, _ = self._one("deps")
        assert steps[0]["state"] == "ok"

    def test_no_llm_is_a_consent_not_a_fix(self):
        steps, ran = self._one("llm-install", local_llm=[], llm_runtimes=[])
        assert steps[0]["kind"] == "consent" and steps[0]["state"] == "needs-you"
        assert steps[0]["cmd"].endswith("llm setup")
        assert "llm-install" not in ran

    def test_an_installed_but_dead_llm_is_started(self):
        steps, ran = self._one("llm", local_llm=[], llm_runtimes=[{"name": "x"}])
        assert steps[0]["state"] == "fixed"
        assert "llm" in ran, "an installed LLM that is not answering was left dead"

    def test_an_answering_llm_is_verified(self):
        steps, ran = self._one("llm")
        assert steps[0]["state"] == "ok" and "llm" not in ran

    def test_llm_ports_are_deduplicated(self):
        """ollama lists one entry PER MODEL, so three entries can be two
        ports — the report must not read ':8090, :11434, :11434'."""
        steps, _ = self._one("llm", local_llm=[
            {"port": 11434}, {"port": 11434}, {"port": 8090}])
        assert ":11434" in steps[0]["note"] and steps[0]["note"].count(":11434") == 1
        assert ":8090" in steps[0]["note"]

    def test_firewall_off_is_a_gap_but_unknown_is_not(self):
        """None means "no firewall tooling here" — reporting that as a gap
        would cry wolf on every macOS box."""
        off, _ = self._one("firewall", firewall=False)
        unknown, _ = self._one("firewall", firewall=None)
        on, _ = self._one("firewall", firewall=True)
        assert off[0]["state"] == "needs-you"
        assert unknown[0]["state"] == "ok" and "no firewall tooling" in unknown[0]["note"]
        assert on[0]["state"] == "ok"

    def test_consent_steps_that_are_already_done_are_not_nagged(self):
        ran, do = recorder()
        steps = hivv._setup_auto(yes=False, probe=probe(), do=do)
        pending = [s["id"] for s in steps
                   if s["kind"] == "consent" and s["state"] == "needs-you"]
        assert pending == [], pending


# ── 4. idempotence and safety ───────────────────────────────────────────────
class TestIsIdempotent:
    def test_a_healthy_box_only_rechecks_the_bind(self):
        """_fix_llm_bind is a CHECK-AND-REPAIR: it is always attempted and
        changes nothing when the bind is already open (the recorder sees the
        attempt, not a mutation). Nothing else may run."""
        ran, do = recorder()
        hivv._setup_auto(yes=False, probe=probe(), do=do)
        assert set(ran) <= {"bind"}, f"a fully-set-up box still ran: {ran}"

    def test_running_twice_the_second_is_a_no_op(self):
        ran1, do1 = recorder()
        hivv._setup_auto(yes=False, probe=probe(agent_running=False), do=do1)
        assert "agent" in ran1
        ran2, do2 = recorder()
        hivv._setup_auto(yes=False, probe=probe(agent_running=True), do=do2)
        assert set(ran2) <= {"bind"}, ran2

    def test_the_opencode_config_is_only_written_when_absent(self, tmp_path):
        present = tmp_path / "opencode.jsonc"
        present.write_text("{}")
        ran, do = recorder()
        hivv._setup_auto(yes=False, probe=probe(opencode_cfg=present), do=do)
        assert "opencode" not in ran, "an existing config was rewritten"

    def test_a_missing_opencode_config_is_written(self, tmp_path):
        absent = tmp_path / "opencode.jsonc"
        ran, do = recorder()
        hivv._setup_auto(yes=False, probe=probe(opencode_cfg=absent), do=do)
        assert "opencode" in ran

    def test_noopencode_means_no_config_is_written(self, tmp_path):
        ran, do = recorder()
        hivv._setup_auto(yes=False,
                         probe=probe(opencode=False,
                                     opencode_cfg=tmp_path / "x.jsonc"),
                         do=do)
        assert "opencode" not in ran

    def test_a_dead_agent_is_started(self):
        ran, do = recorder()
        hivv._setup_auto(yes=False, probe=probe(agent_running=False), do=do)
        assert "agent" in ran

    def test_the_safe_path_never_sudo(self):
        """Dependency install belongs to setup.sh (interactive, OS-aware).
        Auto may SUGGEST it, never run it."""
        body = SRC.split("def _setup_auto(")[1].split("\ndef cmd_setup_auto")[0]
        assert "sudo" not in body
        assert "bash setup.sh" in body


# ── 5. the printer ──────────────────────────────────────────────────────────
class TestThePrinter:
    def test_pending_consent_is_offered_with_its_command(self):
        out, _ = run(hivv.cmd_setup_auto, hivv._ArgNamespace(yes=False),
                     probe=TestConsentIsNeverAuto.NEEDS, do=lambda *a, **k: None)
        assert "your call" in out
        assert "setup auto --yes" in out
        for sid in ("llm-install", "firewall", "volunteer", "tools"):
            assert sid in out, sid
        assert "hivv volunteer on" in out and "hivv tools on" in out

    def test_a_finished_box_says_so(self):
        out, _ = run(hivv.cmd_setup_auto, hivv._ArgNamespace(yes=False),
                     probe=probe(), do=lambda *a, **k: None)
        assert "nothing left" in out
        assert "your call" not in out

    def test_json_shape(self):
        out, _ = run(hivv.cmd_setup_auto,
                     hivv._ArgNamespace(yes=False, json_output=True),
                     probe=probe(), do=lambda *a, **k: None)
        data = json.loads(out)
        assert data["yes"] is False and isinstance(data["steps"], list)
        assert all({"id", "kind", "state", "note", "cmd"} <= set(s)
                   for s in data["steps"])

    def test_the_safe_and_consent_sections_are_labelled(self):
        out, _ = run(hivv.cmd_setup_auto, hivv._ArgNamespace(yes=False),
                     probe=TestConsentIsNeverAuto.NEEDS, do=lambda *a, **k: None)
        assert "this box" in out and "auto — safe, idempotent" in out
        assert "never for you" in out


# ── 6. wiring ───────────────────────────────────────────────────────────────
class TestItIsWired:
    def test_setup_is_still_the_same_command(self):
        assert hivv.COMMANDS.get("setup") is hivv.cmd_setup

    def test_the_probe_uses_the_rosters_own_discovery(self):
        """_setup_detect() probes only 8080/11434/1234 and so UNDER-counts a
        box whose llama lives on 8090 (ashy). The auto probe must use the
        same discovery as the heartbeat and "hivv nodes"."""
        real = hivv._detect_local_ai
        hivv._detect_local_ai = lambda: [{"port": 8090, "model": "x"}]
        try:
            got = hivv._setup_auto_probe()["local_llm"]
        finally:
            hivv._detect_local_ai = real
        assert got == [{"port": 8090, "model": "x"}]

    def test_help_advertises_auto(self):
        parser = hivv.build_parser()
        helptext = parser.format_help()
        assert "setup auto" in helptext or "auto" in helptext

    def test_the_docstring_says_what_it_does(self):
        body = SRC.split("def cmd_setup_auto(")[1].split("\n")[1]
        assert "set this box up" in body
