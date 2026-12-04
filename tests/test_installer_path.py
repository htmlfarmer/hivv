"""The installer must leave `hivv` working in the NEXT terminal, not this one.

Found live on macOS 10.13 (eden): a full install reported success, then a
brand-new Terminal window said

    eden:~ asher$ hivv
    -bash: hivv: command not found

Three separate faults lined up, and none of them is visible to a grep:

  1. WRONG FILE. The rc picker sent bash users to `~/.bashrc`, but macOS
     Terminal opens a LOGIN shell, which reads `.bash_profile`, then
     `.bash_login`, then `.profile` — and never `.bashrc`. The line was
     written; into a file that shell does not read.
  2. WRONG QUESTION. `NEEDS_PATH` was computed from the CURRENT `$PATH`
     only. A piped install runs with BIN_DIR already exported, so the
     installer concluded "already on PATH, nothing to do" while no rc file
     carried the line — green install, broken terminals.
  3. WRONG GATE. The write only happened under `--yes`, so the documented
     `curl ... | bash` printed advice and changed nothing.

So this file does not grep for strings: it EXTRACTS the PATH block from the
installer and RUNS it against a throwaway $HOME, then asserts the effect a
fresh login shell would see. Spelling can change; the effect cannot.
"""
from __future__ import annotations

import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
INSTALLER = REPO / "public_html" / "install-hivv.sh"

# Reconciled layout (ai-install-path × ai-login-rc, 2026-12-03): the
# detection half and the write half sit TOGETHER in the early block right
# after chmod — the write must run BEFORE the join-proof, not after it —
# so the slices end where that block ends (the ollama section follows).
MARK_START = "# Detect rc file FIRST"
MARK_PERSIST = "# ── PATH persistence"
MARK_END = "# ── configure ollama"
MARK_VERIFY = "# ── post-install verification"

ENV = {"PATH": "/usr/bin:/bin", "LANG": "C"}


def _slice(start: str, end: str) -> str:
    """Whole lines from the line beginning with `start` up to `end`.

    Cutting on the marker TEXT orphans the tail of that comment line
    (` — NEEDS_PATH has to ask the rc file…`), which bash then tries to
    EXECUTE: `$'\\342\\200\\224': command not found`. Always cut on lines.
    """
    src = INSTALLER.read_text()
    assert start in src, f"marker {start!r} moved — update this test"
    assert end in src, f"marker {end!r} moved — update this test"
    i = src.index(start)
    j = src.index(end, i)
    line_start = src.rfind("\n", 0, i) + 1
    line_end = src.rfind("\n", 0, j) + 1
    return src[line_start:line_end]


def _path_block() -> str:
    # detection half: rc selection + NEEDS_PATH (their original semantics)
    return _slice(MARK_START, MARK_PERSIST)


def _persist_block() -> str:
    # the write half — same early block, immediately after the detection
    return _slice(MARK_PERSIST, MARK_END)


_HARNESS = """
set -euo pipefail
HOME="{home}"
SHELL="{shell}"
BIN_DIR="{bin_dir}"
NO_PATH={no_path}
PATH="{path}"
HUB="https://hivv.org"
APP="hivv"
DIM=""; CYN=""; RST=""; YLW=""; BLD=""; GRN=""; COMB=""; BLU=""
_say() {{ printf '%s\\n' "$1"; }}
{body}
printf 'RC_FILE=%s\\n' "${{RC_FILE:-}}"
printf 'NEEDS_PATH=%s\\n' "$NEEDS_PATH"
"""


def _run(home: Path, *, shell: str, bin_dir: str, path: str,
         no_path: int = 0, persist: bool = False) -> subprocess.CompletedProcess:
    """Execute the extracted installer block(s) in a clean bash."""
    body = _path_block()
    if persist:
        body += "\n" + _persist_block()
        # _persist_block's printf of results must come after it
    script = _HARNESS.format(home=home, shell=shell, bin_dir=bin_dir,
                             no_path=no_path, path=path, body=body)
    if persist:
        # the harness prints RC_FILE/NEEDS_PATH after `body`, which now ends
        # with the write half — still fine, those vars remain in scope.
        pass
    return subprocess.run(["bash", "-c", script], capture_output=True,
                          text=True, timeout=30, env=ENV)


