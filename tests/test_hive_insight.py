#!/usr/bin/env python3
"""The seven synthesis commands: now . brain . wow . cost . story . mood . trivia.

THE ASK THIS SERVES (2026-12-03): "tools that tell them more about the HIVV
or their own running AI - helpful, funny, and wow.. thats interesting."

The inventory ran 16 existing commands live and found they all DUMP rows;
none answers the three questions people actually ask ("how is everything
RIGHT NOW?", "what IS my AI?", "tell me something I didn't know"). These
seven SYNTHESISE instead - and this file pins the laws that keep that
honest:

  LAW 1  every printed claim names its source (and --json carries sources)
  LAW 2  null never renders as 0 - a dead door omits its line or refuses
  LAW 3  digests only - brain never prints a prompt (it cannot: the
         provenance door does not carry one)
  LAW 4  offline refusal NAMES the door that died, never a traceback
  LAW 5  --json exists on every command
  LAW 6  deterministic - no random anywhere (mood's fortune is day-of-year,
         wow's facts are a fixed candidate order)

HERMETIC BY CONSTRUCTION: every subprocess runs against a DEAD hub
(127.0.0.1:1) with state/config/HOME at tmp and PATH stripped, so nothing
here can reach the network or touch HOME. The live-shape tests inject
fake doors through the module's own http seam.

Run:
    python3 -m pytest tests/test_hive_insight.py -q
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"

CMDS = ("now", "brain", "wow", "cost", "story", "mood", "trivia")


def _run(args, tmp_path, timeout=60):
    """Run the real CLI hermetically: dead hub, tmp state, no HOME writes."""
    base = Path(tmp_path)
    for p in ("state", "cfg", "home"):
        (base / p).mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["PATH"] = "/usr/bin:/bin"
    env["HIVV_HUB"] = "http://127.0.0.1:1"      # refused instantly
    env["HIVV_STATE_DIR"] = str(base / "state")
    env["HIVV_CONFIG_DIR"] = str(base / "cfg")
    env["HOME"] = str(base / "home")
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        capture_output=True, text=True, timeout=timeout, env=env,
        stdin=subprocess.DEVNULL,
    )


def _load(monkeypatch, tmp_path):
    """Import a FRESH CLI module with STATE/CONFIG pointed at tmp."""
    import importlib.util
    base = Path(tmp_path)
    for p in ("state", "cfg", "home"):
        (base / p).mkdir(parents=True, exist_ok=True)
    env = {
        "HIVV_STATE_DIR": str(base / "state"),
        "HIVV_CONFIG_DIR": str(base / "cfg"),
        "HOME": str(base / "home"),
        "HIVV_HUB": "http://127.0.0.1:1",
    }
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    spec = importlib.util.spec_from_file_location("hivv_cli_insight", CLI)
    mod = importlib.util.module_from_spec(spec)
    saved = sys.argv
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    finally:
        sys.argv = saved
    return mod


def _fake(routes):
    """Build an http() that answers from a {path-prefix: (code, payload)}
    table and refuses everything else - the door seam the CLI already has."""
    def http(method, path, **kw):
        for prefix, ans in routes.items():
            if str(path).startswith(prefix):
                return ans
        return 404, {"error": "no such door", "path": str(path)}
    return http


# the shapes the LIVE hub served during the build (captured 2026-12-03)
_STATS = {
    "ok": True,
    "bees": {"online": 5, "registered": 11, "countries": 1},
    "models": {"total": 8},
    "capacity": {"total_cpus": 60, "total_memory_gb": 138.9,
                 "free_memory_gb": 76.1},
    "performance": {"requests_today": 222, "tokens_today": 652068,
                    "success_rate": 100, "cost_today": 0},
    "honey": {"total": 538249, "leader": "ashy", "leader_rank": "royal-jelly"},
    "gateway": {"uptime_seconds": 2954, "providers_active": 50,
                "database": "connected"},
}
_HEALTH = {"status": "healthy", "database": "connected", "providers": 50}
_HONEY = {"node_id": "ashy", "honey": 195154, "rank": "royal-jelly",
          "position": 1, "streak_days": 70}
_PERF = {"samples": [
    {"node_id": "masjid", "model": "Qwen2.5-0.5B.gguf", "ewma_tps": 59.9,
     "ewma_ttfb_ms": 253, "ok_count": 12069, "err_count": 3, "samples": 12072},
    {"node_id": "khoji", "model": "gemma.gguf", "ewma_tps": 8.0,
     "ewma_ttfb_ms": 0, "ok_count": 1, "err_count": 24, "samples": 25},
    {"node_id": "broken", "model": "bad.gguf", "ewma_tps": 0,
     "ok_count": 0, "err_count": 25, "samples": 25},   # never a measurement
]}
_GUARD = {"ok": True, "bands": {"excellent": 11, "good": 2, "shaky": 0,
                                "suspect": 0, "unproven": 1}}
_LB = {"window": "all", "bees": [
    {"node_id": "ashy", "honey": 195158, "streak_days": 70,
     "jobs_completed": 58},
    {"node_id": "yalla", "honey": 191480, "streak_days": 70,
     "jobs_completed": 66},
]}
_PROV = {"data": {"view": "operator", "overall": {
    "requests": "4694", "successes": "4694", "cost_usd": "0.0000000000",
    "resource_cost_usd": "0.0000000000", "p50_duration_ms": "99",
    "p95_duration_ms": "2819", "input_tokens": "5790495"},
    "by_node": [{"node_id": "masjid", "requests": "144",
                 "cost_usd": "0.0000000000"}]}}
_TIMELINE = {"unit": "hour", "hours": 48, "timeline": [
    {"t": "2026-12-03T03:00:00.000Z", "requests": 26, "tokens": 89178,
     "p50": 3132, "p95": 14323, "ok": 26},
    {"t": "2026-12-03T04:00:00.000Z", "requests": 1, "tokens": 13314,
     "p50": 1187, "p95": 6490, "ok": 1},
    {"t": "2026-12-03T05:00:00.000Z", "requests": 9, "tokens": 30316,
     "p50": 309, "p95": 2179, "ok": 9},
    {"t": "2026-12-03T06:00:00.000Z", "requests": 4, "tokens": 8000,
     "p50": 200, "p95": 900, "ok": 4},
]}


def _body(name, next_name):
    """Extract one function's source between two defs (law pins)."""
    src = CLI.read_text(encoding="utf-8", errors="replace")
    start = src.index(f"def {name}(")
    end = src.index(f"def {next_name}(")
    return src[start:end]


