"""The install must not require curl.

The published one-liner is ``curl -sSL … | bash``, but curl is NOT on every
box. Verified 2026-12-05:

  * Ubuntu **Server** seeds curl, Ubuntu **Desktop** does not
  * Debian and minimal images ship **wget** instead
  * Ubuntu 25.10+ **drops wget** for ``wcurl`` (which ships with curl)

So neither tool is safe to assume, and the old script both *required* curl
at the door and printed ``curl`` advice at every turn — a wget-only box was
handed the very error it had just hit.

Laws pinned here:

  1. every published install surface carries a **wget fallback** next to curl
  2. no ``curl`` invocation in the installer lives **outside the abstraction**
  3. a box with **neither** tool gets the exact per-OS install command, never
     a bare "need curl" (the no-dead-end law from ``test_setup_scripts``)
  4. **BEHAVIOURAL**: the installer's download-dependent checks pass with curl
     *hidden from PATH* — asserted by RUNNING ``--experiment`` against a local
     hub stub, not by grepping the source
  5. printed advice names a fetcher **this box has** (``_entry_fetch``)
"""
import os
import re
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
INSTALLER = REPO / "public_html" / "install-hivv.sh"
PUBLIC = REPO / "public_html"

# The command we promise works without curl. Pinned verbatim: a drifting
# spelling here is a doc that no longer matches what the script prints.
WGET_ONE_LINER = "wget -qO- https://hivv.org/install-hivv.sh | bash"

# The four helpers that ARE allowed to invoke curl.
ABSTRACTIONS = ("_dl", "_dl_resume", "_http_probe", "_entry_fetch")


def _read(rel: str) -> str:
    return (PUBLIC / rel).read_text(encoding="utf-8")


# ── 1. the published surfaces carry the fallback ───────────────────────────
class TestPublishedSurfacesCarryAWgetFallback:
    """Wherever we tell a human to paste a command, we also tell them what
    to do when the command we led with does not exist on their box."""

    def test_landing_page_offers_wget(self):
        assert WGET_ONE_LINER in _read("index.html"), (
            "the landing page offers only `curl | bash` — an Ubuntu Desktop "
            "visitor has no curl and no way forward")

    def test_cli_guide_offers_wget(self):
        assert WGET_ONE_LINER in _read("cli.html")

    def test_readme_offers_wget(self):
        body = (REPO / "README.md").read_text(encoding="utf-8")
        assert WGET_ONE_LINER in body

    def test_ai_txt_offers_wget(self):
        """ai.txt is the first file an AI fetches — it must not send an agent
        down a curl-only path either."""
        assert WGET_ONE_LINER in _read("ai.txt")

    def test_the_installer_header_documents_both(self):
        src = INSTALLER.read_text(encoding="utf-8")
        assert WGET_ONE_LINER in src, "the header must document the wget form"

    def test_the_fallback_sits_beside_the_curl_line_not_instead_of_it(self):
        """We KEPT curl as the lead — tests/test_windows_install.py and
        api/tests/install-tabs.test.js pin that string. The fallback is
        additive; this asserts we did not quietly delete the primary."""
        for rel in ("index.html", "cli.html"):
            body = _read(rel)
            assert "curl" in body and "wget" in body, rel


# ── 2. no curl invocation outside the abstraction ──────────────────────────
def _abstraction_spans(src: str) -> set:
    """Line indexes (0-based) belonging to the body of an allowed helper."""
    lines = src.splitlines()
    names = "|".join(map(re.escape, ABSTRACTIONS))
    spans, i = set(), 0
    while i < len(lines):
        if re.match(r"^(" + names + r")\(\) \{", lines[i]):
            j = i + 1
            while j < len(lines) and lines[j] != "}":
                spans.add(j)
                j += 1
            spans.add(j)
            i = j
        i += 1
    return spans


# curl used as a COMMAND — start of line, or after | & ; ( $(
_CURL_INVOCATION = re.compile(r"(^|[|;&(]|&&|\|\|)\s*curl\s")
# …versus curl mentioned in output the USER reads (messages, usage text)
_MESSAGE = re.compile(r"printf|_pass\(|_fail\(|_warn\(|_say\(|_die\(|usage:")