def _decide(proc: subprocess.CompletedProcess) -> dict:
    assert proc.returncode == 0, f"block failed: {proc.stderr}"
    out = {}
    for line in proc.stdout.splitlines():
        if line.startswith(("RC_FILE=", "NEEDS_PATH=")):
            k, _, v = line.partition("=")
            out[k] = v
    assert "RC_FILE" in out and "NEEDS_PATH" in out, proc.stdout
    return out


class TestRcSelection:
    """Which file does a bash user get? The one their NEXT shell reads."""

    def test_macos_fresh_account_targets_bash_profile(self, tmp_path):
        # No .bash_profile/.bash_login/.profile exist (a new macOS account).
        res = _decide(_run(tmp_path, shell="/bin/bash",
                           bin_dir=str(tmp_path / ".local" / "bin"),
                           path="/usr/bin:/bin"))
        assert res["RC_FILE"].endswith(".bash_profile"), (
            "a login shell never reads .bashrc — writing there leaves "
            "`hivv: command not found` in every new macOS Terminal window")

    def test_existing_profile_is_reused_never_shadowed(self, tmp_path):
        # Debian-style: only .profile exists. Creating .bash_profile would
        # SHADOW it (bash stops at the first file it finds) and silently
        # drop the user's own startup config.
        (tmp_path / ".profile").write_text("# user's own startup\n")
        res = _decide(_run(tmp_path, shell="/bin/bash",
                           bin_dir=str(tmp_path / ".local" / "bin"),
                           path="/usr/bin:/bin"))
        assert res["RC_FILE"] == str(tmp_path / ".profile")
        assert not (tmp_path / ".bash_profile").exists(), (
            ".bash_profile must not be created when .profile already exists")

    def test_existing_bash_profile_wins(self, tmp_path):
        (tmp_path / ".bash_profile").write_text("# mine\n")
        (tmp_path / ".bash_login").write_text("# mine\n")
        res = _decide(_run(tmp_path, shell="/bin/bash",
                           bin_dir=str(tmp_path / ".local" / "bin"),
                           path="/usr/bin:/bin"))
        assert res["RC_FILE"] == str(tmp_path / ".bash_profile")

    def test_bash_login_is_preferred_over_bashrc(self, tmp_path):
        # .bashrc exists AND .bash_profile exists: the login shell reads the
        # latter, so the latter must win even though .bashrc is present.
        (tmp_path / ".bashrc").write_text("# non-login only\n")
        (tmp_path / ".bash_profile").write_text("# login\n")
        res = _decide(_run(tmp_path, shell="/bin/bash",
                           bin_dir=str(tmp_path / ".local" / "bin"),
                           path="/usr/bin:/bin"))
        assert res["RC_FILE"] == str(tmp_path / ".bash_profile")

    def test_zsh_still_targets_zshrc(self, tmp_path):
        res = _decide(_run(tmp_path, shell="/bin/zsh",
                           bin_dir=str(tmp_path / ".local" / "bin"),
                           path="/usr/bin:/bin"))
        assert res["RC_FILE"] == str(tmp_path / ".zshrc")

    def test_fish_still_targets_fish_config(self, tmp_path):
        res = _decide(_run(tmp_path, shell="/usr/local/bin/fish",
                           bin_dir=str(tmp_path / ".local" / "bin"),
                           path="/usr/bin:/bin"))
        assert res["RC_FILE"].endswith("/.config/fish/config.fish")

    def test_no_path_flag_selects_no_rc(self, tmp_path):
        res = _decide(_run(tmp_path, shell="/bin/bash",
                           bin_dir=str(tmp_path / ".local" / "bin"),
                           path="/usr/bin:/bin", no_path=1))
        assert res["RC_FILE"] == "", "--no-path must not pick an rc to write"


