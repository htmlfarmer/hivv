"""The install must leave you ABLE to run `hivv` — and SAY SO (2026-12-03).

asher's High Sierra report, verbatim: the installer printed "✓ you're
live", then stopped dead at "→ joining the hive"; `hivv` → "command not
found" both immediately AND after a fresh login; the preflight lied
(false doctor PASS, false hub-health FAIL, empty python version, "no
systemd" on a Mac); and NOTHING on screen said what to type next.

Four bugs, each pinned here — three by BEHAVIOUR (the real code, run in
a sandbox), the rest by source shape where the platform (PowerShell)
cannot run on this box:
 1. the join-proof assignment killed the script under `set -o pipefail`
    (grep exits 1 while the agent has not registered yet)
 2. PATH was persisted ONLY under --yes, and only into ONE rc file —
    bash login shells (macOS Terminal, ssh) read .bash_profile/.profile,
    NEVER .bashrc — so interactive installs saved nothing, ever
 3. no next command was printed after an install
 4. python2.7 passed `command -v python` (version gated only in the
    preflight — which itself used py2-incompatible probes), so the
    LaunchAgent crash-looped on py3 syntax
"""

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
INSTALLER = REPO / "public_html" / "install-hivv.sh"
WRAPPER = REPO / "public_html" / "hivv"
CMD = REPO / "public_html" / "hivv.cmd"
PS1 = REPO / "public_html" / "install-hivv.ps1"
DEPS = REPO / "scripts" / "lib" / "deps.sh"
SETUP = REPO / "setup.sh"
SETUP_LOCAL = REPO / "scripts" / "setup-local.sh"


def _sh(script, env=None):
    """Run a bash snippet with a controlled environment (no network, no
    real $HOME — every test hermetically owns its own fake home)."""
    return subprocess.run(["bash", "-c", script], capture_output=True,
                          text=True, env=env)


def _bash():
    return shutil.which("bash") or "/bin/bash"


# ── 1. the join-proof must survive an agent that has not registered ──────
class TestJoinProofCannotKillTheInstall:
    """The observed death: output stopped at "→ joining the hive".

    HIVV_JOINED=$(… | grep …) returns 1 while the agent has not yet put a
    node_id in the healthcheck payload; under the installer's
    `set -euo pipefail` that assignment failed and killed the WHOLE
    script — no success card, no PATH save, no next step.
    """

    @staticmethod
    def _line():
        for line in INSTALLER.read_text(encoding="utf-8").splitlines():
            if line.strip().startswith("HIVV_JOINED=$("):
                return line
        raise AssertionError("HIVV_JOINED assignment not found in the installer")

    def test_shipped_line_survives_set_e_with_no_node_id(self):
        script = 'set -euo pipefail\nHC_OUT=""\n' + self._line() + '\necho SURVIVED\n'
        r = _sh(script)
        assert r.returncode == 0, r.stderr
        assert "SURVIVED" in r.stdout

    def test_canary_the_unguarded_line_still_dies(self):
        # Prove THIS test bites: without the guard the exact same line
        # exits non-zero under the same shell options (the 2026-12-03 bug).
        line = self._line()
        assert " || true" in line, "the shipped join line must carry the guard"
        script = ('set -euo pipefail\nHC_OUT=""\n'
                  + line.replace(" || true", "") + '\necho SURVIVED\n')
        r = _sh(script)
        assert r.returncode != 0, "the unguarded line must still die — canary"
        assert "SURVIVED" not in r.stdout


# ── 2. PATH is persisted for EVERY install, into every rc the shell reads ─
def _path_block():
    """The installer's PATH-persist code, sliced out and run standalone."""
    src = INSTALLER.read_text(encoding="utf-8")
    # same marker as test_installer_path: the comment leads the block, and
    # the variable inits (RC_FILE/RC_SOURCE/…) sit right under it — slicing
    # at NEEDS_PATH=0 would orphan them and trip set -u.
    start = src.index("# Detect rc file FIRST")
    end = src.index("configure ollama to listen")
    assert start < end, "PATH block markers out of order"
    return src[start:end]


