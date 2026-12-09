#!/usr/bin/env python3
"""Regression tests: install SCOPE — user-only vs system-wide, asked not assumed.

THE FAILURE THIS GUARDS AGAINST
───────────────────────────────
The installers hard-coded ONE answer to "where should this live?".

  * scripts/setup-local.sh and scripts/setup-local.ps1 wrote the CLI to
    the invoking user's home with no question at all — a shared machine
    got a `hivv` command only the person who ran setup could use.
  * `hivv llm setup` ALWAYS wrote a systemd USER unit, so the model came
    up only when THAT user logged in. On a headless box that means the LLM
    is dead after every reboot until somebody SSHes in — and a 2 GB GGUF
    was downloaded once per account instead of once per machine.
  * `_llm_boot_probe` called EVERY system-scope unit `foreign` and
    refused to touch it. That was right while hivv only wrote user units;
    it would have made a system-wide install unmanageable from its own CLI.

THE CONTRACT
────────────
  1. ASK. Install scope and LLM scope are the user's decision — never
     silently chosen. (Same law as setup.sh's original STEP 0.)
  2. A piped/CI/-Check run takes the DEFAULT silently and never hangs.
  3. `--scope system` refuses loudly when it cannot deliver: it writes
     outside $HOME so it needs elevation, and the machine-boot half needs
     systemd. No half-install, no invented service manager.
  4. A system unit HIVV WROTE is recognised by its marker; a system unit
     somebody else wrote stays `foreign` and is never touched.
  5. Scope is read from the unit FILE, not from a setting — so
     `hivv llm status` looks at the tree that is actually installed.

Run:
    python3 -m pytest tests/test_install_scope.py -q
    python3 tests/test_install_scope.py
"""

from __future__ import annotations

import ast
import importlib.util
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "public_html" / "hivv-cli.py"
SETUP = ROOT / "setup.sh"
SETUP_LOCAL = ROOT / "scripts" / "setup-local.sh"
SETUP_PS1 = ROOT / "scripts" / "setup-local.ps1"
DEPS = ROOT / "scripts" / "lib" / "deps.sh"