# 1. registration: COMMANDS + parser + help
class TestRegistration:
    def test_all_seven_register_to_their_own_functions(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        for c in CMDS:
            fn = cli.COMMANDS.get(c)
            assert fn is not None, f"{c} not in COMMANDS"
            assert fn.__name__ == f"cmd_{c}", f"{c} -> {fn.__name__}"

    def test_all_seven_parse_with_json(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        p = cli.build_parser()
        for c in CMDS:
            a = p.parse_args([c, "--json"])
            assert a.json_output is True, c

    def test_every_command_is_in_the_root_help(self, tmp_path):
        """The ask: "suggest commands to users" - if it is not in help it
        does not exist as far as a new user knows."""
        r = _run(["help"], tmp_path)
        assert r.returncode == 0, r.stderr
        for c in CMDS:
            assert c in r.stdout, f"{c} missing from root help"

    def test_no_command_falls_through_to_chat(self, monkeypatch, tmp_path):
        """The smart-default trap: every new word must be a COMMAND, never
        a chat prompt sent to a model (history burned this once)."""
        cli = _load(monkeypatch, tmp_path)
        for c in CMDS:
            assert cli.COMMANDS.get(c) is not None, c


# 2. hivv now - one screen, every number sourced
class TestNow:
    def _now(self, monkeypatch, capsys, tmp_path, routes, state=None):
        cli = _load(monkeypatch, tmp_path)
        if state:
            st = cli.read_state() or {}
            st.update(state)
            cli.write_state(st)
        monkeypatch.setattr(cli, "http", _fake(routes))
        cli.cmd_now(cli.build_parser().parse_args(["now"]))
        return cli, capsys.readouterr().out

    def test_full_render_carries_every_block_and_the_source_line(
            self, monkeypatch, capsys, tmp_path):
        _, out = self._now(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS),
            "/api/health": (200, _HEALTH),
            "/api/hive/honey/": (200, _HONEY),
        }, state={"node_id": "ashy"})
        for needle in ("HIVE", "TODAY", "HONEY", "HUB", "THIS BOX", "YOU",
                       "source:"):
            assert needle in out, f"{needle} missing:\n{out}"
        assert "5/11 bees online" in out
        assert "652,068 tokens" in out
        assert "100% success" in out
        assert "195,154 honey" in out

    def test_every_number_line_has_a_source_footer(self, monkeypatch, capsys,
                                                    tmp_path):
        _, out = self._now(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS),
            "/api/health": (200, _HEALTH),
        })
        assert "source: /api/hivv/stats" in out
        assert "/api/health" in out
        assert "local state" in out

    def test_a_dead_stats_door_refuses_and_names_it(self, monkeypatch, capsys,
                                                    tmp_path):
        """LAW 4 + LAW 2: no stats -> refuse with the door, never render a
        screen of zeros pretending to be a hive."""
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake({}))   # every door 404s
        try:
            cli.cmd_now(cli.build_parser().parse_args(["now"]))
        except SystemExit as e:
            assert e.code == 1
        else:
            raise AssertionError("now must refuse without stats")
        err = capsys.readouterr().err
        assert "/api/hivv/stats" in err, err

    def test_json_carries_sources_and_unavailable(self, monkeypatch, capsys,
                                                  tmp_path):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake({
            "/api/hivv/stats": (200, _STATS)}))
        cli.cmd_now(cli.build_parser().parse_args(["now", "--json"]))
        d = json.loads(capsys.readouterr().out)
        assert d["ok"] is True
        assert "/api/hivv/stats" in d["sources"]
        assert "unavailable" in d
        assert d["hive"]["performance"]["tokens_today"] == 652068

    def test_json_on_total_failure_is_ok_false_not_a_traceback(
            self, monkeypatch, capsys, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake({}))
        try:
            cli.cmd_now(cli.build_parser().parse_args(["now", "--json"]))
        except SystemExit as e:
            assert e.code == 1
        d = json.loads(capsys.readouterr().out)
        assert d["ok"] is False
        assert any("/api/hivv/stats" in u for u in d["unavailable"])

    def test_absent_honey_says_met_you_not_zero(self, monkeypatch, capsys,
                                                tmp_path):
        """404 on honey = a new bee. It must say so, never print 0 honey."""
        _, out = self._now(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS),
            "/api/hive/honey/": (404, {}),
        }, state={"node_id": "newbee"})
        assert "just met you" in out
        assert "0 honey" not in out


