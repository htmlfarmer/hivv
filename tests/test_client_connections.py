"""The dead-endpoint detector, its repair, and the client inventory.

THE FAILURE THIS PINS (2026-12-09): OpenCode was configured against
http://127.0.0.1:3911/v1 — the local dial shim — after `hivv dial off`.
Every request then failed with ECONNREFUSED while every config on the box
looked perfectly correct: `hivv setup` only repairs on the next --write,
`hivv dial off` only PRINTS a hint, and `hivv doctor` never looked at
endpoints at all.

Pinned here:
  1. STATE — shim / hub / dead / stale / user / unwired / unreadable. The
     shim is probed BEFORE the opt-out marker (a running shim means the
     config works — marker or no marker), and a baseURL WE do not own
     classifies as `user`.
  2. REPAIR — stale moves the config to the hub with a backup and keeps every
     unrelated setting; dead starts the shim (injected here) and, when it
     cannot, says exactly how to repoint; unwired wires ONLY the global
     config and ONLY when OpenCode is installed; `user` stays byte-identical.
  3. INVENTORY — all five clients (opencode, vscode, codex, claude, grok)
     share one record shape; detection writes nothing and installs nothing.
  4. CLI — `hivv setup <tool>` parses + dispatches per tool; doctor carries
     the clients section AND the --fix repair; bare `hivv` carries the nag;
     the tip table matches the real ECONNREFUSED text; setup auto reads the
     connection state from its PROBE (the test_setup_auto no-re-probe canary
     must keep passing) and records a `connection` step.

Isolation: HIVV_STATE_DIR / HIVV_HUB / HIVV_DIAL_PORT / HOME are set BEFORE
the module is imported (child output is compared against cli.HUB frozen at
import); no network (the hub is a dead localhost port), no $HOME writes
outside tmp_path, no systemd (the shim spawn is monkeypatched away), and the
opt-out marker is removed around every test.
"""
from __future__ import annotations

import importlib.util
import json
import os
import tempfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

# Isolate state BEFORE the module computes its paths — the same contract as
# test_dial_setup / test_setup_auto (an import-time env leaker poisons every
# later assertion).
_PRE_STATE = os.environ.get("HIVV_STATE_DIR")
_PRE_HUB = os.environ.get("HIVV_HUB")
_PRE_PORT = os.environ.get("HIVV_DIAL_PORT")
_PRE_HOME = os.environ.get("HOME")

_DIAL_STATE = tempfile.mkdtemp(prefix="hivv-conn-test-")
os.environ["HIVV_STATE_DIR"] = _DIAL_STATE
os.environ["HIVV_HUB"] = "http://127.0.0.1:1"       # dead: fast-fail, offline
os.environ["HIVV_DIAL_PORT"] = "3999"               # nothing ever binds it


@pytest.fixture(scope="module", autouse=True)
def _restore_env_after_this_module():
    os.environ["HIVV_STATE_DIR"] = _DIAL_STATE
    os.environ["HIVV_HUB"] = "http://127.0.0.1:1"
    os.environ["HIVV_DIAL_PORT"] = "3999"
    yield
    for k, v in (("HIVV_STATE_DIR", _PRE_STATE), ("HIVV_HUB", _PRE_HUB),
                 ("HIVV_DIAL_PORT", _PRE_PORT), ("HOME", _PRE_HOME)):
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_conntest", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cli = _load_cli()

SHIM = "http://127.0.0.1:3999/v1"       # local, hivv-owned, never answering
HUBV1 = f"{cli.HUB}/v1"                 # HUB frozen at import


def _cfg(path: Path, base_url: str | None) -> Path:
    """Write an opencode config carrying (or not) a hivv provider."""
    path.parent.mkdir(parents=True, exist_ok=True)
    data = {"$schema": "https://opencode.ai/config.json",
            "model": "hivv/auto", "experimental": {"todo": True}}
    if base_url is not None:
        data["providers"] = {"hivv": {"name": "HIVV",
                                      "settings": {"baseURL": base_url},
                                      "models": {"auto": {"name": "HIVV Auto"}}}}
    path.write_text(json.dumps(data, indent=2))
    return path


@pytest.fixture(autouse=True)
def _clean_dial_marker():
    marker = cli._dial_off_marker()
    for _ in (True,):
        try:
            marker.unlink()
        except OSError:
            pass
    yield
    try:
        marker.unlink()
    except OSError:
        pass