def _load_cli():
    """Import the CLI module WITHOUT running main()."""
    spec = importlib.util.spec_from_file_location("hivv_cli_scope_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


def _read(p: Path) -> str:
    return p.read_text(encoding="utf-8", errors="replace")


# ── 1. scope plumbing ──────────────────────────────────────────────────────
class TestScopePlumbing:
    def test_scope_helpers_exist(self):
        mod = _load_cli()
        for name in ("_llm_detect_scope", "_llm_set_scope", "_llm_paths_for",
                     "_llm_ask_scope", "_llm_scope_supported", "_llm_is_root",
                     "_llm_unit_is_ours", "_llm_system_unit_file"):
            assert hasattr(mod, name), f"missing {name}()"

    def test_default_scope_is_user(self):
        """A box with no system unit must resolve to the OLD behaviour."""
        mod = _load_cli()
        env = {k: v for k, v in os.environ.items() if k != "HIVV_LLM_SCOPE"}
        os.environ.clear()
        os.environ.update(env)
        assert mod._llm_detect_scope() == "user"
        assert mod._LLM_SCOPE == "user"

    def test_env_var_overrides(self, monkeypatch):
        mod = _load_cli()
        monkeypatch.setenv("HIVV_LLM_SCOPE", "system")
        assert mod._llm_detect_scope() == "system"
        monkeypatch.setenv("HIVV_LLM_SCOPE", "user")
        assert mod._llm_detect_scope() == "user"
        # a nonsense value is NOT a scope — fall back, never crash
        monkeypatch.setenv("HIVV_LLM_SCOPE", "banana")
        assert mod._llm_detect_scope() == "user"

    def test_set_scope_moves_every_path(self, monkeypatch, tmp_path):
        """One call must rebind ALL of them, or setup builds in one tree
        and boot writes a unit pointing at another."""
        mod = _load_cli()
        root = str(tmp_path / "varlib")
        monkeypatch.setattr(mod, "_LLM_SYSTEM_ROOT", root)
        monkeypatch.setattr(mod, "_LLM_HOME", str(tmp_path / "home"))
        mod._llm_set_scope("system")
        try:
            assert mod._LLAMA_CPP_DIR.startswith(root)
            assert mod._LLAMA_CPP_MODELS.startswith(root)
            assert mod._MODELS_INDEX.startswith(root)
            assert mod._LLM_CONFIG_FILE.startswith(root)
            assert mod._LLM_SCOPE == "system"
            mod._llm_set_scope("user")
            assert mod._LLAMA_CPP_DIR.startswith(str(tmp_path / "home"))
            assert mod._LLM_SCOPE == "user"
        finally:
            mod._llm_set_scope("user")

    def test_system_root_is_platform_appropriate(self):
        mod = _load_cli()
        r = mod._LLM_SYSTEM_ROOT
        if sys.platform == "win32":
            assert "ProgramData" in r
        elif sys.platform == "darwin":
            assert r.startswith("/Library/")
        else:
            assert r == "/var/lib/hivv"

    def test_system_unit_dir_is_overridable(self):
        """A test must be able to point at a temp dir — a suite that writes
        real /etc unit files is a suite running with root."""
        mod = _load_cli()
        assert mod._LLM_SYSTEM_UNIT_DIR
        assert "HIVV_SYSTEM_UNIT_DIR" in _read(CLI)

    def test_scope_paths_differ_per_scope(self, monkeypatch, tmp_path):
        mod = _load_cli()
        monkeypatch.setattr(mod, "_LLM_SYSTEM_ROOT", str(tmp_path / "shared"))
        monkeypatch.setattr(mod, "_LLM_HOME", str(tmp_path / "mine"))
        u = mod._llm_paths_for("user")
        s = mod._llm_paths_for("system")
        assert u[0] != s[0], "user and system must not share a tree"
        assert s[0].startswith(str(tmp_path / "shared"))
        assert u[0].startswith(str(tmp_path / "mine"))


# ── 2. asking (and NEVER hanging) ──────────────────────────────────────────
class TestAskingNeverHangs:
    def test_non_tty_takes_the_default(self, monkeypatch, capsys):
        mod = _load_cli()
        monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: False)
        assert mod._llm_ask_scope(None) == "user"

    def test_yes_takes_the_default_without_asking(self, monkeypatch, capsys):
        """--yes must not grow a prompt: a scripted install that stops for
        a keyboard is a scripted install that hangs in CI."""
        mod = _load_cli()
        monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: True)
        assert mod._llm_ask_scope(None, yes=True) == "user"
        assert "Where should the model live" not in capsys.readouterr().out

    def test_explicit_flag_wins_and_is_applied(self, monkeypatch):
        mod = _load_cli()
        # system needs elevation — fake it, this test is about the FLAG
        # winning over detection, not about the privilege check.
        monkeypatch.setattr(mod, "_llm_is_root", lambda: True)
        assert mod._llm_ask_scope("system") == "system"
        assert mod._LLM_SCOPE == "system"
        assert mod._llm_ask_scope("user") == "user"
        assert mod._LLM_SCOPE == "user"

    def test_unknown_scope_refuses(self, monkeypatch):
        mod = _load_cli()
        with pytest.raises(SystemExit):
            mod._llm_ask_scope("banana")

    def test_detected_system_is_not_re_offered(self, monkeypatch, capsys):
        """A box already set up system-wide must never be asked again —
        answering 1 there would silently downgrade a shared install."""
        mod = _load_cli()
        monkeypatch.setattr(mod, "_llm_detect_scope", lambda: "system")
        monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: True)
        assert mod._llm_ask_scope(None) == "system"
        assert "Where should the model live" not in capsys.readouterr().out

    # The scope MENU is Linux-only BY DESIGN: system scope needs systemd,
    # and AGENTS documents the call — "the menu is only OFFERED on Linux,
    # where it can deliver the whole promise". `_llm_ask_scope` returns
    # early on anything else, so these two assertions have never been
    # satisfiable on a Mac (they only ever ran on the ubuntu leg).
    @staticmethod
    def _need_linux():
        if not sys.platform.startswith("linux"):
            pytest.skip("the scope menu is Linux-only by design — system scope needs systemd")

    def test_menu_offers_both_choices(self, monkeypatch, capsys):
        self._need_linux()
        mod = _load_cli()
        monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: True)
        monkeypatch.setattr(mod, "_llm_detect_scope", lambda: "user")
        monkeypatch.setattr("builtins.input", lambda _: "1")
        assert mod._llm_ask_scope(None) == "user"
        out = capsys.readouterr().out
        assert "Where should the model live" in out
        assert "Just for me" in out and "System-wide" in out

    def test_menu_answer_two_selects_system(self, monkeypatch):
        self._need_linux()
        mod = _load_cli()
        monkeypatch.setattr(mod.sys.stdin, "isatty", lambda: True)
        monkeypatch.setattr(mod, "_llm_detect_scope", lambda: "user")
        monkeypatch.setattr("builtins.input", lambda _: "2")
        # answering 2 without elevation must refuse, not half-install
        if not mod._llm_is_root():
            with pytest.raises(SystemExit):
                mod._llm_ask_scope(None)
        else:
            assert mod._llm_ask_scope(None) == "system"


