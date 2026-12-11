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
        # Routed to cmd_node AND the card PRINTED — from the on-disk roster,
        # because the hub is deliberately dead here: cmd_node uses the same
        # offline ladder `hivv nodes` uses (hub → gateway → snapshot), so a
        # hub blink degrades the card's sections instead of refusing it.
        assert "khoji" in out and "status" in out, out
        assert "isn't an hivv command" not in out
        assert "asking the hive" not in out, "a bee name must never become a prompt"
        assert "failed to fetch nodes" not in out, "the snapshot must carry the card"
        assert "hub unreachable" in out, "and it must SAY it is a snapshot"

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


# ── 9. the node CARD must keep the promise its own menu makes ────────────────
# The chooser says "hardware, models, identity, trust, honey" — and until
# 2026-12-03 it printed no honey at all, nor the measured speed, nor the
# last few requests (the ask: "its nice to have more details"). Every door
# here is BEST-EFFORT, so an older hub or a dead door must never break the
# card — and a number that was never measured is OMITTED, never printed 0.

_BEE = {
    "id": "yalla", "name": "yalla", "status": "online", "ip": "10.0.0.7",
    "version": "0.2.0", "last_heartbeat": 1764700000000,
    "local_models": [{"model": "google_gemma-3-4b-it-Q4_K_M.gguf",
                      "provider": "llama.cpp", "port": 8080}],
    "system": {"cpus": 8},
    "metrics": {"mem_used_mb": 2048, "mem_total_mb": 16384, "mem_percent": 12},
    "location": {"city": "Karachi", "region": "Sindh", "country": "PK"},
}

_HONEY = {"node_id": "yalla", "honey": 12345, "rank": "forager",
          "streak_days": 6, "position": 3, "week_honey": 900}

_PERF_MINE = {"node_id": "yalla", "model": "google_gemma-3-4b-it-Q4_K_M.gguf",
              "ewma_tps": 11.1, "ewma_ttfb_ms": 260, "samples": 42}
_PERF_OTHER = {"node_id": "ishq", "model": "qwen3:8b.gguf",
               "ewma_tps": 99.9, "ewma_ttfb_ms": 100, "samples": 7}

_ROWS = [
    {"created_at": "2026-12-03T08:12:03+00:00",
     "model": "google_gemma-3-4b-it-Q4_K_M.gguf",
     "duration_ms": 7200, "tokens_per_sec": 11.1, "status": "success"},
    {"created_at": "2026-12-03T08:11:41+00:00", "model": "qwen3:8b",
     "duration_ms": None, "tokens_per_sec": None, "status": "error"},
]


def _fake_http(routes, raise_on=()):
    def http(method, path, **kw):
        if any(str(path).startswith(p) for p in raise_on):
            raise OSError("network down")
        for pref, resp in routes.items():
            if str(path).startswith(pref):
                return resp
        return 404, {"error": "no such door"}
    return http


def _bee():
    """A FRESH _BEE every time.

    cmd_node annotates the payload's own model dicts in place (the JSON
    path prints them inside match["local_models"]) — correct against a live
    HTTP payload, one command per process, but a shared module-level fixture
    would carry a previous test's annotations into the next one.
    """
    b = dict(_BEE)
    b["local_models"] = [dict(m) for m in _BEE["local_models"]]
    return b


def _routes(**over):
    r = {
        "/api/control/nodes": (200, {"nodes": [_bee()]}),
        "/api/identity/trust": (200, {"known": True, "score": 5,
                                      "overall": "good", "dimensions": {}}),
        "/api/identity/": (200, {"principal": "hivv_deadbeef",
                                 "status": "bound", "bound_via": "heartbeat"}),
        "/api/hive/honey/": (200, dict(_HONEY)),
        "/api/hive/perf": (200, {"samples": [dict(_PERF_MINE),
                                             dict(_PERF_OTHER)]}),
        "/api/provenance/requests": (200, {"data": {"rows": [dict(x)
                                                             for x in _ROWS]}}),
    }
    r.update(over)
    return r


