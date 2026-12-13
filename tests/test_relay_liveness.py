#!/usr/bin/env python3
"""Regression tests: a relay job must never stall the agent's loop.

THE FAILURE THIS GUARDS AGAINST
───────────────────────────────
2026-12-02 (yalla): `hivv ask yalla ...` over the hub relay succeeded exactly
HALF the time, in a perfect alternation:

    relay #1 -> ok in 45.7s      relay #2 -> failed in 55.7s
    relay #3 -> ok in 4.7s       relay #4 -> failed in 55.3s
    relay #5 -> ok in 4.7s

Three faults, each needed for the symptom:

1. **The agent slept a full heartbeat after doing work.** The loop's sleep
   was `HEARTBEAT_S - elapsed`, where `elapsed` is measured from the moment
   the inbox poll RETURNED. After answering a job (a few seconds), that is
   ~55s of sleep — and the next job, created immediately, waited the whole
   of it. A requester with a 55s timeout lost every other request by about
   one second.

2. **The relay job ran SYNCHRONOUSLY inside the inbox dispatch.** One job
   blocked the heartbeat AND the inbox poll for up to the job's 70s budget.
   The coding job directly below already carried the comment "never block
   the heartbeat/inbox loop" — the relay job never got the same treatment,
   and a relay is far more common than a coding job.

3. **The job looped over the RAW legacy endpoint list** (`_RELAY_LOCAL_
   ENDPOINTS`, five hardcoded ports) instead of the alive-probed
   `_relay_endpoints()`. On a box with one model, four dead ports burned a
   40s timeout each — 160s against a 90s hub TTL.

The fixes, pinned here:

  * a poll that DELIVERED work sleeps 1s and goes straight back to the
    long-poll (the long-poll IS the wait); an empty poll still uses the
    heartbeat cadence;
  * `inference_job` is dispatched on a THREAD with an in-flight set, so a
    duplicate delivery cannot be answered twice;
  * the job iterates `_relay_endpoints()`, never the raw list;
  * the budget constant stays BELOW the hub's 90s TTL, with room to report.

Verified live after the fix (yalla, 2026-12-02):

    relay #1 -> ok in 5.3s · #2 1.1s · #3 2.1s · #4 1.1s · #5 1.0s
    then 6/6 ok in a second run (1–2s each)

Run:
    python3 -m pytest tests/test_relay_liveness.py -q
"""

from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_relay", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


def _src() -> str:
    return CLI.read_text(encoding="utf-8", errors="replace")


def _agent_loop_body() -> str:
    """The heartbeat + inbox loop, from `while not stop_event` to its end."""
    src = _src()
    start = src.find("while not stop_event.is_set():")
    assert start != -1, "the agent loop marker moved"
    # Quote-free end marker: escaping nested quotes in a search literal is
    # how the first draft of this test silently searched for a backslash.
    end = src.find("] agent stopping", start)
    assert end != -1, "the agent loop end marker moved"
    return src[start:end]


def _dispatch_body() -> str:
    src = _src()
    start = src.find("def _dispatch_inbox_message")
    assert start != -1
    end = src.find("\ndef ", start + 10)
    return src[start:end]


