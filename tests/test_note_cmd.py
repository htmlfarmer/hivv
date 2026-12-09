"""Tests for `hivv note` / `hivv notes` — the sender and the local stash.

WHY THIS FILE EXISTS
The FIRST end-to-end run of `hivv note ashy "hello there"` failed with its own
usage line. Nothing had caught it: note-door.test.js asserts the hub door's
source, note-door.test.js also asserts the CLI's dispatch, and neither ever
PARSED a real argv.

The cause was one argparse flag:

    node  nargs="+"   → greedy, swallows the MESSAGE too
                         node=['ashy','hello','there'], message=[]
    ask   nargs="?"   → takes exactly one, message gets the rest

`ask` has always used "?" for precisely this reason. So the rule this file
pins: a command with <target> <message> must parse target as "?" and message
as "*", and the sender must join target as a STRING (a list would join to
"a s h y").

No network: the hub door and the inbox are faked.
"""
import argparse
import importlib.util
import io
import json
import os
import sys
import tempfile
import time
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"

_PRE_ENV = {k: os.environ.get(k) for k in ("HIVV_STATE_DIR", "HIVV_THINK")}
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-note-")
os.environ.pop("HIVV_THINK", None)


@pytest.fixture(scope="module", autouse=True)
def _restore_env():
    yield
    for _k, _v in _PRE_ENV.items():
        if _v is None:
            os.environ.pop(_k, None)
        else:
            os.environ[_k] = _v