def _card(monkeypatch, capsys, tmp_path, routes=None, *, json_mode=False,
          raise_on=()):
    cli = _load(monkeypatch, tmp_path)
    monkeypatch.setattr(cli, "http",
                        _fake_http(routes or _routes(), raise_on=raise_on))
    argv = ["node", "yalla"] + (["--json"] if json_mode else [])
    cli.cmd_node(cli.build_parser().parse_args(argv))
    return cli, capsys.readouterr().out


class TestNodeCardDetails:
    def test_the_menu_promise_is_kept_honey_prints(self, monkeypatch, capsys,
                                                   tmp_path):
        """The chooser literally promises 'hardware, models, identity, trust,
        honey' — so the card must print the honey."""
        cli, out = _card(monkeypatch, capsys, tmp_path)
        assert "12,345" in out, out
        assert "forager" in out and "streak 6d" in out
        assert "#3 of the hive" in out
        import contextlib, io
        with contextlib.redirect_stdout(io.StringIO()) as buf:
            cli._print_details_chooser()
        assert "trust, honey" in buf.getvalue(), "menu must still promise honey"

    def test_measured_speed_prints_and_belongs_to_this_bee_only(
            self, monkeypatch, capsys, tmp_path):
        cli, out = _card(monkeypatch, capsys, tmp_path)
        assert "11.1 tok/s" in out, out
        assert "0.26s first token" in out
        assert "n=42" in out
        assert "99.9" not in out, "another bee's row must never land here"

    # -- the 2026-12-10 masjid ask: "one line shows only 1 model then the
    #    other shows 2 models" — the ledger is history, local_models is now.

    def test_a_speed_row_for_a_retired_model_is_labelled(
            self, monkeypatch, capsys, tmp_path):
        """masjid served Qwen until Dec 9; its 73.7 tok/s row outranked
        the model the box actually runs, so the card read "models (1)"
        above two different model names. The retired row must say so."""
        retired = {"node_id": "yalla",
                   "model": "Qwen2.5-0.5B-Instruct-GGUF",
                   "ewma_tps": 99.9, "ewma_ttfb_ms": 100, "samples": 7}
        routes = _routes(**{"/api/hive/perf":
                            (200, {"samples": [dict(_PERF_MINE),
                                                retired]})})
        cli, out = _card(monkeypatch, capsys, tmp_path, routes=routes)
        lines = [l for l in out.splitlines() if l.strip().startswith("speed")]
        assert len(lines) == 2, out
        by_model = {("Qwen" if "Qwen" in l else "gemma"): l for l in lines}
        assert "not advertised now" in by_model["Qwen"], by_model
        assert "not advertised now" not in by_model["gemma"], by_model

    def test_the_advertised_row_never_carries_the_retired_label(
            self, monkeypatch, capsys, tmp_path):
        """The label must not cry wolf: the bee's own model, spelled the
        SAME way in both sources, is advertised → no marker."""
        cli, out = _card(monkeypatch, capsys, tmp_path)
        speed = [l for l in out.splitlines() if l.strip().startswith("speed")]
        assert speed, out
        assert all("not advertised now" not in l for l in speed), speed

    def test_no_advertisement_data_means_no_label_never_a_claim(
            self, monkeypatch, capsys, tmp_path):
        """local_models absent → _advertised is null → no label. Absence
        of advertisement data is not proof a model was retired (the
        null != 0 law, applied to a boolean)."""
        bee = _bee()
        bee.pop("local_models", None)
        retired = {"node_id": "yalla", "model": "Qwen2.5-0.5B-Instruct-GGUF",
                   "ewma_tps": 99.9, "ewma_ttfb_ms": 100, "samples": 7}
        routes = _routes(**{"/api/control/nodes": (200, {"nodes": [bee]}),
                            "/api/hive/perf":
                            (200, {"samples": [retired]})})
        cli, out = _card(monkeypatch, capsys, tmp_path, routes=routes)
        assert "not advertised now" not in out, out

    def test_json_carries_the_advertised_flag_per_row(
            self, monkeypatch, capsys, tmp_path):
        retired = {"node_id": "yalla", "model": "Qwen2.5-0.5B-Instruct-GGUF",
                   "ewma_tps": 99.9, "ewma_ttfb_ms": 100, "samples": 7}
        routes = _routes(**{"/api/hive/perf":
                            (200, {"samples": [dict(_PERF_MINE),
                                                retired]})})
        cli, out = _card(monkeypatch, capsys, tmp_path, routes=routes,
                         json_mode=True)
        card = json.loads(out)
        flags = {r["model"]: r.get("_advertised") for r in card["speed"]}
        assert flags["Qwen2.5-0.5B-Instruct-GGUF"] is False, flags
        assert flags["google_gemma-3-4b-it-Q4_K_M.gguf"] is True, flags

    def test_model_key_collapses_the_three_spellings(self, monkeypatch,
                                                     tmp_path):
        """The roster advertises the HF repo id, the ledger records the
        FILE name or a lowercased variant — one model, three spellings,
        one stem (or the label would cry wolf on the served model)."""
        cli = _load(monkeypatch, tmp_path)
        k = cli._model_key
        assert k("unsloth/gemma-4-E2B-it-GGUF") == "gemma-4-e2b-it"
        assert k("gemma-4-E2B-it-Q4_K_M") == "gemma-4-e2b-it"
        assert k("gemma-4-E2B-it-GGUF") == "gemma-4-e2b-it"
        # a genuinely different model keeps a different stem
        assert k("Qwen2.5-0.5B-Instruct-GGUF") == "qwen2.5-0.5b-instruct"
        assert k("Qwen/Qwen2.5-0.5B-Instruct-GGUF") == "qwen2.5-0.5b-instruct"

    def test_no_stats_yields_no_honey_line_never_a_fake_zero(
            self, monkeypatch, capsys, tmp_path):
        """A 404 means 'never earned' — print nothing. Printing 0 would be
        the null != 0 lie this repo keeps catching."""
        cli, out = _card(monkeypatch, capsys, tmp_path,
                         routes=_routes(**{"/api/hive/honey/":
                                           (404, {"error": "no stats yet"})}))
        assert "honey       " not in out, out
        assert "0 ·" not in out

    def test_unmeasured_speed_is_omitted_not_zero(self, monkeypatch, capsys,
                                                  tmp_path):
        row = dict(_PERF_MINE)
        row["ewma_tps"] = None
        cli, out = _card(monkeypatch, capsys, tmp_path,
                         routes=_routes(**{"/api/hive/perf":
                                           (200, {"samples": [row]})}))
        # assert the LABEL is gone, not the substring: the recent-requests
        # table legitimately says "tok/s" too (and it measured real numbers).
        assert "speed       " not in out, out

    def test_last_requests_print_with_a_failed_row_marked(
            self, monkeypatch, capsys, tmp_path):
        cli, out = _card(monkeypatch, capsys, tmp_path)
        # the header is ANSI-wrapped (\x1b[1mrecent requests\x1b[0m (2)), so
        # assert the words and the count separately — never the raw join.
        assert "recent requests" in out and "(2)" in out, out
        assert "08:12:03" in out
        assert "7.2s" in out and "11.1" in out
        assert "\u2717" in out or "\u2717" in out, "error row must be marked"
        assert "\u2014" in out, "missing numbers read as em-dash, not 0"

    def test_operator_view_is_the_fix_not_a_crash(self, monkeypatch, capsys,
                                                  tmp_path):
        """403 on the operator door hands over the command to unlock it and
        still prints a complete card — never a traceback."""
        cli, out = _card(monkeypatch, capsys, tmp_path,
                         routes=_routes(**{"/api/provenance/requests":
                                           (403, {"error": "operator view"})}))
        assert "HIVV_CONTROL_TOKEN" in out, out
        assert "recent requests (" not in out, "no fake table on a 403"
        assert "online" in out and "google_gemma-3-4b" in out, "core intact"
        assert "Traceback" not in out

    def test_a_dead_door_never_breaks_the_card(self, monkeypatch, capsys,
                                               tmp_path):
        cli, out = _card(monkeypatch, capsys, tmp_path,
                         raise_on=("/api/hive/honey", "/api/hive/perf",
                                   "/api/provenance"))
        assert "Traceback" not in out
        assert "yalla" in out and "online" in out
        assert "honey       " not in out and "recent requests" not in out

    def test_json_carries_every_block(self, monkeypatch, capsys, tmp_path):
        cli, out = _card(monkeypatch, capsys, tmp_path, json_mode=True)
        card = json.loads(out)
        assert card["honey"]["honey"] == 12345
        assert any(s.get("node_id") == "yalla" for s in card["speed"])
        assert not any(s.get("node_id") == "ishq" for s in card["speed"])
        assert len(card["recent_requests"]) == 2
        assert "identity" in card and "trust" in card

    def test_json_separates_measured_empty_from_cannot_ask(
            self, monkeypatch, capsys, tmp_path):
        """"[]" = the door answered with no rows. An absent key = we could
        not ask (403/offline). Different truths — null != 0 in JSON."""
        cli, out = _card(monkeypatch, capsys, tmp_path, json_mode=True,
                         routes=_routes(**{"/api/provenance/requests":
                                           (200, {"data": {"rows": []}})}))
        card = json.loads(out)
        assert card["recent_requests"] == []
        assert "recent_requests_note" not in card

        cli, out = _card(monkeypatch, capsys, tmp_path, json_mode=True,
                         routes=_routes(**{"/api/provenance/requests":
                                           (403, {"error": "nope"})}))
        card = json.loads(out)
        assert "recent_requests" not in card, "cannot-ask must be absent"
        assert "HIVV_CONTROL_TOKEN" in card["recent_requests_note"]