# 3. hivv brain - what IS my AI
class TestBrain:
    def _brain(self, monkeypatch, capsys, tmp_path, routes, state=None):
        cli = _load(monkeypatch, tmp_path)
        if state:
            st = cli.read_state() or {}
            st.update(state)
            cli.write_state(st)
        monkeypatch.setattr(cli, "http", _fake(routes))
        monkeypatch.setattr(cli, "_detect_local_ai", lambda: [
            {"provider": "llama.cpp", "model": "gemma-4-E2B", "port": 8090,
             "ctx_slot": 16384, "slots": 4, "loaded": True},
            {"provider": "ollama", "model": "qwen2.5:0.5b", "port": 11434,
             "loaded": True},
        ])
        cli.cmd_brain(cli.build_parser().parse_args(["brain"]))
        return cli, capsys.readouterr().out

    def test_sections_local_measured_mind_served(self, monkeypatch, capsys,
                                                 tmp_path):
        _, out = self._brain(monkeypatch, capsys, tmp_path, {
            "/api/hive/perf": (200, _PERF),
            "/api/provenance/stats": (200, _PROV),
        }, state={"node_id": "masjid",
                  "exam": {"iq": 135, "score": 100, "ts": 1796300000}})
        for needle in ("LOCAL AI", "MEASURED", "MIND", "SERVED", "source:"):
            assert needle in out, f"{needle} missing:\n{out}"
        assert "16384" in out and "(4 slots)" in out
        assert "IQ 135" in out
        assert "digests only" in out

    def test_never_prints_a_prompt(self, monkeypatch, capsys, tmp_path):
        """LAW 3: the provenance door carries no prompt field, and the
        command must not invent one - even when the door sends extra keys
        the rendered screen must not contain message content."""
        evil = json.loads(json.dumps(_PROV))
        evil["data"]["by_node"][0]["prompt"] = "SECRET USER TEXT"
        evil["data"]["by_node"][0]["content"] = "SECRET USER TEXT"
        _, out = self._brain(monkeypatch, capsys, tmp_path, {
            "/api/provenance/stats": (200, evil),
        }, state={"node_id": "masjid"})
        assert "SECRET USER TEXT" not in out, "brain leaked a prompt!"

    def test_perf_skips_zero_success_rows(self, monkeypatch, capsys, tmp_path):
        """A row with ok_count 0 is every attempt failing - it must not be
        rendered as a measured 0.0 tok/s (khoji's old lie)."""
        _, out = self._brain(monkeypatch, capsys, tmp_path, {
            "/api/hive/perf": (200, _PERF),
        }, state={"node_id": "broken"})
        assert "bad.gguf" not in out, "zero-success row rendered!"
        _, out2 = self._brain(monkeypatch, capsys, tmp_path, {
            "/api/hive/perf": (200, _PERF),
        }, state={"node_id": "masjid"})
        assert "59.9 tok/s" in out2
        assert "n=12069" in out2, "n must count successes, not attempts"

    def test_403_on_provenance_prints_the_fix_not_a_crash(
            self, monkeypatch, capsys, tmp_path):
        _, out = self._brain(monkeypatch, capsys, tmp_path, {
            "/api/hive/perf": (200, _PERF),
            "/api/provenance/stats": (403, {"error": "operator only"}),
        }, state={"node_id": "masjid"})
        assert "HIVV_CONTROL_TOKEN" in out, out
        assert "Traceback" not in out

    def test_local_ai_none_suggests_llm_setup(self, monkeypatch, capsys,
                                              tmp_path):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake({}))
        monkeypatch.setattr(cli, "_detect_local_ai", lambda: [])
        cli.cmd_brain(cli.build_parser().parse_args(["brain"]))
        out = capsys.readouterr().out
        assert "none answering" in out
        assert "hivv llm setup" in out

    def test_json_shape(self, monkeypatch, capsys, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        st = cli.read_state() or {}
        st["node_id"] = "masjid"
        cli.write_state(st)
        monkeypatch.setattr(cli, "http", _fake({
            "/api/hive/perf": (200, _PERF),
            "/api/provenance/stats": (200, _PROV)}))
        monkeypatch.setattr(cli, "_detect_local_ai", lambda: [])
        cli.cmd_brain(cli.build_parser().parse_args(["brain", "--json"]))
        d = json.loads(capsys.readouterr().out)
        assert d["ok"] is True
        assert d["box"]["node_id"] == "masjid"
        assert isinstance(d["measured"], list)
        assert "sources" in d and "unavailable" in d
        assert all("_tps" in r for r in d["measured"])


# 4. hivv wow - computed, sourced, deterministic
class TestWow:
    def _wow(self, monkeypatch, capsys, tmp_path, routes, json_mode=False):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake(routes))
        argv = ["wow"] + (["--json"] if json_mode else [])
        cli.cmd_wow(cli.build_parser().parse_args(argv))
        return cli, capsys.readouterr().out

    def test_every_fact_carries_its_source(self, monkeypatch, capsys, tmp_path):
        _, out = self._wow(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS),
            "/api/hive/perf": (200, _PERF),
            "/api/hive/leaderboard": (200, _LB),
            "/api/guard/overview": (200, _GUARD),
            "/api/provenance/stats": (200, _PROV),
        })
        assert "you didn't know" in out
        facts = re.findall(r"^  \d+\. (.+)$", out, re.M)
        sources = re.findall(r"source: (\S+)", out)
        assert len(facts) >= 5, out
        assert len(sources) >= len(facts), "a fact without a source!"
        for s in sources:
            assert s.startswith("/") or s == "local state", s

    def test_deterministic_same_doors_same_facts(self, monkeypatch, capsys,
                                                 tmp_path):
        routes = {"/api/hivv/stats": (200, _STATS),
                  "/api/hive/perf": (200, _PERF),
                  "/api/hive/leaderboard": (200, _LB),
                  "/api/guard/overview": (200, _GUARD),
                  "/api/provenance/stats": (200, _PROV)}
        _, a = self._wow(monkeypatch, capsys, tmp_path, routes)
        _, b = self._wow(monkeypatch, capsys, tmp_path, routes)
        assert a == b, "wow is not deterministic!"

    def test_dead_door_removes_its_facts_not_the_whole_screen(
            self, monkeypatch, capsys, tmp_path):
        """LAW 2: guard dying must not zero the other facts - it just
        takes its own candidate with it."""
        _, out = self._wow(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS),
            "/api/hive/perf": (200, _PERF),
        })
        assert "pages of prose" in out          # stats fact survives
        assert "not available" in out           # the gap is disclosed
        assert "/api/guard" in out

    def test_zero_success_perf_row_cannot_become_a_fact(
            self, monkeypatch, capsys, tmp_path):
        only_bad = {"samples": [
            {"node_id": "a", "model": "x", "ewma_tps": 0,
             "ok_count": 0, "err_count": 9, "samples": 9},
            {"node_id": "b", "model": "y", "ewma_tps": 0,
             "ok_count": 0, "err_count": 9, "samples": 9},
        ]}
        _, out = self._wow(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS),
            "/api/hive/perf": (200, only_bad),
        })
        assert "faster than" not in out, "two zero rows manufactured a ratio!"

    def test_json_facts_are_data_with_sources(self, monkeypatch, capsys,
                                              tmp_path):
        _, out = self._wow(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS),
            "/api/hive/perf": (200, _PERF),
        }, json_mode=True)
        d = json.loads(out)
        assert d["ok"] is True
        assert d["facts"], "no facts computed"
        assert all("fact" in f and "source" in f for f in d["facts"])
        assert d["computed"] >= len(d["facts"])

    def test_everything_dead_refuses_naming_the_door(self, monkeypatch, capsys,
                                                     tmp_path):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake({}))
        try:
            cli.cmd_wow(cli.build_parser().parse_args(["wow"]))
        except SystemExit as e:
            assert e.code == 1
        err = capsys.readouterr().err
        assert "/api/hivv/stats" in err, err

    def test_no_random_anywhere_in_the_wow_source(self):
        """LAW 6, pinned at the source: wow is arithmetic, not a dice roll."""
        body = _body("cmd_wow", "cmd_cost")
        for bad in ("import random", "random.", "shuffle(", "randint("):
            assert bad not in body, f"wow uses {bad}"