# ── 1. STATE ───────────────────────────────────────────────────────────────
class TestConnectionState:
    def test_shim_url_with_the_opt_out_is_stale(self, tmp_path, monkeypatch):
        """THE 2026-12-09 BUG: shim down + `hivv dial off` + a config that
        still points at it. The probe fails, THEN the marker explains why."""
        monkeypatch.setattr(cli, "_dial_health", lambda *a, **k: None)
        cli._dial_off_marker().write_text("")
        cfg = _cfg(tmp_path / "opencode.jsonc", SHIM)
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "stale"
        assert "OFF" in rec["note"]
        assert "--no-shim" in rec["fix"]
        assert "doctor --fix" in rec["fix"]

    def test_a_marker_but_a_LIVE_shim_is_still_just_shim(
            self, tmp_path, monkeypatch):
        """"dial off" means "do not auto-start it" — it does not make a
        config that is currently being answered broken. Reporting that as
        broken would have doctor --fix repoint a WORKING config."""
        monkeypatch.setattr(cli, "_dial_health",
                            lambda *a, **k: {"shim": "hivv-dial"})
        cli._dial_off_marker().write_text("")
        cfg = _cfg(tmp_path / "opencode.jsonc", SHIM)
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "shim"
        assert rec["fix"] == ""

    def test_shim_url_with_a_live_shim_is_shim(self, tmp_path, monkeypatch):
        monkeypatch.setattr(cli, "_dial_health",
                            lambda *a, **k: {"shim": "hivv-dial"})
        cfg = _cfg(tmp_path / "opencode.jsonc", SHIM)
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "shim"
        assert rec["fix"] == ""

    def test_shim_url_nobody_answers_is_dead(self, tmp_path, monkeypatch):
        monkeypatch.setattr(cli, "_dial_health", lambda *a, **k: None)
        cfg = _cfg(tmp_path / "opencode.jsonc", SHIM)
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "dead"
        assert "dial on" in rec["fix"]

    def test_hub_url_is_hub_and_never_probes(self, tmp_path, monkeypatch):
        """HIVV_HUB is 127.0.0.1 here ON PURPOSE: a box may run its own
        centre on localhost, and that endpoint is the HUB — judging it by
        "is the host local" would call it the shim, probe the wrong port,
        and have doctor --fix "repair" a perfectly healthy config."""
        monkeypatch.setattr(cli, "_dial_health",
                            lambda *a, **k: pytest.fail("hub must not probe"))
        cfg = _cfg(tmp_path / "opencode.jsonc", HUBV1)
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "hub"
        assert rec["fix"] == ""

    def test_the_public_hub_url_is_hub_too(self, tmp_path, monkeypatch):
        monkeypatch.setattr(cli, "_dial_health",
                            lambda *a, **k: pytest.fail("hub must not probe"))
        cfg = _cfg(tmp_path / "opencode.jsonc", "https://hivv.org/v1")
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "hub"

    def test_a_shim_url_on_the_WRONG_port_is_still_the_shim(
            self, tmp_path, monkeypatch):
        """3911 is owned even when HIVV_DIAL_PORT moved: a config left on
        the old port is dead, and the repair must not claim otherwise."""
        monkeypatch.setattr(cli, "_dial_health", lambda *a, **k: None)
        cfg = _cfg(tmp_path / "opencode.jsonc", "http://127.0.0.1:3911/v1")
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "dead"

    def test_a_url_we_do_not_own_is_user(self, tmp_path, monkeypatch):
        monkeypatch.setattr(cli, "_dial_health",
                            lambda *a, **k: pytest.fail("user URL must not probe"))
        cfg = _cfg(tmp_path / "opencode.jsonc", "http://myproxy:8080/v1")
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "user"
        assert rec["fix"] == ""

    def test_no_hivv_provider_is_unwired(self, tmp_path):
        cfg = _cfg(tmp_path / "opencode.jsonc", None)
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "unwired"
        assert "setup opencode" in rec["fix"]

    def test_unparseable_config_is_unreadable(self, tmp_path):
        cfg = tmp_path / "opencode.jsonc"
        cfg.write_text("{not json at all")
        rec = cli._hivv_connection_state([cfg])[0]
        assert rec["state"] == "unreadable"

    def test_a_path_that_does_not_exist_is_skipped(self, tmp_path):
        assert cli._hivv_connection_state([tmp_path / "nope.jsonc"]) == []

    def test_the_repoint_command_names_global_only_for_the_global_config(
            self, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path))
        glob = tmp_path / ".config" / "opencode" / "opencode.jsonc"
        proj = tmp_path / "proj" / "opencode.jsonc"
        assert "--global" in cli._repoint_cmd(glob)
        assert "--global" not in cli._repoint_cmd(proj)
        assert "--no-shim" in cli._repoint_cmd(proj)