# ── 3. refusing what it cannot deliver ─────────────────────────────────────
class TestScopeRefusals:
    def test_user_scope_always_supported(self):
        mod = _load_cli()
        assert mod._llm_scope_supported("user") is True

    def test_system_needs_elevation(self, monkeypatch):
        mod = _load_cli()
        monkeypatch.setattr(mod, "_llm_is_root", lambda: False)
        with pytest.raises(SystemExit):
            mod._llm_scope_supported("system")
        # quiet answers the question instead of dying (menu gating)
        assert mod._llm_scope_supported("system", quiet=True) is False
        monkeypatch.setattr(mod, "_llm_is_root", lambda: True)
        assert mod._llm_scope_supported("system") is True

    def test_boot_refuses_where_there_is_no_service_manager(self, monkeypatch):
        """macOS/Windows can share files but cannot start them at boot.
        Saying so beats inventing a service manager."""
        mod = _load_cli()
        monkeypatch.setattr(mod, "_llm_is_root", lambda: True)
        monkeypatch.setattr(mod.sys, "platform", "darwin")
        with pytest.raises(SystemExit):
            mod._llm_scope_supported("system", boot=True)
        assert mod._llm_scope_supported("system", boot=True, quiet=True) is False
        # ...while the FILES half is still fine there
        assert mod._llm_scope_supported("system") is True

    def test_refusal_names_the_command_that_was_run(self, monkeypatch, capsys):
        mod = _load_cli()
        monkeypatch.setattr(mod, "_llm_is_root", lambda: False)
        with pytest.raises(SystemExit):
            mod._llm_scope_supported("system", cmd="llm boot on")
        # die() writes to STDERR — reading .out would assert against ""
        assert "llm boot on --scope system" in capsys.readouterr().err

    def test_is_root_never_raises_on_windows(self, monkeypatch):
        """os.geteuid does not exist on Windows — an inline euid test there
        is an AttributeError, not a verdict."""
        mod = _load_cli()
        monkeypatch.setattr(mod.sys, "platform", "win32")
        monkeypatch.delattr(mod.os, "geteuid", raising=False)
        assert isinstance(mod._llm_is_root(), bool)

    def test_cli_source_never_calls_geteuid_inline_for_scope(self):
        """Every privilege check goes through _llm_is_root()."""
        src = _read(CLI)
        body = src.split("def _llm_boot_enable_system(")[1].split("\ndef ")[0]
        assert "os.geteuid()" not in body, (
            "use _llm_is_root() — os.geteuid does not exist on Windows")


# ── 4. the system unit ─────────────────────────────────────────────────────
@pytest.mark.skipif(not sys.platform.startswith("linux"),
                    reason="systemd unit tests are linux-only")
