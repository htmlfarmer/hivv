#!/usr/bin/env python3
"""Regression tests: install-tailscale.sh + the `hivv install tailscale` door.

THE FAILURE THIS GUARDS AGAINST
-------------------------------
ashy (BOSS GNU/Linux 10 "pragya", ID=boss) 2026-11-27:

    $ curl -fsSL https://tailscale.com/install.sh | sh
    Couldn't determine what kind of Linux is running.
    ...
    PRETTY_NAME="BOSS GNU/Linux 10 (pragya)"
    ID=boss

tailscale.com's installer cases ONLY on ID= from /etc/os-release, does not
know `boss`, sets OS_UNSUPPORTED and exits 1 BEFORE installing anything --
and has no env override to opt out of detection. The box is a Debian 12
(bookworm) system wearing an ID the installer never heard of, so the
documented one-liner was a dead end with a friendly error.

The CLI's own hints pointed at that same dead end in FOUR places, so
`hivv doctor` and `hivv firewall` both told you to run the command that
cannot work.

WHAT SHIPS
----------
public_html/install-tailscale.sh — three tiers, first one that wins:
  1. the official installer (right answer wherever it works)
  2. apt — uses an already-configured repo, else adds one, but only with a
     suite pkgs.tailscale.com actually serves (probed, never guessed:
     VERSION_CODENAME=pragya is not a Debian codename)
  3. the static tarball + a systemd unit — needs no distro knowledge

plus the `hivv install tailscale` door, and the four hints repointed.

Run:
    python3 -m pytest tests/test_tailscale_install.py -q
"""

from __future__ import annotations

import os
import platform
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
PUBLIC = REPO / "public_html"
SCRIPT = PUBLIC / "install-tailscale.sh"
INSTALLER = PUBLIC / "install-hivv.sh"
CLI = PUBLIC / "hivv-cli.py"

# The pattern the repo's fast-scan calls critical: a download piped into a
# shell. Mirrors api/lib/fast-scan.js and tests/test_upgrade_review.py.
PIPE_TO_SHELL = re.compile(r"(?:curl|wget)[^|;\n]*\|\s*(?:sudo\s+)?(?:ba|z|fi|da)?sh")


def read(p: Path) -> str:
    return p.read_text(encoding="utf-8", errors="replace")


def on_mac() -> bool:
    """The plan is OS-shaped — a Mac is shown the macOS route, so an
    assertion that demands "tier 3" (the Linux static tier) is a Linux
    assertion wearing a CI matrix's clothes."""
    return platform.system() == "Darwin"


def run(args, *, env=None, timeout=120):
    full_env = dict(os.environ)
    full_env.pop("HIVV_STATE_DIR", None)
    full_env["HIVV_HUB"] = "http://127.0.0.1:1"   # never touch production
    full_env["CI"] = "1"                          # never prompt for sudo
    if env:
        full_env.update(env)
    return subprocess.run(args, capture_output=True, text=True,
                          timeout=timeout, env=full_env, cwd=str(REPO))


# ── 1. the script exists and is well-formed ─────────────────────────────
class TestScriptShape:
    def test_script_exists_and_is_executable(self):
        assert SCRIPT.is_file(), "public_html/install-tailscale.sh must exist"
        assert os.access(SCRIPT, os.X_OK), "the script must be executable"

    @pytest.mark.parametrize("shell", ["sh", "dash", "bash"])
    def test_syntax_is_clean(self, shell):
        """POSIX sh at minimum — `curl | sh` runs it under /bin/sh (dash)."""
        if not Path(f"/bin/{shell}").exists() and not Path(f"/usr/bin/{shell}").exists():
            pytest.skip(f"{shell} not installed")
        r = run([shell, "-n", str(SCRIPT)])
        assert r.returncode == 0, f"{shell} -n failed:\n{r.stderr}"

    def test_never_pipes_a_download_into_a_shell(self):
        """The fast-scan law: a download is written to a FILE, then run."""
        hits = [(i, l) for i, l in enumerate(read(SCRIPT).splitlines(), 1)
                if PIPE_TO_SHELL.search(l)]
        assert not hits, f"download piped into a shell: {hits}"

    def test_declares_its_three_tiers(self):
        src = read(SCRIPT)
        for tier in ("tier_official", "tier_apt", "tier_static"):
            assert f"{tier}()" in src, f"{tier} must exist"

    def test_tiers_run_in_order_first_win(self):
        src = read(SCRIPT)
        i1 = src.index("if tier_official; then")
        i2 = src.index('if [ "$_done" = 0 ] && tier_apt; then')
        i3 = src.index('if [ "$_done" = 0 ] && tier_static; then')
        assert i1 < i2 < i3, "tiers must run in order, stopping at the first win"


