"""Tests for `hivv stress` — N simultaneous STREAMING requests to ONE bee.

WHY THESE EXIST
`hivv ask` measures ONE request, so it cannot answer the question behind
"why does hivv stats show 0 for khoji?" — can this bee hold several at once,
does each still arrive token by token, and is running that many models on one
box actually wise?

The bulk of this file pins ONE thing: the OVERSUBSCRIPTION VERDICT, because
the first implementation of it was wrong in a way that would have shipped a
false accusation.

THE BUG WE CAUGHT OURSELVES (and these tests exist to keep it caught)
The obvious metric — aggregate tok/s divided by the sum of solo rates — scores
a HEALTHY box at 78% and warns "these 3 models are fighting over this box".
Measured live on khoji: its fast Qwen exits at 1.9s while the slow gemma runs
7.1s, so the fast stream's tokens get spread across a wall set by the slowest
and look like contention that never happened. The verdict must be
DURATION-WEIGHTED:

    expected   = sum over streams of (solo_rate x how long it ACTUALLY ran)
    efficiency = actual_tokens / expected

That reads 101-116% on the same healthy box, and still reads 0.50 when the
same three streams are genuinely slowed 2x — so it catches the real thing
without crying wolf.

Also pinned: `streamed` is VERIFIED, not assumed (2+ deltas more than 50ms
apart), because HTTP 200 does not mean a stream — a server can buffer and
hand back one blob while every downstream check passes.

No network: the hub call and every LLM stream are faked.
"""
import importlib.util
import json
import os
import sys
import tempfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI_PATH = REPO / "public_html" / "hivv-cli.py"

# Isolate state BEFORE import (same pattern as test_ask_flags): a developer's
# real state.json carrying "hivv thinking on" would change payloads.
_PRE_ENV = {k: os.environ.get(k) for k in ("HIVV_STATE_DIR", "HIVV_THINK")}
os.environ["HIVV_STATE_DIR"] = tempfile.mkdtemp(prefix="hivv-test-stress-")
os.environ.pop("HIVV_THINK", None)


@pytest.fixture(scope="module", autouse=True)
def _restore_env():
    yield
    for _k, _v in _PRE_ENV.items():
        if _v is None:
            os.environ.pop(_k, None)
        else:
            os.environ[_k] = _v


spec = importlib.util.spec_from_file_location("hivv_cli_stress", CLI_PATH)
hivv = importlib.util.module_from_spec(spec)
sys.modules["hivv_cli_stress"] = hivv
spec.loader.exec_module(hivv)


# --- the verdict: duration-weighted, never aggregate-over-solo ---------------

def _stream(port, tokens, duration, ok=True):
    return {"port": port, "ok": ok, "tokens": tokens, "duration_s": duration,
            "tok_per_s": (tokens / duration) if duration else None,
            "streamed": True, "saw_done": True, "ttft_s": 0.1, "error": None}


# The LIVE khoji shape: three different models with very different runtimes.
KHOJI_SOLOS = {8080: 19.4, 8081: 26.7, 8082: 18.1}
KHOJI_RESULTS = [
    _stream(8080, 114, 5.8),
    _stream(8081, 87, 2.8),      # the fast one - exits early
    _stream(8082, 126, 7.1),     # the slow one - sets the wall
]
KHOJI_PLAN = [8080, 8081, 8082]


def test_healthy_box_is_NOT_flagged_oversubscribed():
    """The regression this whole file exists for.

    The aggregate-over-solo metric scored this exact shape at 78% and would
    have told the operator their box was saturated when it was not.
    """
    v = hivv._scaling_verdict(KHOJI_SOLOS, KHOJI_RESULTS, 46.1, KHOJI_PLAN, False)
    assert v is not None, "a probed, multi-port run must produce a verdict"
    assert v["efficiency"] > 0.83, (
        "a healthy box scored %.3f - the early-exit distortion is back"
        % v["efficiency"])
    assert v["oversubscribed"] is False
    assert v["streams_judged"] == 3


def test_the_OLD_metric_really_would_have_false_alarmed():
    """Pin the bug itself, so nobody simplifies back into it.

    If this ever stops being materially harsher than the shipped verdict, the
    regression above has stopped testing anything.
    """
    agg = 46.1
    old_metric = agg / sum(KHOJI_SOLOS.values())
    shipped = hivv._scaling_verdict(KHOJI_SOLOS, KHOJI_RESULTS, agg, KHOJI_PLAN, False)
    assert old_metric < 0.83, "expected the old metric to trip the threshold"
    assert old_metric < shipped["efficiency"] - 0.10, (
        "the old metric should be materially harsher than the shipped one")