# ── 2. REPAIR ──────────────────────────────────────────────────────────────
class TestRepair:
    def test_stale_moves_the_config_to_the_hub_with_a_backup(
            self, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path))
        cfg = _cfg(tmp_path / ".config" / "opencode" / "opencode.jsonc", SHIM)
        cli._dial_off_marker().write_text("")
        msgs = cli._fix_hivv_connections([cfg])
        assert msgs and msgs[0].startswith("✓"), msgs
        after = json.loads(cfg.read_text())
        assert after["providers"]["hivv"]["settings"]["baseURL"] == HUBV1
        # every unrelated setting survives the repair
        assert after["experimental"] == {"todo": True}
        assert after["model"] == "hivv/auto"
        # and nothing is overwritten without a backup
        assert list(cfg.parent.glob("opencode.jsonc.bak-*"))
        assert "undo" in msgs[0]

    def test_dead_starts_the_shim_and_leaves_the_config_alone(
            self, tmp_path, monkeypatch):
        cfg = _cfg(tmp_path / "opencode.jsonc", SHIM)
        monkeypatch.setattr(cli, "_dial_health", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_dial_ensure",
                            lambda **kw: {"running": True, "port": 3999})
        msgs = cli._fix_hivv_connections([cfg])
        assert msgs[0].startswith("✓") and "live again" in msgs[0], msgs
        # the endpoint becomes live instead: the config itself is untouched
        after = json.loads(cfg.read_text())
        assert after["providers"]["hivv"]["settings"]["baseURL"] == SHIM

    def test_dead_that_cannot_start_says_how_to_repoint(
            self, tmp_path, monkeypatch):
        cfg = _cfg(tmp_path / "opencode.jsonc", SHIM)
        monkeypatch.setattr(cli, "_dial_health", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_dial_ensure",
                            lambda **kw: {"running": False, "error": "port taken"})
        msgs = cli._fix_hivv_connections([cfg])
        assert msgs[0].startswith("!")
        assert "repoint instead" in msgs[0]
        assert "--no-shim" in msgs[0]

    def test_a_user_endpoint_is_never_touched(self, tmp_path, monkeypatch):
        cfg = _cfg(tmp_path / "opencode.jsonc", "http://myproxy:8080/v1")
        before = cfg.read_text()
        monkeypatch.setattr(cli, "_dial_ensure",
                            lambda **kw: pytest.fail("user URL must not spawn"))
        assert cli._fix_hivv_connections([cfg]) == []
        assert cfg.read_text() == before

    def test_unwired_global_is_wired_only_when_opencode_is_installed(
            self, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path))
        cfg = _cfg(tmp_path / ".config" / "opencode" / "opencode.jsonc", None)
        monkeypatch.setattr(cli, "_find_opencode", lambda: "/usr/bin/opencode")
        monkeypatch.setattr(cli, "_p2p_endpoint",
                            lambda **kw: (SHIM, {"how": "injected"}))
        msgs = cli._fix_hivv_connections([cfg])
        assert msgs and "hivv provider written" in msgs[0], msgs
        after = json.loads(cfg.read_text())
        assert after["providers"]["hivv"]["settings"]["baseURL"] == SHIM
        assert after["experimental"] == {"todo": True}

    def test_an_unwired_PROJECT_config_is_not_written(
            self, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path))
        cfg = _cfg(tmp_path / "proj" / "opencode.jsonc", None)
        before = cfg.read_text()
        monkeypatch.setattr(cli, "_find_opencode", lambda: "/usr/bin/opencode")
        monkeypatch.setattr(cli, "_p2p_endpoint",
                            lambda **kw: pytest.fail("project configs are the user's"))
        assert cli._fix_hivv_connections([cfg]) == []
        assert cfg.read_text() == before

    def test_unwired_without_opencode_installed_is_not_written(
            self, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path))
        cfg = _cfg(tmp_path / ".config" / "opencode" / "opencode.jsonc", None)
        before = cfg.read_text()
        monkeypatch.setattr(cli, "_find_opencode", lambda: None)
        monkeypatch.setattr(cli, "_p2p_endpoint",
                            lambda **kw: pytest.fail("no client, no config"))
        assert cli._fix_hivv_connections([cfg]) == []
        assert cfg.read_text() == before