# 5. hivv cost - the ledger, never a guess
class TestCost:
    def _cost(self, monkeypatch, capsys, tmp_path, routes, argv=None):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake(routes))
        cli.cmd_cost(cli.build_parser().parse_args(
            argv or ["cost", "--days", "7"]))
        return cli, capsys.readouterr().out

    def test_measured_zero_is_printed_as_zero_with_the_note(
            self, monkeypatch, capsys, tmp_path):
        _, out = self._cost(monkeypatch, capsys, tmp_path, {
            "/api/provenance/stats": (200, _PROV)})
        assert "$0.0000" in out
        assert "measured zero, not a gap" in out, (
            "a donated $0 must be labeled as measured, not left to look "
            "like missing data")

    def test_dead_ledger_refuses_instead_of_printing_zero(
            self, monkeypatch, capsys, tmp_path):
        """LAW 2 in dollars: an unreachable ledger must NEVER render $0 -
        that would invent a financial fact."""
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake({}))
        try:
            cli.cmd_cost(cli.build_parser().parse_args(["cost"]))
        except SystemExit as e:
            assert e.code == 1
        err = capsys.readouterr().err
        assert "provenance" in err
        assert "$0" not in err, "dead door rendered a dollar amount!"

    def test_by_bee_split_from_the_door(self, monkeypatch, capsys, tmp_path):
        _, out = self._cost(monkeypatch, capsys, tmp_path, {
            "/api/provenance/stats": (200, _PROV)})
        assert "BY BEE" in out and "masjid" in out

    def test_json_numbers_are_numbers(self, monkeypatch, capsys, tmp_path):
        _, out = self._cost(monkeypatch, capsys, tmp_path, {
            "/api/provenance/stats": (200, _PROV)},
            argv=["cost", "--days", "7", "--json"])
        d = json.loads(out)
        assert d["ok"] is True
        assert isinstance(d["today"]["cost_usd"], float)
        assert isinstance(d["today"]["requests"], float)
        assert d["sources"] == ["/api/provenance/stats"]