class TestPathIsPersistedForEveryInstall:
    def _run(self, tmp_path, shell, no_path="0"):
        home = tmp_path / "home"
        home.mkdir(exist_ok=True)
        bin_dir = home / ".local" / "bin"
        env = dict(os.environ)
        env.update(HOME=str(home), SHELL=shell, BIN_DIR=str(bin_dir),
                   NO_PATH=no_path, PATH="/usr/bin:/bin")
        script = "set -euo pipefail\n" + _path_block() + "\necho BLOCK_OK\n"
        r = _sh(script, env=env)
        return r, home, bin_dir

    def test_bash_writes_interactive_and_login_rc(self, tmp_path):
        # macOS Terminal/ssh run LOGIN bash: .bash_profile/.profile, never
        # .bashrc alone — writing only .bashrc is why re-login changed nothing.
        r, home, bin_dir = self._run(tmp_path, "/bin/bash")
        assert r.returncode == 0, r.stderr
        assert "BLOCK_OK" in r.stdout
        rc = home / ".bashrc"
        assert rc.is_file(), ".bashrc (interactive shells) missing"
        assert f'export PATH="{bin_dir}:$PATH"' in rc.read_text()
        login = home / ".bash_profile"   # none existed in the fake home → created
        assert login.is_file(), "login profile (macOS Terminal/ssh) missing"
        assert f'export PATH="{bin_dir}:$PATH"' in login.read_text()

    def test_bash_appends_to_the_profile_that_exists_without_shadowing_it(self, tmp_path):
        # If .profile exists, login bash reads IT — creating .bash_profile
        # would shadow it and silently drop the user's other profile content.
        home = tmp_path / "home"
        home.mkdir()
        (home / ".profile").write_text("# my own stuff\n", encoding="utf-8")
        r, home, bin_dir = self._run(tmp_path, "/bin/bash")
        assert r.returncode == 0, r.stderr
        assert f'export PATH="{bin_dir}:$PATH"' in (home / ".profile").read_text()
        assert not (home / ".bash_profile").exists(), "must not shadow .profile"
        assert (home / ".bashrc").is_file()

    def test_zsh_writes_zshrc(self, tmp_path):
        r, home, bin_dir = self._run(tmp_path, "/bin/zsh")
        assert r.returncode == 0, r.stderr
        assert f'export PATH="{bin_dir}:$PATH"' in (home / ".zshrc").read_text()

    def test_fish_gets_fish_syntax_not_export(self, tmp_path):
        # fish cannot parse `export PATH=…` — the old installer's line
        # would error on every fish startup.
        r, home, bin_dir = self._run(tmp_path, "/bin/fish")
        assert r.returncode == 0, r.stderr
        text = (home / ".config" / "fish" / "config.fish").read_text()
        assert "set -gx PATH" in text, text
        assert "export PATH" not in text, "bash syntax must not land in fish"

    def test_the_write_is_idempotent(self, tmp_path):
        r, home, bin_dir = self._run(tmp_path, "/bin/bash")
        assert r.returncode == 0, r.stderr
        r, _, _ = self._run(tmp_path, "/bin/bash")   # second run, same home
        assert r.returncode == 0, r.stderr
        assert (home / ".bashrc").read_text().count("export PATH") == 1

    def test_no_path_flag_writes_nothing(self, tmp_path):
        r, home, _ = self._run(tmp_path, "/bin/bash", no_path="1")
        assert r.returncode == 0, r.stderr
        assert not (home / ".bashrc").exists()

    def test_the_write_runs_before_the_success_card(self):
        # ordering is the contract: PATH must be saved BEFORE anything can
        # kill the script or print commands the shell cannot run yet.
        src = INSTALLER.read_text(encoding="utf-8")
        assert src.index("_path_line=") < src.index("SUCCESS_BAR=")
        # the old --yes-only gate is gone — interactive installs wrote NOTHING
        assert 'elif [[ "$ASSUME_YES" -eq 1 ]] && [[ -n "$RC_FILE" ]]' not in src


# ── 3. the card says exactly what to type ────────────────────────────────
class TestTheCardSaysWhatToType:
    def test_source_line_comes_before_the_tour(self):
        src = INSTALLER.read_text(encoding="utf-8")
        i_bar = src.index("SUCCESS_BAR=")
        i_now = src.index("do this NOW")
        i_tour = src.index("how hivv works")
        assert i_bar < i_now < i_tour, "the next command must lead the card"

    def test_bare_hivv_is_the_suggested_command(self):
        # bare `hivv` prints the root help — "what can it do", answered
        src = INSTALLER.read_text(encoding="utf-8")
        assert "see everything it can do" in src
        assert "source " in src, "the source line must be printed for the current terminal"


