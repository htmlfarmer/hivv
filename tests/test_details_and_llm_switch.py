#!/usr/bin/env python3
"""`hivv details` · bare `hivv <bee>` · `hivv tasks` · `hivv llm upgrade|downgrade|revert`.

THE ASK THIS SERVES (2026-12-03), three questions in one sitting:

  1. "how do we get details on a specific node? why can't I just type
     hivv khoji, or do a hivv details?" — ONE word for "show me"
     (`hivv details <bee>`, plus the bare `hivv <bee>` form that reads the
     on-disk roster), and `hivv details` with no bee is the MENU of every
     detail view, because
  2. "have that in help CLEARLY defined — details on a node, or logs, or
     tasks, or the last few requests, or various speed tests between
     various nodes" — so the root help got a section that lists exactly
     those, and `hivv tasks` did not exist at all until now, and
  3. "hivv llm upgrade ... suggest an upgraded LLM ... we might also want
     a downgrade or revert and go to a faster LLM" — a size-ranked ladder,
     SUGGEST by default (nothing changes, nothing downloads), --yes to
     switch, and every switch records prev_model so revert has a target.

HERMETIC BY CONSTRUCTION: every subprocess runs against a DEAD hub
(127.0.0.1:1), with state/config/HOME pointed at tmp and PATH stripped, so
nothing here can reach the network or touch $HOME. AND NO TEST EVER PASSES
--yes: on this box a --yes switch would stop the REAL llama-server that is
listening on :8090.

Run:
    python3 -m pytest tests/test_details_and_llm_switch.py -q
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def _run(args, tmp_path, extra=None, timeout=90):
    """Run the real CLI hermetically: dead hub, tmp state, no $HOME writes."""
    base = Path(tmp_path)
    for p in ("state", "cfg", "home"):
        (base / p).mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["PATH"] = "/usr/bin:/bin"
    env["HIVV_HUB"] = "http://127.0.0.1:1"      # refused instantly, never routes
    env["HIVV_STATE_DIR"] = str(base / "state")
    env["HIVV_CONFIG_DIR"] = str(base / "cfg")
    env["HOME"] = str(base / "home")
    if extra:
        env.update(extra)
    return subprocess.run(
        [sys.executable, str(CLI), *args],
        capture_output=True, text=True, timeout=timeout, env=env,
        stdin=subprocess.DEVNULL,
    )


def _load(monkeypatch, tmp_path, extra=None):
    """Import a FRESH CLI module with STATE/CONFIG pointed at tmp.

    The module reads HIVV_STATE_DIR at import time, so the env has to be in
    place BEFORE exec — the same trick test_salah_cli uses."""
    import importlib.util
    base = Path(tmp_path)
    env = {
        "HIVV_STATE_DIR": str(base / "state"),
        "HIVV_CONFIG_DIR": str(base / "cfg"),
        "HOME": str(base / "home"),
        "HIVV_HUB": "http://127.0.0.1:1",
    }
    if extra:
        env.update(extra)
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    spec = importlib.util.spec_from_file_location("hivv_cli_details", CLI)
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


def _write_cache(tmp_path, nodes):
    d = Path(tmp_path) / "state"
    d.mkdir(parents=True, exist_ok=True)
    (d / "nodes-cache.json").write_text(json.dumps(
        {"saved_at": time.time(), "payload": {"nodes": nodes}}))


# ── 1. hivv details — the one word for "show me" ─────────────────────────────
class TestDetailsCommand:
    def test_registered_and_parses(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        assert cli.COMMANDS.get("details") is cli.cmd_details
        p = cli.build_parser()
        assert p.parse_args(["details"]).name == []
        a = p.parse_args(["details", "khoji", "--json"])
        assert a.name == ["khoji"] and a.json_output is True

    def test_bare_details_prints_the_menu_not_a_usage_error(self, tmp_path):
        """The whole point: `hivv details` answers "what can I see?", it does
        not argparse-die on a missing name and it never chats."""
        r = _run(["details"], tmp_path)
        assert r.returncode == 0, r.stderr
        out = r.stdout
        assert "what do you want the details ON" in out
        for needle in ("hivv details <bee>", "hivv logs", "hivv tasks",
                       "hivv history", "hivv speeds", "hivv speed",
                       "hivv benchmark", "hivv reach", "hivv stats",
                       "hivv debug"):
            assert needle in out, f"menu is missing: {needle}"
        assert "asking the hive" not in out, "a menu must never chat"
        assert "isn't an hivv command" not in out

    def test_menu_is_machine_readable(self, tmp_path):
        r = _run(["details", "--json"], tmp_path)
        assert r.returncode == 0, r.stderr
        items = json.loads(r.stdout)["details"]
        assert len(items) >= 10
        cmds = " ".join(i["cmd"] for i in items)
        for needle in ("tasks", "history", "speeds", "benchmark", "logs"):
            assert needle in cmds, needle

    def test_help_describes_the_menu_and_the_aliases(self, tmp_path):
        r = _run(["details", "--help"], tmp_path)
        assert r.returncode == 0, r.stderr
        assert "menu" in r.stdout
        assert "hivv node" in r.stdout, "details must point at its aliases"

    def test_a_name_delegates_to_the_node_card(self, monkeypatch, tmp_path, capsys):
        """details <bee> IS node <bee> — one card, three spellings."""
        cli = _load(monkeypatch, tmp_path)
        seen = {}
        monkeypatch.setattr(cli, "cmd_node", lambda a: seen.update(name=a.name))
        cli.cmd_details(cli.build_parser().parse_args(["details", "khoji"]))
        assert seen["name"] == ["khoji"]
        capsys.readouterr()

    def test_fuzzy_help_finds_it(self, tmp_path):
        r = _run(["help", "details"], tmp_path)
        assert r.returncode == 0, r.stderr
        assert "hivv details" in r.stdout


# ── 2. bare hivv <bee> — the "why can't I just type hivv khoji" ask ──────────
class TestBareBeeRouting:
    def test_exact_id_and_name_match(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        _write_cache(tmp_path, [{"id": "ishq", "name": "ishq"},
                                {"id": "yalla-2", "name": "yalla"}])
        assert cli._cached_bee("ishq")["id"] == "ishq"
        assert cli._cached_bee("ISHQ")["id"] == "ishq"
        assert cli._cached_bee("yalla")["id"] == "yalla-2"
        assert cli._cached_bee("yalla-2")["id"] == "yalla-2"

    def test_a_substring_never_hijacks_an_ordinary_word(self, monkeypatch, tmp_path):
        """This path sits IN FRONT of the chat fallback, so `hivv is` must
        never open ishq — exact match only, partials live in `details <part>`."""
        cli = _load(monkeypatch, tmp_path)
        _write_cache(tmp_path, [{"id": "ishq", "name": "ishq"}])
        assert cli._cached_bee("ish") is None
        assert cli._cached_bee("hi") is None

    def test_a_greeting_still_greets_even_when_a_bee_answers_to_it(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        _write_cache(tmp_path, [{"id": "hello", "name": "hello"}])
        assert cli._cached_bee("hello") is None, "_CHAT_WORDS must win"

    def test_no_cache_is_not_a_match(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)          # fresh tmp: no roster file
        assert cli._cached_bee("ishq") is None

    def test_a_bare_bee_name_opens_its_card(self, tmp_path):
        _write_cache(tmp_path, [{"id": "khoji", "name": "khoji", "status": "online"}])
        r = _run(["khoji"], tmp_path)
        out = r.stdout + r.stderr
        # Routed to cmd_node — which then needs the (deliberately dead) hub,
        # so the honest failure below IS the proof the routing happened.
        assert "failed to fetch nodes" in out, out
        assert "isn't an hivv command" not in out
        assert "asking the hive" not in out, "a bee name must never become a prompt"

    def test_an_unknown_word_still_fails_loud(self, tmp_path):
        r = _run(["frobnicate"], tmp_path)
        assert r.returncode == 2, r.stdout + r.stderr
        assert "isn't an hivv command" in (r.stdout + r.stderr)

    def test_the_root_help_advertises_the_bare_form(self, tmp_path):
        r = _run(["--help"], tmp_path)
        assert r.returncode == 0, r.stderr
        out = r.stdout
        assert "details <name>" in out
        assert "hivv khoji works too" in out


# ── 3. hivv tasks — the live task queue (this door did not exist) ────────────
class TestTasksCommand:
    def test_registered_and_parses(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        assert cli.COMMANDS.get("tasks") is cli.cmd_tasks
        p = cli.build_parser()
        a = p.parse_args(["tasks", "--worker", "w1", "--state", "running",
                          "--limit", "5", "--json"])
        assert a.worker == "w1" and a.state == "running"
        assert a.limit == 5 and a.json_output is True

    def test_an_illegal_state_is_a_usage_error_not_a_chat(self, tmp_path):
        r = _run(["tasks", "--state", "banana"], tmp_path)
        out = r.stdout + r.stderr
        # The CLI's self-heal path owns usage errors (it prints the real
        # argparse message and returns), so assert the MESSAGE, not the code.
        assert "invalid choice: 'banana'" in out, out
        assert "bad arguments for" in out, out
        assert "asking the hive" not in out

    def test_help_names_the_window(self, tmp_path):
        r = _run(["tasks", "--help"], tmp_path)
        assert r.returncode == 0
        assert "live task queue" in r.stdout

    def test_dead_hub_dies_honestly(self, tmp_path):
        r = _run(["tasks"], tmp_path)
        assert r.returncode != 0
        assert "task queue unavailable" in (r.stdout + r.stderr)
        assert "asking the hive" not in (r.stdout + r.stderr)

    def test_the_door_and_its_filters(self, tmp_path, fake_tasks_hub):
        r = _run(["tasks", "--json", "--state", "running"], tmp_path,
                 extra={"HIVV_HUB": fake_tasks_hub})
        assert r.returncode == 0, r.stderr
        payload = json.loads(r.stdout)
        assert payload["echo"].startswith("/api/telemetry/tasks?")
        assert "state=running" in payload["echo"], payload["echo"]
        assert payload["tasks"][0]["kind"] == "a2a"
        assert "cleared on restart" in payload["window"]

    def test_the_table_prints_the_shape_of_work(self, tmp_path, fake_tasks_hub):
        r = _run(["tasks"], tmp_path, extra={"HIVV_HUB": fake_tasks_hub})
        assert r.returncode == 0, r.stderr
        out = r.stdout
        assert "KIND" in out and "STATE" in out and "a2a" in out
        assert "cleared on restart" in out, "an empty window must say WHY it is empty"


# ── 4. the help must say all of this plainly ─────────────────────────────────
class TestHelpSaysItPlainly:
    def test_root_help_has_a_section_for_logs_requests_and_speed(self, tmp_path):
        r = _run(["--help"], tmp_path)
        assert r.returncode == 0, r.stderr
        out = r.stdout
        assert "Logs · requests · speed tests:" in out
        for needle in ("logs [N] [-f]", "tasks", "history [--limit N]",
                       "speeds [--days N]", "latency benchmark",
                       "speed-test EVERY bee"):
            assert needle in out, f"root help is missing: {needle}"

    def test_root_help_lists_the_llm_switches(self, tmp_path):
        r = _run(["--help"], tmp_path)
        out = r.stdout
        for needle in ("llm upgrade", "llm downgrade", "llm revert"):
            assert needle in out, f"root help is missing: {needle}"

    def test_the_llm_screen_lists_them_too(self, tmp_path):
        r = _run(["llm", "help"], tmp_path)
        assert r.returncode == 0, r.stderr
        for needle in ("llm upgrade", "llm downgrade", "llm revert"):
            assert needle in r.stdout, f"llm help is missing: {needle}"

    def test_sub_help_covers_every_new_verb(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        import contextlib, io
        for cmd in ("details", "tasks", "llm upgrade", "llm downgrade", "llm revert"):
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                cli._print_sub_help(cmd)
            assert "no help yet" not in buf.getvalue(), cmd


# ── 5. the llm ladder — pure functions, no I/O ───────────────────────────────
class TestLlmLadder:
    def test_the_ladder_is_size_ordered_and_complete(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        ladder = cli._llm_ladder()
        assert set(ladder) == set(cli._GGUF_MODELS), "every catalog key is on the ladder"
        sizes = [float(cli._GGUF_MODELS[k]["size_gb"]) for k in ladder]
        assert sizes == sorted(sizes), "small/fast → big/smart, by download size"

    def test_fits_is_true_without_specs_and_honest_with_them(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        assert cli._llm_fits_here("qwen3:32b", {}) is True, "no specs = no evidence"
        # a 3 GB card cannot hold a 2.5 GB model PLUS the 768 MiB KV floor
        assert cli._llm_fits_here("qwen3:4b", {"gpu": {"vram_mib": 3072}}) is False
        assert cli._llm_fits_here("gemma-1b", {"gpu": {"vram_mib": 3072}}) is True
        # CPU box: half of RAM, capped at 8 GB on 8+ cores
        cpu8 = {"ram_gb": 16, "cpu_count": 8, "gpu": None}
        assert cli._llm_fits_here("qwen3:8b", cpu8) is True
        assert cli._llm_fits_here("qwen3:14b", cpu8) is False

    def test_upgrade_skips_the_near_ties(self, monkeypatch, tmp_path):
        """gemma4:e2b (2.49 GB) → qwen3:4b (2.50 GB) is not an upgrade, it is
        the same size in a different box. The first REAL step is +25%."""
        cli = _load(monkeypatch, tmp_path)
        step = cli._llm_step("gemma4:e2b", 1, {})
        assert step["target"] == "gemma-4:e2b", step
        assert "qwen3:4b" not in step["options"]

    def test_downgrade_skips_the_near_ties_too(self, monkeypatch, tmp_path):
        # 5.03 → 4.92 GB is a 2% "speedup" — not a step. 4.37 GB is.
        cli = _load(monkeypatch, tmp_path)
        step = cli._llm_step("qwen3:8b", -1, {})
        assert step["target"] == "mistral:7b", step
        assert "llama-3.1:8b" not in step["options"]

    def test_down_from_the_smallest_is_honestly_empty(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        step = cli._llm_step(cli._llm_ladder()[0], -1, {})
        assert step["target"] is None and step["options"] == []

    def test_hardware_can_topped_out_say_so_with_the_near_tie_named(self, monkeypatch, tmp_path):
        """8 GB CPU budget: llama-3.1:8b (4.92) has only qwen3:8b (5.03)
        above it — a 2% step — so the honest answer is 'you are at the
        ceiling', with the tie NAMED so --to can still take it."""
        cli = _load(monkeypatch, tmp_path)
        specs = {"ram_gb": 16, "cpu_count": 8, "gpu": None}
        plan = cli._llm_switch_plan("up", "llama-3.1:8b", specs)
        assert plan["error"] == "topped_out", plan
        assert plan["target"] is None
        assert "most capable model this box can run" in plan["reason"]
        assert "qwen3:8b" in plan["reason"], "the near-tie must be NAMED"


