"""Tests for `hivv thinking` — the reasoning toggle — and for the rule that
makes it safe: a tool-result round must NEVER force enable_thinking off.

WHY THESE EXIST
Two bugs shipped together (yalla, 2026-12-07):

1. THE EMPTY-REPLY BUG. A round whose last message is a tool RESULT sent
   `chat_template_kwargs: {enable_thinking: false}`. The Gemma 4 canonical
   template emits a turn opener after a tool_response ONLY when
   enable_thinking is true; with it off the prompt ends at
   </tool_response|> with no marker and the model often rolls an immediate
   EOS — an EMPTY reply reported as "gave nothing usable on port(s): 8080".
   Measured 0/6 usable with thinking off vs 6/6 with thinking on. It looked
   random because ONE tool still worked most of the time.

2. NO WAY TO SEE THE THINKING. Thinking could only be enabled by the
   HIVV_THINK env var (undocumented, per-run), and even then the reasoning
   stream was silently dropped. `hivv thinking on|off|hide` persists the
   choice and prints the reasoning dimmed as it streams.

Both paths are pinned here: the preference resolver (precedence + defaults),
the tool-round payload rule (the actual bug), and the printer contract.

No network: the bee round-trip is faked at urllib, state is a tmp file.
"""
import argparse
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

# isolate state BEFORE the module import (STATE_DIR is read at import time)
_PRE_ENV = {k: os.environ.get(k) for k in ("HIVV_STATE_DIR", "HIVV_HUB", "HIVV_THINK")}
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-thinking-")
os.environ["HIVV_HUB"] = "http://127.0.0.1:1"
os.environ.pop("HIVV_THINK", None)

_spec = importlib.util.spec_from_file_location("hivv_cli_thinking", str(CLI_PATH))
hivv = importlib.util.module_from_spec(_spec)
sys.modules["hivv_cli_thinking"] = hivv
_spec.loader.exec_module(hivv)


@pytest.fixture(scope="module", autouse=True)
def _restore_env():
    yield
    for _k, _v in _PRE_ENV.items():
        if _v is None:
            os.environ.pop(_k, None)
        else:
            os.environ[_k] = _v


@pytest.fixture(autouse=True)
def _clean_state():
    """Every test starts from an empty state.json and leaves it empty."""
    hivv.write_state({})
    yield
    hivv.write_state({})


# ── 1. the preference resolver ──────────────────────────────────────────────
class TestThinkingPref:
    def test_default_is_fast(self):
        assert hivv._thinking_pref() == (False, False), (
            "thinking must default OFF — fast answers are the default"
        )

    def test_state_on_enables_and_shows(self):
        hivv.write_state({"thinking": True})
        assert hivv._thinking_pref() == (True, True)

    def test_state_hidden_still_thinks(self):
        hivv.write_state({"thinking": True, "thinking_show": False})
        assert hivv._thinking_pref() == (True, False), (
            "hivv thinking hide must keep reasoning ON, only the display off"
        )

    def test_env_on_beats_state_off(self, monkeypatch):
        monkeypatch.setenv("HIVV_THINK", "1")
        assert hivv._thinking_pref() == (True, True)

    def test_env_off_beats_state_on(self, monkeypatch):
        hivv.write_state({"thinking": True})
        monkeypatch.setenv("HIVV_THINK", "0")
        assert hivv._thinking_pref() == (False, False), (
            "HIVV_THINK=0 must be able to force thinking off for one run"
        )

    def test_no_think_flag_beats_everything(self, monkeypatch):
        hivv.write_state({"thinking": True})
        monkeypatch.setenv("HIVV_THINK", "1")
        monkeypatch.setattr(hivv, "NO_THINK", True)
        try:
            assert hivv._thinking_pref() == (False, False)
        finally:
            monkeypatch.setattr(hivv, "NO_THINK", False)

    def test_plain_output_never_prints_reasoning(self):
        hivv.write_state({"thinking": True})
        monkeyplain = hivv.PLAIN_OUTPUT
        hivv.PLAIN_OUTPUT = True
        try:
            on, show = hivv._thinking_pref()
            assert on is True, "--plain must not disable thinking itself"
            assert show is False, "--plain must suppress the reasoning stream"
        finally:
            hivv.PLAIN_OUTPUT = monkeyplain