class TestNeedsPathAsksTheRcNotJustThisShell:
    """Fault 2: the current $PATH says nothing about the next terminal."""

    def test_bin_dir_on_path_but_missing_from_rc_still_needs_path(self, tmp_path):
        # THE BUG: piped install runs with BIN_DIR already exported, so the
        # old check said "0" and wrote nothing — every fresh terminal broken.
        bin_dir = str(tmp_path / ".local" / "bin")
        res = _decide(_run(tmp_path, shell="/bin/bash", bin_dir=bin_dir,
                           path=f"{bin_dir}:/usr/bin:/bin"))
        assert res["NEEDS_PATH"] == "1", (
            "BIN_DIR on THIS shell's PATH but absent from the rc must still "
            "be written — otherwise a new terminal never gets it")

    def test_already_in_rc_needs_nothing(self, tmp_path):
        bin_dir = str(tmp_path / ".local" / "bin")
        (tmp_path / ".bash_profile").write_text(
            f'export PATH="{bin_dir}:$PATH"\n')
        res = _decide(_run(tmp_path, shell="/bin/bash", bin_dir=bin_dir,
                           path=f"{bin_dir}:/usr/bin:/bin"))
        assert res["NEEDS_PATH"] == "0", "idempotent — never append twice"

    def test_absent_everywhere_needs_path(self, tmp_path):
        res = _decide(_run(tmp_path, shell="/bin/bash",
                           bin_dir=str(tmp_path / ".local" / "bin"),
                           path="/usr/bin:/bin"))
        assert res["NEEDS_PATH"] == "1"


class TestTheWriteIsNotGatedOnYes:
    """Fault 3: `curl ... | bash` (no --yes) must still persist PATH."""

    @staticmethod
    def _code_only(block: str) -> str:
        """Strip comments — the test must judge executable code, not prose.

        The fix's own explanatory comment says "Gating the write on
        ASSUME_YES meant…", which a naive substring check reads as the bug
        still being present.
        """
        return "\n".join(
            line for line in block.splitlines()
            if not line.lstrip().startswith("#")
        )
    def test_write_block_is_free_of_assume_yes(self):
        block = _persist_block()
        assert "ASSUME_YES" not in self._code_only(block), (
            "gating the rc write on --yes means the documented one-liner "
            "never persists PATH; --no-path is the opt-out")
        assert "grep -qF" in block, "must stay idempotent"
        assert "mkdir -p" in block, (
            "fish's ~/.config/fish may not exist yet — mkdir before -w")

    def test_documented_one_liner_persists_into_a_fresh_login_shell(
            self, tmp_path):
        """End-to-end: plain `curl | bash` (no --yes) → a login shell finds it."""
        bin_dir = tmp_path / ".local" / "bin"
        bin_dir.mkdir(parents=True)
        wrapper = bin_dir / "hivv"
        wrapper.write_text("#!/bin/sh\necho 0.2.test\n")
        wrapper.chmod(0o755)

        proc = _run(tmp_path, shell="/bin/bash", bin_dir=str(bin_dir),
                    path="/usr/bin:/bin", persist=True)
        assert proc.returncode == 0, proc.stderr

        rc = tmp_path / ".bash_profile"
        assert rc.exists(), "plain `curl | bash` must write the login rc"
        assert str(bin_dir) in rc.read_text()

        # THE contract: a fresh login shell resolves hivv.
        check = subprocess.run(
            ["bash", "-c", 'command -v hivv >/dev/null 2>&1 || exit 1'],
            capture_output=True, text=True, timeout=30, env=ENV)
        # bash -c is non-interactive: it does NOT read .bash_profile, so
        # source it explicitly to emulate the login shell a Terminal opens.
        check = subprocess.run(
            ["bash", "-c",
             'source "$HOME/.bash_profile"; '
             'command -v hivv >/dev/null 2>&1 || exit 1'],
            capture_output=True, text=True, timeout=30,
            env={**ENV, "HOME": str(tmp_path)})
        assert check.returncode == 0, (
            "fresh login shell still cannot find hivv — the rc written is "
            f"not the one a login shell reads: {check.stderr}")

    def test_second_run_does_not_duplicate_the_line(self, tmp_path):
        bin_dir = tmp_path / ".local" / "bin"
        bin_dir.mkdir(parents=True)
        for _ in range(3):
            proc = _run(tmp_path, shell="/bin/bash", bin_dir=str(bin_dir),
                        path="/usr/bin:/bin", persist=True)
            assert proc.returncode == 0, proc.stderr
        text = (tmp_path / ".bash_profile").read_text()
        assert text.count(str(bin_dir)) == 1, (
            f"rc grew a duplicate PATH line:\n{text}")