def _stray_curl_invocations(src: str) -> list:
    spans = _abstraction_spans(src)
    stray = []
    for n, line in enumerate(src.splitlines()):
        if line.strip().startswith("#"):
            continue
        if not _CURL_INVOCATION.search(line):
            continue
        if n in spans:
            continue
        if _MESSAGE.search(line):
            continue
        stray.append((n + 1, line.strip()))
    return stray


class TestTheInstallerNeverAssumesCurl:
    def test_all_four_helpers_exist(self):
        src = INSTALLER.read_text(encoding="utf-8")
        for name in ABSTRACTIONS:
            assert re.search(r"^" + re.escape(name) + r"\(\) \{", src, re.M), (
                f"{name}() is missing — the downloader abstraction collapsed")

    def test_no_curl_invocation_outside_the_abstraction(self):
        stray = _stray_curl_invocations(INSTALLER.read_text(encoding="utf-8"))
        assert not stray, (
            "curl is invoked outside _dl/_dl_resume/_http_probe/_entry_fetch, "
            "so a wget-only box breaks here:\n"
            + "\n".join(f"  line {n}: {t}" for n, t in stray))

    def test_the_scan_can_go_red(self, ):
        """A canary: the scan must actually FIRE on a bare curl call, or it is
        a test that can only ever pass."""
        synthetic = (
            "check() {\n"
            "    curl -fsSL https://example.invalid/x -o /tmp/x\n"
            "}\n"
        )
        assert _stray_curl_invocations(synthetic), (
            "the scan did not flag a bare curl call — it is blind")

    def test_the_scan_ignores_comments_and_messages(self):
        synthetic = (
            "# curl is optional here\n"
            "note() {\n"
            "    printf 'curl -sSL https://example.invalid | bash\\n'\n"
            "}\n"
        )
        assert not _stray_curl_invocations(synthetic), (
            "the scan flags comments/messages — it is too loud to be useful")


# ── 3. the neither-tool dead-end names a command ──────────────────────────
class TestTheDeadEndNamesAnExactCommand:
    def test_it_prints_the_per_os_install_command(self):
        src = INSTALLER.read_text(encoding="utf-8")
        # the block must exist and offer a real command per package manager
        for needle in ("apt-get install -y curl", "dnf install -y curl",
                       "pacman -S --noconfirm curl", "apk add curl"):
            assert needle in src, f"the dead-end never offers: {needle}"

    def test_it_is_not_a_bare_die(self):
        """The setup-scripts law: never print 'X is not installed' and exit."""
        src = INSTALLER.read_text(encoding="utf-8")
        assert '_die "need curl or wget to download the client"' not in src, (
            "the installer dead-ends with no command to run")

    def test_it_exits_nonzero(self, tmp_path):
        """Neither tool on PATH → the message above, exit 1, no traceback."""
        env = dict(os.environ, PATH=str(tmp_path), HIVV_HUB="http://127.0.0.1:1")
        # bash itself must still be findable, so give it a dir of symlinks
        # minus curl/wget.
        bindir = tmp_path / "bin"
        bindir.mkdir()
        # python3 must be PRESENT: it is checked before the downloader, so
        # omitting it would die on the Python message instead of ours.
        for tool in ("bash", "sh", "env", "uname", "printf", "cat", "ls",
                     "grep", "sed", "awk", "cut", "head", "mkdir", "chmod",
                     "mktemp", "rm", "cp", "mv", "sleep", "tput", "command",
                     "python3", "python", "pgrep", "wc", "sort", "tr"):
            for d in ("/usr/bin", "/bin"):
                p = Path(d) / tool
                if p.exists():
                    (bindir / tool).symlink_to(p)
                    break
        env["PATH"] = str(bindir)
        r = subprocess.run(
            ["bash", str(INSTALLER), "--prefix", str(tmp_path / "p"), "--yes"],
            capture_output=True, text=True, env=env, timeout=90,
        )
        assert r.returncode == 1, (r.returncode, r.stdout[-800:], r.stderr[-800:])
        out = r.stdout + r.stderr
        assert "neither curl nor wget" in out
        # Which REMEDY is right is platform truth, and the law is
        # "never dead-end: name the exact command" — satisfied differently
        # per OS. macOS ships curl, so there is nothing to install there and
        # the honest fix is the PATH the wrapper could not see; a Linux box
        # gets its package manager's install line. Hardcoding the Linux one
        # turned this red on the mac leg (L3).
        if sys.platform == "darwin":
            assert "/usr/bin is on your PATH" in out, out[-500:]
        else:
            assert "apt-get install -y curl" in out or "install curl" in out, out[-500:]
        assert "Traceback" not in out