# ── 2. the tool-round payload rule (THE bug) ────────────────────────────────
class _FakeResp:
    def __init__(self, payload: bytes):
        self._p = payload

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def read(self):
        return self._p


@pytest.fixture
def captured_payload(monkeypatch):
    """Fake urllib so _bee_tool_round records the body it would send."""
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["body"] = json.loads(req.data.decode())
        return _FakeResp(json.dumps(
            {"choices": [{"message": {"content": "answer"}}]}
        ).encode())

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    monkeypatch.setattr(hivv, "_real_model", lambda url, timeout=2.0: "test-model")
    return seen


USER_MSG = {"role": "user", "content": "what time is it"}
TOOL_MSG = {"role": "tool", "tool_call_id": "c1", "content": "12:00"}


class TestToolRoundThinkingRule:
    def test_tool_result_round_never_forces_thinking_off(self, captured_payload):
        hivv._bee_tool_round("http://bee/v1/chat/completions",
                             [USER_MSG, TOOL_MSG], None, 100, think_off=True)
        kw = captured_payload["body"].get("chat_template_kwargs")
        assert kw == {"enable_thinking": True}, (
            "a round ending on a tool RESULT must keep thinking ON: the "
            "Gemma 4 template emits no turn opener otherwise and the bee "
            "replies EMPTY (the 2026-12-07 'gave nothing usable' bug)"
        )

    def test_user_round_stays_fast_when_thinking_off(self, captured_payload):
        hivv._bee_tool_round("http://bee/v1/chat/completions",
                             [USER_MSG], None, 100, think_off=True)
        kw = captured_payload["body"].get("chat_template_kwargs")
        assert kw == {"enable_thinking": False}, (
            "fast mode must still apply to ordinary (non-tool) rounds"
        )

    def test_thinking_on_sends_no_disable_kwarg(self, captured_payload):
        hivv._bee_tool_round("http://bee/v1/chat/completions",
                             [USER_MSG], None, 100, think_off=False)
        assert "chat_template_kwargs" not in captured_payload["body"], (
            "thinking ON = don't send the disable kwarg (server default)"
        )

    def test_thinking_on_tool_round_still_explicit(self, captured_payload):
        hivv._bee_tool_round("http://bee/v1/chat/completions",
                             [USER_MSG, TOOL_MSG], None, 100, think_off=False)
        kw = captured_payload["body"].get("chat_template_kwargs")
        assert kw == {"enable_thinking": True}

    def test_slice_ending_on_tool_result_is_covered(self, captured_payload):
        # the relay job slices messages[-6:] — same rule, same protection
        msgs = [{"role": "user", "content": "x"},
                {"role": "assistant", "content": None,
                 "tool_calls": [{"index": 0, "id": "c1", "type": "function",
                                 "function": {"name": "calculator",
                                              "arguments": "{}"}}]},
                TOOL_MSG]
        hivv._bee_tool_round("http://bee/v1/chat/completions",
                             msgs[-6:], None, 100, think_off=True)
        assert captured_payload["body"]["chat_template_kwargs"] == {
            "enable_thinking": True}


