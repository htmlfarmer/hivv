"""The degraded chat ladder — HIVV_FAILOVER_PLAN Phase 2.

"Hub down, your keys still work" made real: when hivv.org cannot answer,
`hivv chat` walks a ladder instead of hanging or dying —

  1. this machine's LLM (the same probe as `hivv chat --local`)
  2. the provider keys stored on THIS box — straight to the provider,
     never through hivv.org (L2: the key never leaves this machine)
  3. an honest report of every door tried (L1 never bricks, L3 always
     says WHO answered) — never a hang, never silence.

Pinned here:
  * the KEY rung answers with the banner + receipt and exit 0
  * the LOCAL rung wins BEFORE keys (ordering is the design)
  * a failed key is REPORTED, never hidden — and its secret never
    appears in any output (L2, sentinel-checked)
  * the report names hub · local LLM · keys · next (L3)
  * `--no-degrade` keeps the old hard failure (the escape hatch)
  * entry wiring: the breaker path AND the code-0 network path both
    reach the ladder
  * `_local_chat_ports()` still lists the common four after the
    extraction that shares it with `hivv chat --local`

In-process (spinner-style monkeypatching) for determinism — a real
`~/.local/share/hivv/llama` on 8080 must never decide a test's outcome.
The provider is a real local HTTP server; the hub is a closed port.
"""
from __future__ import annotations

import http.server
import importlib.util
import json
import os
import sys
import tempfile
import threading
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "public_html" / "hivv-cli.py"

# Isolate before the module computes its paths (the standard contract).
_PRE = {v: os.environ.get(v) for v in
        ("HIVV_STATE_DIR", "HIVV_CONFIG_DIR", "HIVV_HUB")}
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-degrade-")
os.environ["HIVV_CONFIG_DIR"] = tempfile.mkdtemp(prefix="hivv-test-degrade-cfg-")
os.environ["HIVV_HUB"] = "http://127.0.0.1:9"   # closed port, never a real hub

# xxx-shape ON PURPOSE: scan_secrets skips placeholder values (ellipsis or
# xxx runs) — a canary that must LOOK key-shaped for the test to mean
# anything still has to be provably non-credential. The pre-rename value
# lives in pushed history and is allowlisted BY VALUE in scan_secrets.py.
SENTINEL = "sk-xxxCANARY-do-not-print"


@pytest.fixture(scope="module", autouse=True)
def _restore_env_after_this_module():
    yield
    for var, pre in _PRE.items():
        if pre is None:
            os.environ.pop(var, None)
        else:
            os.environ[var] = pre


spec = importlib.util.spec_from_file_location("hivv_cli_degrade", CLI)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_degrade"] = hivv
spec.loader.exec_module(hivv)


