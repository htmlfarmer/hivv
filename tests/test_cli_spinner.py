#!/usr/bin/env python3
"""The CLI's waiting screen — an animated line on STDERR, never on stdout.

THE FAILURE THIS GUARDS AGAINST
───────────────────────────────
A chat spends ~0.8s on the roster + perf fetch + TCP/ctx probes before the
first token, and far longer when the bee is busy. The screen just SAT
there. The smart default made it worse: its note prints at 0.5s, so the eye
is already locked onto the line when it goes still — and silence reads as
"a hung CLI", which is indistinguishable from a broken one.

So the wait got a spinner. The three things that make it safe are the three
worth testing:

  1. STDERR only. stdout is the ANSWER (and JSON payloads, and piped
     output). A spinner written there would be spliced into the reply.
  2. Nothing at all off a TTY — pipes, CI and every test asserting on chat
     text stay byte-identical to before this existed.
  3. It erases itself before anything real is printed, so the transcript
     has no half-drawn line and no stray frame after the answer.

Run:
    python3 tests/test_cli_spinner.py
    python3 -m pytest tests/test_cli_spinner.py -q
"""

from __future__ import annotations

import importlib.util
import io
import os
import tempfile
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "public_html" / "hivv-cli.py"

FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"

# Isolate state BEFORE the module computes the CLI's paths — the same
# contract as test_cli_install / test_failure_diagnostics. The CLI module
# freezes STATE_DIR at import, and without this spinner inherited whatever
# an earlier module had left in the env: another module's dead-hub trips
# then rode into the in-process `_do_chat`'s circuit breaker and killed
# the spinner tests before a frame was painted (2026-12-05).
_PRE_STATE = os.environ.get("HIVV_STATE_DIR")
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-spinner-")


@pytest.fixture(scope="module", autouse=True)
def _restore_state_after_this_module():
    yield
    if _PRE_STATE is None:
        os.environ.pop("HIVV_STATE_DIR", None)
    else:
        os.environ["HIVV_STATE_DIR"] = _PRE_STATE