# ── 3. the reasoning printer ────────────────────────────────────────────────
class TestReasoningPrinter:
    def test_disabled_printer_prints_nothing(self, capsys):
        p = hivv._ReasoningPrinter(False)
        p.feed("secret thoughts")
        p.handoff()
        assert capsys.readouterr().out == ""

    def test_enabled_printer_dims_and_closes_on_handoff(self, capsys):
        p = hivv._ReasoningPrinter(True)
        p.feed("thinking")
        out = capsys.readouterr().out
        assert "thinking" in out and "\x1b[2m" in out
        p.handoff()
        out2 = capsys.readouterr().out
        assert "\x1b[0m" in out2 and out2.endswith("\n"), (
            "handoff must close the dim block with a newline so the answer "
            "starts on its own line"
        )

    def test_handoff_is_idempotent(self, capsys):
        p = hivv._ReasoningPrinter(True)
        p.feed("x")
        p.handoff()
        p.handoff()
        assert capsys.readouterr().out.count("\x1b[0m") == 1

    def test_empty_feed_does_not_open_the_block(self, capsys):
        p = hivv._ReasoningPrinter(True)
        p.feed("")
        p.handoff()
        assert capsys.readouterr().out == ""


# ── 4. the command ──────────────────────────────────────────────────────────
def _run_thinking(argv, capsys):
    args = hivv.build_parser().parse_args(argv)
    hivv.cmd_thinking(args)
    return capsys.readouterr().out


class TestThinkingCommand:
    def test_registered_in_commands(self):
        assert hivv.COMMANDS.get("thinking") is hivv.cmd_thinking

    def test_parser_accepts_the_actions(self):
        p = hivv.build_parser()
        for act in ("on", "off", "hide", "show"):
            assert p.parse_args(["thinking", act]).action == act
        assert p.parse_args(["thinking"]).action is None

    def test_on_persists_and_reports(self, capsys):
        out = _run_thinking(["thinking", "on"], capsys)
        assert hivv.read_state().get("thinking") is True
        assert hivv.read_state().get("thinking_show", True) is True
        assert "thinking ON" in out

    def test_off_persists(self, capsys):
        hivv.write_state({"thinking": True})
        out = _run_thinking(["thinking", "off"], capsys)
        assert hivv.read_state().get("thinking") is False
        assert "OFF" in out

    def test_hide_keeps_thinking_but_hides_display(self, capsys):
        _run_thinking(["thinking", "hide"], capsys)
        st = hivv.read_state()
        assert st.get("thinking") is True
        assert st.get("thinking_show") is False

    def test_show_restores_display(self, capsys):
        hivv.write_state({"thinking": True, "thinking_show": False})
        _run_thinking(["thinking", "show"], capsys)
        st = hivv.read_state()
        assert st.get("thinking") is True and st.get("thinking_show") is True

    def test_bare_command_reports_status(self, capsys):
        out = _run_thinking(["thinking"], capsys)
        assert "thinking" in out.lower() and "OFF" in out
        assert "hivv thinking on" in out or "thinking on" in out

    def test_status_mentions_env_override(self, capsys, monkeypatch):
        monkeypatch.setenv("HIVV_THINK", "1")
        out = _run_thinking(["thinking"], capsys)
        assert "HIVV_THINK" in out, "status must surface the per-run override"

    def test_unknown_action_is_a_usage_error(self):
        with pytest.raises(SystemExit) as ei:
            hivv.build_parser().parse_args(["thinking", "banana"])
        assert ei.value.code == 2, "bad action must be argparse usage error"

    def test_yes_no_survive_the_central_bool_normalizer(self, capsys):
        # _normalize_bool_args rewrites the positional "on"→"yes" BEFORE the
        # command sees it (the central yes/no law). cmd_thinking must map it
        # back — otherwise the documented `hivv thinking on` dies with
        # "unknown option 'yes'".
        for typed, expected in (("yes", True), ("no", False)):
            hivv.write_state({})
            args = hivv.build_parser().parse_args(["thinking", typed])
            hivv._normalize_bool_args(args)      # exactly what main() does
            hivv.cmd_thinking(args)
            capsys.readouterr()
            assert hivv.read_state().get("thinking") is expected, typed