spec = importlib.util.spec_from_file_location("hivv_cli_note", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_note"] = hivv
spec.loader.exec_module(hivv)


# ── THE BUG: the message must survive parsing ───────────────────────────────

def test_note_splits_the_bee_from_the_message():
    """The regression. nargs="+" made every note die on its own usage line."""
    ns = hivv.build_parser().parse_args(
        ["note", "ashy", "your", "LAN", "ip", "is", "stale"])
    assert ns.node == "ashy", "the target must be ONE word, not the message"
    assert ns.message == ["your", "LAN", "ip", "is", "stale"]
    assert " ".join(ns.message) == "your LAN ip is stale"


def test_note_keeps_a_single_word_message():
    ns = hivv.build_parser().parse_args(["note", "khoji", "hello"])
    assert ns.node == "khoji"
    assert ns.message == ["hello"]


def test_note_flags_still_parse_after_positionals():
    """A flag must not be swallowed into the message."""
    ns = hivv.build_parser().parse_args(
        ["note", "ashy", "look", "at", "this", "--severity", "urgent", "--json"])
    assert ns.node == "ashy"
    assert ns.message == ["look", "at", "this"]
    assert ns.severity == "urgent"
    assert ns.json_output is True


def test_ask_and_note_agree_on_their_shape():
    """Both are <target> <message> commands; they must split the same way.

    This is the comparison that would have caught the bug: ask works, note
    did not, and nothing compared them.
    """
    a = hivv.build_parser().parse_args(["ask", "yalla", "whats", "up"])
    n = hivv.build_parser().parse_args(["note", "yalla", "whats", "up"])
    assert a.name == n.node == "yalla"
    assert a.message == n.message == ["whats", "up"]


def test_the_greedy_form_is_gone_from_the_source():
    """Pin the source too, so the flag cannot be reintroduced quietly.

    Scoped to sp_nt on purpose: repair legitimately uses nargs="+" (it has no
    message argument — the whole point of its node list is multi-word names),
    and a blanket "no nargs=+ anywhere" would fail on a command that is right.
    """
    import inspect
    src = inspect.getsource(hivv.build_parser)
    note_line = [l for l in src.splitlines()
                 if 'sp_nt.add_argument("node"' in l]
    assert note_line, "the note target argument must exist"
    assert 'nargs="+"' not in note_line[0], (
        'nargs="+" swallows the message — use "?" like ask does: '
        + note_line[0].strip())
    assert 'nargs="?"' in note_line[0]


# ── the sender joins its target as a STRING ─────────────────────────────────

def test_cmd_note_joins_a_string_target(monkeypatch, capsys):
    """nargs="?" hands back a string. A blind " ".join would emit "a s h y"."""
    seen = {}

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"ok": True, "id": "m_test"}).encode()

    def fake_urlopen(req, timeout=None):
        seen["url"] = req.full_url
        seen["body"] = json.loads(req.data.decode())
        return _Resp()

    monkeypatch.setattr(hivv.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(hivv, "_control_token", lambda: "")

    ns = argparse.Namespace(
        node="ashy", message=["hello", "there"], severity="info",
        json_output=True)
    hivv.cmd_note(ns)

    assert "ashy" in seen["url"], "the URL must name the bee, not spell it"
    assert "/agents/ashy/note" in seen["url"]
    assert " " not in seen["url"].split("/agents/")[1].split("/note")[0], (
        "a space in the node segment means the target was char-joined")
    assert seen["body"]["text"] == "hello there"


def test_cmd_note_accepts_a_list_target_to(monkeypatch):
    """Defensive: a future nargs change must not silently break the sender."""
    seen = {}

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return json.dumps({"ok": True, "id": "m_t"}).encode()

    def fake_urlopen(req, timeout=None):
        seen["url"] = req.full_url
        return _Resp()

    monkeypatch.setattr(hivv.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(hivv, "_control_token", lambda: "")

    hivv.cmd_note(argparse.Namespace(
        node=["khoji"], message=["hi"], severity="info", json_output=True))
    assert "/agents/khoji/note" in seen["url"]


def test_cmd_note_refuses_a_missing_message(monkeypatch, capsys):
    """No message → usage, not a blank note queued at someone."""
    with pytest.raises(SystemExit):
        hivv.cmd_note(argparse.Namespace(
            node="ashy", message=[], severity="info", json_output=False))
    # die() writes to STDERR — stdout stays clean for --json consumers.
    err = capsys.readouterr().err
    assert "usage:" in err


def test_cmd_note_refuses_an_unknown_severity(capsys):
    with pytest.raises(SystemExit):
        hivv.cmd_note(argparse.Namespace(
            node="ashy", message=["hi"], severity="catastrophic",
            json_output=False))
    assert "severity" in capsys.readouterr().err


# ── the local stash ─────────────────────────────────────────────────────────

def test_stash_is_idempotent_on_id():
    """The hub re-delivers an unacked message every poll — without dedupe one
    note would be appended once per heartbeat until the file filled."""
    hivv._notes_forget(None)
    payload = {"text": "hello", "severity": "info", "from": "operator",
               "node": "ashy", "ts": int(time.time())}
    hivv._notes_stash(payload, "m_1")
    hivv._notes_stash(payload, "m_1")
    hivv._notes_stash(payload, "m_2")
    assert len(hivv._notes_load()) == 2
    hivv._notes_forget(None)
    assert hivv._notes_load() == []


def test_a_corrupt_notes_file_never_breaks_the_command():
    """This file is read before EVERY command — failing loudly here would
    break everything the user actually typed."""
    hivv.NOTES_FILE.write_text("{not json")
    assert hivv._notes_load() == []


def test_an_empty_text_is_never_stashed():
    hivv._notes_forget(None)
    hivv._notes_stash({"text": "   "}, "m_blank")
    assert hivv._notes_load() == []


def test_the_nudge_is_silent_off_a_tty(monkeypatch):
    """A nudge nobody can read is noise — scripts and cron must see nothing."""
    hivv._notes_forget(None)
    hivv._notes_stash({"text": "hi", "ts": int(time.time())}, "m_x")

    class NoTTY(io.StringIO):
        def isatty(self):
            return False

    old = sys.stderr
    buf = NoTTY()
    sys.stderr = buf
    try:
        hivv._notes_nudge()
    finally:
        sys.stderr = old
    assert buf.getvalue() == ""


def test_the_nudge_prints_on_a_tty(monkeypatch):
    hivv._notes_forget(None)
    hivv._notes_stash({"text": "the actual message", "severity": "urgent",
                       "from": "operator", "ts": int(time.time())}, "m_y")

    class TTY(io.StringIO):
        def isatty(self):
            return True

    old = sys.stderr
    buf = TTY()
    sys.stderr = buf
    try:
        hivv._notes_nudge()
    finally:
        sys.stderr = old
    out = buf.getvalue()
    assert "the actual message" in out
    assert "operator" in out
    assert "hivv notes" in out, "it must say how to read and dismiss them"


def test_the_nudge_never_raises_on_junk():
    """It runs before every command; an exception here would break them all."""
    hivv.NOTES_FILE.write_text("[{bad")
    hivv._notes_nudge()   # must not raise


def test_notes_clear_empties_the_stash(capsys):
    hivv._notes_forget(None)
    hivv._notes_stash({"text": "x", "ts": int(time.time())}, "m_c")
    hivv.cmd_notes(argparse.Namespace(action="clear", json_output=True))
    assert json.loads(capsys.readouterr().out)["cleared"] is True
    assert hivv._notes_load() == []