# 6. hivv story - narrative from the timeline
class TestStory:
    def _story(self, monkeypatch, capsys, tmp_path, routes, argv=None):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake(routes))
        cli.cmd_story(cli.build_parser().parse_args(
            argv or ["story", "--hours", "12"]))
        return cli, capsys.readouterr().out

    def test_narrative_sentences_from_real_buckets(self, monkeypatch, capsys,
                                                   tmp_path):
        _, out = self._story(monkeypatch, capsys, tmp_path, {
            "/api/hive/timeline": (200, _TIMELINE)})
        assert "answered" in out and "requests" in out
        assert "busiest" in out and "quietest" in out
        assert "landed clean" in out
        assert "source: /api/hive/timeline" in out

    def test_compare_splits_the_halves(self, monkeypatch, capsys, tmp_path):
        _, out = self._story(monkeypatch, capsys, tmp_path, {
            "/api/hive/timeline": (200, _TIMELINE)},
            argv=["story", "--hours", "6", "--compare"])
        assert "compare:" in out, out

    def test_empty_timeline_says_empty_not_zero_requests(
            self, monkeypatch, capsys, tmp_path):
        _, out = self._story(monkeypatch, capsys, tmp_path, {
            "/api/hive/timeline": (200, {"unit": "hour", "timeline": []})})
        assert "empty" in out

    def test_dead_timeline_refuses_naming_the_door(self, monkeypatch, capsys,
                                                   tmp_path):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake({}))
        try:
            cli.cmd_story(cli.build_parser().parse_args(["story"]))
        except SystemExit as e:
            assert e.code == 1
        assert "/api/hive/timeline" in capsys.readouterr().err

    def test_json_shape(self, monkeypatch, capsys, tmp_path):
        _, out = self._story(monkeypatch, capsys, tmp_path, {
            "/api/hive/timeline": (200, _TIMELINE)},
            argv=["story", "--json"])
        d = json.loads(out)
        assert d["ok"] is True
        assert d["totals"]["requests"] == 40
        assert d["busiest"]["requests"] == 26
        assert d["sources"] == ["/api/hive/timeline"]