# ── 6. the plan — what upgrade/downgrade/revert decide ───────────────────────
class TestLlmSwitchPlan:
    def test_upgrade_moves_up_and_downgrade_moves_down(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        up = cli._llm_switch_plan("up", "gemma4:e2b", {})
        down = cli._llm_switch_plan("down", "gemma4:e2b", {})
        assert up["error"] is None and up["target"] == "gemma-4:e2b"
        assert down["error"] is None and down["target"] is not None
        up_sz = float(cli._GGUF_MODELS[up["target"]]["size_gb"])
        down_sz = float(cli._GGUF_MODELS[down["target"]]["size_gb"])
        assert up_sz > float(cli._GGUF_MODELS["gemma4:e2b"]["size_gb"])
        assert down_sz < float(cli._GGUF_MODELS["gemma4:e2b"]["size_gb"])

    def test_smallest_cannot_downgrade_biggest_cannot_upgrade(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        smallest = cli._llm_ladder()[0]
        biggest = cli._llm_ladder()[-1]
        assert cli._llm_switch_plan("down", smallest, {})["error"] == "already_fastest"
        assert cli._llm_switch_plan("up", biggest, {})["error"] == "topped_out"

    def test_no_current_model_is_two_different_answers(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        up = cli._llm_switch_plan("up", None, {"ram_gb": 16, "cpu_count": 8})
        assert up["error"] is None and up["target"], "upgrade proposes a first model"
        down = cli._llm_switch_plan("down", None, {})
        assert down["error"] == "no_current_model" and down["target"] is None

    def test_an_unrecognised_current_never_pretends(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        plan = cli._llm_switch_plan("up", "my-finetune-Q5", {})
        assert plan["error"] == "unknown_current"
        assert plan["target"] is None
        assert "llm suggest" in plan["reason"]

    def test_to_overrides_the_heuristic_including_topped_out(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        specs = {"ram_gb": 16, "cpu_count": 8, "gpu": None}
        plan = cli._llm_switch_plan("up", "llama-3.1:8b", specs, to="qwen3:8b")
        assert plan["target"] == "qwen3:8b"
        assert plan["error"] is None, "an explicit choice beats 'topped out'"

    def test_to_says_when_it_is_not_actually_a_step(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        plan = cli._llm_switch_plan("up", "gemma4:e2b", {}, to="gemma-1b")
        assert plan["target"] == "gemma-1b"
        assert "not actually a bigger step" in plan["note"]

    def test_to_warns_when_the_box_cannot_hold_it(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        specs = {"ram_gb": 16, "cpu_count": 8, "gpu": None}
        plan = cli._llm_switch_plan("up", "gemma4:e2b", specs, to="llama-3.1:70b")
        assert plan["target"] == "llama-3.1:70b"
        assert "over this box's fast budget" in plan["note"]
        assert "crawl or OOM" in plan["note"]


# ── 7. current-model detection: the RUNNING server beats the config ──────────
class TestCurrentModelDetection:
    def test_the_running_server_wins_over_a_stale_config(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        # NOTE: llm-config.json lives in STATE_DIR, not CONFIG_DIR — the
        # module reads it from there, so that is where the fixture goes.
        cfg = Path(tmp_path) / "state" / "llm-config.json"
        cfg.parent.mkdir(parents=True, exist_ok=True)
        cfg.write_text(json.dumps({"model": "qwen3:8b", "port": 8080}))
        # nothing answers on any port → config is the best truth there is
        monkeypatch.setattr(cli, "_llm_running_key", lambda port: None)
        key, src = cli._llm_current_model()
        assert key == "qwen3:8b" and src == "config"

        # a server that IS serving something else outranks the stale file
        monkeypatch.setattr(cli, "_llm_running_key",
                            lambda port: "gemma-4:e2b" if port == 8080 else None)
        key, src = cli._llm_current_model()
        assert key == "gemma-4:e2b" and "running on :8080" == src

    def test_state_is_the_last_resort_and_nothing_is_none(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        monkeypatch.setattr(cli, "_llm_running_key", lambda port: None)
        st = Path(tmp_path) / "state" / "state.json"
        st.parent.mkdir(parents=True, exist_ok=True)
        st.write_text(json.dumps({"llm": {"model": "qwen3:1.7b"}}))
        assert cli._llm_current_model() == ("qwen3:1.7b", "state")

        st.write_text(json.dumps({}))
        key, src = cli._llm_current_model()
        assert key is None and src == "not set"

    def test_a_running_model_resolves_from_its_file_name(self, monkeypatch, tmp_path):
        """llama-server's /v1/models id carries the file (or the model name) —
        both spellings must land on the same catalog key."""
        cli = _load(monkeypatch, tmp_path)
        fname = cli._GGUF_MODELS["gemma4:e2b"]["file"]
        for blob in (f'{{"models":[{{"id":"/models/{fname}"}}]}}',
                     f'{{"models":[{{"id":"google_gemma-3-4b-it"}}]}}'):
            # drive the matcher directly against a fake response body
            class _R:
                def __enter__(self): return self
                def __exit__(self, *a): return False
                def read(self): return blob.encode()
            monkeypatch.setattr(cli.urllib.request, "urlopen",
                                lambda req, timeout=None: _R())
            assert cli._llm_running_key(8080) == "gemma4:e2b", blob


# ── 8. upgrade/downgrade as COMMANDS — suggest first, never surprise-switch ──
class TestLlmSwitchCommands:
    def test_all_three_are_registered_and_parse(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        assert cli.COMMANDS.get("llm upgrade") is cli.cmd_llm_upgrade
        assert cli.COMMANDS.get("llm downgrade") is cli.cmd_llm_downgrade
        assert cli.COMMANDS.get("llm revert") is cli.cmd_llm_revert
        p = cli.build_parser()
        a = p.parse_args(["llm", "upgrade", "--to", "qwen3:8b", "--yes", "--json"])
        assert a.to == "qwen3:8b" and a.yes is True and a.json_output is True
        assert p.parse_args(["llm", "revert", "--yes"]).yes is True

    def test_help_switches_are_reachable(self, tmp_path):
        for verb in ("upgrade", "downgrade", "revert"):
            r = _run(["llm", verb, "--help"], tmp_path)
            assert r.returncode == 0, (verb, r.stderr)
            assert "--yes" in r.stdout and "--json" in r.stdout

    def test_suggesting_changes_nothing_on_disk(self, tmp_path):
        """DEFAULT = SUGGEST. Without --yes the config and state files must
        come back byte-identical — a suggestion is not a switch."""
        cfg = Path(tmp_path) / "cfg" / "llm-config.json"
        state = Path(tmp_path) / "state" / "state.json"
        before = (cfg.read_bytes() if cfg.exists() else None,
                  state.read_bytes() if state.exists() else None)
        r = _run(["llm", "upgrade"], tmp_path)
        assert r.returncode == 0, r.stderr
        after = (cfg.read_bytes() if cfg.exists() else None,
                 state.read_bytes() if state.exists() else None)
        assert before == after, "a suggestion must not write config or state"
        assert "--yes" in r.stdout, "it must print HOW to actually switch"
        assert "asking the hive" not in (r.stdout + r.stderr)

    def test_the_json_plan_is_machine_readable_and_not_applied(self, tmp_path):
        r = _run(["llm", "upgrade", "--json"], tmp_path)
        assert r.returncode == 0, r.stderr
        plan = json.loads(r.stdout)
        assert plan["applied"] is False, "never without --yes"
        assert plan["direction"] == "up"
        assert plan["current_source"] in ("config", "state", "not set") or             plan["current_source"].startswith("running on :"), plan["current_source"]
        if plan["target"]:
            assert plan["error"] is None
            assert plan["target"] in [o[0] for o in plan["options"]], plan

    def test_downgrade_json_is_symmetric(self, tmp_path):
        r = _run(["llm", "downgrade", "--json"], tmp_path)
        assert r.returncode == 0, r.stderr
        plan = json.loads(r.stdout)
        assert plan["direction"] == "down"
        assert plan["applied"] is False

    def test_an_unknown_to_is_refused_with_the_menu(self, tmp_path):
        r = _run(["llm", "upgrade", "--to", "not-a-model"], tmp_path)
        assert r.returncode != 0
        out = r.stdout + r.stderr
        assert "unknown model" in out
        assert "qwen3:0.6b" in out, "the refusal must list what IS available"

    def test_revert_without_a_previous_model_says_exactly_that(self, tmp_path):
        r = _run(["llm", "revert"], tmp_path)
        assert r.returncode != 0, r.stdout + r.stderr
        out = r.stdout + r.stderr
        assert "no previous model recorded" in out
        assert "llm downgrade" in out, "and point at the way forward"

    def test_revert_targets_the_recorded_prev_model(self, monkeypatch, tmp_path):
        st = Path(tmp_path) / "state"
        st.mkdir(parents=True, exist_ok=True)
        (st / "state.json").write_text(json.dumps(
            {"llm": {"model": "qwen3:1.7b", "prev_model": "gemma4:e2b"}}))
        r = _run(["llm", "revert", "--json"], tmp_path)
        assert r.returncode == 0, r.stderr
        plan = json.loads(r.stdout)
        assert plan["target"] == "gemma4:e2b"
        assert plan["applied"] is False       # never without --yes
        # current may be a LIVE server's answer on some boxes, but it must
        # never be the prev_model itself (that path returns "nothing to revert")
        assert plan["current"] != plan["target"]

    def test_offer_parks_switch_progress_on_stderr_in_json_mode(
            self, monkeypatch, tmp_path, capsys):
        """--json owns stdout. The switch PRINTS (downloads, unit rewrites) and
        warn() writes to stdout too — in json mode all of it must land on
        stderr, or a script parsing the one object gets garbage."""
        cli = _load(monkeypatch, tmp_path)

        def fake_switch(key, *, yes=False):
            print(f"  downloading {key} (5.0 GB)…")
            return True, f"{key} is live on :8080"

        monkeypatch.setattr(cli, "_llm_switch_model", fake_switch)
        ns = cli.build_parser().parse_args(["llm", "upgrade", "--yes", "--json"])
        ok, msg = cli._llm_offer_switch("qwen3:8b", ns, "upgrade", prompt=False)
        captured = capsys.readouterr()
        assert ok is True and "live" in msg
        assert captured.out == "", f"progress leaked into stdout: {captured.out!r}"
        assert "downloading" in captured.err

    def test_json_yes_switch_still_emits_one_parseable_object(
            self, monkeypatch, tmp_path, capsys):
        """The whole --json --yes round trip: progress on stderr, ONE object
        on stdout, applied:true when the switch ran."""
        cli = _load(monkeypatch, tmp_path)
        st = Path(tmp_path) / "state"
        st.mkdir(parents=True, exist_ok=True)
        (st / "state.json").write_text(json.dumps(
            {"llm": {"model": "qwen3:1.7b", "prev_model": "gemma4:e2b"}}))
        monkeypatch.setattr(cli, "_llm_current_model", lambda: ("qwen3:1.7b", "state"))

        def fake_switch(key, *, yes=False):
            print(f"  {key} is live on :8080")
            return True, f"{key} is live on :8080"

        monkeypatch.setattr(cli, "_llm_switch_model", fake_switch)
        ns = cli.build_parser().parse_args(["llm", "revert", "--yes", "--json"])
        cli.cmd_llm_revert(ns)
        captured = capsys.readouterr()
        plan = json.loads(captured.out)      # parses ⇒ stdout stayed pure
        assert plan["applied"] is True
        assert plan["target"] == "gemma4:e2b"
        assert plan["current"] == "qwen3:1.7b"
        assert "is live" in captured.err


@pytest.fixture
def fake_tasks_hub():
    """A one-route hub on loopback: /api/telemetry/tasks, echoing its query.

    Proves the CLI binds the RIGHT door and forwards its filters, with no
    network leaving the box."""
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            body = json.dumps({
                "tasks": [{"id": "t1", "kind": "a2a", "state": "running",
                           "attempts": 1, "max_attempts": 3,
                           "lease_worker": "a2a-runner", "duration_ms": 1200,
                           "created_at_ms": int(time.time() * 1000) - 5000}],
                "total": 1,
                "window": "live (in-memory) — cleared on restart",
                "echo": self.path,
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *a):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