class TestSleepAfterWork:
    def test_a_cycle_that_did_work_does_not_sleep_a_heartbeat(self):
        """THE core regression: sleeping ~55s after answering is what made
        every OTHER request time out."""
        body = _agent_loop_body()
        assert "if got_msgs:" in body, "the loop must branch on whether it did work"
        sleep_branch = body[body.find("if got_msgs:"):]
        assert "sleep_for = 1" in sleep_branch, (
            "a cycle that delivered work must go straight back to the long-poll")

    def test_got_msgs_is_set_when_messages_arrive(self):
        body = _agent_loop_body()
        assert "got_msgs = True" in body, "messages must mark the cycle as having done work"
        assert "got_msgs = False" in body, "the flag must reset every cycle"

    def test_the_flag_resets_before_the_poll(self):
        """Resetting AFTER the poll would leak one cycle's work into the next
        and sleep a heartbeat for no reason."""
        body = _agent_loop_body()
        reset = body.find("got_msgs = False")
        poll = body.find("_dispatch_inbox_message")
        assert reset != -1 and poll != -1
        assert reset < poll, "got_msgs must be cleared before the poll runs"

    def test_the_inbox_clock_starts_before_the_poll(self):
        """THE 30-SECOND RELAY (2026-12-13): last_inbox_at was stamped
        AFTER http() returned, so the empty-cycle sleep computed
        HEARTBEAT_S - elapsed from the moment dispatch FINISHED — never
        counting the ~50s the long-poll spent on the wire. The result was
        a 50s poll + 58s sleep = ~110s cycle (measured live: the iMac's
        heartbeat advanced 111s), an inbox duty cycle of 45%, and every
        relay job that landed in the sleep gap waiting up to ~60s just to
        be PICKED UP (measured: 46s vs 0.8-2.8s when the agent was already
        polling). Stamping before the call makes elapsed include the poll
        hold: 50s poll + ~8s sleep = ~60s cycle, duty ~83%, pickup gap
        <= ~10s.
        """
        body = _agent_loop_body()
        stamp = body.find("last_inbox_at = int(time.time())")
        poll = body.find('inbox?wait=')
        assert stamp != -1, "the inbox clock must be stamped somewhere in the loop"
        assert poll != -1, "the long-poll must exist in the loop"
        assert stamp < poll, (
            "last_inbox_at must be stamped BEFORE the long-poll starts — "
            "stamped after it returns, the empty-cycle sleep never counts "
            "the poll's own hold and the agent goes dark for ~58s each cycle")

    def test_an_empty_poll_keeps_the_heartbeat_cadence(self):
        """The sleep must still exist for the no-work case — otherwise an idle
        bee spins on a long-poll that returns instantly."""
        body = _agent_loop_body()
        assert "HEARTBEAT_S - elapsed" in body, (
            "an idle cycle must still sleep the heartbeat cadence")


class TestRelayRunsOffTheLoop:
    def test_inference_job_is_dispatched_on_a_thread(self):
        """THE core regression: synchronous dispatch blocked the heartbeat and
        the inbox poll for up to the job's whole budget."""
        body = _dispatch_body()
        block = body.split('kind == "inference_job"', 1)
        assert len(block) == 2, "the inference_job branch is missing"
        branch = block[1].split("elif kind ==", 1)[0]
        assert "threading.Thread" in branch, (
            "a relay job must run on a thread — it can take 70s and must "
            "not stall the loop")
        # the branch hands off to the thread wrapper, which runs the job
        assert "_relay_job_thread" in branch, (
            "the thread must target the relay job wrapper")

    def test_the_relay_branch_is_not_a_bare_call(self):
        """No synchronous `_run_relay_job(...)` at the dispatch site."""
        body = _dispatch_body()
        branch = body.split('kind == "inference_job"', 1)[1].split("elif kind ==", 1)[0]
        bare = re.search(r"^\s*_run_relay_job\(payload, log_path\)\s*$", branch, re.M)
        assert bare is None, "the relay job is still dispatched synchronously"

    def test_duplicate_deliveries_are_suppressed(self):
        """The hub re-delivers an unclaimed message on every poll — without an
        in-flight set one job would be answered several times."""
        body = _dispatch_body()
        assert "_relay_inflight" in body, "the relay needs an in-flight set"
        assert "already in flight" in body, "a duplicate must be skipped, not re-run"

    def test_the_thread_wrapper_clears_the_inflight_set(self):
        src = _src()
        start = src.find("def _relay_job_thread")
        assert start != -1, "the relay thread wrapper is missing"
        body = src[start:src.find("\ndef ", start + 10)]
        assert "_run_relay_job" in body, "the wrapper must run the job"
        assert "_relay_inflight.discard" in body, (
            "a finished job must leave the in-flight set or the bee "
            "permanently refuses that job_id")
        assert "finally:" in body, "the discard must run even when the job raises"

    def test_the_lock_and_set_are_defined(self):
        src = _src()
        assert re.search(r"^_relay_jobs_lock\s*=\s*threading\.Lock\(\)", src, re.M), (
            "_relay_jobs_lock must be defined at module level")
        assert re.search(r"^_relay_inflight\s*:\s*set", src, re.M), (
            "_relay_inflight must be defined at module level")