# ── 2. the CLI door ─────────────────────────────────────────────────────
class TestInstallTailscaleDoor:
    def test_chooser_lists_it(self):
        r = run([sys.executable, str(CLI), "install"])
        assert r.returncode == 0, r.stderr
        assert "install tailscale" in r.stdout, (
            "the chooser must mention the tailscale path")

    def test_dispatch_reaches_the_script_not_the_chooser(self):
        """The trap this repo has hit before: an unrecognized subcommand
        falls through to the smart-default and gets SENT TO THE MODEL."""
        r = run([sys.executable, str(CLI), "install", "tailscale", "--dry-run"])
        out = r.stdout + r.stderr
        assert "what do you want to install" not in out, (
            "install tailscale fell into the chooser instead of the installer")
        # The installer ran — either it walked ITS route (a box with no
        # tailscale) or reported there is nothing to do (a box that has
        # one). Both prove the RIGHT door was reached; only the chooser
        # would print neither. Before this, the assertion demanded the tier
        # walk, so it passed only on machines that happen to have no
        # tailscale (ubuntu CI) and failed on any box that does.
        # The route is OS-shaped: macOS has no tier 3 (see on_mac()).
        if "already installed" not in out:
            assert "tier 1" in out, f"the installer did not run:\n{out}"
            if on_mac():
                assert "tier 2" in out, out
                assert "tier 3" not in out, (
                    "the Linux tiers are never offered on a Mac")
            else:
                assert "tier 3" in out, f"the three-tier script did not run:\n{out}"
        assert r.returncode == 0, out

    def test_dry_run_changes_nothing_and_needs_no_root(self):
        r = run([sys.executable, str(CLI), "install", "tailscale", "--dry-run"])
        assert r.returncode == 0, r.stdout + r.stderr
        # A dry run must always SAY what it would do: the three-tier plan on a
        # box without tailscale, or that there is nothing to do on one with it.
        # What it must never do is change anything or demand root — this runs
        # as an ordinary user, and CI has no sudo.
        out = r.stdout
        assert "dry run" in out or "already installed" in out, out
        if "already installed" not in out:
            # the whole route is shown, not just the first step (fresh-box
            # path — the one CI exercises). On macOS that route is
            # tier 1 (.pkg) + tier 2 (.app), and tier 3 must be ABSENT:
            # its tarballs are Linux ELF.
            assert "tier 1" in out and "tier 2" in out, out
            assert ("tier 3" not in out) if on_mac() else ("tier 3" in out), out

    def test_help_is_clean(self):
        r = run([sys.executable, str(CLI), "install", "tailscale", "--help"])
        combined = r.stdout + r.stderr
        assert "parser failed" not in combined, (
            "a healthy CLI must not claim its own parser failed")

    def test_help_can_find_the_new_command(self):
        """`hivv help tailscale` must lead with it, not with firewall.

        `install` is the ONE top-level command dispatch rewrites BEFORE
        argparse sees it, so parser introspection cannot find it — the
        search returned firewall+local and never the command the four hints
        tell you to run. A hint nobody can look up is half a hint."
        """
        r = run([sys.executable, str(CLI), "help", "tailscale"])
        out = r.stdout
        assert "install tailscale" in out, (
            "hivv help tailscale must surface install tailscale:\n" + out)
        # and it must be the FIRST/best match, not buried
        first = out.splitlines()[1] if len(out.splitlines()) > 1 else ""
        assert "install tailscale" in first, (
            f"install tailscale should lead the results, got: {first!r}")

    def test_help_install_lists_the_tailscale_path(self):
        r = run([sys.executable, str(CLI), "help", "install"])
        assert "install tailscale" in r.stdout, r.stdout

    def test_the_four_broken_hints_are_repointed(self):
        """doctor + firewall told you to run the command that cannot work."""
        src = read(CLI)
        assert "tailscale.com/install.sh" not in src, (
            "the CLI still points at tailscale.com's installer, which exits 1 "
            "on ID=boss")
        assert "install tailscale" in src

    def test_install_hivv_does_not_pipe_the_official_installer(self):
        src = read(INSTALLER)
        assert "tailscale.com/install.sh" not in src, (
            "install-hivv.sh still pipes tailscale.com's installer")
        hits = [(i, l) for i, l in enumerate(src.splitlines(), 1)
                if PIPE_TO_SHELL.search(l) and "tailscale" in l.lower()]
        assert not hits, f"tailscale install piped into a shell: {hits}"