class TestSystemUnit:
    @staticmethod
    def _fake_root(monkeypatch, tmp_path):
        """A temp unit dir + a fake root + stubbed systemctl. No real /etc,
        no real useradd, no real systemd is touched."""
        mod = _load_cli()
        unitdir = tmp_path / "units"
        unitdir.mkdir()
        root = tmp_path / "varlib"
        root.mkdir()
        monkeypatch.setattr(mod, "_LLM_SYSTEM_UNIT_DIR", str(unitdir))
        monkeypatch.setattr(mod, "_LLM_SYSTEM_ROOT", str(root))
        monkeypatch.setattr(mod, "_LLM_IS_ROOT_OVERRIDE", None, raising=False)
        monkeypatch.setattr(mod, "_llm_is_root", lambda: True)
        monkeypatch.setattr(mod, "_LLM_SYSTEM_USER", "nobody")
        calls = []
        monkeypatch.setattr(mod, "_systemctl",
                            lambda sc, ac, u="": calls.append((sc, ac, u)) or 0)
        monkeypatch.setattr(mod, "_llm_alive_port", lambda p: True)
        monkeypatch.setattr(mod, "_llm_user_exists", lambda n: True)
        # No PER-USER unit on this fixture's box: the two-units-one-port
        # guard would otherwise read THIS machine's real user unit and
        # refuse, failing the test for a reason unrelated to it.
        def _fake_run(cmd, **kw):
            class R: returncode, stdout, stderr = 1, "not-found\n", ""
            if isinstance(cmd, list) and "is-enabled" in cmd and "--user" in cmd:
                return R()
            class Ok: returncode, stdout, stderr = 0, "", ""
            return Ok()
        monkeypatch.setattr(mod.subprocess, "run", _fake_run)

        info = mod._GGUF_MODELS["gemma-4:e2b"]
        mdir = root / "llama.cpp" / "models"
        bdir = root / "llama.cpp" / "build" / "bin"
        mdir.mkdir(parents=True)
        bdir.mkdir(parents=True)
        (mdir / info["file"]).write_bytes(b"x" * 1024)
        srv = bdir / "llama-server"
        srv.write_text("#!/bin/sh\n")
        srv.chmod(0o755)
        monkeypatch.setattr(mod, "_LLAMA_CPP_DIR", str(root / "llama.cpp"))
        monkeypatch.setattr(mod, "_LLAMA_CPP_BIN", str(bdir))
        monkeypatch.setattr(mod, "_LLAMA_CPP_MODELS", str(mdir))
        return mod, unitdir, calls

    def test_unit_carries_the_marker_and_runs_unprivileged(
            self, monkeypatch, tmp_path):
        mod, unitdir, calls = self._fake_root(monkeypatch, tmp_path)
        ok, msg = mod._llm_boot_enable_system(
            "gemma-4:e2b", 8080, "127.0.0.1", 4096)
        assert ok, msg
        txt = (unitdir / "llama.service").read_text()
        assert mod._LLM_UNIT_MARKER in txt, "the marker is how we tell ours from theirs"
        assert "User=nobody" in txt, "a model server must not run as root"
        assert "WantedBy=multi-user.target" in txt, "multi-user = starts at boot"
        assert "default.target" not in txt, "that is the USER-unit target"
        assert ("", "daemon-reload", "") in calls
        assert ("", "enable", "llama.service") in calls

    def test_probe_recognises_our_own_system_unit(self, monkeypatch, tmp_path):
        mod, unitdir, _ = self._fake_root(monkeypatch, tmp_path)
        (unitdir / "llama.service").write_text(
            "[Unit]\n" + mod._LLM_UNIT_MARKER + "\n")
        assert mod._llm_unit_is_ours(unitdir / "llama.service") is True
        assert mod._llm_detect_scope() == "system"

    def test_probe_refuses_a_foreign_system_unit(self, monkeypatch, tmp_path):
        """A system unit somebody else installed is NEVER touched."""
        mod, unitdir, _ = self._fake_root(monkeypatch, tmp_path)
        (unitdir / "llama.service").write_text(
            "[Unit]\nDescription=somebody elses llama\n")
        assert mod._llm_unit_is_ours(unitdir / "llama.service") is False
        assert mod._llm_detect_scope() == "user", (
            "a foreign unit must not be read as OUR install")

    def test_disable_removes_our_unit_only(self, monkeypatch, tmp_path):
        mod, unitdir, calls = self._fake_root(monkeypatch, tmp_path)
        up = unitdir / "llama.service"
        up.write_text(mod._LLM_UNIT_MARKER + "\n")
        ok, msg = mod._llm_boot_disable(scope="system")
        assert ok, msg
        assert not up.exists(), "a disabled-but-present unit still reports"
        assert ("", "disable", "llama.service") in calls
        assert mod._LLM_SCOPE == "user", "this box is per-user again"

    def test_disable_refuses_a_foreign_unit_without_touching_it(
            self, monkeypatch, tmp_path):
        mod, unitdir, calls = self._fake_root(monkeypatch, tmp_path)
        up = unitdir / "llama.service"
        up.write_text("Description=somebody elses llama\n")
        ok, msg = mod._llm_boot_disable(scope="system")
        assert not ok
        assert up.exists(), "we must not delete a unit we did not write"
        assert calls == [], f"no systemctl call should have happened: {calls}"

    def test_scope_is_resolved_before_config_is_read(self):
        """_llm_ask_scope() rebinds _LLM_CONFIG_FILE. If _llm_config() runs
        first, a --scope system run reads the PER-USER config and then
        writes a system unit built from someone else's settings."""
        src = _read(CLI)
        body = src.split("def cmd_llm_setup(")[1].split("\ndef ")[0]
        assert body.index("_llm_ask_scope(") < body.index("_llm_config()"), (
            "scope must be settled before the config is read")

    def test_multi_passes_the_resolved_scope_to_its_units(self):
        """--multi --scope system must not build into the SHARED tree and
        then write per-user units pointing at it."""
        body = _read(CLI).split("def cmd_llm_setup_multi(")[1].split("\ndef ")[0]
        assert "scope=_scope" in body
        assert "_scope = _LLM_SCOPE" in body, (
            "use the RESOLVED scope — args.scope is None when the menu answered")

    def test_refuses_to_race_an_enabled_per_user_unit(self, monkeypatch,
                                                      tmp_path):
        """Going per-user → system-wide must not leave BOTH enabled: at the
        next reboot they race for the bind, one loses every time, and
        systemd restart-storms it into a model that is sometimes there."""
        mod, unitdir, _ = self._fake_root(monkeypatch, tmp_path)
        # override the fixture: this box DOES have an enabled user unit
        def _user_enabled(cmd, **kw):
            class R: returncode, stdout, stderr = 0, "enabled\n", ""
            return R()
        monkeypatch.setattr(mod.subprocess, "run", _user_enabled)
        ok, msg = mod._llm_boot_enable_system(
            "gemma-4:e2b", 8080, "127.0.0.1", 4096)
        assert ok is False
        assert "fight for :8080" in msg
        assert "llm boot off" in msg, "the refusal must name the way out"
        assert not (unitdir / "llama.service").exists(), (
            "a refused install must not leave a unit behind")

    def test_missing_useradd_is_a_verdict_not_a_traceback(self, monkeypatch,
                                                          tmp_path):
        """Alpine ships adduser, not useradd. A FileNotFoundError escaping
        here would be a traceback mid-install — the exact failure this repo
        bans (see test_llm_build_tools' original contract)."""
        mod, unitdir, _ = self._fake_root(monkeypatch, tmp_path)
        monkeypatch.setattr(mod, "_llm_user_exists", lambda n: False)

        def boom(*a, **k):
            raise FileNotFoundError("useradd")
        monkeypatch.setattr(mod.subprocess, "run", boom)
        ok, msg = mod._llm_boot_enable_system(
            "gemma-4:e2b", 8080, "127.0.0.1", 4096)
        assert ok is False
        assert "service user" in msg
        assert "Traceback" not in msg

    def test_chown_failure_never_aborts_the_install(self, monkeypatch,
                                                    tmp_path):
        """World-readable perms still serve — an install must not die over
        a best-effort chown."""
        mod, unitdir, _ = self._fake_root(monkeypatch, tmp_path)
        monkeypatch.setattr(mod, "_llm_user_exists", lambda n: True)
        real_run = mod.subprocess.run

        def flaky(cmd, **kw):
            if isinstance(cmd, list) and cmd and cmd[0] == "chown":
                raise OSError("chown exploded")
            return real_run(cmd, **kw)
        monkeypatch.setattr(mod.subprocess, "run", flaky)
        ok, msg = mod._llm_boot_enable_system(
            "gemma-4:e2b", 8080, "127.0.0.1", 4096)
        assert ok, msg

    @pytest.mark.skipif(not sys.platform.startswith("linux"),
                        reason="system scope is linux-only")
    def test_shared_config_is_readable_by_the_users_it_is_shared_with(
            self, monkeypatch, tmp_path):
        """0600 on a SHARED config means every other account reads {} and
        reports 'no model configured' while the shared copy serves."""
        mod, unitdir, _ = self._fake_root(monkeypatch, tmp_path)
        mod._llm_set_scope("system")
        try:
            # a root umask can leave the DIRECTORY 0700 — the 0644 file
            # inside would still be unreachable by every other account
            os.chmod(os.path.dirname(mod._LLM_CONFIG_FILE), 0o700)
            mod._llm_config_save({"model": "gemma-4:e2b", "port": 8080})
            mode = os.stat(mod._LLM_CONFIG_FILE).st_mode & 0o777
            assert mode == 0o644, f"shared config is {oct(mode)}, not readable"
            dmode = os.stat(os.path.dirname(mod._LLM_CONFIG_FILE)).st_mode & 0o777
            assert dmode == 0o755, f"shared dir is {oct(dmode)}, unreachable"
            assert mod._llm_config().get("model") == "gemma-4:e2b"
        finally:
            mod._llm_set_scope("user")

    @pytest.mark.skipif(not sys.platform.startswith("linux"),
                        reason="system scope is linux-only")
    def test_secret_never_lands_in_the_world_readable_file(
            self, monkeypatch, tmp_path):
        """The two requirements are opposite: everyone reads the config,
        nobody but root reads the key. One file cannot be both."""
        mod, unitdir, _ = self._fake_root(monkeypatch, tmp_path)
        mod._llm_set_scope("system")
        try:
            mod._llm_config_save({"model": "gemma-4:e2b", "api_key": "sek"})
            raw = open(mod._LLM_CONFIG_FILE).read()
            assert "sek" not in raw, "api_key leaked into the shared file"
            smode = os.stat(mod._llm_secret_file()).st_mode & 0o777
            assert smode == 0o600, f"secret file is {oct(smode)}"
            # ...and it is merged back, so --api-key still reaches the unit
            assert mod._llm_config().get("api_key") == "sek"
            # the user-facing path: config --set reads merged, saves peeled.
            # A key that vanished on the next `--set port=8090` would drop
            # authentication silently on a box that had it.
            assert mod._llm_config_set(["port=8090"]) == []
            cfg = mod._llm_config()
            assert cfg.get("api_key") == "sek", "the key did not survive --set"
            assert cfg.get("port") == 8090
            assert "sek" not in open(mod._LLM_CONFIG_FILE).read()
        finally:
            mod._llm_set_scope("user")

    @pytest.mark.skipif(not sys.platform.startswith("linux"),
                        reason="system scope is linux-only")
    def test_system_setup_records_where_every_user_can_see_it(
            self, monkeypatch, tmp_path):
        """state.json is PER-USER. Recording there only means a second
        account reads its own empty state and reports no model."""
        body = _read(CLI).split("def cmd_llm_setup(")[1].split("\ndef ")[0]
        sys_branch = body.split('scope == "system" and sys.platform')[1]
        assert "_llm_config_save(" in sys_branch, (
            "system setup must write the SHARED config, not just per-user state")

    def test_systemctl_escalates_for_system_units_only(self, monkeypatch):
        """A SYSTEM unit belongs to root. Without this, 'hivv stop llm' on a
        system-wide box fails with permission denied for every non-root
        user — the install works but nothing can stop it.

        sudo -n, never a plain sudo: a password question would hang the
        agent and CI (the repo's own rule), and -n fails fast with a real rc."""
        mod = _load_cli()
        seen = []
        monkeypatch.setattr(mod, "_llm_is_root", lambda: False)
        monkeypatch.setattr(mod.shutil, "which", lambda n: "/usr/bin/sudo")
        def fake_run(cmd, **kw):
            seen.append(list(cmd))
            class R: returncode, stdout, stderr = 0, "", ""
            return R()
        monkeypatch.setattr(mod.subprocess, "run", fake_run)
        mod._systemctl("system", "stop", "llama.service")
        mod._systemctl("--user", "stop", "llama.service")
        assert seen[0][:2] == ["sudo", "-n"], seen[0]
        assert "--user" not in seen[0], "sudo must not wrap a USER unit"
        assert seen[1][0] == "systemctl" and "sudo" not in seen[1], seen[1]

    def test_unit_enabled_sees_both_scopes(self, monkeypatch):
        """A system-wide install has NO user unit. A --user-only answer
        returns False and 'hivv start llm' skips the box's actual install."""
        mod = _load_cli()
        calls = []
        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            class R: returncode, stdout, stderr = 0, "", ""
            if "--user" in cmd:
                R.returncode, R.stdout = 1, "not-found\n"
            else:
                R.stdout = "enabled\n"
            return R()
        monkeypatch.setattr(mod.subprocess, "run", fake_run)
        # The system probe is gated on OUR unit file existing (a file read,
        # not a subprocess) — say it exists, or the gate is what is tested.
        monkeypatch.setattr(mod, "_llm_unit_is_ours", lambda p: True)
        assert mod._llm_unit_enabled("llama.service") is True
        assert any("--user" in c for c in calls), "user scope must be tried"
        assert any("--user" not in c for c in calls), "system scope must be tried"

    def test_foreign_system_unit_is_not_counted_as_ours(self, monkeypatch):
        """We do not manage units we did not write — the same wall the
        probe and the disable path keep."""
        mod = _load_cli()
        calls = []
        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            class R: returncode, stdout, stderr = 1, "disabled\n", ""
            return R()
        monkeypatch.setattr(mod.subprocess, "run", fake_run)
        monkeypatch.setattr(mod, "_llm_unit_is_ours", lambda p: False)
        assert mod._llm_unit_enabled("llama.service") is False
        assert all("--user" in c for c in calls), (
            f"a foreign system unit must not be probed: {calls}")

    def test_setup_announces_system_wide(self):
        """A system-wide run must SAY so — a shared install that looks like
        a per-user one is how an operator loses track of where 2 GB went."""
        src = _read(CLI)
        assert "system-wide — ONE shared copy in" in src