# ── 4. BEHAVIOURAL: it actually installs with curl hidden ─────────────────
@pytest.fixture()
def hub_stub(tmp_path):
    """A local hub serving exactly what the installer fetches: /api/health
    and /hivv-cli.py. Loopback only — the pytest gate has no network."""
    (tmp_path / "api").mkdir()
    (tmp_path / "api" / "health").write_text('{"status":"healthy"}')
    # Serve the REAL client, exactly as the hub does. A placeholder here
    # makes CHECK 4 (`hivv-cli.py health` must print "healthy") fail — and
    # it only stayed hidden because the unpinned run fell back to the live
    # hivv.org and downloaded the genuine file.
    (tmp_path / "hivv-cli.py").write_bytes((PUBLIC / "hivv-cli.py").read_bytes())

    # A port is picked, the socket is CLOSED, and only then does http.server
    # try to bind it — so the stub can lose that race (and on the macOS leg
    # it did: every run died with `curl: (28) Failed to connect ... after
    # 7848 ms`, which is a symptom, never a cause). The old loop waited 5s
    # and then YIELDED ANYWAY, so the test reported an 8-second curl timeout
    # instead of the one line that would have named the real problem.
    #
    # Now: retry on a fresh port, and if none comes up, fail HERE with the
    # server's own stderr — a fixture that cannot start must say so, not
    # hand the test a dead URL.
    proc = None
    url = None
    err_path = tmp_path / "hub-stub.stderr"
    for _attempt in range(3):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        errf = open(err_path, "ab")
        proc = subprocess.Popen(
            ["python3", "-m", "http.server", str(port), "--bind", "127.0.0.1"],
            cwd=str(tmp_path), stdout=subprocess.DEVNULL, stderr=errf,
        )
        errf.close()
        for _ in range(50):
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.1)
        else:
            proc.terminate()
            proc.wait(timeout=10)
            proc = None
            continue
        url = f"http://127.0.0.1:{port}"
        break
    if url is None:
        detail = ""
        try:
            detail = err_path.read_text(errors="replace")[-600:]
        except OSError:
            pass
        raise AssertionError(
            "the hub stub never started listening — the test cannot run "
            f"(3 ports tried). http.server said: {detail!r}")
    try:
        yield url
    finally:
        if proc is not None:
            proc.terminate()
            proc.wait(timeout=10)


@pytest.fixture()
def no_curl_env(tmp_path):
    """An environment where `command -v curl` fails but wget still works.

    BASH_ENV is sourced by every non-interactive bash, so the shim reaches
    the installer itself — no symlink farm, no PATH rewrite, and wget stays
    genuinely available (asserted by the test below).
    """
    shim = tmp_path / "hide-curl.sh"
    shim.write_text(
        "command() {\n"
        '    if [ "${1:-}" = "-v" ] && [ "${2:-}" = "curl" ]; then return 1; fi\n'
        '    builtin command "$@"\n'
        "}\n"
    )
    env = dict(os.environ)
    env["BASH_ENV"] = str(shim)
    env["HOME"] = str(tmp_path / "home")
    (tmp_path / "home").mkdir(exist_ok=True)
    return env


def _run_experiment(hub_url, env, tmp_path, extra=()):
    # PIN the hub. tests/test_fallback.py assigns
    #     os.environ["HIVV_HUB"] = "http://127.0.0.1:1"
    # at IMPORT time — i.e. during collection, before any test runs — and
    # only restores it after its own module finishes. This file collects
    # earlier, so an unpinned run inherits a DEAD PORT and dies on
    #     curl: (7) Failed to connect to 127.0.0.1 port 1
    # for a reason that has nothing to do with curl. Seen live in the
    # nested `hivv verify` run: 3 failed / 3252 passed, all three here.
    env = dict(env, HIVV_HUB=hub_url)
    return subprocess.run(
        ["bash", str(INSTALLER), "--experiment",
         f"--prefix={tmp_path / 'prefix'}", *extra],
        capture_output=True, text=True, env=env, timeout=180,
        cwd=str(REPO),
    )