# ── 5. the user-visible path: a local chat that CALLS a tool ──────────────
class TestLocalToolRoundTrip:
    """The exact 2026-12-07 failure: `hivv chat --local "what is 17 times 23"`
    → round 1 asks for a tool → round 2 (tool RESULT) came back EMPTY because
    fast mode forced thinking off. Pins the WHOLE path, not just the helper:
    a fake llama-server asserts on the payload of the round that matters."""

    def test_tool_round_keeps_thinking_on_while_round_one_stays_fast(
            self, monkeypatch, capsys):
        import json as _json
        import threading
        import http.server

        captured = []
        round_no = {"n": 0}

        class _Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("Content-Length", 0))
                body = _json.loads(self.rfile.read(n) or b"{}")
                captured.append(body)
                round_no["n"] += 1
                self.send_response(200)
                if round_no["n"] == 1:
                    self.send_header("Content-Type", "text/event-stream")
                    self.end_headers()
                    self.wfile.write((
                        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,'
                        '"id":"c1","type":"function","function":{"name":'
                        '"calculator","arguments":"{}"}}]}}]}\n\n'
                        'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
                        'data: [DONE]\n\n'
                    ).encode())
                else:
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(_json.dumps(
                        {"choices": [{"message": {"content": "17 x 23 = 391"}}]}
                    ).encode())

            def log_message(self, *a):
                pass

        srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            monkeypatch.setattr(hivv, "_local_chat_ports", lambda: [port])
            monkeypatch.setattr(hivv, "_real_model",
                                lambda url, timeout=2.0: "fake-model")
            monkeypatch.setattr(hivv, "_tool_schemas",
                                lambda profile=None: [{
                                    "type": "function",
                                    "function": {
                                        "name": "calculator",
                                        "description": "math",
                                        "parameters": {"type": "object",
                                                       "properties": {"expression": {"type": "string"}},
                                                       "required": ["expression"]}}}])
            monkeypatch.setattr(hivv, "_exec_tool_locally",
                                lambda name, args: {"role": "tool",
                                                    "tool_call_id": args.get("id"),
                                                    "content": "391"})
            hivv.write_state({})   # thinking OFF — the default the bug lived on
            hivv._chat_local_only("what is 17 times 23", stream=True, think_off=True)
        finally:
            srv.shutdown()

        out = capsys.readouterr().out
        assert "391" in out, f"the tool round-trip must ANSWER, got {out!r}"
        assert len(captured) >= 2, "expected round 1 (tool call) + round 2"
        assert captured[0].get("chat_template_kwargs") == {"enable_thinking": False}, (
            "round 1 (user message) must stay in fast mode")
        assert captured[-1].get("chat_template_kwargs") == {"enable_thinking": True}, (
            "round 2 (tool RESULT) must force thinking on — this is THE fix; "
            "with enable_thinking:false the Gemma 4 template emits no turn "
            "opener after tool_response and the reply comes back EMPTY")
        assert (captured[-1].get("messages") or [{}])[-1].get("role") == "tool"


# ── 6. wiring: the hub request carries thinking, help is documented ────────
class TestWiring:
    def test_hub_request_declares_thinking_when_on(self):
        src = CLI_PATH.read_text(encoding="utf-8")
        assert 'req_body["thinking"] = True' in src, (
            "the hub reads the thinking FIELD (not chat_template_kwargs) — "
            "without it the hub strips every reasoning chunk"
        )

    def test_sub_help_has_an_entry(self, capsys):
        hivv._print_sub_help("thinking")
        out = capsys.readouterr().out
        assert "no help yet" not in out
        assert "on" in out and "off" in out

    def test_router_never_disables_thinking_on_tool_rounds(self):
        src = (REPO / "api" / "lib" / "router.js").read_text(encoding="utf-8")
        assert "_toolResultRound" in src
        assert "enable_thinking: (options.gen?.thinking || _toolResultRound)" in src, (
            "the hub's tool loop has the same rule as the CLI: a tool-result "
            "round must not send enable_thinking:false (empty-reply bug)"
        )