# ── 3. INVENTORY ───────────────────────────────────────────────────────────
class TestClientInventory:
    def test_all_five_clients_share_one_record_shape(self):
        recs = cli._detect_client_tools()
        assert [r["id"] for r in recs] == ["opencode", "vscode", "codex",
                                           "claude", "grok"]
        need = {"id", "label", "installed", "path", "config",
                "state", "note", "fix"}
        assert all(need <= set(r) for r in recs), recs
        allowed = {"ok", "broken", "unwired", "unavailable", "missing"}
        assert all(r["state"] in allowed for r in recs), recs

    def test_detection_writes_nothing_and_installs_nothing(
            self, tmp_path, monkeypatch):
        """Detection is READ-ONLY: no file appears under a fresh HOME."""
        monkeypatch.setenv("HOME", str(tmp_path))
        monkeypatch.setattr(cli, "_find_opencode", lambda: None)
        monkeypatch.setattr(cli.shutil, "which", lambda n: None)
        before = sorted(str(p) for p in tmp_path.rglob("*"))
        recs = cli._detect_client_tools()
        assert all(r["state"] == "missing" for r in recs), recs
        assert sorted(str(p) for p in tmp_path.rglob("*")) == before

    def test_an_installed_tool_with_no_config_names_the_next_command(
            self, tmp_path, monkeypatch):
        monkeypatch.setenv("HOME", str(tmp_path))
        monkeypatch.setattr(cli, "_find_opencode", lambda: "/usr/bin/opencode")
        monkeypatch.setattr(cli, "_hivv_connection_state", lambda paths=None: [])
        rec = next(r for r in cli._detect_client_tools()
                   if r["id"] == "opencode")
        assert rec["state"] == "unwired"
        assert "setup opencode" in rec["fix"]

    def test_a_broken_endpoint_is_reported_as_broken(
            self, tmp_path, monkeypatch):
        monkeypatch.setattr(cli, "_find_opencode", lambda: "/usr/bin/opencode")
        monkeypatch.setattr(cli, "_hivv_connection_state",
                            lambda paths=None: [{"path": "/x/opencode.jsonc",
                                                 "base_url": SHIM,
                                                 "state": "stale",
                                                 "note": "dial is OFF",
                                                 "fix": "hivv dial on"}])
        rec = next(r for r in cli._detect_client_tools()
                   if r["id"] == "opencode")
        assert rec["state"] == "broken"
        assert "dial is OFF" in rec["note"]
        assert rec["fix"] == "hivv dial on"


