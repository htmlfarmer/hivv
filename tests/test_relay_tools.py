#!/usr/bin/env python3
"""A relayed ask must know the time — tools + clock on the hub-relay path.

THE FAILURE THIS GUARDS AGAINST
───────────────────────────────
2026-12-13 (yalla → stuarts-imac-pro):

    $ hivv ask stuarts-imac-pro "what time is it?"
    ! no open LLM port on stuarts-imac-pro (192.168.1.106) — tried 8080
      (model bound to localhost only — the relay is the right path)
    trying the hub relay → stuarts-imac-pro …
    I do not have access to real-time information, so I cannot tell you
    what time it is right now.

The DIRECT path had carried the toolkit since the timezone work; the relay
path attached NOTHING — a bare user message to the model, no clock, no
schemas, no tool loop. So the one path that reaches a localhost-bound model
(the common case!) was the one path that could not answer a clock question.

THE FIX, pinned here
────────────────────
* the BARE ask (hivv ask's fallback) now attaches: HUB_IDENTITY_MSG first
  (constant prefix → warm KV cache), the measured clock for time questions,
  the fast-profile toolkit (allow-tier ONLY — an ask-tier tool must never
  ride the bee's identity), and a LOCAL tool loop (_bee_chat_with_tools)
  bounded by the relay's own 70s budget;
* hub-provided tools keep the OLD contract untouched: one round, return
  tool_calls for the hub's loop to run under the requester's identity;
* the context pre-flight drops tools that do not fit the slot but KEEPS
  the clock (~60 tokens) — a tiny slot still answers time;
* a 400 retries BARE instead of failing the job;
* hivv ask's DIRECT payload now carries the clock too — the bare retry
  drops the toolkit, and a model with the measured clock in front of it
  can answer time with no tool at all;
* setup.sh / setup-local.sh / setup-local.ps1 ASK to enable
  "hivv tools on", default YES — a fresh install should be able to serve
  its tools to the hive without anyone remembering a second command.

Run:
    python3 -m pytest tests/test_relay_tools.py -q
"""

from __future__ import annotations

import importlib.util
import io
import json
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

CLOCK_LINE = "MEASURED CLOCK — now (UTC): 2026-12-13 21:30:00 (Saturday)."


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_relay_tools", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["hivv_cli_relay_tools"] = mod
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


@pytest.fixture(scope="module")
def cli():
    return _load_cli()


def _src() -> str:
    return CLI.read_text(encoding="utf-8", errors="replace")