# ── 4. python is gated on VERSION, not mere presence ─────────────────────
class TestPythonIsGatedOnVersionNotPresence:
    def test_install_path_gates_on_3_8(self):
        src = INSTALLER.read_text(encoding="utf-8")
        assert "_py_ge38" in src
        # gated on BOTH the initial pick and the post-auto-install re-check
        assert src.count("_find_python || true") >= 2, (
            "the re-check after the install ladder must be gated too")
        # the old un-gated re-pick loop is gone:
        assert 'if need "$p"; then PYTHON_BIN="$p"; break; fi' not in src

    def test_probe_is_py2_safe(self):
        # the old f-string probes printed NOTHING on Python 2.7 — the
        # report read "✓ python unknown" / "✗ python  found"
        src = INSTALLER.read_text(encoding="utf-8")
        assert '"%d.%d.%d" % sys.version_info[:3]' in src   # PY_VER display
        assert 'f"{sys.version_info.major}' not in src      # no f-string probe left

    def test_die_path_reports_what_it_found_and_stops_the_crash_loop(self):
        src = INSTALLER.read_text(encoding="utf-8")
        assert "hivv needs 3.8+" in src, "say WHICH version was found"
        # _stop_agent_if_broken: definition + the call in the die path
        assert src.count("_stop_agent_if_broken") == 2
        assert re.search(r"_stop_agent_if_broken\s*\n\s*exit 1", src), (
            "a crash-looping py2 agent must be stopped before exiting")
        # a Mac with no brew still gets the download, not a dead end
        assert "python.org/downloads" in src


# ── 5. the preflight tells the truth ─────────────────────────────────────
class TestPreflightTellsTheTruth:
    @staticmethod
    def _experiment():
        src = INSTALLER.read_text(encoding="utf-8")
        start = src.index("experiment() {")
        end = src.index("# ── arg parsing")
        assert start < end
        return src[start:end]

    def test_python_probe_runs_on_python_2(self):
        block = self._experiment()
        assert '"%d.%d" % sys.version_info[:2]' in block
        assert 'f"{sys.version_info.major}' not in block

    def test_smoke_test_is_skipped_without_a_usable_python(self):
        # the old code ran `python3 …` anyway: "command not found" matched
        # neither the doctor's failure words (false PASS) nor health's
        # "healthy" grep (false FAIL) — both appeared in asher's report
        block = self._experiment()
        assert "skipping CLI smoke test — no Python 3.8+" in block
        assert '"$py_bin" "$EXP_CLI"' in block, "use the interpreter we verified"
        assert 'python3 "$EXP_CLI"' not in block

    def test_missing_python_is_an_offer_not_a_block(self):
        block = self._experiment()
        assert "the installer will offer to install Python 3" in block

    def test_macos_gets_launchd_not_a_systemd_warning(self):
        block = self._experiment()
        assert "launchd available" in block
        assert "Darwin" in block

    def test_failure_wording_matches_the_counts(self):
        # exp_rc != 0 means FAILURES — the old text said "had warnings"
        # right under a "✗ Some checks failed" summary. (The installer's
        # comments may QUOTE the old string while explaining the fix —
        # only executable lines count.)
        src = INSTALLER.read_text(encoding="utf-8")
        assert "Some checks did NOT pass" in src
        bad = [l for l in src.splitlines()
               if "Some checks had warnings" in l and not l.lstrip().startswith("#")]
        assert not bad, f"old wording still printed: {bad}"


# ── 6. the Windows installer ─────────────────────────────────────────────
class TestWindowsInstaller:
    def test_python_gate_and_hints_before_the_die(self):
        ps1 = PS1.read_text(encoding="utf-8")
        assert "function Find-Py38" in ps1
        assert "(3, 8)" in ps1
        die_i = ps1.index('_Die "Python 3.8+')
        hint_i = ps1.index("Install Python 3.8+, then re-run this installer")
        assert hint_i < die_i, "hints after _Die never print — _Die exits"
        # the dead-code shape is gone:
        assert '_Die "python not found on PATH. Install Python 3 and reopen PowerShell:"' not in ps1

    def test_first_steps_print_real_commands(self):
        ps1 = PS1.read_text(encoding="utf-8")
        # `$App` escapes the dollar → the card printed a literal "$App up"
        assert '"    $App up' in ps1
        assert '"    `$App up' not in ps1

    def test_card_leads_with_the_next_command(self):
        ps1 = PS1.read_text(encoding="utf-8")
        assert "do this NOW" in ps1
        assert ps1.index("✓ $App CLI installed") < ps1.index("do this NOW") < ps1.index("30-second tour")

    def test_the_duplicate_location_block_is_gone(self):
        ps1 = PS1.read_text(encoding="utf-8")
        assert ps1.count('Write-Host "  location"') == 1