# 7. hivv mood - derived, never divined
class TestMood:
    def _mood(self, monkeypatch, capsys, tmp_path, routes, json_mode=False):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake(routes))
        argv = ["mood"] + (["--json"] if json_mode else [])
        cli.cmd_mood(cli.build_parser().parse_args(argv))
        return cli, capsys.readouterr().out

    def test_mood_is_glowing_on_a_perfect_day(self, monkeypatch, capsys,
                                              tmp_path):
        # a PERFECT day needs half the hive up: the captured _STATS is
        # 5/11 (below half -> 'steady', which is the honest reading).
        great = json.loads(json.dumps(_STATS))
        great["bees"]["online"] = 8
        _, out = self._mood(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, great),
            "/api/guard/overview": (200, _GUARD),
        })
        assert "glowing" in out, out
        assert "fortune" in out
        assert "rotates once a day" in out, "the fortune must admit what it is"

    def test_stormy_when_success_drops(self, monkeypatch, capsys, tmp_path):
        bad = json.loads(json.dumps(_STATS))
        bad["performance"]["success_rate"] = 88.5
        _, out = self._mood(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, bad)})
        assert "stormy" in out
        assert "88.5%" in out, "the mood must cite its reason"

    def test_sleeping_when_no_bee_answers(self, monkeypatch, capsys, tmp_path):
        dark = json.loads(json.dumps(_STATS))
        dark["bees"]["online"] = 0
        _, out = self._mood(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, dark)})
        assert "sleeping" in out

    def test_watchful_when_guard_reports_a_suspect(self, monkeypatch, capsys,
                                                   tmp_path):
        g = json.loads(json.dumps(_GUARD))
        g["bands"]["suspect"] = 2
        _, out = self._mood(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS),
            "/api/guard/overview": (200, g)})
        assert "watchful" in out
        assert "suspicion" in out

    def test_fortune_is_day_deterministic_not_random(self, monkeypatch, capsys,
                                                     tmp_path):
        """LAW 6: same day -> same fortune, for everyone. Two runs in one
        process must agree, and the source must hold no random import."""
        _, a = self._mood(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS)})
        _, b = self._mood(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS)})
        fa = a.split("fortune:")[1].split("\n")[0]
        fb = b.split("fortune:")[1].split("\n")[0]
        assert fa == fb, "fortune changed between runs!"
        body = _body("cmd_mood", "cmd_trivia")
        assert "import random" not in body
        assert "random." not in body

    def test_all_doors_dead_still_renders_with_unknown_and_a_reason(
            self, monkeypatch, capsys, tmp_path):
        """LAW 2: no data -> mood 'unknown' WITH the reason, never a
        fabricated calm."""
        _, out = self._mood(monkeypatch, capsys, tmp_path, {})
        assert "unknown" in out
        assert "did not answer" in out

    def test_json_shape(self, monkeypatch, capsys, tmp_path):
        _, out = self._mood(monkeypatch, capsys, tmp_path, {
            "/api/hivv/stats": (200, _STATS)}, json_mode=True)
        d = json.loads(out)
        assert d["ok"] is True
        assert d["mood"] in ("glowing", "steady", "watchful", "stormy",
                             "sleeping", "unknown")
        assert d["reasons"], "a mood with no reason is a vibe, not a reading"
        assert d["fortune"] and d["fortune_day"] > 0
        assert "sources" in d