# ── a fake OpenAI-shaped endpoint ──────────────────────────────────────────
class _FakeLLM:
    """Answers chat completions: first call → a current_time tool_call,
    second → the final text. Records every request body it receives."""

    def __init__(self):
        self.requests: list = []

    def start(self) -> str:
        outer = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                body = json.dumps({"data": [{"id": "fake-model"}]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                n = int(self.headers.get("Content-Length") or 0)
                req = json.loads(self.rfile.read(n).decode() or "{}")
                outer.requests.append(req)
                has_tool_result = any((m or {}).get("role") == "tool"
                                      for m in req.get("messages") or [])
                if has_tool_result:
                    msg = {"role": "assistant", "content": "It is 12:34 UTC.",
                           "finish_reason": "stop"}
                else:
                    msg = {"role": "assistant", "content": None,
                           "tool_calls": [{"id": "c1", "type": "function",
                                           "function": {"name": "current_time",
                                                        "arguments": "{}"}}],
                           "finish_reason": "tool_calls"}
                choice = {"message": {k: v for k, v in msg.items()
                                      if k != "finish_reason"},
                          "finish_reason": msg["finish_reason"]}
                body = json.dumps({"model": "fake-model",
                                   "choices": [choice]}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        threading.Thread(target=srv.serve_forever, kwargs={"poll_interval": 0.1},
                         daemon=True).start()
        self._srv = srv
        return f"http://127.0.0.1:{srv.server_address[1]}/v1/chat/completions"

    def stop(self):
        self._srv.shutdown()
        self._srv.server_close()


@pytest.fixture()
def fake_llm():
    f = _FakeLLM()
    yield f
    f.stop()


def _wire(cli, fake_llm, *, clock=True, time_hub_calls=None):
    """Patch the module so _run_relay_job runs against the fake endpoint.
    Returns the list where hub http() calls are recorded."""
    hub_calls: list = []
    url = fake_llm.start()

    cli._relay_endpoints = lambda: [url]
    cli._volunteer_load = lambda: {"share_cpu": True}
    cli.read_state = lambda: {}
    cli.write_state = lambda st: None
    cli._real_model = lambda *a, **k: "fake-model"
    cli._ctx_size = lambda *a, **k: None          # no slot limit in tests
    cli._tool_tokens = lambda *a, **k: 100
    cli._tool_schemas = lambda profile=None: [
        {"type": "function", "function": {
            "name": "current_time", "description": "Get the current time",
            "parameters": {"type": "object", "properties": {}}}}]
    cli._tool_briefing = lambda profile=None: (
        "TOOL PRIORITY: use current_time for anything about the time.")
    # the tool loop runs tools HERE — stub the local executor
    cli._run_tool_calls = lambda calls: [
        {"role": "tool", "tool_call_id": c.get("id", "c1"),
         "content": "12:34 UTC"} for c in (calls or [])]

    def fake_http(method, path, *, body=None, token=None, timeout=15,
                  sign=True, base_url=None, with_headers=False, force=False):
        hub_calls.append((method, path, body))
        if path == "/api/tools/time-context":
            if time_hub_calls is not None:
                time_hub_calls.append(path)
            if not clock:
                raise AssertionError("_time_context_system must not call the "
                                     "hub for a non-time question")
            return 200, {"system": CLOCK_LINE}
        return 200, {}

    cli.http = fake_http
    return hub_calls


class TestBareRelayAsks:
    def test_time_question_gets_clock_tools_and_a_local_tool_round(self, cli, fake_llm):
        """THE regression: 'what time is it?' over the relay must come back
        with the time — clock system message in, tool loop run, answer out."""
        hub_calls = _wire(cli, fake_llm)
        payload = {"job_id": "j1", "secret": "s1",
                   "request": {"messages": [{"role": "user",
                                             "content": "what time is it?"}],
                               "max_tokens": 500}}
        log = io.StringIO()
        cli._run_relay_job(payload, log)

        # 1) the FIRST round carried identity → briefing → clock → user,
        #    the hub's own order, then the tools
        first = fake_llm.requests[0]
        msgs = first["messages"]
        assert msgs[0]["role"] == "system"
        assert msgs[0]["content"] == cli.HUB_IDENTITY_MSG, "identity must lead (KV cache law)"
        assert msgs[1]["content"].startswith("TOOL PRIORITY"), (
            "briefing sits between identity and clock — schemas say WHAT may "
            "be called, the briefing says to actually call them")
        assert msgs[2]["content"] == CLOCK_LINE, "the measured clock must ride a time question"
        assert msgs[3]["role"] == "user"
        assert first.get("tools"), "the fast-profile toolkit must be attached"
        assert first["tools"][0]["function"]["name"] == "current_time"

        # 2) the tool result came back in round 2, thinking ON for that round
        #    (the Gemma 4 law — a tool-result round must never force thinking off)
        assert len(fake_llm.requests) >= 2, "the local tool loop must run a second round"
        second = fake_llm.requests[1]
        assert any(m.get("role") == "tool" for m in second["messages"])
        assert second.get("chat_template_kwargs", {}).get("enable_thinking") is True

        # 3) the result POST carries the final answer
        results = [c for c in hub_calls
                   if c[1] == "/api/relay/jobs/j1/result"]
        assert results, "the job must report back"
        result = results[0][2]["result"]
        assert result["content"] == "It is 12:34 UTC."
        assert result["model"] == "fake-model"

    def test_non_time_question_never_calls_the_hub_clock_door(self, cli, fake_llm):
        """Ordinary chat must not ship its text down the time path — and its
        prompt must be identity + user only (byte-clean for non-time)."""
        hub_calls = _wire(cli, fake_llm, time_hub_calls=[])
        payload = {"job_id": "j2", "secret": "s2",
                   "request": {"messages": [{"role": "user",
                                             "content": "write a haiku about bees"}],
                               "max_tokens": 500}}
        cli._run_relay_job(payload, io.StringIO())
        first = fake_llm.requests[0]
        contents = [m.get("content") for m in first["messages"]]
        assert cli.HUB_IDENTITY_MSG in contents
        assert CLOCK_LINE not in contents, "no clock for a non-time question"
        time_calls = [c for c in hub_calls if c[1] == "/api/tools/time-context"]
        assert not time_calls, "the time door must not be called at all"

    def test_hub_provided_tools_keep_the_old_contract(self, cli, fake_llm):
        """When the HUB sent tools: ONE round, tool_calls returned for the
        hub's loop to execute under the requester's identity — this bee must
        NOT run them itself."""
        hub_calls = _wire(cli, fake_llm)
        tools = [{"type": "function", "function": {
            "name": "web_search", "description": "search",
            "parameters": {"type": "object", "properties": {}}}}]
        payload = {"job_id": "j3", "secret": "s3",
                   "request": {"messages": [{"role": "user", "content": "search x"}],
                               "max_tokens": 500, "tools": tools}}
        cli._run_relay_job(payload, io.StringIO())
        # exactly ONE model call — no local loop when the hub owns the tools
        assert len(fake_llm.requests) == 1
        assert fake_llm.requests[0]["tools"][0]["function"]["name"] == "web_search"
        results = [c for c in hub_calls
                   if c[1] == "/api/relay/jobs/j3/result"]
        assert results, "the job must report back"
        result = results[0][2]["result"]
        assert result.get("tool_calls"), "tool_calls go back to the hub, unrun"
        assert not result.get("content"), "content stays empty — the hub runs them"

    def test_clock_survives_when_the_toolkit_does_not_fit_the_slot(self, cli, fake_llm):
        """The pre-flight drops tools for a tiny slot — but the clock is the
        whole fix for a time question and must stay (~60 tokens)."""
        hub_calls = _wire(cli, fake_llm)
        cli._ctx_size = lambda *a, **k: 512        # slot smaller than tools+msg
        payload = {"job_id": "j4", "secret": "s4",
                   "request": {"messages": [{"role": "user",
                                             "content": "what time is it in Karachi"}],
                               "max_tokens": 500}}
        cli._run_relay_job(payload, io.StringIO())
        first = fake_llm.requests[0]
        assert not first.get("tools"), "tools that do not fit must be dropped"
        contents = [m.get("content") or "" for m in first["messages"]]
        assert any(c == CLOCK_LINE for c in contents), "the clock must survive the drop"
        assert not any(c.startswith("TOOL PRIORITY") for c in contents), (
            "the briefing names tools we just dropped — it goes with them")

    def test_the_loop_respects_the_relay_budget(self, cli):
        """deadline is checked BEFORE every round — a job past its 70s budget
        returns what it has instead of answering nobody (late = worthless)."""
        import time as _t
        answer = cli._bee_chat_with_tools(
            "http://127.0.0.1:1/v1/chat/completions",
            [{"role": "user", "content": "x"}], None, 10, True,
            max_rounds=3, deadline=_t.time() - 1)
        assert answer == "", "a past deadline must not start a round"


class TestDirectPathClock:
    def test_cmd_ask_direct_payload_carries_the_clock(self, cli):
        """The bare retry drops the toolkit — the clock is what keeps a time
        question answerable on the direct path too."""
        src = _src()
        assert "_clock_line = _time_context_system(msg)" in src
        i = src.find("_clock_line = _time_context_system(msg)")
        window = src[i:i + 900]
        assert '_msgs.insert(0, {"role": "system", "content": _clock_line})' in window, (
            "the direct payload must prepend the clock as a system message")

    def test_the_clock_is_fetched_once_not_per_port(self, cli):
        src = _src()
        i = src.find("_clock_line = _time_context_system(msg)")
        j = src.find("while _ports_queue:", i)
        assert 0 < (j - i) < 700, "fetch before the port loop, not inside it"


class TestBriefingStrip:
    def test_the_briefing_is_found_by_content_not_index(self, cli):
        """hivv chat drops the briefing when the tools are dropped — but the
        identity line sits at index 0, so the old _m[0] check NEVER fired and
        the briefing survived exactly when it must not (naming tools the model
        was not given). Find it by content."""
        src = _src()
        assert '_m[0].get("content") == _briefing_line' not in src, (
            "the index-0 strip is the bug — it can never match")
        assert "for _i, _mm in enumerate(_m):" in src


class TestSetupAsks:
    def test_setup_sh_asks_to_enable_tools_with_yes_default(self):
        src = (REPO / "setup.sh").read_text(encoding="utf-8")
        assert 'd_ask_yesno "Enable it now? (hivv tools on)" "y"' in src, (
            "setup.sh must ASK, default YES — a fresh install should serve "
            "its tools without a second command")
        # after the join flow, before exit 0 (runs for local-only too)
        i = src.find('d_ask_yesno "Enable it now? (hivv tools on)" "y"')
        assert i != -1
        tail = src[i:]
        assert "exit 0" in tail[:1500], "the tools step must sit before exit 0"

    def test_setup_local_sh_asks_the_same(self):
        src = (REPO / "scripts" / "setup-local.sh").read_text(encoding="utf-8")
        assert 'd_ask_yesno "Enable it now? (hivv tools on)" "y"' in src

    def test_setup_local_ps1_asks_the_same(self):
        src = (REPO / "scripts" / "setup-local.ps1").read_text(encoding="utf-8")
        assert 'Enable it now? (hivv tools on)' in src
        assert 'Read-Choice "Enable it now? (hivv tools on)" @("Yes - start it now", "No - skip (enable later: hivv tools on)") 1' in src
