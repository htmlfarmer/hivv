"""The STREAM CONTRACT — hivv must never hand a client a finish-then-tools stream.

THE BUG THIS PINS (found and reproduced 2/2 live against https://hivv.org,
2026-12-15). OpenCode died on every tool-using turn with:

    AI.Error.InvalidProviderOutput: OpenAI Chat received content after the
    finish reason

`hivv setup opencode` and `hivv doctor` were both GREEN — the config was
written, the shim was answering, every endpoint reachable — because neither
one reads the BYTES. The hub put `finish_reason` on the wire before the
`tool_calls` frames it describes (they were held for release()), so the
stream itself was illegal. These tests pin the three pieces that now see it:

  1. _openai_stream_violations()  — the rule, read out of OpenCode's OWN
     AI-SDK (v2.5.1 binary), not guessed. The exact expression is
         if (n.finish !== void 0 && C.some(...)) throw "...after the finish"
     where `n.finish` is the ACCUMULATED finish (an EARLIER frame) and `C`
     is THIS frame's tool_calls → a frame carrying BOTH is legal.
  2. _stream_probe()             — one real streaming request WITH tools,
     the shape OpenCode sends. "No tool call arrived" is ok=None (unknown),
     NEVER ok=True: a probe that never reached the failing path must not be
     able to print a green tick.
  3. the wiring                  — doctor, setup opencode and setup auto
     all render ONE shared report (_stream_check_report), because two
     renderings of one verdict can only drift apart.

Everything here is OFFLINE: the probe takes an injected transport and the
commands take an injected probe (the same seam every other hivv test uses).

Run: python3 -m pytest tests/test_opencode_stream_probe.py -q
"""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_streamtest", CLI)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cli = _load_cli()


# ── fixtures: the streams ──────────────────────────────────────────────────

def fr(payload) -> str:
    return "data: " + json.dumps(payload) + "\n\n"


def content(text="hi"):
    return fr({"choices": [{"index": 0, "delta": {"content": text},
                            "finish_reason": None}]})


def tools(name="execute", tid="c1"):
    return fr({"choices": [{"index": 0, "delta": {"tool_calls": [{
        "index": 0, "id": tid, "type": "function",
        "function": {"name": name, "arguments": "{}"}}]},
        "finish_reason": None}]})


def finish(reason="tool_calls"):
    return fr({"choices": [{"index": 0, "delta": {},
                            "finish_reason": reason}]})


USAGE = fr({"choices": [], "usage": {"total_tokens": 9}})
DONE = "data: [DONE]\n\n"
STATS = fr({"choices": [{"index": 0, "delta": {},
                         "finish_reason": "stats",
                         "hivv_stats": {"total_tokens": 3}}]})


def broken_trace() -> list[str]:
    """THE SHAPE hivv actually served on 2026-12-15 (captured live):
    content, finish, usage, tool_calls, [DONE] — tools AFTER the finish."""
    return [content("Let me run that."), finish("tool_calls"), USAGE,
            tools(), DONE]


def good_trace() -> list[str]:
    """The legal order: tools before the finish."""
    return [content("Let me run that."), tools(), finish("tool_calls"),
            USAGE, DONE]


# ── 1. the rule ────────────────────────────────────────────────────────────