# 8. hivv trivia - real rankings, silly labels
class TestTrivia:
    def _trivia(self, monkeypatch, capsys, tmp_path, routes, json_mode=False):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake(routes))
        argv = ["trivia"] + (["--json"] if json_mode else [])
        cli.cmd_trivia(cli.build_parser().parse_args(argv))
        return cli, capsys.readouterr().out

    def test_rankings_render_with_icons_and_sources(self, monkeypatch, capsys,
                                                    tmp_path):
        _, out = self._trivia(monkeypatch, capsys, tmp_path, {
            "/api/hive/leaderboard": (200, _LB),
            "/api/hive/perf": (200, _PERF),
            "/api/hive/timeline": (200, _TIMELINE)})
        assert "biggest honey pile" in out
        assert "longest streak" in out
        assert "fastest brain" in out
        assert "source: /api/hive/leaderboard" in out

    def test_fastest_excludes_zero_success_rows(self, monkeypatch, capsys,
                                                tmp_path):
        """The broken row has tps 0 and ok 0 - if it won, 'fastest brain'
        would be a bee that has never once succeeded."""
        _, out = self._trivia(monkeypatch, capsys, tmp_path, {
            "/api/hive/leaderboard": (200, _LB),
            "/api/hive/perf": (200, _PERF)})
        assert "broken" not in out
        assert "masjid" in out          # the healthy row wins

    def test_json_rows_each_carry_a_source(self, monkeypatch, capsys,
                                           tmp_path):
        _, out = self._trivia(monkeypatch, capsys, tmp_path, {
            "/api/hive/leaderboard": (200, _LB),
            "/api/hive/perf": (200, _PERF)}, json_mode=True)
        d = json.loads(out)
        assert d["ok"] is True
        assert d["rows"], "no rankings"
        assert all(r["source"].startswith("/") for r in d["rows"])
        assert all(r["who"] and r["value"] for r in d["rows"])

    def test_everything_dead_refuses_naming_the_door(self, monkeypatch, capsys,
                                                     tmp_path):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "http", _fake({}))
        try:
            cli.cmd_trivia(cli.build_parser().parse_args(["trivia"]))
        except SystemExit as e:
            assert e.code == 1
        assert "leaderboard" in capsys.readouterr().err

    def test_no_random_in_trivia_source(self):
        body = _body("cmd_trivia", "_argparse_command_index")
        assert "import random" not in body
        assert "random." not in body