# ── 3. behaviour of the script itself ───────────────────────────────────
class TestScriptBehaviour:
    def test_help_exits_zero(self):
        r = run(["sh", str(SCRIPT), "--help"])
        assert r.returncode == 0, r.stdout + r.stderr
        assert "usage" in r.stdout

    def test_unknown_option_exits_two(self):
        r = run(["sh", str(SCRIPT), "--bogus"])
        assert r.returncode == 2, r.stdout + r.stderr

    def test_already_installed_is_a_no_op(self, tmp_path):
        """Idempotent: a box that has it is told so and nothing is touched."""
        fake = tmp_path / "bin"
        fake.mkdir(parents=True, exist_ok=True)
        (fake / "tailscale").write_text("#!/bin/sh\necho 1.104.7\n")
        (fake / "tailscale").chmod(0o755)
        r = run(["sh", str(SCRIPT)], env={"PATH": f"{fake}:{os.environ['PATH']}"})
        assert r.returncode == 0, r.stdout + r.stderr
        assert "already installed" in r.stdout

    def test_refuses_to_prompt_when_nobody_can_answer(self):
        """THE LAW: no sudo password prompt when nobody is watching.

        PATH is emptied so `command -v sudo` cannot find a passwordless
        sudo either — otherwise a CI box WITH passwordless sudo would
        actually try to install tailscale during a test run.
        """
        # absolute path: an empty PATH must stop the SCRIPT finding sudo,
        # not stop Python finding sh
        r = run(["/bin/sh", str(SCRIPT)], env={"PATH": "/nonexistent", "CI": "1"})
        out = r.stdout + r.stderr
        assert r.returncode == 1, out
        assert "needs root" in out, out
        # it must hand over the EXACT command, not just complain
        assert "sudo sh" in out, out

    def test_dry_run_never_touches_the_network_or_root(self):
        r = run(["/bin/sh", str(SCRIPT), "--dry-run"], env={"PATH": "/nonexistent"})
        out = r.stdout + r.stderr
        # no root and no tools at all: it must still print a plan and exit 0
        assert r.returncode == 0, out
        assert "tier 1" in out and "tier 2" in out and "tier 3" in out
        assert "dry run" in out


# ── 4. the helpers, via sourcing ────────────────────────────────────────
class TestHelpers:
    @staticmethod
    def _src(expr: str) -> str:
        r = run(["sh", "-c",
                 f'. "{SCRIPT}"; {expr}'],
                env={"HIVV_TS_SOURCED": "1", "PATH": os.environ["PATH"]})
        assert r.returncode == 0, r.stdout + r.stderr
        return r.stdout.strip()

    @pytest.mark.parametrize("machine,expect", [
        ("x86_64", "amd64"),
        ("amd64", "amd64"),
        ("aarch64", "arm64"),
        ("arm64", "arm64"),
        ("armv7l", "armv7"),
        ("i686", "386"),
        ("riscv64", "riscv64"),
    ])
    def test_arch_mapping(self, machine, expect):
        assert self._src(f"arch_to_tarch {machine}") == expect

    def test_unknown_arch_is_rejected_not_guessed(self):
        r = run(["sh", "-c", f'. "{SCRIPT}"; arch_to_tarch sparc'],
                env={"HIVV_TS_SOURCED": "1"})
        assert r.returncode != 0, "an unknown arch must fail loudly, not guess"

    def test_sourcing_does_not_run_main(self):
        """HIVV_TS_SOURCED=1 must give functions without installing."""
        r = run(["/bin/sh", "-c", f'. "{SCRIPT}"; echo LOADED'],
                env={"HIVV_TS_SOURCED": "1", "PATH": "/nonexistent"})
        assert r.stdout.strip().endswith("LOADED"), r.stdout + r.stderr