class TestViolations:
    def test_the_live_broken_trace_is_caught(self):
        v = cli._openai_stream_violations(broken_trace())
        kinds = [x["kind"] for x in v]
        assert kinds == ["tool_calls_after_finish"], v
        assert v[0]["severity"] == "error"
        assert v[0]["frame"] == 3, "the tool frame, after the finish at 1"
        assert "finish reason" in v[0]["note"]

    def test_the_legal_order_passes(self):
        assert cli._openai_stream_violations(good_trace()) == []

    def test_a_frame_carrying_both_finish_and_tools_is_legal(self):
        """THE SDK'S OWN SHAPE: n.finish is the finish of an EARLIER frame,
        so one frame holding finish_reason AND tool_calls cannot throw.
        Flagging it would cry wolf on the hub's job-based path."""
        both = [fr({"choices": [{"index": 0,
                                 "delta": {"tool_calls": [{
                                     "index": 0, "id": "c1",
                                     "function": {"name": "x",
                                                  "arguments": "{}"}}]},
                                 "finish_reason": "tool_calls"}]}), DONE]
        assert cli._openai_stream_violations(both) == []

    def test_content_after_finish_is_a_warning_not_an_error(self):
        """The OpenAI variant does not look at content; the Mistral variant
        throws the same message on it. Warn, never fail."""
        v = cli._openai_stream_violations(
            [content("a"), finish("stop"), content("late"), DONE])
        assert [x["kind"] for x in v] == ["content_after_finish"]
        assert v[0]["severity"] == "warn"

    def test_a_stream_with_no_finish_is_an_error(self):
        v = cli._openai_stream_violations([content("x"), DONE])
        assert [x["kind"] for x in v] == ["missing_finish"]
        assert v[0]["severity"] == "error"

    def test_a_missing_done_is_only_a_warning(self):
        v = cli._openai_stream_violations([content("x"), finish("stop")])
        assert [x["kind"] for x in v] == ["missing_done"]
        assert v[0]["severity"] == "warn"

    def test_the_stats_trailer_is_not_a_second_finish(self):
        """choice-less frames are trailers by law — they must not be read
        as a finish, or every hub stats frame would mask the real one."""
        v = cli._openai_stream_violations(
            [content("x"), STATS, finish("stop"), DONE])
        assert v == [], v

    def test_an_unparseable_data_line_is_reported_not_raised(self):
        v = cli._openai_stream_violations(["data: {not json\n\n", DONE])
        assert [x["kind"] for x in v] == ["bad_json"]

    def test_the_checker_is_pure_and_takes_bytes_too(self):
        raw = [c.encode() for c in good_trace()]
        assert cli._openai_stream_violations(raw) == []


# ── 2. the probe ───────────────────────────────────────────────────────────

class TestProbe:
    @staticmethod
    def _post_ok(url, payload, headers, timeout):
        assert payload["stream"] is True, "the probe must ask for a STREAM"
        assert payload["tools"], "without tools the failing path never runs"
        assert "Authorization" in headers
        return 200, "text/event-stream", "\n\n".join(good_trace()).encode()

    @staticmethod
    def _post_broken(url, payload, headers, timeout):
        return 200, "text/event-stream", "\n\n".join(broken_trace()).encode()

    @staticmethod
    def _post_no_tools(url, payload, headers, timeout):
        body = [content("just text"), finish("stop"), DONE]
        return 200, "text/event-stream", "\n\n".join(body).encode()

    def test_a_legal_exercised_stream_passes(self):
        r = cli._stream_probe("http://x/v1", api_key="k", post=self._post_ok)
        assert r["ok"] is True and r["exercised"] is True
        assert r["violations"] == [] and r["frames"] == 5

    def test_the_broken_stream_fails(self):
        r = cli._stream_probe("http://x/v1", post=self._post_broken)
        assert r["ok"] is False
        assert [v["kind"] for v in r["violations"]] == ["tool_calls_after_finish"]

    def test_never_exercised_is_unknown_not_a_pass(self):
        """ok=None, never True: a probe that never reached the failing path
        must not be able to print a green tick."""
        r = cli._stream_probe("http://x/v1", post=self._post_no_tools)
        assert r["ok"] is None and r["exercised"] is False
        assert "not exercised" in r["error"]

    def test_a_403_is_retried_once(self):
        """Measured 2026-12-15: a first-touch request answered 403 and the
        next five answered 200 — one retry is the difference between a
        truthful check and a false alarm."""
        calls = {"n": 0}

        def flaky(url, payload, headers, timeout):
            calls["n"] += 1
            if calls["n"] == 1:
                return 403, "text/plain", b"Forbidden"
            return 200, "text/event-stream", "\n\n".join(good_trace()).encode()

        r = cli._stream_probe("http://x/v1", post=flaky)
        assert calls["n"] == 2, "the 403 must be retried exactly once"
        assert r["ok"] is True, r

    def test_an_http_error_is_reported_not_raised(self):
        def boom(url, payload, headers, timeout):
            return 500, "text/plain", b"nope"
        r = cli._stream_probe("http://x/v1", post=boom)
        assert r["ok"] is False and "HTTP 500" in r["error"]

    def test_a_transport_exception_is_reported_not_raised(self):
        def dead(url, payload, headers, timeout):
            raise TimeoutError("timed out")
        r = cli._stream_probe("http://x/v1", post=dead)
        assert r["ok"] is False and "TimeoutError" in r["error"]

    def test_the_url_shape_is_normalised(self):
        assert cli._chat_url("https://hivv.org/v1") ==             "https://hivv.org/v1/chat/completions"
        assert cli._chat_url("http://127.0.0.1:3911/v1") ==             "http://127.0.0.1:3911/v1/chat/completions"
        assert cli._chat_url("https://x/v1/chat/completions") ==             "https://x/v1/chat/completions"
        assert cli._chat_url("https://x") == "https://x/v1/chat/completions"


