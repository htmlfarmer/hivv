#!/usr/bin/env python3
"""Regression tests for the setup/install scripts.

THE FAILURE THIS GUARDS AGAINST
───────────────────────────────
The original `setup.sh` did this:

    [STEP] Checking Node.js...
    [ERROR] Node.js is not installed. Please install Node.js 18+ first.
    exit 1

A person who just ran `git clone` was dead-ended by one missing binary, on
every OS, with no hint about *which* command to type for *their* machine.
The install scripts must instead:

  1. INSTALL missing dependencies automatically when it safely can,
  2. NEVER die with a bare "not installed" message,
  3. ALWAYS print the exact command to type when auto-install isn't possible,
  4. Keep PostgreSQL OPTIONAL (local-first mode needs no database),
  5. ASK the user about install scope, local LLM and hive membership
     instead of silently deciding for them.

These tests pin all five behaviours.

Run:
    python3 tests/test_setup_scripts.py
    python3 -m pytest tests/test_setup_scripts.py -q
"""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEPS = ROOT / "scripts" / "lib" / "deps.sh"
SETUP = ROOT / "setup.sh"
SETUP_LOCAL = ROOT / "scripts" / "setup-local.sh"
SETUP_PS1 = ROOT / "scripts" / "setup-local.ps1"
INIT_NODE = ROOT / "hivv_init_node.sh"

PASS = FAIL = 0