# ── 4. CLI: hivv setup <tool> ──────────────────────────────────────────────
class TestSetupToolCli:
    @pytest.mark.parametrize("tool", ["opencode", "vscode", "codex",
                                      "claude", "grok"])
    def test_each_tool_plan_parses(self, tool):
        ns = cli.build_parser().parse_args(["setup", tool])
        assert ns.plan == tool, ns

    def test_cmd_setup_dispatches_every_tool(self, monkeypatch):
        seen = []
        monkeypatch.setattr(cli, "cmd_setup_tool",
                            lambda args, tool: seen.append(tool))
        for tool in ("opencode", "vscode", "codex", "claude", "grok"):
            cli.cmd_setup(cli.build_parser().parse_args(["setup", tool]))
        assert seen == ["opencode", "vscode", "codex", "claude", "grok"]

    def test_an_unknown_plan_still_dies_and_names_the_tools(self, capsys):
        with pytest.raises(SystemExit):
            cli.cmd_setup(cli.build_parser().parse_args(["setup", "nope"]))
        cap = capsys.readouterr()
        text = cap.out + cap.err
        assert "unknown setup" in text
        assert "setup opencode" in text

    def test_dry_run_writes_nothing_and_never_starts_the_shim(
            self, tmp_path, monkeypatch, capsys):
        monkeypatch.setenv("HOME", str(tmp_path))
        monkeypatch.setattr(cli, "_find_opencode", lambda: "/usr/bin/opencode")
        monkeypatch.setattr(cli, "_hivv_connection_state", lambda paths=None: [])
        monkeypatch.setattr(cli, "_p2p_endpoint",
                            lambda **kw: pytest.fail("dry-run must not spawn"))
        ns = cli.build_parser().parse_args(["setup", "opencode",
                                            "--dry-run", "--json"])
        cli.cmd_setup_tool(ns, "opencode")
        out = capsys.readouterr().out
        assert "would write" in out
        assert not (tmp_path / ".config" / "opencode" / "opencode.jsonc").exists()

    def test_json_carries_the_record_and_the_actions(
            self, capsys, monkeypatch):
        """The JSON door is what a script reads — so it asserts the SHAPE,
        not whether this box happens to have Claude on it.

        The real detector was doing the deciding: a CI runner has no
        Claude, `_detect_client_tools()` returned `state: "missing"`, the
        command took its early return and printed `actions: []` — the
        assertion failed there while passing on every dev box that does
        have it. Detection is injected; the payload under test is the
        real one."""
        monkeypatch.setattr(cli, "_detect_client_tools", lambda: [
            {"id": "claude", "label": "Claude Code", "state": "ok",
             "note": "pointed at hivv (fixture)"}])
        ns = cli.build_parser().parse_args(["setup", "claude", "--json"])
        cli.cmd_setup_tool(ns, "claude")
        payload = json.loads(capsys.readouterr().out)
        assert payload["tool"] == "claude"
        assert payload["record"]["id"] == "claude"
        assert payload["actions"], payload

    def test_json_for_a_missing_tool_carries_empty_actions(
            self, capsys, monkeypatch):
        """The OTHER half of that door, pinned: not installed ⇒ empty
        `actions` and the record says so — never a half-configured
        answer. A script branches on exactly this difference."""
        monkeypatch.setattr(cli, "_detect_client_tools", lambda: [
            {"id": "claude", "label": "Claude Code", "state": "missing",
             "fix": "https://claude.ai/code"}])
        ns = cli.build_parser().parse_args(["setup", "claude", "--json"])
        cli.cmd_setup_tool(ns, "claude")
        payload = json.loads(capsys.readouterr().out)
        assert payload["tool"] == "claude"
        assert payload["record"]["state"] == "missing"
        assert payload["actions"] == []

    def test_a_missing_tool_is_reported_never_configured(
            self, tmp_path, monkeypatch, capsys):
        monkeypatch.setenv("HOME", str(tmp_path))
        monkeypatch.setattr(cli, "_find_opencode", lambda: None)
        monkeypatch.setattr(cli.shutil, "which", lambda n: None)
        ns = cli.build_parser().parse_args(["setup", "opencode"])
        cli.cmd_setup_tool(ns, "opencode")
        out = capsys.readouterr().out
        assert "not installed" in out
        assert "install:" in out
        assert not (tmp_path / ".config" / "opencode" / "opencode.jsonc").exists()


# ── 5. CLI: doctor, status, nag, tips, help ────────────────────────────────
class TestSurfaces:
    SRC = CLI.read_text(encoding="utf-8")

    def test_doctor_has_the_clients_section_and_calls_it(self):
        assert "def _doctor_clients_section" in self.SRC
        # called DIRECTLY after the keys section, where the opencode config
        # check already lives
        assert "_doctor_keys_section()\n    _doctor_clients_section()" in self.SRC

    def test_doctor_fix_repairs_the_connections_first(self):
        i = self.SRC.index('if getattr(args, "fix", False):')
        window = self.SRC[i:i + 2500]
        assert "_conn_fixes = _fix_hivv_connections()" in window

    def test_the_fix_helper_is_module_level(self):
        # a nested def caused a NameError exactly when repairing once
        # (_fix_llm_script's comment) — the same rule binds here.
        assert "\ndef _fix_hivv_connections(" in self.SRC

    def test_bare_hivv_carries_the_nag(self):
        assert "def _nag_if_connection_broken" in self.SRC
        assert self.SRC.count("_nag_if_connection_broken()") >= 1
        # and it is actually CALLED from _print_root_help
        help_body = self.SRC.split("def _print_root_help(")[1]
        assert "_nag_if_connection_broken()" in help_body

    def test_the_tip_table_matches_the_real_error_text(self):
        tips = cli._tips_for("fetch failed: connect ECONNREFUSED 127.0.0.1:3911")
        assert any("dial on" in t for t in tips), tips
        assert any("doctor --fix" in t for t in tips), tips

    def test_status_carries_the_broken_endpoint_as_an_issue(self):
        assert "OpenCode points at a dead hivv endpoint" in self.SRC
        assert "OpenCode points at the dial shim but" in self.SRC

    def test_up_answers_the_you_good_question_honestly(self):
        """"hivv up" says the hub is reachable — and must also say when THIS
        box's OpenCode cannot reach that hub at all."""
        i = self.SRC.index("def cmd_up(")
        window = self.SRC[i:i + 3000]
        assert "_hivv_connection_state()" in window
        assert "client   {first.get('path')}" in window

    def test_the_nag_fires_only_when_something_is_broken(
            self, tmp_path, monkeypatch, capsys):
        hub_cfg = _cfg(tmp_path / "hub.jsonc", HUBV1)
        monkeypatch.setattr(cli, "_opencode_config_candidates",
                            lambda: [hub_cfg])
        cli._nag_if_connection_broken()
        assert capsys.readouterr().err == "", "a healthy config must be silent"

        shim_cfg = _cfg(tmp_path / "shim.jsonc", SHIM)
        cli._dial_off_marker().write_text("")
        monkeypatch.setattr(cli, "_dial_health", lambda *a, **k: None)
        monkeypatch.setattr(cli, "_opencode_config_candidates",
                            lambda: [shim_cfg])
        cli._nag_if_connection_broken()
        err = capsys.readouterr().err
        assert "dial off" in err, "the stale case must say WHY (opted out)"
        assert "hivv dial on" in err

    def test_the_help_text_names_the_tool_plans(self):
        assert "setup <tool>    detect + wire ONE client" in self.SRC
        assert "client to wire: opencode | vscode | codex" in self.SRC