class TestAWgetOnlyBoxStillInstalls:
    """The whole point. Not a grep — a real run."""

    def test_experiment_passes_with_curl_hidden(self, hub_stub, no_curl_env,
                                                tmp_path):
        r = _run_experiment(hub_stub, no_curl_env, tmp_path)
        out = r.stdout + r.stderr
        assert r.returncode == 0, out[-2000:]
        assert "0 failed" in out, out[-2000:]
        # the two checks that USED to call bare curl:
        assert "HIVV hub is reachable" in out
        assert "hivv-cli.py downloaded successfully" in out

    def test_it_reports_wget_as_the_downloader(self, hub_stub, no_curl_env,
                                               tmp_path):
        """Proof the shim bit: the installer must see wget, not curl."""
        r = _run_experiment(hub_stub, no_curl_env, tmp_path)
        out = r.stdout + r.stderr
        assert "wget available" in out, out[-2000:]
        assert "curl available" not in out, (
            "curl was NOT hidden — this test proves nothing")

    def test_control_run_still_prefers_curl(self, hub_stub, tmp_path):
        env = dict(os.environ, HOME=str(tmp_path / "home"))
        (tmp_path / "home").mkdir(exist_ok=True)
        r = _run_experiment(hub_stub, env, tmp_path)
        out = r.stdout + r.stderr
        assert r.returncode == 0, out[-2000:]
        assert "curl available" in out

    def test_the_two_runs_agree_on_every_check(self, hub_stub, no_curl_env,
                                               tmp_path):
        """wget must be a drop-in, not a downgrade: identical verdicts.

        The only permitted differences are the downloader we name and the
        round-trip time (wget reports no timing — an unknown wait is not a
        zero wait, so it prints no time at all).
        """
        def verdicts(out):
            keep = []
            for line in out.splitlines():
                s = line.strip()
                if not s.startswith(("✓", "✗", "!")):
                    continue
                # drop the round-trip time entirely: curl reports one, wget
                # cannot — an unknown wait is not a difference in verdict.
                s = re.sub(r"\s*\(\d[\d.e]*s\)", "", s)
                if "available" in s:
                    continue          # curl vs wget — expected
                # ...and drop COLUMN ALIGNMENT. The "! port N already in use"
                # line embeds ss(8) output, whose padding is the width of the
                # widest value in THAT snapshot — so two runs of the same
                # check can differ by one space and nothing else. Comparing
                # raw strings made this test red under full-suite load while
                # it passed 27/27 in isolation: a verdict test that fails on
                # whitespace is measuring the terminal, not the installer.
                keep.append(re.sub(r"\s+", " ", s).strip())
            return keep

        with_curl = _run_experiment(hub_stub, dict(
            os.environ, HOME=str(tmp_path / "home")), tmp_path)
        without = _run_experiment(hub_stub, no_curl_env, tmp_path)
        assert with_curl.returncode == 0 and without.returncode == 0
        a = verdicts(with_curl.stdout + with_curl.stderr)
        b = verdicts(without.stdout + without.stderr)
        assert a == b, (
            "the wget-only run disagrees with the curl run:\n"
            + "\n".join(f"  curl: {x}\n  wget: {y}"
                        for x, y in zip(a, b) if x != y))


# ── 5. printed advice names a fetcher THIS box has ─────────────────────────
class TestPrintedAdviceIsRunnableOnThisBox:
    SRC = INSTALLER.read_text(encoding="utf-8")

    def test_entry_fetch_exists_and_picks_curl_first(self):
        assert "_entry_fetch()" in self.SRC
        # curl is still the canonical answer where we can detect it
        assert re.search(r"_entry_fetch\(\) \{.*?curl -sSL", self.SRC, re.S)

    def test_entry_fetch_falls_back_to_wget(self):
        assert re.search(r"_entry_fetch\(\) \{.*?wget -qO-", self.SRC, re.S), (
            "_entry_fetch never offers wget — printed advice would hand a "
            "wget-only box the very command that fails")

    def test_advice_is_built_from_the_helper_not_a_literal(self):
        """Every printed one-liner goes through _entry_fetch."""
        stray = []
        for n, line in enumerate(self.SRC.splitlines(), 1):
            if not re.search(r"printf.*install-%s\.sh", line):
                continue
            if "_entry_fetch" in line:
                continue
            if line.strip().startswith("#"):
                continue
            stray.append((n, line.strip()))
        assert not stray, (
            "printed advice hard-codes a fetcher:\n"
            + "\n".join(f"  line {n}: {t}" for n, t in stray))