def test_genuine_contention_IS_still_caught():
    """Same three models, each slowed 2x - real oversubscription."""
    slowed = [
        _stream(8080, 114, 11.6),
        _stream(8081, 87, 5.6),
        _stream(8082, 126, 14.2),
    ]
    v = hivv._scaling_verdict(KHOJI_SOLOS, slowed, 23.0, KHOJI_PLAN, False)
    assert v["efficiency"] < 0.83, "2x contention scored %.3f" % v["efficiency"]
    assert v["oversubscribed"] is True


def test_a_stream_with_no_probe_is_skipped_not_scored_zero():
    """A missing probe is NO DATA, never a measured 0.

    Scoring the unprobed port as 0 would deflate expected and read a
    measurement gap as contention.
    """
    solos = dict(KHOJI_SOLOS)
    del solos[8082]                      # that port was never probed
    v = hivv._scaling_verdict(solos, KHOJI_RESULTS, 46.1, KHOJI_PLAN, False)
    assert v["streams_judged"] == 2, "the unprobed stream must not be judged"
    assert v["actual_tokens"] == 114 + 87, "only judged streams count"


def test_no_probes_means_no_verdict_not_zero():
    """null is not 0: we did not measure, so we do not score."""
    assert hivv._scaling_verdict({}, KHOJI_RESULTS, 46.1, KHOJI_PLAN, False) is None
    assert hivv._scaling_verdict(None, KHOJI_RESULTS, 46.1, KHOJI_PLAN, False) is None


def test_one_port_means_no_verdict():
    """A single port cannot be oversubscribed against itself."""
    assert hivv._scaling_verdict({8080: 19.4}, KHOJI_RESULTS, 46.1,
                                 [8080, 8080, 8080], False) is None


def test_queued_run_is_never_judged():
    """Queued streams share a slot by DESIGN - that is not contention.

    Stressing one port deliberately serialises; reporting the box as
    saturated would blame the hardware for a queue the operator asked for.
    The queue warning covers it instead.
    """
    assert hivv._scaling_verdict(KHOJI_SOLOS, KHOJI_RESULTS, 46.1,
                                 KHOJI_PLAN, True) is None


def test_fewer_than_two_judged_streams_is_no_verdict():
    """One stream proves nothing about concurrency."""
    v = hivv._scaling_verdict(KHOJI_SOLOS, [KHOJI_RESULTS[0]], 19.4,
                              [8080, 8080], False)
    assert v is None


def test_verdict_carries_its_own_threshold_and_context():
    """A consumer must be able to re-derive the decision, not just obey it."""
    v = hivv._scaling_verdict(KHOJI_SOLOS, KHOJI_RESULTS, 46.1, KHOJI_PLAN, False)
    assert v["threshold"] == hivv.MIN_SCALING_EFFICIENCY == 0.83
    assert v["ports"] == [8080, 8081, 8082]
    assert set(v["solo_tok_per_s"]) == {"8080", "8081", "8082"}
    assert v["gain_vs_one"] is not None, "context number should be present"
    assert v["expected_tokens"] > 0 and v["actual_tokens"] > 0


def test_oversubscribed_flag_matches_the_threshold_arithmetically():
    """The flag must be exactly efficiency < threshold, never hand-set."""
    for results, want in ((KHOJI_RESULTS, False), (
            [_stream(8080, 50, 5.8), _stream(8081, 40, 2.8),
             _stream(8082, 55, 7.1)], True)):
        v = hivv._scaling_verdict(KHOJI_SOLOS, results, 30.0, KHOJI_PLAN, False)
        assert v["oversubscribed"] is (v["efficiency"] < v["threshold"]) is want

# --- streaming is VERIFIED, not assumed --------------------------------------

def _fake_stream(monkeypatch, lines):
    """Replace urlopen with a reader that yields the given SSE lines."""
    import urllib.request

    class _Resp:
        def __init__(self):
            self._lines = lines

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def __iter__(self):
            for ln in self._lines:
                yield ln

    monkeypatch.setattr(urllib.request, "urlopen", lambda req, timeout=None: _Resp())