# ── 10. a MEASURED zero is data: the heartbeat must never say "never" ────────
# The hub sends heartbeat_age_s = 0 for a bee that heartbeated THIS SECOND.
# The renderers used `n.get("heartbeat_age_s") or (local)` — and 0 is falsy
# in Python — so they discarded the measurement, re-derived an age from
# int() truncation (which goes NEGATIVE for a fresh heartbeat) and printed
# "never" for the most alive bee on the roster. The two machines also do not
# share a clock, so the local derivation can be negative for a third reason.
# Only an ABSENT heartbeat earns "never" (the "56 years ago" guard stays).

class TestHeartbeatIsNeverANever:
    def test_measured_zero_from_the_hub_is_data_not_absence(
            self, monkeypatch, capsys, tmp_path):
        bee = _bee()
        bee["heartbeat_age_s"] = 0          # the hub's own measurement
        routes = _routes(**{"/api/control/nodes": (200, {"nodes": [bee]})})
        cli, out = _card(monkeypatch, capsys, tmp_path, routes=routes)
        assert "0s ago" in out, out
        assert "never" not in out, "a measured 0 must never render as never"

    def test_a_heartbeat_in_this_second_renders_as_now(
            self, monkeypatch, capsys, tmp_path):
        """No age field (old hub / snapshot) + a 400ms-old heartbeat: the
        OLD formula did int(now) - hb/1000 = -0.4 -> "never"."""
        cli = _load(monkeypatch, tmp_path)
        now = 1764700000.0
        monkeypatch.setattr(cli.time, "time", lambda: now)
        bee = _bee()
        bee.pop("heartbeat_age_s", None)
        bee["last_heartbeat"] = int((now - 0.4) * 1000)      # 400ms ago
        routes = _routes(**{"/api/control/nodes": (200, {"nodes": [bee]})})
        monkeypatch.setattr(cli, "http", _fake_http(routes))
        cli.cmd_node(cli.build_parser().parse_args(["node", "yalla"]))
        out = capsys.readouterr().out
        assert "0s ago" in out, out
        assert "never" not in out, "a 400ms-old heartbeat is the most alive there is"

    def test_an_absent_heartbeat_still_says_never(self, monkeypatch, capsys,
                                                  tmp_path):
        """The OTHER direction must stay honest: no heartbeat is not 'now'."""
        bee = _bee()
        bee.pop("heartbeat_age_s", None)
        bee["last_heartbeat"] = 0
        routes = _routes(**{"/api/control/nodes": (200, {"nodes": [bee]})})
        cli, out = _card(monkeypatch, capsys, tmp_path, routes=routes)
        assert "never" in out, out
        assert "56" not in out, "and never as a '56 years ago' age"

    def test_every_renderer_prefers_the_hubs_measured_age(self):
        """Source pin: all THREE renderers (nodes table, node card, top) must
        read the hub's number when present — a truthiness check on a 0 is the
        bug this class exists to keep out."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        for fn in ("cmd_nodes", "cmd_node", "cmd_top"):
            body = src.split(f"def {fn}(")[1].split("\ndef ")[0]
            assert 'get("heartbeat_age_s")' in body, f"{fn} ignores the hub age"
            assert 'heartbeat_age_s") or (' not in body, (
                f"{fn} still reads a measured 0 as absence (null != 0)")


# ── 11. numbers must be numbers, and a zero must be a MEASURED zero ──────────
# Live on 2026-12-03, two data laws broken at once:
#   (a) provenance sends duration_ms/tokens_per_sec as STRINGS (pg numeric
#       to JSON), so every isinstance(v, (int, float)) answered "not a
#       number" and hivv history printed an em-dash for BOTH columns on
#       every row while the numbers sat in the payload;
#   (b) a perf row with ok_count 0 / err_count 25 is every attempt FAILING
#       — printing its 0.0 tok/s would be a measurement that never happened
#       (khoji had exactly that row: 25 errors, 0 successes).

class TestNumbersAreNumbers:
    def test_the_coercer_is_conservative(self, monkeypatch, tmp_path):
        cli = _load(monkeypatch, tmp_path)
        rows = [{"duration_ms": "15217", "tokens_per_sec": "not-a-number",
                 "ttfb_ms": 200, "model": "m"}]
        cli._prov_numbers(rows)
        assert rows[0]["duration_ms"] == 15217.0, "a numeric string is a number"
        assert rows[0]["tokens_per_sec"] is None, "unparseable -> no data, not 0"
        assert rows[0]["ttfb_ms"] == 200, "numbers are left exactly as arrived"
        assert rows[0]["model"] == "m", "other keys are never touched"

    def test_every_provenance_reader_shares_the_one_coercer(self):
        """history, speeds and the card all normalise ONCE at the door —
        three copies is how the rollup got missed the first time."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        assert src.count("_prov_numbers(") >= 4, "helper + at least 3 callers"

    @staticmethod
    def _history(monkeypatch, capsys, tmp_path, rows, json_mode=False):
        cli = _load(monkeypatch, tmp_path)

        def fake_http(method, path, **kw):
            if str(path).startswith("/api/provenance/requests"):
                return 200, {"data": {"rows": [dict(r) for r in rows]}}
            return 404, {}

        monkeypatch.setattr(cli, "http", fake_http)
        argv = ["history", "--limit", "5"] + (["--json"] if json_mode else [])
        cli.cmd_history(cli.build_parser().parse_args(argv))
        return cli, capsys.readouterr().out

    def test_history_renders_string_numbers_not_dashes(self, monkeypatch,
                                                       capsys, tmp_path):
        _, out = self._history(monkeypatch, capsys, tmp_path,
                               [{"created_at": "2026-12-03T08:12:03+00:00",
                                 "model": "m.gguf", "answered_by_node": "masjid",
                                 "principal": "u1", "duration_ms": "15217",
                                 "tokens_per_sec": "45.66"}])
        # assert on the DATA ROW, not the whole screen — the title itself
        # carries an em-dash ("hivv history — recent hive activity").
        rows_out = [l for l in out.splitlines() if "08:12:03" in l]
        assert len(rows_out) == 1, out
        assert "15217ms" in rows_out[0], out
        assert "46" in rows_out[0], out        # 45.66 rounds to 46
        assert "\u2014" not in rows_out[0], "a number must never render as a dash"

    def test_history_json_emits_numbers(self, monkeypatch, capsys, tmp_path):
        _, out = self._history(monkeypatch, capsys, tmp_path,
                               [{"created_at": "2026-12-03T08:12:03+00:00",
                                 "model": "m.gguf", "duration_ms": "15217",
                                 "tokens_per_sec": "45.66"}],
                               json_mode=True)
        row = json.loads(out)[0]
        assert isinstance(row["duration_ms"], (int, float)), row
        assert isinstance(row["tokens_per_sec"], (int, float)), row
        assert row["duration_ms"] == 15217.0

    def test_card_renders_string_numbers_too(self, monkeypatch, capsys, tmp_path):
        routes = _routes(**{"/api/provenance/requests": (
            200, {"data": {"rows": [
                {"created_at": "2026-12-03T08:12:03+00:00",
                 "model": "google_gemma-3-4b-it-Q4_K_M.gguf",
                 "duration_ms": "15217", "tokens_per_sec": "45.66",
                 "status": "success"}]}})})
        _, out = _card(monkeypatch, capsys, tmp_path, routes=routes)
        assert "15.2s" in out, out          # 15217ms -> 15.2s
        assert "45.7" in out, out           # 45.66 -> 45.7

    def test_a_row_that_never_succeeded_is_not_a_speed(self, monkeypatch,
                                                       capsys, tmp_path):
        """ok_count 0 = every attempt failed. Its 0 tok/s is not a
        measurement — the row must not appear at all."""
        failed = {"node_id": "yalla", "model": "bad-model.gguf",
                  "ewma_tps": 0, "ok_count": 0, "err_count": 25,
                  "samples": 25}
        routes = _routes(**{"/api/hive/perf":
                            (200, {"samples": [failed, dict(_PERF_MINE)]})})
        _, out = _card(monkeypatch, capsys, tmp_path, routes=routes)
        assert "bad-model" not in out, out
        assert "0.0 tok/s" not in out, out
        assert "11.1 tok/s" in out, "the real measurement still shows"

    def test_a_memory_shaped_perf_row_renders(self, monkeypatch, capsys,
                                              tmp_path):
        """A local-first gateway serves IN-PROCESS rows (node, tps, ok),
        not the DB ledger's node_id/ewma_tps. Reading the DB field name on
        a memory row would render a measured 42 tok/s as 0.0."""
        mem_row = {"node": "yalla", "model": "local.gguf", "via": "direct",
                   "tps": 42, "latency_ms": 900, "ttfb_ms": 300,
                   "samples": 9, "ok": 9, "err": 0}
        routes = _routes(**{"/api/hive/perf": (200, {"samples": [mem_row]})})
        _, out = _card(monkeypatch, capsys, tmp_path, routes=routes)
        assert "42.0 tok/s" in out, out
        assert "0.30s first token" in out, out
        assert "n=9" in out, out

# ── 8. expected tok/s per hosted model + a node total (asked 2026-12-11) ────
class TestExpectedSpeeds:
    """"the tokens/second we might expect for each model they are hosting,
    and also a total tokens per second that node can output".

    The helper must keep three truths apart, always: measured HERE (this
    bee's own perf row), typical from OTHER bees (an EXPECTATION, printed
    "~"), and no data (null, never 0). And only HOSTED models count — the
    ledger is history, the roster is now (the masjid retired-Qwen lesson,
    one day earlier: a 73.7 tok/s row for a model the box no longer runs
    must never inflate what the box can output).
    """

    def test_a_repo_id_and_a_file_name_are_one_model(self, monkeypatch, tmp_path):
        """This bee's row is recorded under the FILE name; the roster
        advertises the REPO id. Different spellings, one measurement."""
        cli = _load(monkeypatch, tmp_path)
        samples = [{"node_id": "yalla", "model": "gemma-4-E2B-it-Q4_K_M",
                    "ewma_tps": 33.3, "ok_count": 500}]
        models = [{"model": "unsloth/gemma-4-E2B-it-GGUF"}]
        rows, total = cli._expected_speeds(samples, models, {"yalla"})
        assert rows[0]["kind"] == "measured"
        assert rows[0]["tps"] == 33.3
        assert rows[0]["n"] == 500, "n = SUCCESSES, the backing of the number"
        assert total["kind"] == "measured" and total["tps"] == 33.3

    def test_a_model_only_others_served_is_an_expectation(self, monkeypatch,
                                                          tmp_path):
        """Never measured here, measured on two other bees: a MEDIAN of
        their EWMAs — an expectation for this box, never a measurement of
        it (kind "typical"; printers mark it ~)."""
        cli = _load(monkeypatch, tmp_path)
        samples = [
            {"node_id": "ishq", "model": "qwen2.5:0.5b", "ewma_tps": 40.0,
             "ok_count": 10},
            {"node_id": "khoji", "model": "qwen2.5:0.5b", "ewma_tps": 20.0,
             "ok_count": 5},
        ]
        rows, total = cli._expected_speeds(samples, [{"model": "qwen2.5:0.5b"}],
                                           {"yalla"})
        assert rows[0]["kind"] == "typical"
        assert rows[0]["tps"] == 30.0, "median of 40 and 20"
        assert rows[0]["n"] == 2, "n = the OTHER bees that said so"
        assert total["kind"] == "expected"

    def test_no_data_is_null_never_zero(self, monkeypatch, tmp_path):
        """The door answered and the ledger has nothing: tps None, total
        None. A 0 here would read as "this model outputs nothing"."""
        cli = _load(monkeypatch, tmp_path)
        rows, total = cli._expected_speeds([], [{"model": "m.gguf"}], {"yalla"})
        assert rows[0]["tps"] is None and rows[0]["kind"] is None
        assert total is None, "no data -> no claim, not a combined 0.0"

    def test_a_row_that_never_succeeded_is_not_a_measurement(self, monkeypatch,
                                                             tmp_path):
        """ok_count 0 = every attempt FAILED (khoji's 2026-12-03 lesson:
        0 tok/s was 25 failures). Alone it is no data; when a healthy bee
        has the model it becomes the expectation instead."""
        cli = _load(monkeypatch, tmp_path)
        dead = {"node_id": "yalla", "model": "m.gguf", "ewma_tps": 99.9,
                "ok_count": 0}
        rows, total = cli._expected_speeds([dead], [{"model": "m.gguf"}],
                                           {"yalla"})
        assert rows[0]["tps"] is None and total is None
        healthy = {"node_id": "ishq", "model": "m.gguf", "ewma_tps": 12.0,
                   "ok_count": 7}
        rows, total = cli._expected_speeds([dead, healthy],
                                           [{"model": "m.gguf"}], {"yalla"})
        assert rows[0]["kind"] == "typical" and rows[0]["tps"] == 12.0

    def test_a_retired_model_never_inflates_the_total(self, monkeypatch,
                                                      tmp_path):
        """THE masjid case, one day after it shipped: the ledger holds a
        73.7 tok/s row for the Qwen the box stopped running — the total
        must count only what the box HOSTS now."""
        cli = _load(monkeypatch, tmp_path)
        samples = [
            {"node_id": "masjid", "model": "Qwen2.5-0.5B-Instruct-GGUF",
             "ewma_tps": 73.7, "ok_count": 11712},
            {"node_id": "masjid", "model": "gemma-4-E2B-it-GGUF",
             "ewma_tps": 33.5, "ok_count": 5452},
        ]
        rows, total = cli._expected_speeds(samples,
                                           [{"model": "gemma-4-E2B-it-GGUF"}],
                                           {"masjid"})
        assert len(rows) == 1, "only hosted models are even asked about"
        assert total["tps"] == 33.5, "the Qwen's 73.7 must not appear"

    def test_the_total_says_when_it_is_only_expected(self, monkeypatch,
                                                     tmp_path):
        """Mixed data -> kind "expected" and the coverage is counted, so a
        printer can say 2/3 instead of pretending the sum is complete."""
        cli = _load(monkeypatch, tmp_path)
        samples = [
            {"node_id": "yalla", "model": "gemma", "ewma_tps": 30.0,
             "ok_count": 5},
            {"node_id": "ishq", "model": "qwen", "ewma_tps": 20.0,
             "ok_count": 9},
        ]
        models = [{"model": "gemma"}, {"model": "qwen"},
                  {"model": "never-seen"}]
        rows, total = cli._expected_speeds(samples, models, {"yalla"})
        assert total["tps"] == 50.0
        assert total["kind"] == "expected", "one of the two is typical"
        assert total["with_data"] == 2 and total["count"] == 3


class TestCardShowsExpectedSpeed:
    """The card surface of the same ask: one line per hosted model, plus
    the combined output — and NOTHING when the perf door never answered."""

    def test_each_hosted_model_gets_its_line_and_a_total(self, monkeypatch,
                                                         capsys, tmp_path):
        _, out = _card(monkeypatch, capsys, tmp_path)
        # _BEE hosts the gemma; _PERF_MINE measured it on this bee.
        assert "11.1 tok/s measured (n=42)" in out, out
        assert "total:      11.1 tok/s — measured here" in out, out

    def test_a_model_the_ledger_never_said_anything_about_says_so(
            self, monkeypatch, capsys, tmp_path):
        # perf answers, but only about a model this bee does not host.
        routes = _routes(**{"/api/hive/perf": (200, {"samples": [
            dict(_PERF_OTHER)]})})
        _, out = _card(monkeypatch, capsys, tmp_path, routes=routes)
        assert "no speed data" in out, "asked, answered, nothing — say it"
        assert "0.0 tok/s" not in out, "no data is never a zero"
        assert "total:" not in out, "a combined number over no data is a lie"

    def test_a_dead_perf_door_adds_no_speed_claims_at_all(self, monkeypatch,
                                                          capsys, tmp_path):
        """Door down = absent keys and absent claims — not 'no speed data'
        (which would claim we ASKED successfully)."""
        _, out = _card(monkeypatch, capsys, tmp_path,
                       raise_on=("/api/hive/perf",))
        assert "measured here" not in out
        assert "no speed data" not in out
        assert "expected (hive-typical" not in out

    def test_json_carries_the_per_model_label_and_the_total(self, monkeypatch,
                                                            capsys, tmp_path):
        two = _bee()
        two["local_models"] = [
            {"model": "google_gemma-3-4b-it-Q4_K_M.gguf",
             "provider": "llama.cpp", "port": 8080},
            {"model": "qwen2.5:0.5b", "provider": "ollama", "port": 11434},
        ]
        routes = _routes(**{
            "/api/control/nodes": (200, {"nodes": [two]}),
            "/api/hive/perf": (200, {"samples": [
                dict(_PERF_MINE),
                {"node_id": "ishq", "model": "qwen2.5:0.5b",
                 "ewma_tps": 40.0, "ok_count": 10},
                {"node_id": "khoji", "model": "qwen2.5:0.5b",
                 "ewma_tps": 20.0, "ok_count": 5},
            ]}),
        })
        _, out = _card(monkeypatch, capsys, tmp_path, routes=routes,
                       json_mode=True)
        payload = json.loads(out)
        by_model = {m["model"]: m for m in payload["local_models"]}
        gemma = by_model["google_gemma-3-4b-it-Q4_K_M.gguf"]
        assert gemma["expected_kind"] == "measured"
        assert gemma["expected_tps"] == 11.1 and gemma["expected_n"] == 42
        qwen = by_model["qwen2.5:0.5b"]
        assert qwen["expected_kind"] == "typical"
        assert qwen["expected_tps"] == 30.0 and qwen["expected_n"] == 2
        total = payload["expected_total"]
        assert total["kind"] == "expected"
        assert total["with_data"] == 2 and total["count"] == 2

    def test_json_says_nothing_when_the_door_never_answered(self, monkeypatch,
                                                            capsys, tmp_path):
        """Absent key = could not ask; a null key would mean asked-and-empty.
        The two absences must never look alike."""
        _, out = _card(monkeypatch, capsys, tmp_path,
                       raise_on=("/api/hive/perf",), json_mode=True)
        payload = json.loads(out)
        assert "expected_total" not in payload
        assert "expected_tps" not in payload["local_models"][0]