# ── 7. the Windows cmd wrapper ───────────────────────────────────────────
class TestWindowsCmdWrapper:
    def test_version_gate_and_real_exit_codes(self):
        cmd = CMD.read_text(encoding="utf-8")
        assert "sys.version_info >= (3,8)" in cmd
        assert ":try_py" in cmd and ":no_py" in cmd, "goto flow (no paren blocks)"
        assert "py -3" in cmd
        # %ERRORLEVEL% inside `if ( … )` expands when the block is PARSED —
        # always 0, straight after `where` — so a failing CLI silently
        # reported success. Top-level lines expand at execution instead.
        for line in cmd.splitlines():
            if "%ERRORLEVEL%" in line and not line.lstrip().startswith("REM"):
                assert not line.startswith((" ", "\t")), (
                    f"%ERRORLEVEL% inside a block expands at parse time: {line}")
        assert "Python 3.8+ not found on PATH" in cmd


# ── 8. the bash wrapper ──────────────────────────────────────────────────
class TestBashWrapperGatesPython:
    def test_need_python_requires_3_8_with_fix_instructions(self):
        w = WRAPPER.read_text(encoding="utf-8")
        assert "sys.version_info >= (3, 8)" in w
        assert "www.python.org/downloads" in w
        # the CLI's self-heal downloads this file and refuses anything
        # lacking the literal `exec python3` (hivv-cli.py
        # _refresh_wrapper_if_stale) — the byte sequence is a CONTRACT.
        assert "exec python3" in w

    @staticmethod
    def _env_without_python(tmp_path):
        """Full system PATH minus every python* — and nothing else.

        PATH=/nonexistent killed the wrapper before the message this test
        exists to see (macOS CI walked the casualty list: line 21 dirname,
        then line 149 grep inside cli_is_healthy) — cherry-picking
        utilities is a losing game. So: symlink every standard utility
        EXCEPT python-prefixed binaries. The wrapper keeps its full
        toolkit, gets no interpreter from PATH, and the assertion sees
        exactly what it is testing."""
        bindir = tmp_path / "bin"
        bindir.mkdir(exist_ok=True)
        seen = set()
        for d in ("/usr/bin", "/bin", "/usr/sbin", "/sbin"):
            p = Path(d)
            if not p.is_dir():
                continue
            for f in p.iterdir():
                if f.name.startswith("python") or f.name in seen:
                    continue
                seen.add(f.name)
                try:
                    (bindir / f.name).symlink_to(f)
                except OSError:
                    pass
        # the hermetic promise, checked on the helper itself
        assert shutil.which("python3", path=str(bindir)) is None
        assert shutil.which("python", path=str(bindir)) is None
        return {"PATH": str(bindir), "HOME": "/tmp"}

    # The wrapper DELIBERATELY finds python OUTSIDE PATH (the eden fix):
    # hardcoded probes at /usr/local/bin, Homebrew, the python.org
    # framework and MacPorts. On a host that HAS one of those, "missing
    # python" is not a state the machine can be in — skip with that reason
    # rather than assert a falsehood (macOS runners often carry
    # /usr/local/bin/python3; Linux CI runs the test for real).
    _ABSOLUTE_PYTHON_PROBES = (
        "/usr/local/bin/python3",
        "/opt/homebrew/bin/python3",
        "/Library/Frameworks/Python.framework/Versions/Current/bin/python3",
        "/opt/local/bin/python3",
    )

    def test_missing_python3_fails_loudly_with_the_commands(self, tmp_path):
        # hermetic: hide every interpreter from the wrapper — it must fail
        # BEFORE touching the network, with the fix commands on stderr.
        #
        # CANNOT BE STAGED WHERE THE WRAPPER CAN FIND PYTHON. It searches
        # absolute locations before giving up (a real fix: macOS puts it
        # outside the default PATH — python.org and Homebrew land in
        # /usr/local/bin, and an SSH non-login shell never adds them, so
        # eden reported "python3 not found" with a working 3.12 RIGHT THERE).
        # A test PATH cannot make those paths non-executable, so on a Mac the
        # fallback finds python3 and this precondition is unstageable — the
        # run then reaches the client-health probe and fails for an unrelated
        # reason. The sibling `test_old_python3...` (a python3 that is present
        # but too old) still exercises the gate on every platform, including
        # macOS, so this is a lost duplicate rather than a lost guarantee.
        if any(Path(p).exists() for p in self._ABSOLUTE_PYTHON_PROBES):
            pytest.skip("host has a python the wrapper's absolute probe "
                        "finds — the missing state cannot be simulated here")
        r = subprocess.run([_bash(), str(WRAPPER), "--version"],
                           capture_output=True, text=True,
                           env=self._env_without_python(tmp_path))
        assert r.returncode != 0
        assert "Python 3.8+" in r.stderr, r.stderr

    def test_old_python3_fails_loudly_with_the_commands(self, tmp_path):
        # a python3 that exists but cannot run the probe = too old/broken
        env = self._env_without_python(tmp_path)
        fake = Path(env["PATH"]) / "python3"
        fake.write_text("#!/bin/sh\nexit 1\n", encoding="utf-8")
        fake.chmod(0o755)
        r = subprocess.run([_bash(), str(WRAPPER), "--version"],
                           capture_output=True, text=True, env=env)
        assert r.returncode != 0
        assert "needs 3.8+" in r.stderr, r.stderr