# ── 5. macOS — the box this script could not help (2026-12-11) ───────────
class TestMacOSRoute:
    """Stuarts-iMac-Pro (Intel x86_64, Homebrew Tier 3):

        $ sudo brew install tailscale
        Error: Running Homebrew as root is extremely dangerous and no
        longer supported.
        $ brew install tailscale
        Warning: You are using macOS on Intel x86_64. ... Error: The
        following directories are not writable by your user:
          /usr/local/share/fish

    Homebrew is a dead end on that box — and OUR script had no macOS
    route at all. Tier 1 (the official installer) only OPENS the App
    Store, tier 2 has no apt, and tier 3 installed Linux ELF binaries
    into /usr/local/bin/tailscale, found no systemd, and then reported
    "Tailscale installed" because "command -v tailscale" had become
    true: a binary that cannot execute, reported as a success.

    What ships instead: the official .pkg (ONE universal binary — x86_64
    and arm64, so no architecture guessing), the standalone .app as a
    fallback, and the CLI launcher that puts "tailscale" on PATH.
    """

    @staticmethod
    def _shim(tmp_path, *extra):
        """A PATH with the tools the script needs and NO tailscale, NO
        curl/wget — so any download attempted during a test fails fast,
        offline, and visibly.

        The fake sudo is passwordless AND actually runs its command (a
        no-op sudo would make every privileged step look successful).
        """
        d = tmp_path / "shim"
        d.mkdir(parents=True, exist_ok=True)
        for t in ("sh", "true", "uname", "cat", "cp", "chmod", "rm",
                  "mktemp", "od", "tr", "sed", "grep", "head", "dirname",
                  *extra):
            src = shutil.which(t)
            if src:
                (d / t).symlink_to(src)
        sudo = d / "sudo"
        sudo.write_text("#!/bin/sh\n"
                        'while [ "$1" = -n ] || [ "$1" = -s ]; do shift; done\n'
                        'exec "$@"\n')
        sudo.chmod(0o755)
        return d

    def test_dry_run_plans_the_macos_route(self, tmp_path):
        """A plan for a Mac must show the Mac route — and ONLY it."""
        r = run(["sh", str(SCRIPT), "--dry-run"],
                env={"HIVV_TS_OS": "Darwin", "PATH": str(self._shim(tmp_path))})
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "macOS (Darwin)" in out
        assert "Tailscale-latest-macos.pkg" in out
        assert "installer -pkg" in out
        # both macOS tiers are shown — a plan that stops at the first one
        # leaves the reader wondering what happens if it fails
        assert "Tailscale-latest-macos.zip" in out
        assert "/usr/local/bin/tailscale" in out, "the CLI launcher is the point"
        # and the Linux tiers are never offered on a Mac
        assert "tier 2 — apt" not in out
        assert "systemd" not in out

    def test_the_static_tier_refuses_off_linux(self, tmp_path):
        """THE GUARD: these tarballs are ELF. Installing them onto a Mac
        is how a box ends up with a tailscale that cannot execute."""
        r = run(["sh", "-c", f'. "{SCRIPT}"; tier_static; echo rc=$?'],
                env={"HIVV_TS_SOURCED": "1", "HIVV_TS_OS": "Darwin",
                     "PATH": str(self._shim(tmp_path))})
        assert "rc=1" in r.stdout, r.stdout
        assert "not Linux" in r.stdout, r.stdout

    def test_the_macos_route_refuses_off_macos(self, tmp_path):
        """The mirror: a Linux box must not be handed a .pkg plan."""
        r = run(["sh", "-c", f'. "{SCRIPT}"; tier_macos; echo rc=$?'],
                env={"HIVV_TS_SOURCED": "1", "HIVV_TS_OS": "Linux",
                     "PATH": str(self._shim(tmp_path))})
        assert "rc=1" in r.stdout, r.stdout
        assert "not macOS" in r.stdout, r.stdout

    def test_the_pkg_tier_looks_for_installer_before_it_downloads(self, tmp_path):
        """22 MB and then "I cannot install a .pkg" would be rude — and in
        a test it would be a NETWORK call, which this suite never makes."""
        r = run(["sh", "-c", f'. "{SCRIPT}"; macos_pkg; echo rc=$?'],
                env={"HIVV_TS_SOURCED": "1", "HIVV_TS_OS": "Darwin",
                     "PATH": str(self._shim(tmp_path))})
        assert "rc=1" in r.stdout, r.stdout
        assert "no installer(8)" in r.stdout, r.stdout
        assert "could not download" not in r.stdout, (
            "it must fail BEFORE fetching anything")

    def test_the_archive_magic_check_reads_the_real_headers(self, tmp_path):
        """od -c renders control bytes as 003/004, and a ZIP's magic is
        PK\\x03\\x04 — so reading FOUR bytes yields "PK003004", which never
        equals "PK", and the check rejects EVERY valid archive.

        Found by pointing the check at the live files on
        pkgs.tailscale.com (2026-12-12): the .pkg is "xar!" at 4 bytes
        (all printable, so that half was already right) and the .zip is
        PK at 2 bytes only.
        """
        zipf = tmp_path / "a.zip"
        zipf.write_bytes(b"PK\x03\x04" + b"\x00" * 60)
        pkg = tmp_path / "a.pkg"
        pkg.write_bytes(b"xar!" + b"\x00" * 60)

        def magic(path, n):
            r = run(["sh", "-c", f'. "{SCRIPT}"; file_magic "{path}" {n}'],
                    env={"HIVV_TS_SOURCED": "1", "PATH": os.environ["PATH"]})
            assert r.returncode == 0, r.stdout + r.stderr
            return r.stdout.strip()

        assert magic(zipf, 2) == "PK", "the zip check must ask for 2 bytes"
        assert magic(pkg, 4) == "xar!", "the pkg check must ask for 4"
        # The trap itself, pinned so nobody "simplifies" it back — but
        # asserted as a DIFFERENCE, not a literal: GNU od prints 003 004
        # and BSD od (the macOS leg) prints \003 \004, so only "is not PK"
        # is true on both.
        assert magic(zipf, 4) != "PK", (
            "four bytes of a ZIP header are NOT 'PK' — this is why")

    def test_the_cli_launcher_is_a_script_not_a_symlink(self):
        """Tailscale's own "Install CLI" button writes a script, and the
        app CRASHES on its bundle identifier when invoked under another
        name — so a symlink here would look right and break at first use."""
        r = run(["sh", "-c", f'. "{SCRIPT}"; ts_cli_launcher_text'],
                env={"HIVV_TS_SOURCED": "1", "HIVV_TS_OS": "Darwin",
                     "PATH": os.environ["PATH"]})
        out = r.stdout
        assert r.returncode == 0, r.stderr
        assert out.startswith("#!/bin/sh"), out
        assert 'exec "/Applications/Tailscale.app/Contents/MacOS/Tailscale" "$@"' in out
        assert "TAILSCALE_BE_CLI=1" in out, (
            "a script/cron caller must not open the GUI instead")
        assert "ln -s" not in out, "never a symlink"

    def test_homebrew_is_never_run(self):
        """Comments and printed prose may NAME brew; no line may RUN it.
        It refuses root outright and is Tier 3 on Intel (no bottles), so
        it is a dead end on exactly the box that reported this."""
        src = read(SCRIPT)
        # comments explain WHY brew is not used; they may quote it freely
        live = [(i, l) for i, l in enumerate(src.splitlines(), 1)
                if not l.lstrip().startswith("#")]
        assert not [l for _, l in live if "sudo brew" in l], (
            "Homebrew refuses to run as root")
        offenders = [(i, l) for i, l in live
                     if "brew" in l
                     and not re.search(r"\b(say|ok|warn|fail|printf)\b", l)]
        assert not offenders, f"a line of the installer runs brew: {offenders}"

    def test_an_installed_app_only_gets_a_launcher(self, tmp_path):
        """The state a Mac is in right after a .pkg install (or the App
        Store): Tailscale.app present, tailscale NOT on PATH. That used to
        dead-end every hint in this repo."""
        shim = self._shim(tmp_path)
        apps = tmp_path / "apps"
        binary = apps / "Tailscale.app" / "Contents" / "MacOS" / "Tailscale"
        binary.parent.mkdir(parents=True)
        binary.write_text("#!/bin/sh\necho 1.106.5\n")
        binary.chmod(0o755)
        out_dir = tmp_path / "out"
        out_dir.mkdir()
        r = run(["sh", str(SCRIPT)],
                env={"HIVV_TS_OS": "Darwin", "HIVV_TS_MAC_APPS": str(apps),
                     "HIVV_TS_MAC_CLI": str(out_dir / "tailscale"),
                     "PATH": f"{out_dir}:{shim}"})
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "Tailscale.app is already in" in out
        assert "could not download" not in out, (
            "an installed app needs no download at all")
        launcher = out_dir / "tailscale"
        assert launcher.is_file(), out
        assert os.access(launcher, os.X_OK), "the launcher must be executable"
        assert launcher.read_text().startswith("#!/bin/sh")
        # and the ladder names what a Mac actually does next
        assert "open -a Tailscale" in out
        assert "sudo systemctl" not in out, "no systemd on a Mac"

    def test_installed_but_not_on_path_names_the_export(self, tmp_path):
        """Success is the FILE; PATH is the caller's business. Reporting a
        finished install as a failure would be a lie in the other
        direction — so name the line that fixes it instead."""
        shim = self._shim(tmp_path)
        apps = tmp_path / "apps"
        binary = apps / "Tailscale.app" / "Contents" / "MacOS" / "Tailscale"
        binary.parent.mkdir(parents=True)
        binary.write_text("#!/bin/sh\necho 1.106.5\n")
        binary.chmod(0o755)
        out_dir = tmp_path / "out"
        out_dir.mkdir()
        r = run(["sh", str(SCRIPT)],
                env={"HIVV_TS_OS": "Darwin", "HIVV_TS_MAC_APPS": str(apps),
                     "HIVV_TS_MAC_CLI": str(out_dir / "tailscale"),
                     "PATH": str(shim)})          # out_dir deliberately NOT on PATH
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "is not on your PATH" in out, out
        assert str(out_dir) in out, "it must name the directory to add"
        assert "open -a Tailscale" in out

    def test_the_cascade_asks_which_os_before_the_tiers(self):
        src = read(SCRIPT)
        i_mac = src.index("if tier_macos; then _done=1; fi")
        i_apt = src.index('if [ "$_done" = 0 ] && tier_apt; then')
        i_st = src.index('if [ "$_done" = 0 ] && tier_static; then')
        # the macOS route comes FIRST; the Linux tiers sit behind it
        assert i_mac < i_apt < i_st