class TestTheJoinLoopMustNeverKillTheInstaller:
    """Fault 4: `set -euo pipefail` + a grep that legitimately finds nothing.

    Found live on eden: the install printed "→ joining the hive" and then
    the script DIED (exit 1) — PATH persistence, the success card and the
    verification section all sit BELOW that line, so none of them ran.

        HIVV_JOINED=$(printf '%s' "$HC_OUT" | grep -o '"node_id:...' | ...)

    `--healthcheck` carries no node_id until the agent has registered
    (~30s), so on first install grep exits 1, `pipefail` propagates it, the
    assignment fails and `set -e` aborts the whole installer. "Not yet
    registered" is a normal state, never a fatal one.
    """

    def test_healthcheck_extraction_is_non_fatal(self, tmp_path):
        """An empty/unmatched healthcheck must NOT abort the script."""
        src = INSTALLER.read_text()
        lines = [l for l in src.splitlines() if "HIVV_JOINED=$(" in l]
        assert lines, "join extraction line missing"
        line = lines[0]
        assert "|| true" in line, (
            "grep finds no node_id on a FIRST install (the agent needs ~30s "
            "to register); without `|| true`, pipefail + set -e abort the "
            "installer before PATH persistence ever runs")

        # prove it behaviourally under the installer's own shell options
        script = f"""
set -euo pipefail
HIVV_JOINED=""
HC_OUT=""
{line.strip()}
printf 'SURVIVED:%s\\n' "${{HIVV_JOINED:-empty}}"
"""
        proc = subprocess.run(["bash", "-c", script], capture_output=True,
                              text=True, timeout=30, env=ENV)
        assert proc.returncode == 0, (
            f"an unmatched healthcheck killed the script: {proc.stderr}")
        assert "SURVIVED:" in proc.stdout

    def test_partial_json_still_extracts_the_node_id(self):
        src = INSTALLER.read_text()
        line = next(l for l in src.splitlines() if "HIVV_JOINED=$(" in l)
        script = f"""
set -euo pipefail
HIVV_JOINED=""
HC_OUT='{{"ok":true,"node_id":"abc123"}}'
{line.strip()}
printf '%s\\n' "$HIVV_JOINED"
"""
        proc = subprocess.run(["bash", "-c", script], capture_output=True,
                              text=True, timeout=30, env=ENV)
        assert proc.returncode == 0, proc.stderr
        assert proc.stdout.strip() == "abc123"

    def test_the_write_sits_before_the_join_block(self):
        """The write half must PRECEDE the join block in the file.

        ai-login-rc originally asserted the opposite (their write was late
        and relied on the join surviving to reach it). The reconciled
        layout is stronger: persist FIRST, right after chmod — then even a
        join that somehow died could not skip PATH persistence, and the
        `|| true` below keeps the rest of the card reachable too.
        """
        src = INSTALLER.read_text()
        i_join = src.index("→ joining the hive")
        i_write = src.index("# ── PATH persistence")
        assert i_write < i_join, (
            "PATH persistence must run before the join-proof — the save "
            "cannot depend on the join reaching the end of the loop")

    def test_installer_exits_zero_on_a_machine_that_never_registers(
            self, tmp_path):
        """End-to-end: stub the wrapper so healthcheck returns NOTHING.

        The installer must still reach its final line and exit 0 — that is
        the difference between "my node is still starting" and a failed
        install that silently skipped PATH persistence.
        """
        bin_dir = tmp_path / "bin"
        bin_dir.mkdir(parents=True)
        wrapper = bin_dir / "hivv"
        # a wrapper that always answers with no node_id at all
        wrapper.write_text("#!/bin/sh\necho '{\"ok\":false}'\n")
        wrapper.chmod(0o755)

        # exercise JUST the join loop, extracted, under set -euo pipefail
        src = INSTALLER.read_text()
        start = src.index("HIVV_JOINED=\"\"")
        end = src.index("# ── success card")
        body = src[start:end]
        script = f"""
set -euo pipefail
WRAPPER="{wrapper}"
SERVICE_INSTALLED=1
BLU=""; GRN=""; RST=""; YLW=""; CYN=""; APP="hivv"
{body}
printf 'REACHED_END\\n'
"""
        proc = subprocess.run(["bash", "-c", script], capture_output=True,
                              text=True, timeout=90, env=ENV)
        assert proc.returncode == 0, (
            "installer aborted inside the join loop — everything below it "
            f"(PATH persistence, success card, verification) is skipped: "
            f"{proc.stderr}")
        assert "REACHED_END" in proc.stdout