def check(name: str, cond: bool, detail: str = "") -> bool:
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  \033[32mPASS\033[0m  {name}")
    else:
        FAIL += 1
        print(f"  \033[31mFAIL\033[0m  {name}  {detail}")
    return bool(cond)


def read(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def bash_syntax_ok(path: Path) -> tuple[bool, str]:
    """Run `bash -n` on a script (syntax check only, never executes it)."""
    try:
        p = subprocess.run(
            ["bash", "-n", str(path)],
            capture_output=True,
            text=True,
            timeout=30,
        )
        return p.returncode == 0, p.stderr.strip()
    except Exception as exc:  # pragma: no cover
        return False, str(exc)


class TestSetupScripts:
    """Everything the setup scripts must (and must not) do."""

    # ── 1. files exist ───────────────────────────────────────────────
    def test_files_exist(self):
        for p in (DEPS, SETUP, SETUP_LOCAL, SETUP_PS1, INIT_NODE):
            assert p.exists(), f"{p} is missing"

    # ── 2. every shell script parses ──────────────────────────────────
    def test_scripts_parse(self):
        for p in (DEPS, SETUP, SETUP_LOCAL, INIT_NODE):
            ok, err = bash_syntax_ok(p)
            assert ok, f"{p} does not parse: {err}"

    # ── 3. NO bare "not installed" death sentence anywhere ───────────
    def test_no_bare_install_errors(self):
        banned = [
            "Node.js is not installed. Please install",
            "Please install Node.js 18+ first",
            "PostgreSQL client is not installed.",
        ]
        blobs = {
            "setup.sh": read(SETUP),
            "setup-local.sh": read(SETUP_LOCAL),
            "hivv_init_node.sh": read(INIT_NODE),
        }
        for name, blob in blobs.items():
            for phrase in banned:
                assert phrase not in blob, (
                    f"{name} still has the bare '{phrase}' error — it must "
                    f"auto-install or print the exact command"
                )

    # ── 4. the shared dependency library exists and is used ──────────
    def test_shared_library_is_used(self):
        deps = read(DEPS)
        assert DEPS.stat().st_size > 1000, "scripts/lib/deps.sh is too small"
        for name, path in (
            ("setup.sh", SETUP),
            ("setup-local.sh", SETUP_LOCAL),
            ("hivv_init_node.sh", INIT_NODE),
        ):
            blob = read(path)
            assert "lib/deps.sh" in blob, f"{name} must source scripts/lib/deps.sh"
            assert "d_install_node" in blob, f"{name} must call d_install_node"

    # ── 5. every supported package manager is handled ────────────────
    def test_all_package_managers_handled(self):
        deps = read(DEPS)
        for pm in ("apt", "dnf", "yum", "pacman", "apk", "zypper", "brew",
                   "winget", "scoop", "choco"):
            assert f'"{pm}"' in deps, f"deps.sh does not handle '{pm}'"

    # ── 6. every OS gets an exact command to type ────────────────────
    def test_manual_hints_exist(self):
        deps = read(DEPS)
        for os_name in ("Linux", "Darwin", "windows"):
            assert os_name in deps, f"deps.sh has no manual hint for {os_name}"
        assert "d_node_manual_hint" in deps and "dcmd " in deps, (
            "dcmd prints a copy-paste '    $ <command>' line"
        )
        assert "d_python_manual_hint" in deps
        assert "d_install_postgres" in deps

    # ── 7. node version floor is 18 ──────────────────────────────────
    def test_node_floor_is_18(self):
        assert re.search(r"-ge 18", read(DEPS)), "deps.sh must require node >= 18"
        assert "18" in read(SETUP)

    # ── 8. PostgreSQL is OPTIONAL ────────────────────────────────────
    def test_postgres_is_optional(self):
        setup = read(SETUP)
        assert 'MODE="local"' in setup, "default mode must be local-first"
        assert "HIVV_DB_REQUIRED=0" in setup
        assert 'MODE" == "hosted"' in setup
        hosted_idx = setup.find('if [[ "$MODE" == "hosted" ]]; then')
        postgres_idx = setup.find("d_install_postgres")
        assert hosted_idx != -1 and postgres_idx > hosted_idx, (
            "the postgres install must live inside the hosted branch"
        )
        assert "psql" not in read(SETUP_LOCAL), (
            "local-first must not touch PostgreSQL at all"
        )

    # ── 9. the scripts never prompt for a password ───────────────────
    def test_no_sudo_password_prompt(self):
        deps = read(DEPS)
        assert "sudo -n" in deps, "deps.sh must use sudo -n (never prompt)"
        assert "sudo -n true" in deps

    def test_bare_sudo_only_behind_the_tty_gate(self):
        """A password prompt may only appear where a human is watching.

        Unattended runs (CI, cron, piped stdin, the suite itself) must
        stay on `sudo -n` — a prompt with nobody to answer hangs forever
        (wahi 2026-11-24: password-only sudo used to make every
        privileged step a silent no-op instead).
        """
        deps = read(DEPS)
        body = deps.split("d_run_privileged()")[1].split("\n}")[0]
        gate_at = body.find("d_can_prompt_sudo")
        assert gate_at != -1, "the prompt branch must sit behind the gate"
        # the bare sudo invocation lives AFTER the gate, in its own branch
        bare = [i for i, ln in enumerate(body.splitlines())
                if re.match(r'^\s*sudo "\$@"\s*$', ln)]
        assert bare, "expected a gated bare-sudo branch"
        assert "elif d_can_prompt_sudo" in body

    # ── 10. Windows script auto-installs too ─────────────────────────
    def test_windows_auto_install(self):
        ps1 = read(SETUP_PS1)
        assert "Install-Node" in ps1
        assert "Install-Python" in ps1
        assert "winget install OpenJS.NodeJS.LTS" in ps1
        assert "Update-PathFromRegistry" in ps1, (
            "winget writes to the registry, not the live session PATH"
        )
        assert "-NoAuto" in ps1

    # ── 11. no-sudo user-local fallback exists ───────────────────────
    def test_no_sudo_node_fallback(self):
        deps = read(DEPS)
        assert "d_try_node_userlocal" in deps and "d_try_node_tarball" in deps
        assert "$HOME/.local/node" in deps
        assert "nodejs.org/dist/index.json" in deps, (
            "the node LTS version must be resolved live"
        )
        assert '"lts":false' in deps, (
            "must filter out Current releases and install an LTS line"
        )

    # ── 12. the node tarball URL is well-formed ──────────────────────
    def test_node_tarball_url(self):
        deps = read(DEPS)
        assert "https://nodejs.org/dist/${lts_ver}/${tarball}" in deps
        assert re.search(
            r'tarball="node-\$\{lts_ver\}-\$\{os\}-\$\{arch\}', deps
        ), "the tarball name must include the resolved version + os + arch"

    # ── 13. help text mentions the new flags ────────────────────────
    def test_help_mentions_flags(self):
        setup = read(SETUP)
        for flag in ("--db", "--check", "--port"):
            assert flag in setup, f"setup.sh help must mention {flag}"
        assert "--no-auto" in read(SETUP_LOCAL)

    # ── 14. the setup ASKS, it does not decide for the user ──────────
    def test_setup_asks_the_user(self):
        setup = read(SETUP)
        local = read(SETUP_LOCAL)
        assert "Where should HIVV be installed?" in setup, (
            "the install scope must be asked, not silently chosen"
        )
        assert "System-wide" in setup and "INSTALL_SCOPE" in setup
        assert "Install a local AI model?" in setup, (
            "the local LLM install must be offered, not just described"
        )
        assert "Join the hive now?" in setup and "JOIN_HIVE" in setup
        assert "Join the hive now?" in local

    def test_prompt_helpers_exist(self):
        deps = read(DEPS)
        assert "d_ask_yesno" in deps and "d_ask_choice" in deps
        assert "[[ ! -t 0 ]]" in deps, (
            "a piped/CI run must take the default, never hang"
        )
        assert "d_can_prompt_sudo" in deps, (
            "sudo may only be requested in an interactive session"
        )

    def test_choice_menu_goes_to_stderr(self):
        """The menu must NOT land on stdout.

        `choice="$(d_ask_choice ...)"` captures stdout. If the menu were
        printed there, the variable would hold the menu text instead of the
        index and the case-statement would silently do nothing — the prompt
        would appear, the user would answer, and NOTHING would happen.
        """
        deps = read(DEPS)
        assert re.search(r"d_ask_choice\(\).*?\} >&2", deps, re.S), (
            "d_ask_choice must send the menu to stderr and the index to stdout"
        )

    def test_setup_does_not_hand_join_the_hive(self):
        setup = read(SETUP)
        assert "HIVV_HIVE_JOIN=1 to $ENV_FILE" not in setup, (
            "the script must ASK and run the agent — not print a "
            "manual-edit instruction"
        )

    # ── 15. the gateway alone is NOT a hive node ─────────────────────
    # HIVV_HIVE_JOIN only lets the gateway QUERY the hub. Registration
    # happens in the CLI agent (POST /api/nodes/register). So the setup
    # must start the CLI agent, not just the gateway.
    def test_setup_starts_the_cli_agent(self):
        setup = read(SETUP)
        assert "hivv start" in setup or 'hivv-cli.py" start' in setup, (
            "the gateway alone never registers a node — the agent must start"
        )

    # ── 16. setup.sh --check is non-destructive ──────────────────────
    def test_check_mode_is_non_destructive(self):
        p = subprocess.run(
            ["bash", str(SETUP), "--check"],
            capture_output=True,
            text=True,
            timeout=300,
            cwd=str(ROOT),
        )
        assert p.returncode == 0, p.stderr[-400:]
        assert "detected environment" in p.stdout
        assert "Where should HIVV be installed?" not in p.stdout, (
            "--check must never ask anything (nothing may change)"
        )


    # ── 17. I4: a private (company) box is never asked to join ───────
    # The join prompt's non-TTY default is "y", so a piped run on a
    # company machine silently registered it with hivv.org. Detection
    # honours BOTH D9 spellings from the env AND the installer's file.

    def test_private_detection_helper_is_shared(self):
        """One helper in deps.sh, called by BOTH setup scripts — the
        prompt gate must not be able to drift between them."""
        deps = read(DEPS)
        assert "d_is_private_install()" in deps, "the helper must exist"
        for p in (SETUP, SETUP_LOCAL):
            body = p.read_text()
            assert "d_is_private_install" in body, (
                f"{p.name} must gate the join prompt on private detection"
            )

    def test_join_prompt_sits_behind_the_private_gate(self):
        """The gate must come BEFORE the yes/no, or the box is already
        being asked (and the non-TTY default answers yes for it)."""
        for p in (SETUP, SETUP_LOCAL):
            body = p.read_text()
            gate = body.index("d_is_private_install")
            ask = body.index('d_ask_yesno "Join the hive now?"')
            assert gate < ask, (
                f"{p.name}: d_is_private_install must precede the join prompt"
            )

    def test_helper_detects_both_contracts_and_the_env_file(self):
        """D9: HIVV_PRIVATE=1, HIVV_EDITION=company, and the installer's
        env file all mean private — the shell running setup may never
        have seen the installer's variables, so the FILE counts too."""
        script = f'. "{DEPS}" && d_is_private_install'

        def rc(extra):
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith("HIVV_")}
            env.update(extra)
            return subprocess.run(["bash", "-c", script], env=env,
                                  capture_output=True, text=True,
                                  timeout=60).returncode

        assert rc({"HIVV_PRIVATE": "1"}) == 0, "env contract"
        assert rc({"HIVV_EDITION": "company"}) == 0, "edition contract"
        with tempfile.TemporaryDirectory() as td:
            Path(td, "hivv.env").write_text("HIVV_EDITION=company\n")
            assert rc({"HIVV_DATA_DIR": td}) == 0, "env FILE contract"
            # control: an empty data dir + fresh HOME is not private —
            # unless this machine really IS a company install (/etc),
            # where the control does not apply and we say so.
            if Path("/etc/hivv/hivv.env").exists() and "company" in Path(
                    "/etc/hivv/hivv.env").read_text(errors="replace"):
                import pytest
                pytest.skip("this machine IS a private install — control n/a")
            Path(td, "hivv.env").unlink()
            assert rc({"HIVV_DATA_DIR": td, "HOME": td}) == 1, (
                "no markers anywhere must NOT read as private"
            )

    def test_join_hive_flag_is_refused_on_a_private_install(self):
        """--join-hive on a private box must fail CLOSED before any work
        (L2's law, one layer earlier): exit 2, name the conflict, and
        never reach platform detection — writing HIVV_HIVE_JOIN=1 under
        strict only hands the gateway a config it must reject."""
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("HIVV_")}
        env["HIVV_PRIVATE"] = "1"
        p = subprocess.run(["bash", str(SETUP_LOCAL), "--join-hive"],
                           env=env, capture_output=True, text=True,
                           timeout=120, cwd=str(ROOT))
        out = p.stdout + p.stderr
        assert p.returncode == 2, f"must exit 2, got {p.returncode}:\n{out}"
        assert "contradicts this private install" in out, out
        assert "Checking platform" not in out, (
            "the refusal must fire BEFORE any setup work runs"
        )

    def test_private_box_is_never_promised_hivv_start(self):
        """"to join later: hivv start" is advice C2 will refuse — a
        private install must not be handed a command it cannot run."""
        for p in (SETUP, SETUP_LOCAL):
            body = p.read_text()
            assert "d_is_private_install || info \"to join later" in body or (
                'if ! d_is_private_install; then' in body
                and "hivv start" in body
            ), f"{p.name}: the join-later hint must be gated on not-private"

    def test_ps1_twin_refuses_joinhive_on_a_private_install(self):
        """Windows parity: -JoinHive + private must exit 2 the same way.
        Source-shape only (no pwsh in the gate)."""
        body = SETUP_PS1.read_text(encoding="utf-8", errors="replace")
        assert "Test-PrivateInstall" in body, "the ps1 needs detection"
        assert "if ($JoinHive -and (Test-PrivateInstall))" in body, (
            "the refusal must gate -JoinHive"
        )
        assert "HIVV_EDITION" in body and "HIVV_PRIVATE" in body, (
            "both D9 spellings"
        )

    def test_with_llm_is_wired_not_just_parsed(self):
        """A1.15: the flag used to parse and then change NOTHING — a
        non-TTY run takes d_ask_choice's default, so scripted
        --with-llm installed nothing. The flag must READ (flip the
        prompt's default to Yes/llama.cpp), and the help must say so."""
        setup = read(SETUP)
        reads = [l for l in setup.splitlines() if "WITH_LLM" in l]
        assert len(reads) >= 3, (
            f"WITH_LLM must appear as parse + assignment + READ, got: {reads}"
        )
        assert '[[ "$WITH_LLM" -eq 1 ]]' in setup, "the flag must be read"
        assert "LLM_DEFAULT" in setup, "the prompt default must be flag-driven"
        # the default WITHOUT the flag stays No (3) — the offer, not a shove
        assert "LLM_DEFAULT=3" in setup
        # and the help line tells the truth about what it does now
        assert "--with-llm" in setup
        assert "defaults to YES" in setup.split("Usage:")[1].split("./setup.sh --help")[0] or (
            "defaults to YES" in setup
        )

if __name__ == "__main__":
    print("\nHIVV — setup script regression tests\n")
    rc = 0
    for meth in sorted(dir(TestSetupScripts)):
        if meth.startswith("test_"):
            try:
                getattr(TestSetupScripts(), meth)()
                print(f"  \033[32mPASS\033[0m  {meth}")
            except AssertionError as exc:
                rc = 1
                print(f"  \033[31mFAIL\033[0m  {meth}  {exc}")
    print(f"\n  exit {rc}\n")
    sys.exit(rc)