def test_single_delta_reports_unknown_not_a_verdict(monkeypatch):
    """One delta proves NOTHING about streaming — so it must be null, not False.

    A one-token reply ("Yes.") is legitimately a single delta, so False would
    be a claim we cannot support. streamed is only ever True (verified) or
    False (verified-buffered, 2+ deltas inside 50ms); one delta is no data —
    the same null-is-not-zero law the rest of the CLI keeps.
    """
    lines = [b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
             b"data: [DONE]\n\n"]
    _fake_stream(monkeypatch, lines)
    out = hivv._stress_one("127.0.0.1", 8080, "hi", model="m", max_tokens=10,
                           timeout=5, think_off=True, barrier=None)
    assert out["ok"] is True
    assert out["chunks"] == 1
    assert out["streamed"] is None, "one delta is no data, not a negative verdict"
    assert out["saw_done"] is True


def test_instant_deltas_read_as_a_buffer_not_a_stream(monkeypatch):
    """2+ deltas all inside 50ms arrived as ONE write wearing stream clothes."""
    lines = [b'data: {"choices":[{"delta":{"content":"a"}}]}\n\n',
             b'data: {"choices":[{"delta":{"content":"b"}}]}\n\n',
             b'data: {"choices":[{"delta":{"content":"c"}}]}\n\n',
             b"data: [DONE]\n\n"]
    _fake_stream(monkeypatch, lines)
    out = hivv._stress_one("127.0.0.1", 8080, "hi", model="m", max_tokens=10,
                           timeout=5, think_off=True, barrier=None)
    assert out["chunks"] == 3
    assert out["streamed"] is False, "instant deltas must read as a buffer"


def test_a_failure_returns_error_instead_of_raising(monkeypatch):
    """One dead port must not take the other N-1 measurements with it."""
    import urllib.request

    def boom(req, timeout=None):
        raise OSError("No route to host")

    monkeypatch.setattr(urllib.request, "urlopen", boom)
    out = hivv._stress_one("10.255.255.1", 8080, "hi", model="m", max_tokens=10,
                           timeout=5, think_off=True, barrier=None)
    assert out["ok"] is False
    assert "No route to host" in (out["error"] or "")
    assert out["tokens"] == 0


def test_barrier_makes_every_request_leave_at_once(monkeypatch):
    """Without the barrier we measure our own thread scheduling, not the bee."""
    import threading
    import urllib.request

    calls = []

    def fake_urlopen(req, timeout=None):
        calls.append(1)

        class _R:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def __iter__(self):
                yield b'data: {"choices":[{"delta":{"content":"x"}}]}\n\n'
                yield b"data: [DONE]\n\n"

        return _R()

    monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
    barrier = threading.Barrier(2)
    outs = [None, None]

    def run(i):
        outs[i] = hivv._stress_one("127.0.0.1", 8080, "hi", model="m",
                                   max_tokens=10, timeout=5, think_off=True,
                                   barrier=barrier)

    ts = [threading.Thread(target=run, args=(i,)) for i in range(2)]
    for t in ts:
        t.start()
    for t in ts:
        t.join(10)
    assert all(o and o["ok"] for o in outs), outs
    assert len(calls) == 2


# --- the command surface -----------------------------------------------------

def test_command_is_registered():
    # _resolve_cmds turns the name into the FUNCTION itself, not the string.
    assert hivv.COMMANDS.get("stress") is hivv.cmd_stress


def test_parser_exposes_the_documented_flags():
    ns = hivv.build_parser().parse_args(
        ["stress", "khoji", "-n", "5", "--port", "8081", "--no-baseline"])
    assert ns.name == "khoji"
    assert ns.count == 5
    assert ns.port == 8081
    assert ns.no_baseline is True
    assert ns.json_output is False


def test_defaults_match_the_help():
    ns = hivv.build_parser().parse_args(["stress", "khoji"])
    assert ns.count == 3, "the documented default is 3 simultaneous"
    assert ns.max_tokens == 200
    assert ns.baseline is False and ns.no_baseline is False


def test_no_tools_are_attached_by_construction():
    """_stress_one must not offer the toolkit: 1000+ prompt tokens of prefill
    and a possible tool loop would measure something other than speed."""
    import inspect
    src = inspect.getsource(hivv._stress_one)
    assert '"tools"' not in src and "'tools'" not in src
    assert "_tool_schemas" not in src