# ── 5. the installers ASK ──────────────────────────────────────────────────
class TestInstallersAsk:
    def test_setup_sh_asks_llm_scope(self):
        body = _read(SETUP)
        assert "Where should the model live?" in body, (
            "setup.sh must ask where the model lives, not assume")
        assert "--scope system" in body
        assert "--scope user" in body

    def test_setup_sh_only_offers_system_where_it_works(self):
        """The menu promises machine boot, so it may only appear where
        systemd can deliver it."""
        body = _read(SETUP)
        assert "$(uname -s 2>/dev/null)" in body and '"Linux"' in body

    def test_setup_local_sh_asks_install_scope(self):
        body = _read(SETUP_LOCAL)
        assert "Where should HIVV be installed?" in body, (
            "setup-local.sh must ask install scope, not hardcode ~/.local")
        assert 'd_ask_choice' in body

    def test_setup_local_sh_asks_llm_scope(self):
        body = _read(SETUP_LOCAL)
        assert "Where should the model live?" in body
        assert "--scope system" in body

    def test_setup_local_sh_system_prefix_is_escalated(self):
        body = _read(SETUP_LOCAL)
        assert 'CLI_PREFIX="/usr/local"' in body
        assert "d_install_cli \"$CLI_PREFIX\" \"$CLI_USE_SUDO\"" in body, (
            "the sudo flag must be PASSED to d_install_cli, not hardcoded 0")

    def test_setup_local_sh_degrades_instead_of_dying(self):
        """Declined sudo → user-local install, never a half-done one."""
        body = _read(SETUP_LOCAL)
        assert "Administrator access was declined — installing for you only" in body

    def test_ps1_asks_install_scope(self):
        body = _read(SETUP_PS1)
        assert "Where should HIVV be installed?" in body
        assert "Read-Choice" in body

    def test_ps1_asks_llm_scope(self):
        body = _read(SETUP_PS1)
        assert "Where should the model live?" in body
        assert "--scope" in body

    def test_ps1_system_scope_writes_the_machine_path(self):
        """System-wide that only edits YOUR path is not system-wide."""
        body = _read(SETUP_PS1)
        assert "'Machine'" in body
        assert "$pathScope" in body

    def test_ps1_variable_names_do_not_collide(self):
        """PowerShell variables are case-insensitive — a local $Py would
        silently overwrite the $py resolved in step 3."""
        body = _read(SETUP_PS1)
        assert "$LlmPy" in body
        assert "$ScopeLabel" in body

    def test_both_shell_installers_gate_on_a_tty(self):
        """d_ask_choice already returns the default with no TTY; the outer
        -Check guard must exist too, or --check grows a prompt."""
        for p in (SETUP, SETUP_LOCAL):
            body = _read(p)
            assert "d_ask_choice" in body
            assert "CHECK_ONLY" in body

    def test_deps_still_provides_the_prompt_helper(self):
        body = _read(DEPS)
        assert "d_ask_choice()" in body
        assert "[[ ! -t 0 ]]" in body, (
            "a piped run must take the default, never hang")


