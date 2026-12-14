"""Tests for the `hivv ask` output modes: --json · --quiet · --details.

WHY THESE EXIST
The reply is the same in every mode — only the packaging differs:
  default   banner + streamed reply + timing footer (humans)
  --json    ONE JSON object on stdout, even on FAILURE — for AIs and
            scripts; no ANSI, no progress lines to parse around
  --quiet   reply TEXT ONLY — the mode an AI wants when it feeds the
            answer onward and tok/s noise would corrupt the pipeline
  --details the network transaction (endpoint, transport, thinking state,
            first-token, full timing) — what you want when something is
            SLOW and you need to know where the time went

Also pinned here: thinking is OFF by default in `ask` (the same rule
`hivv chat` uses). yalla's gemma is a reasoning model — with thinking on
it streams a `reasoning_content` preamble for ~11s before the first real
token, which IS the slowness users feel (first token 14.6s of a 16.0s
reply, 2026-11-19). The payload must carry
`chat_template_kwargs: {enable_thinking: false}` unless HIVV_THINK=1.

No network: the hub call and the LLM stream are both faked.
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

# Isolate state BEFORE the module import: think_off now resolves through
# _thinking_pref() → read_state(), so a state.json carrying
# `hivv thinking on` (a developer's real one) would flip these
# thinking-off-by-default assertions. Same pattern as test_upgrade_review.
_PRE_ENV = {k: os.environ.get(k) for k in ("HIVV_STATE_DIR", "HIVV_THINK")}
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-askflags-")
os.environ.pop("HIVV_THINK", None)   # a dev shell with HIVV_THINK=1 would flip these


@pytest.fixture(scope="module", autouse=True)
def _restore_env():
    yield
    for _k, _v in _PRE_ENV.items():
        if _v is None:
            os.environ.pop(_k, None)
        else:
            os.environ[_k] = _v


spec = importlib.util.spec_from_file_location("hivv_cli_ask", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_ask"] = hivv
spec.loader.exec_module(hivv)

import urllib.request  # noqa: E402  (patched globally in the fakes below)

BEE = {
    "id": "yalla", "name": "yalla", "lan_ip": "192.168.1.209", "ip": "192.168.1.209",
    "status": "online", "local_models": [{"port": 8080, "model": "m"}],
}


def sse_body():
    """A tiny streamed completion: role delta, two content deltas, done."""
    lines = [
        b'data: {"choices":[{"delta":{"role":"assistant","content":null}}]}\n\n',
        b'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n',
        b'data: {"choices":[{"delta":{"content":"lo"}}]}\n\n',
        b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        b'data: [DONE]\n\n',
    ]
    return lines


class FakeResponse:
    def __init__(self, lines):
        self._lines = lines

    def __iter__(self):
        return iter(self._lines)

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


@pytest.fixture
def fake_net(monkeypatch):
    """Hub + TCP + ports + stream: everything cmd_node_chat touches."""
    captured = {}

    def fake_http(method, path, **kw):
        if path == "/api/control/nodes":
            return 200, {"nodes": [dict(BEE)]}
        return 404, {}

    def fake_urlopen(req, timeout=None):
        captured["url"] = req.full_url
        captured["payload"] = json.loads(req.data.decode())
        return FakeResponse(sse_body())

    monkeypatch.setattr(hivv, "http", fake_http)
    monkeypatch.setattr(hivv, "_tcp_ok", lambda *a, **k: True)
    monkeypatch.setattr(hivv, "_node_llm_ports", lambda n: [8080])
    monkeypatch.setattr(hivv, "_local_ip", lambda: "")
    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    monkeypatch.delenv("HIVV_THINK", raising=False)
    return captured


def run_ask(monkeypatch, capsys, **kw):
    opts = {"json_output": False, "quiet": False, "details": False}
    opts.update(kw)                       # kwargs win, never collide
    args = argparse.Namespace(name="yalla", message=["hello"], **opts)
    hivv.cmd_node_chat(args)
    return capsys.readouterr()


class TestParserFlags:
    @pytest.mark.parametrize("verb", ["ask", "talk", "node-chat"])
    def test_all_three_verbs_have_the_modes(self, verb):
        p = hivv.build_parser()
        a = p.parse_args([verb, "yalla", "hi", "--json", "--quiet", "--details"])
        assert a.json_output is True
        assert a.quiet is True
        assert a.details is True

    def test_verbose_is_an_alias_for_details(self):
        p = hivv.build_parser()
        assert p.parse_args(["ask", "yalla", "hi", "--verbose"]).details is True

    def test_default_is_none_of_them(self):
        p = hivv.build_parser()
        a = p.parse_args(["ask", "yalla", "hi"])
        assert a.json_output is False and a.quiet is False and a.details is False


class TestJsonMode:
    def test_one_clean_json_object(self, fake_net, monkeypatch, capsys):
        out = run_ask(monkeypatch, capsys, json_output=True)
        d = json.loads(out.out)          # must parse — no banner mixed in
        assert d["ok"] is True
        assert d["bee"] == "yalla"
        assert d["transport"] == "direct"
        assert d["reply"] == "Hello"
        assert d["tokens"] == 2
        assert d["ttft_s"] is not None and d["ttft_s"] >= 0
        assert d["tok_per_s"] > 0
        assert d["endpoint"].endswith("/v1/chat/completions")

    def test_failure_is_json_too(self, monkeypatch, capsys):
        """A JSON consumer must never have to parse prose to learn it failed."""
        monkeypatch.setattr(hivv, "http", lambda *a, **k: (200, {"nodes": []}))
        args = argparse.Namespace(name="ghost", message=["hi"], json_output=True,
                                  quiet=False, details=False)
        with pytest.raises(SystemExit) as e:
            hivv.cmd_node_chat(args)
        assert e.value.code == 1
        d = json.loads(capsys.readouterr().out)
        assert d["ok"] is False
        assert "not found" in d["error"]

    def test_no_ansi_escapes_in_json(self, fake_net, monkeypatch, capsys):
        out = run_ask(monkeypatch, capsys, json_output=True)
        assert "\x1b[" not in out.out


class TestQuietMode:
    def test_reply_text_only(self, fake_net, monkeypatch, capsys):
        out = run_ask(monkeypatch, capsys, quiet=True)
        assert out.out == "Hello", (
            f"--quiet must be EXACTLY the reply, got {out.out!r}"
        )
        assert "\x1b[" not in out.out
        assert "tok/s" not in out.out
        assert "chatting with" not in out.out


class TestDetailsMode:
    def test_shows_the_transaction(self, fake_net, monkeypatch, capsys):
        out = run_ask(monkeypatch, capsys, details=True)
        assert "transaction" in out.out
        assert "endpoint" in out.out
        assert "192.168.1.209:8080" in out.out
        assert "first tok" in out.out
        assert "thinking" in out.out
        assert "Hello" in out.out


class TestThinkingOffByDefault:
    """The yalla slowness fix: a reasoning preamble of ~11s before the
    first content token — ask must not pay it unless asked to."""

    def test_payload_disables_thinking_by_default(self, fake_net, monkeypatch, capsys):
        run_ask(monkeypatch, capsys, json_output=True)
        kw = fake_net["payload"].get("chat_template_kwargs")
        assert kw == {"enable_thinking": False}, (
            "ask must send enable_thinking:false like hivv chat does"
        )

    def test_hivv_think_env_opts_back_in(self, fake_net, monkeypatch, capsys):
        monkeypatch.setenv("HIVV_THINK", "1")
        run_ask(monkeypatch, capsys, json_output=True)
        assert "chat_template_kwargs" not in fake_net["payload"], (
            "HIVV_THINK=1 must let the model think"
        )

    def test_details_reports_the_thinking_state(self, fake_net, monkeypatch, capsys):
        out = run_ask(monkeypatch, capsys, details=True)
        assert "thinking   off" in out.out


class TestSpeedLedgerCoercion:
    """`hivv speeds` crashed on its own data: provenance numeric columns
    arrive as STRINGS (pg numeric → JSON) and `sum(['1', '2'])` raised
    TypeError — in THREE places (summary, by-user, by-bee) because the
    coercion was applied at each read site and the rollup got missed.
    Now normalised ONCE on the rows; this runs the REAL cmd_speeds."""

    ROWS = [
        {"duration_ms": "100", "ttfb_ms": "50", "tokens_per_sec": "42",
         "principal": "u1", "answered_by_node": "masjid", "transport": "direct"},
        {"duration_ms": 300, "ttfb_ms": 120, "tokens_per_sec": 55,
         "principal": "u2", "answered_by_node": "masjid", "transport": "direct"},
        {"duration_ms": "200", "ttfb_ms": None, "tokens_per_sec": None,
         "principal": "u1", "answered_by_node": "yalla", "transport": "relay"},
    ]

    def _run(self, monkeypatch, capsys):
        def fake_http(method, path, **kw):
            if path.startswith("/api/provenance/requests"):
                return 200, {"data": {"rows": [dict(r) for r in self.ROWS]}}
            return 404, {}
        monkeypatch.setattr(hivv, "http", fake_http)
        args = argparse.Namespace(days=1, limit=50, json_output=True)
        hivv.cmd_speeds(args)
        return json.loads(capsys.readouterr().out)

    def test_string_numbers_do_not_crash_and_average_correctly(
            self, monkeypatch, capsys):
        d = self._run(monkeypatch, capsys)
        assert d["summary"]["requests"] == 3
        # (100 + 300 + 200) / 3 — strings and ints mixed must still average
        assert d["summary"]["avg_duration_ms"] == 200
        assert d["summary"]["avg_tokens_per_sec"] == 48.5   # (42+55)/2

    def test_rollups_survive_too(self, monkeypatch, capsys):
        """The by-user/by-bee rollups were the SECOND crash site — the
        coercion at read sites never reached them."""
        d = self._run(monkeypatch, capsys)
        by_user = {u["key"]: u for u in d["summary"]["by_user"]}
        assert by_user["u1"]["requests"] == 2
        assert by_user["u1"]["avg_duration_ms"] == 150      # (100+200)/2
        by_node = {n["key"]: n for n in d["summary"]["by_node"]}
        assert "masjid" in by_node and "yalla" in by_node


class TestToolkit400Retry:
    """An optional extra must never kill the conversation.

    wahi (2026-11-25) answers a BARE chat with OK but 400s the SAME request
    carrying `tools`. The context pre-flight cannot catch that: it only
    fires when the slot size is knowable, and here the slot looked big
    enough — so `hivv ask wahi` died on its only port and fell through to
    the relay (which then timed out at 45s while the bee answered in ~52s).
    Proven by relaying both payloads to that bee: no tools → done in 52s,
    with tools → error in 6s.

    The rule: on HTTP 400, strip the toolkit and ask the SAME port again.
    """

    @pytest.fixture
    def net_400(self, monkeypatch):
        """The wahi shape: tools → 400, bare → streamed answer."""
        sent = []

        def fake_http(method, path, **kw):
            if path == "/api/control/nodes":
                return 200, {"nodes": [dict(BEE)]}
            if path == "/api/tools/catalog":
                return 403, "nope"          # forces the offline fallback list
            return 404, {}

        def fake_urlopen(req, timeout=None):
            if req.full_url.endswith("/v1/chat/completions"):
                payload = json.loads(req.data.decode())
                if payload.get("tools"):
                    sent.append("tools")
                    raise urllib.error.HTTPError(
                        req.full_url, 400, "Bad Request", {},
                        io.BytesIO(b'{"error":{"message":"no tools"}}'))
                sent.append("bare")
            return FakeResponse(sse_body())

        monkeypatch.setattr(hivv, "http", fake_http)
        monkeypatch.setattr(hivv, "_tcp_ok", lambda *a, **k: True)
        monkeypatch.setattr(hivv, "_node_llm_ports", lambda n: [8080])
        monkeypatch.setattr(hivv, "_local_ip", lambda: "")
        monkeypatch.setattr(hivv, "_tool_schemas",
                            lambda profile=None: [{"type": "function", "function": {
                                "name": "probe",
                                "parameters": {"type": "object", "properties": {}}}}])
        monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
        monkeypatch.delenv("HIVV_THINK", raising=False)
        return sent

    def test_400_strips_the_toolkit_and_retries_the_same_port(self, net_400,
                                                              monkeypatch, capsys):
        out = run_ask(monkeypatch, capsys, json_output=True)
        d = json.loads(out.out)
        assert net_400 == ["tools", "bare"], (
            "the toolkit must be sent first, then retried WITHOUT it — "
            f"got {net_400}"
        )
        assert d["ok"] is True, d
        assert d["reply"] == "Hello"
        assert any("400 with tools" in e for e in d["errors"]), d["errors"]

    def test_the_retry_is_announced_to_a_human(self, net_400, monkeypatch, capsys):
        # the banner, the warning and the reply all share stdout (the same
        # stream the existing `port N failed` line already uses)
        out = run_ask(monkeypatch, capsys)
        assert "refused the toolkit (HTTP 400)" in out.out, out.out
        assert "retrying without tools" in out.out

    def test_no_retry_when_the_server_never_saw_tools(self, monkeypatch, capsys):
        """A 400 on a payload with NOTHING to strip must not loop."""
        monkeypatch.setattr(hivv, "http",
                            lambda *a, **k: (200, {"nodes": [dict(BEE)]})
                            if a[1] == "/api/control/nodes" else (404, {}))
        monkeypatch.setattr(hivv, "_tcp_ok", lambda *a, **k: True)
        monkeypatch.setattr(hivv, "_node_llm_ports", lambda n: [8080])
        monkeypatch.setattr(hivv, "_local_ip", lambda: "")
        monkeypatch.setattr(hivv, "_tool_schemas",
                            lambda profile=None: [])   # offline, no catalog
        calls = []

        def fake_urlopen(req, timeout=None):
            calls.append(req.full_url)
            raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {},
                                         io.BytesIO(b'{}'))

        monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
        monkeypatch.delenv("HIVV_THINK", raising=False)
        # the direct path fails, the relay (faked to 404) fails too, and a
        # JSON consumer gets its object on stdout BEFORE the nonzero exit
        with pytest.raises(SystemExit):
            run_ask(monkeypatch, capsys, json_output=True)
        d = json.loads(capsys.readouterr().out)
        assert d["ok"] is False
        assert any("400" in e for e in d["errors"]), d["errors"]
        chats = [u for u in calls if u.endswith("/v1/chat/completions")]
        assert len(chats) == 1, "nothing to strip → exactly one attempt"


class TestToolProfile:
    """The DIRECT path must ask for a profile, not ship the whole catalog.

    ezra (2026-12-08): `cmd_node_chat` called `_tool_schemas()` with no
    argument, so a direct `hivv ask` carried all 16 tools (~5,035 tokens)
    while the hub path passed `profile` and got `fast` (4 tools, ~1,067).
    Prefill on a 4-core CPU box measures ~53 tok/s, so 5,035 tokens is
    ~95s of prompt processing against `_bee_tool_round`'s 30s read timeout
    — every direct ask died with "port 8080 failed: timed out". This is
    the request that used to work at ctx=1024 only because the toolkit
    was stripped to avoid HTTP 400; fixing the context moved the failure
    one step later, to the timeout.

    `test_direct_tool_loop` already pins the hub-side call; this pins the
    direct side, and that the env override still reaches the old shape.
    """

    @staticmethod
    def _spy(seen):
        def _schemas(profile=None):
            seen.append(profile)
            return []
        return _schemas

    def test_the_direct_path_asks_for_the_fast_profile(self, fake_net,
                                                       monkeypatch, capsys):
        seen = []
        monkeypatch.setattr(hivv, "_tool_schemas", self._spy(seen))
        monkeypatch.delenv("HIVV_TOOL_PROFILE", raising=False)
        run_ask(monkeypatch, capsys, quiet=True)
        assert seen, "cmd_node_chat must offer the toolkit at all"
        assert seen[0] == "fast", (
            "the direct path must default to the fast profile — the full "
            "catalog cannot be prefetched inside the read timeout on a "
            f"CPU-only bee (got {seen[0]!r})")

    def test_the_env_override_selects_another_profile(self, fake_net,
                                                      monkeypatch, capsys):
        """HIVV_TOOL_PROFILE=all must restore the full toolkit verbatim."""
        seen = []
        monkeypatch.setattr(hivv, "_tool_schemas", self._spy(seen))
        monkeypatch.setenv("HIVV_TOOL_PROFILE", "all")
        run_ask(monkeypatch, capsys, quiet=True)
        assert seen and seen[0] == "all", seen


class TestThinkingTip:
    """Recommend `hivv thinking on` exactly when the wait is the problem.

    A slow first token is prompt processing (ezra: 12s warm, 70s under
    load), and with thinking off the screen is blank for all of it — which
    reads as HUNG rather than WORKING. The recommendation is only useful
    in that window: a fast reply must not nag, thinking already ON means
    the user is watching the reasoning, and a --quiet/--json consumer
    would have its pipeline corrupted by a stray line.
    """

    def test_a_slow_first_token_offers_the_switch(self):
        tip = hivv._thinking_tip(12.4, think_off=True, quiet=False)
        assert "hivv thinking on" in tip
        assert "12.4" in tip, "the tip should say WHY it was slow"

    def test_a_fast_reply_says_nothing(self):
        assert hivv._thinking_tip(0.4, think_off=True, quiet=False) == ""

    def test_the_threshold_is_not_a_hairline(self):
        assert hivv._thinking_tip(hivv._TIP_TTFT_S - 0.1,
                                  think_off=True, quiet=False) == ""
        assert hivv._thinking_tip(hivv._TIP_TTFT_S,
                                  think_off=True, quiet=False) != ""

    def test_thinking_already_on_needs_no_nagging(self):
        """They are already watching it stream — a tip would be noise."""
        assert hivv._thinking_tip(12.4, think_off=False, quiet=False) == ""

    def test_quiet_and_json_consumers_get_nothing(self):
        assert hivv._thinking_tip(12.4, think_off=True, quiet=True) == ""

    def test_no_measurement_is_not_a_slow_measurement(self):
        assert hivv._thinking_tip(None, think_off=True, quiet=False) == ""


class TestPortOrdering:
    """hivv ask must try the FASTEST port first, not the registry's first.

    khoji is the case: :8080 (gemma-4-E2B) averages 73.8s latency with 196
    failed attempts while :8081 (Qwen3-0.6B) answers in 0.4s — but the roster
    lists 8080 first, so every `hivv ask` burned the full 30s timeout before
    failing over. Measured live 2026-12-13: the fix took the same question
    from 30s+ (timeout, then a second attempt) to 0.6s.
    """

    MODELS = [
        {"port": 8080, "model": "gemma-4-E2B-it-Q4_K_M.gguf"},
        {"port": 8081, "model": "Qwen3-0.6B-Q4_K_M.gguf"},
        {"port": 8082, "model": "Qwen3-1.7B-Q4_K_M.gguf"},
    ]
    # khoji's real rows: (model stem, tps, ok, err)
    SAMPLES = [
        {"node_id": "khoji", "model": "gemma-4-E2B-it-Q4_K_M",
         "ewma_tps": 11.25, "ok_count": 24, "err_count": 196},
        {"node_id": "khoji", "model": "Qwen3-0.6B-Q4_K_M",
         "ewma_tps": 20.5, "ok_count": 160, "err_count": 49},
        {"node_id": "khoji", "model": "Qwen3-1.7B-Q4_K_M",
         "ewma_tps": 8.0, "ok_count": 32, "err_count": 187},
    ]

    def test_the_working_port_goes_first(self):
        out = hivv._order_ports_by_perf([8080, 8081, 8082], self.SAMPLES,
                                        self.MODELS, {"khoji"})
        assert out[0] == 8081, (
            "8081 is the only port that answers in 0.4s — going first is the "
            "whole point (registry order put the 73.8s one first)")

    def test_never_drops_a_port(self):
        """A measurement is HISTORY: a port with no row may be new, and
        dropping it would hide a model nobody has tried yet."""
        out = hivv._order_ports_by_perf([8080, 8081, 8082], self.SAMPLES,
                                        self.MODELS, {"khoji"})
        assert sorted(out) == [8080, 8081, 8082]

    def test_reliability_beats_raw_speed(self):
        """A port that answers instantly HALF the time is worse than one that
        answers reliably — the key is tps x ok_rate, not tps alone."""
        samples = [
            {"node_id": "x", "model": "fast-but-flaky",
             "ewma_tps": 50.0, "ok_count": 10, "err_count": 90},
            {"node_id": "x", "model": "steady",
             "ewma_tps": 20.0, "ok_count": 90, "err_count": 10},
        ]
        models = [{"port": 1, "model": "fast-but-flaky"},
                  {"port": 2, "model": "steady"}]
        out = hivv._order_ports_by_perf([1, 2], samples, models, {"x"})
        assert out[0] == 2, "50 t/s at 10% success loses to 20 t/s at 90%"

    def test_unmeasured_ports_keep_their_relative_order_at_the_end(self):
        out = hivv._order_ports_by_perf([7, 8081, 9], self.SAMPLES,
                                        self.MODELS + [{"port": 7}, {"port": 9}],
                                        {"khoji"})
        # 8081 (measured) first; 7 and 9 unmeasured keep 7 before 9
        assert out[0] == 8081
        assert out[1:] == [7, 9]

    def test_no_data_leaves_the_order_alone(self):
        """A perf-door outage must never cost a working fallback its ordering."""
        registry = [8080, 8081, 8082]
        assert hivv._order_ports_by_perf(registry, None,
                                         self.MODELS, {"khoji"}) == registry
        assert hivv._order_ports_by_perf(registry, [],
                                         self.MODELS, {"khoji"}) == registry
        assert hivv._order_ports_by_perf(registry, self.SAMPLES,
                                         [], {"khoji"}) == registry

    def test_empty_inputs_are_safe(self):
        assert hivv._order_ports_by_perf([], self.SAMPLES,
                                         self.MODELS, {"khoji"}) == []
        assert hivv._order_ports_by_perf([8080], None, None, None) == [8080]

    def test_rows_for_another_bee_are_ignored(self):
        """Only THIS bee's measurements may reorder ITS ports — using another
        box's numbers would put the wrong port first."""
        out = hivv._order_ports_by_perf([8080, 8081, 8082], self.SAMPLES,
                                        self.MODELS, {"someone-else"})
        assert out == [8080, 8081, 8082], "no rows for this bee → unchanged"

    def test_zero_success_rows_never_reorder(self):
        """_measured_perf drops zero-success rows (0 tok/s there would be a
        lie), so a port whose every attempt failed stays in registry order
        rather than being ranked as fastest."""
        samples = [{"node_id": "y", "model": "dead",
                    "ewma_tps": 0, "ok_count": 0, "err_count": 50}]
        models = [{"port": 1, "model": "dead"}, {"port": 2, "model": "other"}]
        out = hivv._order_ports_by_perf([1, 2], samples, models, {"y"})
        assert out == [1, 2]