class _Provider:
    """A local OpenAI-shaped provider (JSON or SSE, whichever the body
    asked for). status/content/requests are all controllable."""

    def __init__(self, content: str = "answer-from-key", status: int = 200):
        self.content = content
        self.status = status
        self.requests: list = []
        outer = self

        class H(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                n = int(self.headers.get("content-length") or 0)
                raw = self.rfile.read(n)
                outer.requests.append(raw)
                try:
                    wants_stream = bool(json.loads(raw).get("stream"))
                except Exception:
                    wants_stream = False
                if outer.status != 200:
                    body = b'{"error":{"message":"nope"}}'
                    ctype = "application/json"
                elif wants_stream:
                    body = (b'data: {"choices":[{"delta":{"content":"'
                            + outer.content.encode()
                            + b'"}}]}\n\ndata: [DONE]\n\n')
                    ctype = "text/event-stream"
                else:
                    body = json.dumps({
                        "choices": [{"message": {"role": "assistant",
                                                 "content": outer.content}}]
                    }).encode()
                    ctype = "application/json"
                self.send_response(outer.status)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass

        self.srv = http.server.HTTPServer(("127.0.0.1", 0), H)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/v1"

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


def _rec(name: str = "fake", endpoint: str | None = None,
         provider: str = "mimo") -> dict:
    return {"name": name, "provider": provider, "api_endpoint": endpoint,
            "api_key": SENTINEL, "format": "openai", "model": "fake-model"}


def _run_chat(monkeypatch, *, keys=(), ports=(), breaker=("up", 0.0),
              http_code=0, http_payload="network error: refused"):
    """Drive `_do_chat` down the non-streaming hub path with everything
    hub-ish monkeypatched. Raises SystemExit when the REPORT rung runs."""
    monkeypatch.setattr(hivv, "_tools_running", lambda: True)   # → entry 3
    monkeypatch.setattr(hivv, "_hub_get", lambda *a, **k: (200, {"nodes": []}))
    monkeypatch.setattr(hivv, "_tool_schemas", lambda profile=None: [])
    monkeypatch.setattr(hivv, "http",
                        lambda m, p, body=None, **kw: (http_code, http_payload))
    monkeypatch.setattr(hivv, "_hub_health_state", lambda: breaker)
    monkeypatch.setattr(hivv, "_local_chat_ports", lambda: list(ports))
    monkeypatch.setattr(hivv, "_key_list", lambda: list(keys))
    # NO_DEGRADE / DEGRADE_KEY keep their module defaults (False / "");
    # tests that need them set them BEFORE this call (monkeypatch reverts).
    hivv._do_chat("hello")


class TestKeyRung:
    def test_key_answers_when_the_hub_is_dead(self, monkeypatch, capsys):
        prov = _Provider(content="answer-from-key")
        try:
            _run_chat(monkeypatch, keys=[_rec(endpoint=prov.url)],
                      breaker=("down", 42.0))
            out = capsys.readouterr().out
        finally:
            prov.close()
        assert "answer-from-key" in out
        assert "unreachable — answering from your fake key (direct, no hub)" in out
        assert "(direct, local-key)" in out, "L3: the receipt must name the path"
        assert "mimo/fake-model" in out
        assert SENTINEL not in out, "L2: the key must never appear in output"
        # the request really went to the provider, with a real model name
        body = json.loads(prov.requests[0])
        assert body["model"] == "fake-model"
        assert body["messages"][0]["content"] == "hello"
        assert body["stream"] is False

    def test_network_error_path_reaches_the_ladder(self, monkeypatch, capsys):
        # entry wiring: the code-0 hub POST (FIRST outage, breaker still up)
        prov = _Provider(content="via-code-zero")
        try:
            _run_chat(monkeypatch, keys=[_rec(endpoint=prov.url)],
                      breaker=("up", 0.0), http_code=0,
                      http_payload="network error: refused")
            out = capsys.readouterr().out
        finally:
            prov.close()
        assert "via-code-zero" in out
        assert "(direct, no hub)" in out

    def test_key_pin_only_uses_the_named_key(self, monkeypatch, capsys):
        prov = _Provider(content="pinned-answer")
        try:
            monkeypatch.setattr(hivv, "DEGRADE_KEY", "other")
            with pytest.raises(SystemExit) as ei:
                _run_chat(monkeypatch,
                          keys=[_rec(name="fake", endpoint=prov.url)],
                          breaker=("down", 42.0))
            assert ei.value.code == 1
            out = capsys.readouterr().out   # the report rung ran
        finally:
            prov.close()
        assert prov.requests == [], "a key outside --key must never be called"
        assert "key 'other': not on this box" in out
        assert SENTINEL not in out


class TestLocalRung:
    def test_local_llm_wins_before_keys(self, monkeypatch, capsys):
        local = _Provider(content="answer-from-local")
        keyed = _Provider(content="answer-from-key")
        try:
            _run_chat(monkeypatch, ports=[local.port],
                      keys=[_rec(endpoint=keyed.url)],
                      breaker=("down", 42.0))
            out = capsys.readouterr().out
        finally:
            local.close()
            keyed.close()
        assert "answer-from-local" in out
        assert "answer-from-key" not in out, "ordering is the design: local first"
        assert keyed.requests == [], "the key rung must not run after a local answer"


class TestHonestReport:
    def test_report_names_every_door(self, monkeypatch, capsys):
        with pytest.raises(SystemExit) as ei:
            _run_chat(monkeypatch, keys=[], ports=[], breaker=("down", 42.0))
        assert ei.value.code == 1
        out = capsys.readouterr().out
        assert "unreachable — nothing local could answer" in out
        assert "circuit open, retry in" in out, "the report names the hub's state"
        assert "local LLM: none listening" in out
        assert "keys: none on this box" in out
        assert f"{hivv.APP} keys status" in out, "L3: every door + the next step"

    def test_failed_key_is_reported_never_hidden(self, monkeypatch, capsys):
        prov = _Provider(status=401)
        try:
            with pytest.raises(SystemExit) as ei:
                _run_chat(monkeypatch, keys=[_rec(endpoint=prov.url)],
                          breaker=("down", 42.0))
        finally:
            prov.close()
        assert ei.value.code == 1
        out = capsys.readouterr().out
        assert "fake: HTTP 401" in out, "a dead key is named, not swallowed"
        assert SENTINEL not in out, "L2: not even in the failure path"


class TestEscapeHatch:
    def test_no_degrade_keeps_the_hard_failure(self, monkeypatch, capsys):
        monkeypatch.setattr(hivv, "NO_DEGRADE", True)
        with pytest.raises(SystemExit) as ei:
            _run_chat(monkeypatch, keys=[], ports=[], breaker=("down", 42.0))
        assert ei.value.code == 1
        out = capsys.readouterr().out
        assert "failing fast (circuit open" in out
        assert "(direct, no hub)" not in out, "the ladder must not run"
        assert "nothing local could answer" not in out


class TestSharedPortsHelper:
    def test_local_chat_ports_still_lists_the_common_four(self):
        ports = hivv._local_chat_ports()
        assert isinstance(ports, list)
        for p in (8080, 8090, 11434, 1234):
            assert p in ports, f"the extraction dropped the common port {p}"