# ── 6. the help text tells the truth ───────────────────────────────────────
class TestHelpText:
    def test_llm_setup_usage_mentions_scope(self):
        src = _read(CLI)
        assert "--scope user|system" in src

    def test_llm_boot_help_mentions_scope(self):
        src = _read(CLI)
        assert "hivv llm boot [on|off|status] [--scope user|system]" in src

    def test_scope_flags_are_declared_in_the_parser(self):
        mod = _load_cli()
        p = mod.build_parser()
        a = p.parse_args(["llm", "setup", "--scope", "system"])
        assert a.scope == "system"
        b = p.parse_args(["llm", "boot", "on", "--scope", "system"])
        assert b.scope == "system"
        c = p.parse_args(["llm", "setup"])
        assert c.scope is None, "no flag = ask (or take the default)"


class TestPullRegistersAnExistingFile:
    """A file already on disk must be REGISTERED, not merely found.

    ezra (2026-12-08): qwen3:0.6b was answering on :8080 and listed by
    `hivv nodes`, yet `hivv llm detect` reported the box had NO models at
    all — `pull-gguf`'s "already downloaded" path returned without ever
    writing the index. This is not an exotic state: it is the hand-off
    recipe's own step ("copy an existing build+model into place instead of
    recompiling"), so every box set up that way was blind, and a `sudo
    pull` that wrote the index into /root went blind for the same reason.
    """

    @staticmethod
    def _preseeded(monkeypatch, tmp_path):
        mod = _load_cli()
        mdir = tmp_path / "models"
        mdir.mkdir()
        info = mod._GGUF_MODELS["qwen3:0.6b"]
        (mdir / info["file"]).write_bytes(b"GGUF" + b"\0" * 32)
        idx = tmp_path / "models-index.json"
        monkeypatch.setattr(mod, "_LLAMA_CPP_MODELS", str(mdir))
        monkeypatch.setattr(mod, "_MODELS_INDEX", str(idx))
        monkeypatch.setattr(mod, "_llm_hand_back", lambda *a, **k: None)
        monkeypatch.setattr(mod, "_llm_next_after_pull", lambda *a, **k: None)
        return mod, idx, info

    def test_a_preseeded_gguf_is_written_to_the_index(self, monkeypatch,
                                                      tmp_path):
        mod, idx, info = self._preseeded(monkeypatch, tmp_path)
        mod.cmd_llm_pull_gguf(mod._ArgNamespace(model="qwen3:0.6b"))
        saved = mod.json.loads(idx.read_text())
        assert "qwen3:0.6b" in saved, "a model already on disk must be registered"
        assert saved["qwen3:0.6b"]["file"] == info["file"]
        assert saved["qwen3:0.6b"]["repo"] == info["repo"]

    def test_the_registered_entry_carries_the_download_url(self, monkeypatch,
                                                           tmp_path):
        mod, idx, info = self._preseeded(monkeypatch, tmp_path)
        mod.cmd_llm_pull_gguf(mod._ArgNamespace(model="qwen3:0.6b"))
        entry = mod.json.loads(idx.read_text())["qwen3:0.6b"]
        assert entry["url"].endswith("/" + info["file"]), entry["url"]
        assert entry["size_gb"] == info["size_gb"]

    def test_a_preseeded_gguf_does_not_reach_for_the_network(self, monkeypatch,
                                                             tmp_path):
        """Pre-seeded means SKIP the download entirely — no subprocess at all."""
        mod, idx, info = self._preseeded(monkeypatch, tmp_path)
        calls = []
        monkeypatch.setattr(mod.subprocess, "call",
                            lambda *a, **k: calls.append(a) or 0)
        monkeypatch.setattr(mod.subprocess, "run",
                            lambda *a, **k: calls.append(a) or None)
        mod.cmd_llm_pull_gguf(mod._ArgNamespace(model="qwen3:0.6b"))
        assert calls == [], f"a file already on disk must not be re-fetched: {calls}"
        assert "qwen3:0.6b" in mod.json.loads(idx.read_text())


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