# ── 3. TWO endpoints, because they are not the same stream ────────────────

class TestProbeForConnections:
    SHIM = "http://127.0.0.1:3911/v1"

    @staticmethod
    def _conn(state="shim", base=None):
        return [{"path": "/home/u/.config/opencode/opencode.jsonc",
                 "base_url": base or TestProbeForConnections.SHIM,
                 "state": state, "note": "x", "fix": ""}]

    def test_a_shim_config_is_probed_alongside_the_hub(self, monkeypatch):
        """THE POINT OF THE SECOND CHECK: measured the same day, the shim
        served a CLEAN stream (routing picked a local bee) while the hub
        reproduced the violation — and OpenCode's real failing request was
        prompt_est=114728, which skips every local bee and can only reach
        the hub. Checking the shim alone would have passed on a broken day.

        WHICH CHECK IS BAD IS DECIDED BY IDENTITY, NEVER BY A LITERAL HUB
        URL: test_dial_setup poisons HIVV_HUB at import time, so a module
        loaded after it freezes HUB = http://127.0.0.1:1 — keying on
        "https://hivv.org" made this test pass alone and fail in the full
        suite (the 2026-12-15 gate)."""
        seen = []

        def fake_probe(url, api_key=None, timeout=45.0, post=None):
            seen.append(url)
            bad = url.rstrip("/") != self.SHIM.rstrip("/")   # the hub target
            return {"endpoint": url, "frames": 9, "exercised": True,
                    "ok": not bad,
                    "violations": ([{"kind": "tool_calls_after_finish",
                                     "frame": 7, "severity": "error",
                                     "note": "x"}] if bad else []),
                    "elapsed_ms": 100}

        monkeypatch.setattr(cli, "_hivv_connection_state",
                            lambda paths=None: self._conn())
        monkeypatch.setattr(cli, "_stream_probe", fake_probe)
        monkeypatch.setattr(cli, "_opencode_api_key", lambda p=None: "k")

        r = cli._stream_probe_for_connections()
        assert len(seen) == 2, "config AND hub must both be probed"
        assert seen[0].rstrip("/") == self.SHIM.rstrip("/")
        assert seen[1].rstrip("/") == cli.HUB.rstrip("/"), (
            "the second check must be the hub, whatever this box calls it")
        assert r["ok"] is False and r["state"] == "violations"
        assert r["failed_on"] == "hub"
        # the top-level record describes the FAILED check, not a blend
        # (the fake hands back the URL it was given — the base)
        assert r["endpoint"].rstrip("/") == cli.HUB.rstrip("/")
        assert r["frames"] == 9
        assert len(r["checks"]) == 2

    def test_a_hub_config_is_probed_once(self, monkeypatch):
        seen = []
        monkeypatch.setattr(cli, "_hivv_connection_state",
                            lambda paths=None: self._conn(state="hub",
                                                          base="https://hivv.org/v1"))
        monkeypatch.setattr(cli, "_stream_probe",
                            lambda url, **kw: (seen.append(url),
                                               {"endpoint": url, "frames": 1,
                                                "exercised": True, "ok": True,
                                                "violations": [],
                                                "elapsed_ms": 5})[1])
        r = cli._stream_probe_for_connections()
        assert seen == ["https://hivv.org/v1"], "the hub config needs one check"
        assert r["ok"] is True and r["state"] == "ok"

    def test_no_live_endpoint_skips_without_a_failure(self, monkeypatch):
        monkeypatch.setattr(cli, "_hivv_connection_state",
                            lambda paths=None: self._conn(state="dead"))
        r = cli._stream_probe_for_connections()
        assert r["ok"] is None and r["state"] == "skipped"
        assert "no live hivv endpoint" in r["note"]

    def test_all_legal_but_one_never_exercised_is_unknown(self, monkeypatch):
        monkeypatch.setattr(cli, "_hivv_connection_state",
                            lambda paths=None: self._conn())
        monkeypatch.setattr(cli, "_opencode_api_key", lambda p=None: None)
        monkeypatch.setattr(cli, "_stream_probe",
                            lambda url, **kw: {"endpoint": url, "frames": 3,
                                               "exercised": False, "ok": None,
                                               "violations": [],
                                               "elapsed_ms": 5,
                                               "error": "no tool_call"})
        r = cli._stream_probe_for_connections()
        assert r["ok"] is None and r["state"] == "not_exercised"


# ── 4. the ONE rendering, shared by doctor and setup ───────────────────────