# ── 6. the app must be able to RUN here ────────────────────────────────────
class TestMacOSVersionFloor:
    """eden (2011 iMac) runs macOS 10.13.6; the shipped app declares
    LSMinimumSystemVersion 13.0 (read out of the real Info.plist, not
    remembered). unzip ALWAYS succeeds and the launcher ALWAYS writes, so
    without a support check that box is told "Tailscale installed" for
    software the OS will refuse to open.
    """

    # the hermetic PATH builder lives on TestMacOSRoute — reuse it rather
    # than fork it (two copies of a shim is two shims to keep honest)
    _shim = staticmethod(TestMacOSRoute._shim)

    @staticmethod
    def _fake_app(root, min_version="13.0") -> Path:
        """Just enough of a Tailscale.app for the support check."""
        app = Path(root) / "apps" / "Tailscale.app"
        mac = app / "Contents" / "MacOS"
        mac.mkdir(parents=True, exist_ok=True)
        binary = mac / "Tailscale"
        binary.write_text("#!/bin/sh\necho 1.106.5\n")
        binary.chmod(0o755)
        if min_version:
            body = (f"<key>LSMinimumSystemVersion</key>"
                    f"<string>{min_version}</string>")
        else:
            body = ""
        (app / "Contents" / "Info.plist").write_text(
            f'<?xml version="1.0"?><plist><dict>{body}</dict></plist>\n')
        return app

    @staticmethod
    def _fake_sw_vers(shim, version):
        """sw_vers exists only on macOS — the shim stands in for it."""
        p = shim / "sw_vers"
        p.write_text(f"#!/bin/sh\necho {version}\n")
        p.chmod(0o755)

    @pytest.mark.parametrize("have,need,expect", [
        ("13.0", "13.0", 0),        # equal is supported
        ("14.5", "13.0", 0),
        ("26.0", "13.0", 0),         # macOS 27 is Golden Gate — still fine
        ("10.13.6", "13.0", 1),      # eden
        ("10.13", "13.0", 1),
        ("13.0", "13.1", 1),
        ("13", "13.0", 0),           # shorter side pads with zeros
        ("9.0", "13.0", 1),          # LEXICAL would say 9 > 13 and pass it
        ("abc", "13.0", 2),          # cannot tell → never block
    ])
    def test_version_compare_is_numeric_not_lexical(self, have, need, expect):
        r = run(["sh", "-c",
                 f'. "{SCRIPT}"; _ver_at_least "{have}" "{need}"; echo rc=$?'],
                env={"HIVV_TS_SOURCED": "1", "PATH": os.environ["PATH"]})
        assert r.returncode == 0, r.stdout + r.stderr
        assert f"rc={expect}" in r.stdout, (have, need, r.stdout)

    def test_an_os_too_old_is_refused_not_reported_as_installed(self, tmp_path):
        shim = self._shim(tmp_path)
        app = self._fake_app(tmp_path)
        self._fake_sw_vers(shim, "10.13.6")
        out_dir = tmp_path / "out"
        out_dir.mkdir()
        r = run(["sh", str(SCRIPT)],
                env={"HIVV_TS_OS": "Darwin",
                     "HIVV_TS_MAC_APPS": str(app.parent),
                     "HIVV_TS_MAC_CLI": str(out_dir / "tailscale"),
                     "PATH": str(shim)})
        out = r.stdout + r.stderr
        assert r.returncode == 1, out
        assert "needs macOS 13.0 or later" in out, out
        assert "10.13.6" in out, "name the box we are on"
        assert "too old for ANY Tailscale build" in out, (
            "an App Store fallback would not run here either")
        assert not (out_dir / "tailscale").exists(), (
            "no launcher for an app that cannot open")

    def test_a_supported_os_still_installs(self, tmp_path):
        shim = self._shim(tmp_path)
        app = self._fake_app(tmp_path)
        self._fake_sw_vers(shim, "14.5")
        out_dir = tmp_path / "out"
        out_dir.mkdir()
        r = run(["sh", str(SCRIPT)],
                env={"HIVV_TS_OS": "Darwin",
                     "HIVV_TS_MAC_APPS": str(app.parent),
                     "HIVV_TS_MAC_CLI": str(out_dir / "tailscale"),
                     "PATH": f"{out_dir}:{shim}"})
        out = r.stdout + r.stderr
        assert r.returncode == 0, out
        assert "Tailscale installed" in out, out
        assert (out_dir / "tailscale").is_file()

    def test_an_app_that_declares_no_minimum_never_blocks(self, tmp_path):
        """Unknown is not a refusal — same law as every other probe here."""
        shim = self._shim(tmp_path)
        app = self._fake_app(tmp_path, min_version=None)
        self._fake_sw_vers(shim, "10.13.6")
        out_dir = tmp_path / "out"
        out_dir.mkdir()
        r = run(["sh", str(SCRIPT)],
                env={"HIVV_TS_OS": "Darwin",
                     "HIVV_TS_MAC_APPS": str(app.parent),
                     "HIVV_TS_MAC_CLI": str(out_dir / "tailscale"),
                     "PATH": f"{out_dir}:{shim}"})
        assert r.returncode == 0, r.stdout + r.stderr
        assert (out_dir / "tailscale").is_file()

    def test_a_leftover_launcher_on_an_old_os_is_not_reported_healthy(
            self, tmp_path):
        """A launcher can outlive the reason it exists — an app put there
        by an older copy of this script, or by hand."""
        shim = self._shim(tmp_path)
        app = self._fake_app(tmp_path)
        self._fake_sw_vers(shim, "10.13.6")
        out_dir = tmp_path / "out"
        out_dir.mkdir()
        (out_dir / "tailscale").write_text('#!/bin/sh\nexec /nonexistent "$@"\n')
        (out_dir / "tailscale").chmod(0o755)
        r = run(["sh", str(SCRIPT)],
                env={"HIVV_TS_OS": "Darwin",
                     "HIVV_TS_MAC_APPS": str(app.parent),
                     "HIVV_TS_MAC_CLI": str(out_dir / "tailscale"),
                     "PATH": f"{out_dir}:{shim}"})
        out = r.stdout + r.stderr
        assert r.returncode == 1, out
        assert "needs macOS 13.0 or later" in out, out
        assert "already installed" not in out, (
            "an app that cannot open must never be called healthy")


if __name__ == "__main__":
    sys.exit(pytest.main([__file__, "-q"]))