# ── 6. the rest of the install story is not curl-only either ──────────────
class TestTheOtherEntryPointsAreNotCurlOnly:
    """install-hivv.sh is not the whole story.

    `rescue` is what you run when things are ALREADY broken, the `hivv`
    wrapper is the self-healing downloader, and setup-local.sh is the
    clone-and-run path. A fix that stopped at the installer would leave
    each of them curl-only — and rescue is the worst place for it."""

    def test_rescue_can_fetch_with_wget(self):
        src = (PUBLIC / "rescue").read_text(encoding="utf-8")
        assert "wget" in src, (
            "rescue is curl-only — the escape hatch dies on the exact box"
            " that most needs it")

    def test_the_wrapper_can_fetch_with_wget(self):
        src = (PUBLIC / "hivv").read_text(encoding="utf-8")
        assert "wget" in src, "the self-healing wrapper is curl-only"

    def test_setup_local_probes_with_wget_too(self):
        src = (REPO / "scripts" / "setup-local.sh").read_text(encoding="utf-8")
        assert "wget" in src, (
            "setup-local.sh would report a healthy gateway as down, and"
            " could not fetch the CLI, on a wget-only box")

    def test_printed_advice_is_not_hard_coded_to_curl(self):
        """Advice must name a fetcher THIS box has, everywhere we print it."""
        for name, path in (("hivv", PUBLIC / "hivv"),
                           ("setup-local.sh", REPO / "scripts" / "setup-local.sh")):
            src = path.read_text(encoding="utf-8")
            assert "entry_fetch" in src, (
                f"{name} prints a hard-coded curl one-liner as advice")
            assert not re.search(
                r'(echo|warn|printf)[^"]*"curl -sSL https://hivv\.org/install',
                src), f"{name} still hard-codes curl advice"

    def test_the_wrapper_dead_end_names_a_command(self):
        """The no-dead-end law, applied to the wrapper too."""
        src = (PUBLIC / "hivv").read_text(encoding="utf-8")
        assert 'echo "[hivv] need curl or wget to download the client"' not in src, (
            "the wrapper dead-ends with no command to run")
        assert "apt-get install -y curl" in src, (
            "the wrapper does not say how to get a downloader")


# -- 7. hermeticity: ambient env must not reach the installer ---------------
class TestTheRunIsHermetic:
    """A test that passes alone and fails in the full suite is worse than
    no test: it teaches you to ignore red.

    tests/test_fallback.py assigns HIVV_HUB=http://127.0.0.1:1 at IMPORT
    time (during collection) and only restores it after its own module.
    This file collects earlier, so anything unpinned here inherits a dead
    port. That is exactly what happened in the nested `hivv verify` run:
    3 failed / 3252 passed, all three of them here.
    """

    def test_a_poisoned_ambient_hub_does_not_leak_into_the_run(
            self, monkeypatch, hub_stub, tmp_path):
        monkeypatch.setenv("HIVV_HUB", "http://127.0.0.1:1")
        env = dict(os.environ, HOME=str(tmp_path / "home"))
        (tmp_path / "home").mkdir(exist_ok=True)
        r = _run_experiment(hub_stub, env, tmp_path)
        out = r.stdout + r.stderr
        assert r.returncode == 0, out[-2000:]
        assert "HIVV hub is reachable" in out, (
            "_run_experiment does not PIN HIVV_HUB — ambient env leaked "
            "into the run (test_fallback.py sets a dead port at import)")

    def test_the_helper_actually_passes_the_hub_it_was_given(self):
        """Structural guard: hub_url must reach the subprocess env."""
        import inspect
        src = inspect.getsource(_run_experiment)
        assert "HIVV_HUB=hub_url" in src, (
            "_run_experiment accepts hub_url and never uses it")