class TestTheEndpointList:
    def test_the_job_uses_the_alive_probed_list(self):
        """THE third fault: the job looped over the RAW legacy list, so four
        dead ports burned 40s each against a 90s hub TTL."""
        src = _src()
        start = src.find("def _run_relay_job")
        body = src[start:src.find("\ndef ", start + 10)]
        assert "for ep in _relay_endpoints():" in body, (
            "the job must iterate the alive-probed endpoint list")
        assert "for ep in _RELAY_LOCAL_ENDPOINTS:" not in body, (
            "the job must not iterate the raw legacy list")

    def test_only_the_builder_reads_the_raw_endpoint_list(self):
        """The builder probes the raw list (that is its job). Nothing else
        may iterate it — a second reader is how the job ended up walking
        four dead ports at 40s each."""
        src = _src()
        builder_start = src.find("def _relay_endpoints")
        assert builder_start != -1, "the endpoint builder is missing"
        builder_end = src.find("\ndef ", builder_start + 10)
        for m in re.finditer(r"for .* in _RELAY_LOCAL_ENDPOINTS", src):
            if builder_start <= m.start() < builder_end:
                continue          # the builder is allowed to read it
            line = src[:m.start()].count("\n") + 1
            raise AssertionError(
                f"line {line}: something OTHER than _relay_endpoints() "
                f"iterates the raw endpoint list")

    def test_the_probe_filters_whatever_it_finds(self):
        """The FILTER itself, proven without reading THIS box's hardware.

        The original version called the real probe and asserted every returned
        endpoint answered it. That passes on a dev box (a model exists, so
        only alive endpoints come back) and fails on CI, where no model does:
        the builder returns the legacy backstop, the assertion walks dead
        ports, and the same code gets two verdicts. The test was reading the
        box, not the contract.

        Here the probe is replaced with a controlled answer, so the filter is
        exercised identically on every platform.
        """
        mod = _load_cli()
        legacy = list(mod._RELAY_LOCAL_ENDPOINTS)
        assert legacy, "the legacy list is the backstop - it must not be empty"
        keep = legacy[0]
        keep_port = mod.urllib.parse.urlsplit(keep).port
        real = mod._llm_alive_port
        mod._llm_alive_port = lambda port: (port == keep_port)
        try:
            eps = mod._relay_endpoints()
        finally:
            mod._llm_alive_port = real
        # Compare by HOST:PORT, not full URL — that is the builder's own
        # documented dedup rule ("127.0.0.1:8090 and localhost:8090 are the
        # same llama-server"), and the detected path legitimately contributes
        # the 127.0.0.1 spelling of the legacy localhost entry.
        def hp(u):
            pr = mod.urllib.parse.urlsplit(u)
            host = (pr.hostname or "").lower()
            if host in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):
                host = "loopback"
            return (host, pr.port)

        assert [hp(u) for u in eps] == [hp(keep)], f"expected only {keep}, got {eps}"

    def test_the_backstop_is_what_remains_when_nothing_is_alive(self):
        """The builder ends with "return alive or eps", and its own comment
        says why: a relay job with zero endpoints does nothing at all, and
        four dead ports at 40s each against a 90s hub TTL was the ORIGINAL
        bug. So the contract is "the probe filters when it finds something,
        the legacy list answers when it finds nothing" - NOT "only alive,
        always", which holds exactly when a local LLM happens to exist.
        """
        mod = _load_cli()
        real = mod._llm_alive_port
        mod._llm_alive_port = lambda port: False      # force "nothing alive"
        try:
            forced = mod._relay_endpoints()
        finally:
            mod._llm_alive_port = real
        assert forced, "with nothing alive the backstop must still return something to try"
        assert all(u.startswith("http") for u in forced), forced

    def test_the_budget_is_below_the_hub_ttl(self):
        """A job that outlives its TTL reports to nobody and leaves the node's
        active-job count stuck (maxActivePerNode=2 -> 'node busy')."""
        mod = _load_cli()
        hub_ttl_s = 90
        assert hasattr(mod, "_RELAY_JOB_BUDGET_S"), "the budget constant is missing"
        assert mod._RELAY_JOB_BUDGET_S < hub_ttl_s, (
            "the bee must stop before the hub expires the job, leaving room "
            "for the result POST")


class TestTheResultAlwaysReports:
    def test_every_exit_path_posts_a_result(self):
        """Whether it answers, times out, or finds no model, the bee must POST
        — otherwise the job sits 'running' until the TTL."""
        src = _src()
        start = src.find("def _run_relay_job")
        body = src[start:src.find("\ndef ", start + 10)]
        posts = body.count("/api/relay/jobs/{job_id}/result")
        assert posts >= 2, (
            f"only {posts} result POST(s) — both the answer and the failure "
            "path must report")

    def test_the_budget_break_leads_to_the_failure_post(self):
        src = _src()
        start = src.find("def _run_relay_job")
        body = src[start:src.find("\ndef ", start + 10)]
        assert "_RELAY_JOB_BUDGET_S" in body, "the job must honour its budget"
        assert "time budget exhausted" in body, (
            "an exhausted budget must be reported, not silently dropped")


if __name__ == "__main__":
    import pytest

    sys.exit(pytest.main([__file__, "-v"]))