class TestReport:
    def test_a_legal_stream_reads_green_with_numbers(self):
        lines = cli._stream_check_report(
            {"state": "ok", "frames": 144, "checks": [{}, {}],
             "elapsed_ms": 4100})
        assert "legal" in lines[0] and "144 frames" in lines[0]

    def test_a_violation_names_the_kind_the_frame_and_the_fix(self):
        lines = cli._stream_check_report({
            "state": "violations", "endpoint": "https://hivv.org/v1/chat/completions",
            "violations": [{"kind": "tool_calls_after_finish", "frame": 8,
                            "note": "OpenAI Chat received content after the finish reason"}],
            "checks": [{}, {}]})
        blob = "\n".join(lines)
        assert "tool_calls_after_finish" in blob
        assert "frame 8" in blob
        assert "finish reason" in blob
        assert "https://hivv.org/v1/chat/completions" in blob
        assert "hivv-ai-gateway" in blob, "a report must name the ACTION"
        assert "shim repairs it" in blob, "say what keeps working meanwhile"

    def test_skipped_is_neutral_not_a_failure(self):
        lines = cli._stream_check_report({"state": "skipped",
                                          "note": "nothing to probe"})
        assert "not probed" in lines[0] and "nothing to probe" in lines[0]

    def test_a_transport_failure_warns_it_cannot_verify(self):
        """'We do not know' must not be printed as a red cross — a doctor
        that cries wolf on a slow network gets ignored on a broken one."""
        lines = cli._stream_check_report({"state": "unreachable",
                                          "error": "TimeoutError: timed out"})
        assert "could not verify" in lines[0]
        assert "TimeoutError" in lines[0]

    def test_not_exercised_is_a_warning_that_asks_for_a_rerun(self):
        lines = cli._stream_check_report({"state": "not_exercised",
                                          "elapsed_ms": 3000})
        assert "not exercised" in lines[0] and "re-run" in lines[0]


# ── 5. the wiring ──────────────────────────────────────────────────────────

def _fake_probe(state="violations"):
    if state == "ok":
        return {"state": "ok", "ok": True, "frames": 120,
                "exercised": True, "violations": [], "checks": [{}, {}],
                "elapsed_ms": 2500}
    if state == "skipped":
        return {"state": "skipped", "ok": None, "note": "nothing to probe"}
    return {"state": "violations", "ok": False, "frames": 9,
            "endpoint": "https://hivv.org/v1/chat/completions",
            "violations": [{"kind": "tool_calls_after_finish", "frame": 8,
                            "note": "OpenAI Chat received content after the finish reason"}],
            "checks": [{}, {}], "elapsed_ms": 2000}


class TestSetupOpencodeWiring:
    def test_the_command_prints_the_stream_verdict(self, monkeypatch, capsys):
        monkeypatch.setattr(cli, "_detect_client_tools", lambda: [
            {"id": "opencode", "label": "OpenCode", "state": "ok",
             "note": "P2P via the local dial shim"}])
        monkeypatch.setattr(cli, "_hivv_connection_state", lambda paths=None: [])
        monkeypatch.setattr(cli, "_stream_probe_for_connections",
                            lambda **kw: _fake_probe())
        ns = cli.build_parser().parse_args(["setup", "opencode"])
        cli.cmd_setup_tool(ns, "opencode")
        out = capsys.readouterr().out
        assert "opencode stream:" in out
        assert "tool_calls_after_finish" in out
        assert "hivv-ai-gateway" in out

    def test_the_json_door_carries_the_probe(self, monkeypatch, capsys):
        monkeypatch.setattr(cli, "_detect_client_tools", lambda: [
            {"id": "opencode", "label": "OpenCode", "state": "ok",
             "note": "ok"}])
        monkeypatch.setattr(cli, "_hivv_connection_state", lambda paths=None: [])
        monkeypatch.setattr(cli, "_stream_probe_for_connections",
                            lambda **kw: _fake_probe("ok"))
        ns = cli.build_parser().parse_args(["setup", "opencode", "--json"])
        cli.cmd_setup_tool(ns, "opencode")
        data = json.loads(capsys.readouterr().out)
        assert data["tool"] == "opencode"
        assert data["stream"]["state"] == "ok"
        assert data["stream"]["frames"] == 120

    def test_a_missing_opencode_is_reported_without_any_probe(
            self, monkeypatch, capsys):
        """Detection first, always: nothing installed → nothing probed."""
        monkeypatch.setattr(cli, "_detect_client_tools", lambda: [
            {"id": "opencode", "label": "OpenCode", "state": "missing",
             "fix": "https://opencode.ai"}])
        monkeypatch.setattr(
            cli, "_stream_probe_for_connections",
            lambda **kw: pytest.fail("a missing client must not be probed"))
        ns = cli.build_parser().parse_args(["setup", "opencode"])
        cli.cmd_setup_tool(ns, "opencode")
        assert "not installed" in capsys.readouterr().out