@pytest.fixture(scope="module")
def hivv():
    spec = importlib.util.spec_from_file_location("hivv_cli_spinner_test", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class TTY(io.StringIO):
    """A stream that claims to be a terminal."""

    def isatty(self) -> bool:
        return True


class Pipe(io.StringIO):
    """A stream that is a pipe."""

    def isatty(self) -> bool:
        return False


@pytest.fixture(autouse=True)
def clean_spinner(hivv):
    """Every test starts with no spinner and can never leak a thread."""
    hivv._SPIN = None
    hivv.PLAIN_OUTPUT = False
    yield
    if hivv._SPIN is not None:
        hivv._SPIN.hide()
    hivv._SPIN = None


# ── the primitive ────────────────────────────────────────────────────────

class TestSpinnerPrimitive:
    def test_off_a_tty_it_writes_nothing(self, hivv, monkeypatch):
        """Law 2: a pipe gets ZERO bytes — this is what keeps tests/CI clean."""
        err = Pipe()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        s = hivv._Spinner()
        s.show("🪷 waking the hive…")
        time.sleep(0.3)
        s.hide()
        assert err.getvalue() == "", repr(err.getvalue())

    def test_on_a_tty_it_paints_then_erases_itself(self, hivv, monkeypatch):
        """Law 1 + 3: animate on stderr, then leave the line clean."""
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        s = hivv._Spinner()
        s.show("🐝 dialing masjid:8080…")
        time.sleep(0.35)
        s.hide()
        out = err.getvalue()
        assert any(f in out for f in FRAMES), f"no frame painted: {out!r}"
        assert "🐝 dialing masjid:8080…" in out, out
        assert out.endswith("\r\x1b[K"), f"not erased: {out[-24:]!r}"

    def test_it_never_writes_to_stdout(self, hivv, monkeypatch):
        """Law 1: stdout is the ANSWER — a spinner there would corrupt it."""
        err, out = TTY(), io.StringIO()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        monkeypatch.setattr(hivv.sys, "stdout", out)
        s = hivv._Spinner()
        s.show("✨ thinking…")
        time.sleep(0.25)
        s.hide()
        assert out.getvalue() == "", repr(out.getvalue())
        assert err.getvalue() != ""

    def test_hide_is_idempotent(self, hivv, monkeypatch):
        """_spin_off() is called at every choke point; it must be free."""
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        s = hivv._Spinner()
        s.show("✨ thinking…")
        time.sleep(0.25)
        s.hide()
        once = err.getvalue()
        s.hide()
        s.hide()
        assert err.getvalue() == once, "hide() must erase at most once"

    def test_hide_before_any_show_writes_nothing(self, hivv, monkeypatch):
        """The shared print helpers call it unconditionally — no spinner,
        no bytes. This is what makes putting it in die() free."""
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        hivv._spin_off()
        assert err.getvalue() == ""

    def test_plain_output_disables_it(self, hivv, monkeypatch):
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        monkeypatch.setattr(hivv, "PLAIN_OUTPUT", True)
        s = hivv._Spinner()
        s.show("✨ thinking…")
        time.sleep(0.25)
        s.hide()
        assert err.getvalue() == ""

    def test_env_opt_out_disables_it(self, hivv, monkeypatch):
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        monkeypatch.setenv("HIVV_NO_SPINNER", "1")
        s = hivv._Spinner()
        s.show("✨ thinking…")
        time.sleep(0.25)
        s.hide()
        assert err.getvalue() == ""

    def test_relabelling_does_not_restart_the_thread(self, hivv, monkeypatch):
        """_spin() is called at every stage; one thread, many labels."""
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        s = hivv._Spinner()
        s.show("🐝 dialing masjid:8080…")
        time.sleep(0.2)
        thread = s._thread
        s.show("✨ masjid:8080 is thinking…")
        time.sleep(0.2)
        assert s._thread is thread, "relabel must not spawn a second thread"
        s.hide()
        assert "✨ masjid:8080 is thinking…" in err.getvalue()

    def test_spin_helpers_manage_one_shared_spinner(self, hivv, monkeypatch):
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        hivv._spin("🪷 waking the hive…")
        first = hivv._SPIN
        hivv._spin("🌐 asking hivv.org…")
        assert hivv._SPIN is first, "one spinner per process, not one per call"
        hivv._spin_off()
        out = err.getvalue()
        assert "🪷 waking the hive…" in out and "🌐 asking hivv.org…" in out
        assert out.endswith("\r\x1b[K"), repr(out[-24:])


# ── the wiring: does the CHAT path actually stop it before printing? ─────

def _fake_sse(lines):
    class Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def __iter__(self):
            return iter(lines)

    return Resp()


def _hub_ok(method, path, body=None, **kw):
    return 200, {"choices": [{"message": {"content": "hello from the hive"}}]}


class TestChatPathWiring:
    def test_hub_path_animates_and_cleans_up(self, hivv, monkeypatch, capsys):
        """End-to-end, offline: the screen runs during the wait and is gone
        before the answer reaches stdout."""
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        # tools already running → the non-streaming hub path (one blocking
        # call, which is exactly where a spinner earns its keep)
        monkeypatch.setattr(hivv, "_tools_running", lambda: True)
        monkeypatch.setattr(hivv, "_hub_get", lambda *a, **k: (200, {"nodes": []}))
        monkeypatch.setattr(hivv, "_tool_schemas", lambda profile=None: [])
        monkeypatch.setattr(hivv, "http", _hub_ok)

        hivv._do_chat("hi")

        out = capsys.readouterr().out
        assert out == "hello from the hive\n", repr(out)
        painted = err.getvalue()
        assert any(f in painted for f in FRAMES), f"never animated: {painted!r}"
        assert painted.endswith("\r\x1b[K"), f"left a line behind: {painted[-24:]!r}"

    def test_direct_path_stops_before_the_answer(self, hivv, monkeypatch, capsys):
        """The common case: a bee answers directly. The banner is the moment
        the wait ends, so the screen must be gone BEFORE it prints."""
        err = TTY()
        monkeypatch.setattr(hivv.sys, "stderr", err)
        monkeypatch.setattr(hivv, "_tools_running", lambda: True)
        monkeypatch.setattr(hivv, "_local_ip", lambda: "10.0.0.9")
        monkeypatch.setattr(hivv, "read_state", lambda: {})
        monkeypatch.setattr(hivv, "write_state", lambda d: None)
        monkeypatch.setattr(hivv, "_tcp_ok", lambda ip, port, timeout=0.8: True)
        monkeypatch.setattr(hivv, "_ctx_size", lambda *a, **k: 8192)
        monkeypatch.setattr(hivv, "_tool_tokens", lambda *a, **k: 0)
        monkeypatch.setattr(hivv, "_tool_schemas", lambda profile=None: [])
        monkeypatch.setattr(hivv, "_tool_briefing", lambda profile=None: None)
        monkeypatch.setattr(hivv, "_time_context_system", lambda msg: None)
        monkeypatch.setattr(hivv, "_report_perf", lambda *a, **k: None)
        monkeypatch.setattr(
            hivv, "_hub_get",
            lambda path, timeout=5.0, sign=True: (
                200, {"nodes": [{
                    "status": "online", "name": "masjid", "lan_ip": "10.0.0.5",
                    "local_models": [{"model": "gemma-4-e2b", "port": 8080}],
                }]}))
        monkeypatch.setattr(
            hivv.urllib.request, "urlopen",
            lambda req, timeout=None, **kw: _fake_sse([
                b'data: {"choices":[{"delta":{"content":"Hello"}}]}\n',
                b'data: {"choices":[{"delta":{"content":" from a bee"}}]}\n',
                b'data: [DONE]\n',
            ]))

        hivv._do_chat("hi")

        out = capsys.readouterr().out
        assert "Hello from a bee" in out, repr(out)
        assert not any(f in out for f in FRAMES), f"spinner leaked to stdout: {out!r}"
        painted = err.getvalue()
        assert any(f in painted for f in FRAMES), f"never animated: {painted!r}"
        assert "🐝 dialing masjid:8080…" in painted, painted[:400]
        assert "✨ masjid:8080 is thinking…" in painted, painted[:400]
        assert painted.endswith("\r\x1b[K"), f"left a line behind: {painted[-24:]!r}"

    def test_the_screen_is_silent_when_stderr_is_a_pipe(self, hivv, monkeypatch, capsys):
        """The same chat, piped: identical stdout, ZERO stderr bytes."""
        pipe = Pipe()
        monkeypatch.setattr(hivv.sys, "stderr", pipe)
        monkeypatch.setattr(hivv, "_tools_running", lambda: True)
        monkeypatch.setattr(hivv, "_hub_get", lambda *a, **k: (200, {"nodes": []}))
        monkeypatch.setattr(hivv, "_tool_schemas", lambda profile=None: [])
        monkeypatch.setattr(
            hivv, "http",
            lambda method, path, body=None, **kw: (
                200, {"choices": [{"message": {"content": "quiet"}}]}))

        hivv._do_chat("hi")
        assert capsys.readouterr().out == "quiet\n"
        assert pipe.getvalue() == ""


# ── the shared print helpers must all stop it first ─────────────────────

class TestPrintHelpersStopIt:
    """Each of these prints WITHOUT going through _do_chat's own choke
    points, so each needs its own. They are cheap: no spinner, no bytes."""

    @pytest.mark.parametrize("fn", ["die", "_print_maybe", "_print_no",
                                    "_print_tips"])
    def test_helper_stops_the_screen(self, hivv, fn):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split(f"def {fn}(")[1].split("\ndef ")[0]
        assert "_spin_off()" in body, f"{fn}() prints without stopping the screen"

    def test_why_silent_stops_it(self, hivv):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def _why_silent()")[1].split("\n    def ")[0]
        assert "_spin_off()" in body

    def test_the_banner_stops_it_on_the_first_token(self, hivv):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def _banner():")[1]
        body = body.split("\n                                for line in resp:")[0]
        assert "_spin_off()" in body, "the first token must erase the screen"


# ── the note the user actually reads ────────────────────────────────────

class TestSmartDefaultNote:
    def test_the_note_carries_a_bee_and_still_says_its_line(self, hivv,
                                                            monkeypatch, capsys):
        """The note printed before the chat. Tests elsewhere assert on the
        phrase 'asking the hive instead' — it must survive the emoji."""
        monkeypatch.setattr(hivv, "_refresh_wrapper_if_stale", lambda: None)
        monkeypatch.setattr(hivv, "_do_chat", lambda msg, **kw: None)

        hivv.main(["hows life"])

        out = capsys.readouterr().out
        assert "asking the hive instead" in out, out
        assert "\U0001f41d" in out, f"no bee on the note: {out!r}"


if __name__ == "__main__":
    raise SystemExit(pytest.main([__file__, "-q"]))