# ── 6. setup auto: the connection step ─────────────────────────────────────
class TestSetupAutoConnectionStep:
    SRC = CLI.read_text(encoding="utf-8")

    def _probe(self, **over):
        """A box where everything is already fine — override to break one."""
        cfg = Path(tempfile.mkdtemp(prefix="hivv-conn-cfg-")) / "opencode.jsonc"
        cfg.write_text("{}")
        base = {"python3": True, "downloader": True, "agent_running": True,
                "local_llm": [{"port": 8080, "model": "m"}],
                "llm_runtimes": [{"name": "llama.cpp"}],
                "opencode": True, "opencode_cfg": cfg,
                "volunteer": True, "tools_up": True, "firewall": True,
                "hub_reachable": True, "connections": []}
        base.update(over)
        return base

    @staticmethod
    def _recorder():
        ran = []
        return ran, (lambda sid, *a, **k: ran.append(sid))

    def test_the_probe_carries_the_connection_state(self):
        body = (self.SRC.split("def _setup_auto_probe(")[1]
                .split("def _setup_auto(")[0])
        assert "_hivv_connection_state()" in body

    def test_the_step_reads_the_probe_and_never_reprobes(self):
        """THE CANARY. test_setup_auto's injection seam depends on it."""
        body = (self.SRC.split("def _setup_auto(")[1]
                .split("def cmd_setup_auto")[0])
        assert "_hivv_connection_state(" not in body, (
            "a direct re-probe inside _setup_auto breaks the injection seam")
        assert '_run("connection", _fix_hivv_connections)' in body

    def test_a_broken_connection_is_repaired_by_a_safe_step(self):
        ran, do = self._recorder()
        steps = cli._setup_auto(
            yes=False,
            probe=self._probe(connections=[{"state": "dead", "path": "/x",
                                            "base_url": SHIM}]),
            do=do, check=lambda name: True)
        assert "connection" in ran, "the repair did not run through the seam"
        conn = [s for s in steps if s["id"] == "connection"]
        assert conn, steps
        assert conn[0]["kind"] == "safe"
        assert conn[0]["state"] == "fixed"

    def test_a_live_connection_is_reported_ok(self):
        ran, do = self._recorder()
        steps = cli._setup_auto(
            yes=False,
            probe=self._probe(connections=[
                {"state": "shim", "note": "P2P via the local dial shim"}]),
            do=do, check=lambda name: True)
        conn = [s for s in steps if s["id"] == "connection"]
        assert conn and conn[0]["state"] == "ok", steps
        assert "connection" not in ran, "nothing needed repairing"

    def test_without_opencode_there_is_nothing_to_connect(self):
        steps = cli._setup_auto(yes=False,
                                probe=self._probe(opencode=False),
                                do=lambda *a, **k: None,
                                check=lambda name: True)
        conn = [s for s in steps if s["id"] == "connection"]
        assert conn and conn[0]["state"] == "ok"
        assert "not installed" in conn[0]["note"]

    def test_a_probe_that_did_not_look_adds_no_step(self):
        probe = self._probe()
        probe.pop("connections")
        steps = cli._setup_auto(yes=False, probe=probe,
                                do=lambda *a, **k: None,
                                check=lambda name: True)
        assert [s for s in steps if s["id"] == "connection"] == []