class TestDoctorWiring:
    def test_the_section_prints_the_shared_report(self, capsys):
        cli._doctor_stream_section(probe=_fake_probe())
        out = capsys.readouterr().out
        assert "opencode stream:" in out and "tool_calls_after_finish" in out

    def test_a_probe_that_raises_is_reported_not_propagated(
            self, monkeypatch, capsys):
        """A doctor must never die of its own check."""
        def boom(**kw):
            raise RuntimeError("nope")
        monkeypatch.setattr(cli, "_stream_probe_for_connections", boom)
        cli._doctor_stream_section()
        out = capsys.readouterr().out
        assert "probe failed" in out and "nope" in out

    def test_doctor_calls_it_right_after_the_clients_section(self):
        src = CLI.read_text(encoding="utf-8")
        # the CALL SITE, not the def (the def matches first)
        i = src.index("_doctor_keys_section()\n    _doctor_clients_section()")
        assert "_doctor_stream_section()" in src[i:i + 160], (
            "the stream line belongs at the end of the clients block")

    def test_doctor_fix_re_probes_after_the_repairs(self):
        src = CLI.read_text(encoding="utf-8")
        i = src.index('if getattr(args, "fix", False):')
        window = src[i:i + 4000]
        j = window.index("_conn_fixes = _fix_hivv_connections()")
        assert "_doctor_stream_section()" in window[j:], (
            "--fix must re-read the bytes after it repairs the endpoint")


class TestSetupAutoWiring:
    @staticmethod
    def _probe():
        return {"opencode": True, "python3": True, "downloader": True,
                "agent_running": True, "local_llm": [], "llm_runtimes": [],
                "opencode_cfg": Path("/tmp/none"), "volunteer": True,
                "tools_up": True, "firewall": True, "hub_reachable": True,
                "connections": [{"state": "shim", "note": "live"}]}

    def _step(self, stream):
        steps = cli._setup_auto(yes=False, probe=self._probe(),
                                do=lambda *a, **k: None, stream=stream)
        return [s for s in steps if s["id"] == "stream"]

    def test_a_legal_stream_is_a_safe_ok_step(self):
        (s,) = self._step(_fake_probe("ok"))
        assert s["kind"] == "safe" and s["state"] == "ok"
        assert "120 frames" in s["note"]

    def test_a_violation_is_an_error_step_with_the_command(self):
        (s,) = self._step(_fake_probe())
        assert s["state"] == "error"
        assert "tool_calls_after_finish" in s["note"]
        assert "hivv-ai-gateway" in s["cmd"]

    def test_no_probe_means_not_probed_never_a_failure(self):
        (s,) = self._step(None)
        assert s["state"] == "ok" and "not probed" in s["note"]

    def test_no_opencode_means_nothing_to_probe(self):
        p = self._probe()
        p["opencode"] = False
        steps = cli._setup_auto(yes=False, probe=p,
                                do=lambda *a, **k: None,
                                stream=_fake_probe())
        assert [s for s in steps if s["id"] == "stream"][0]["state"] == "ok"

    def test_the_command_never_opens_a_stream_when_a_probe_is_injected(
            self, monkeypatch):
        """The offline guarantee: an injected probe means the caller is
        exercising decisions, so the network must stay untouched."""
        monkeypatch.setattr(
            cli, "_stream_probe_for_connections",
            lambda **kw: pytest.fail("cmd_setup_auto reached the network "
                                     "with an injected probe"))
        ns = cli.build_parser().parse_args(["setup", "auto"])
        cli.cmd_setup_auto(ns, probe=self._probe(),
                           do=lambda *a, **k: None)

    def test_the_json_steps_still_carry_the_five_keys(self, capsys):
        ns = cli.build_parser().parse_args(["setup", "auto", "--json"])
        cli.cmd_setup_auto(ns, probe=self._probe(),
                           do=lambda *a, **k: None, stream=_fake_probe("ok"))
        data = json.loads(capsys.readouterr().out)
        assert all({"id", "kind", "state", "note", "cmd"} <= set(s)
                   for s in data["steps"])
        assert any(s["id"] == "stream" for s in data["steps"])