# 9. the shared helpers the laws ride on
class TestHelpers:
    def test_fnum_scalar_laws(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        assert cli._fnum("15217") == 15217.0, "numeric string is a number"
        assert cli._fnum(0) == 0.0, "a measured zero stays zero"
        assert cli._fnum("0") == 0.0
        assert cli._fnum(None) is None, "no data is not zero"
        assert cli._fnum("not-a-number") is None
        assert cli._fnum(True) is None, "bools are not measurements"
        assert cli._fnum([1]) is None

    def test_span_formats_and_refuses(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        assert cli._span(45) == "45s"
        assert cli._span(2954) == "49m"
        assert cli._span(3600) == "1h"
        assert cli._span(86400 + 3600) == "1d1h"
        assert cli._span(None) == "\u2014"
        assert cli._span(-5) == "\u2014"

    def test_ms_formats_and_refuses(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        assert cli._ms("441") == "441ms"
        assert cli._ms("16819") == "16.8s"
        assert cli._ms(None) == "\u2014"
        assert cli._ms("junk") == "\u2014"

    def test_measured_perf_is_the_one_reader(self, monkeypatch, tmp_path):
        """The law from the card pass: ONE perf reader for card, brain,
        wow and trivia. A second copy would re-derive the zero-success rule."""
        cli = _load(monkeypatch, tmp_path)
        rows = cli._measured_perf(_PERF["samples"], None)
        assert len(rows) == 2, "zero-success row must be dropped"
        assert rows[0]["_tps"] == 59.9
        assert rows[0]["_n"] == 12069, "n counts successes"
        only = cli._measured_perf(_PERF["samples"], {"masjid"})
        assert len(only) == 1 and only[0]["node_id"] == "masjid"
        mem = cli._measured_perf(
            [{"node": "local", "model": "m", "tps": 42, "ok": 9,
              "ttfb_ms": 300}], {"local"})
        assert mem[0]["_tps"] == 42.0 and mem[0]["_n"] == 9

    def test_every_command_shares_the_source_footer_convention(
            self, monkeypatch, tmp_path):
        """LAW 1 at the source: all seven must print a source line and
        carry a sources key in --json - the pattern, pinned by regex."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        for name in ("cmd_now", "cmd_brain", "cmd_wow", "cmd_cost",
                     "cmd_story", "cmd_mood", "cmd_trivia"):
            m = re.search(rf"^def {name}\(.*?(?=^def [a-z_]+\()",
                          src, re.S | re.M)
            assert m, name
            body = m.group(0)
            assert "source:" in body, f"{name} prints no source line"
            assert '"sources"' in body, f"{name} --json carries no sources"