# ── 9. the clone path (setup scripts) says the source line too ───────────
class TestClonePathTellsYouTheSourceLine:
    def test_d_ensure_path_covers_login_shells_and_fish(self, tmp_path):
        home = tmp_path / "home"
        home.mkdir()
        bin_dir = home / ".local" / "bin"
        env = dict(os.environ)
        env.update(HOME=str(home), SHELL="/bin/bash", PATH="/usr/bin:/bin")
        script = ('set -euo pipefail; . "' + str(DEPS) + '"; d_ensure_path "'
                  + str(bin_dir) + '"')
        r = _sh(script, env=env)
        assert r.returncode == 0, r.stderr
        # always prints the primary rc, so the caller can name what to source
        assert r.stdout.strip().endswith(".bashrc"), r.stdout
        assert 'export PATH' in (home / ".bashrc").read_text()
        assert 'export PATH' in (home / ".bash_profile").read_text()

    def test_d_ensure_path_fish_writes_fish_syntax(self, tmp_path):
        home = tmp_path / "home"
        home.mkdir()
        bin_dir = home / ".local" / "bin"
        env = dict(os.environ)
        env.update(HOME=str(home), SHELL="/bin/fish", PATH="/usr/bin:/bin")
        script = ('set -euo pipefail; . "' + str(DEPS) + '"; d_ensure_path "'
                  + str(bin_dir) + '"')
        r = _sh(script, env=env)
        assert r.returncode == 0, r.stderr
        text = (home / ".config" / "fish" / "config.fish").read_text()
        assert "set -gx PATH" in text
        assert "export PATH" not in text

    def test_d_ensure_path_is_idempotent(self, tmp_path):
        home = tmp_path / "home"
        home.mkdir()
        bin_dir = home / ".local" / "bin"
        env = dict(os.environ)
        env.update(HOME=str(home), SHELL="/bin/bash", PATH="/usr/bin:/bin")
        body = '. "' + str(DEPS) + '"; d_ensure_path "' + str(bin_dir) + '"'
        assert _sh("set -euo pipefail; " + body, env=env).returncode == 0
        assert _sh("set -euo pipefail; " + body, env=env).returncode == 0
        assert (home / ".bashrc").read_text().count("export PATH") == 1

    def test_setup_scripts_print_the_source_line(self):
        for f in (SETUP, SETUP_LOCAL):
            text = f.read_text(encoding="utf-8")
            assert "for THIS terminal: source" in text, f.name
            assert "PATH (this shell" not in text, (
                f"{f.name} still claims its child-process export reaches "
                "the user's terminal")

    def test_shipped_shell_scripts_parse(self):
        for f in (INSTALLER, WRAPPER, DEPS, SETUP, SETUP_LOCAL):
            r = _sh("bash -n " + str(f))
            assert r.returncode == 0, f"{f.name}: {r.stderr}"
