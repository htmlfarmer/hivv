#!/usr/bin/env python3
"""The CPU-politeness law: half the cores by default, all only on request.

THE BUG (found 2026-12-10 - maria's box serving chat at 400%)
------------------------------------------------------------------------
llama.cpp's own default is std::thread::hardware_concurrency() - EVERY
logical core. `hivv llm config` never wrote `threads`, so
_llm_extra_args emitted no `-t` at all, and a 4-thread i5-4430 pinned
all four cores serving a 0.6B model while its owner tried to use the
machine.

Two more faults travelled with it:

  1. systemd BAKES argv into the unit file, so even an explicit
     `llm config --set threads=2` + `hivv restart llm` kept launching
     the old argv - the Linux twin of the launchd plist bug (eden,
     2026-12-03, which fixed macOS and never Linux).
  2. There was no way to push a config fix to a remote bee: the signed
     repair-op allowlist had no config op at all, so the operator had to
     SSH into every overusing box.

THE LAW pinned here:
  * UNSET threads = HALF the cores (min 1) - the polite default.
  * threads=0 (or the spelling "all"/"max") = EVERY core - the explicit
    opt-in. Unset != 0: unset is polite, 0 is "yes, max it out".
  * A value the local CLI refuses can never arrive signed from the hub:
    _llm_config_coerce is the ONE validator for --set, the repair op,
    and the push path.
  * _llm_sync_unit_argv moves ONLY what config actually says - an absent
    key never shrinks a context or re-binds a host somebody chose, the
    model path / --port / GPU env are never touched, and a unit we do
    not understand is left byte-identical.
  * The pushable keys are the RESOURCE knobs only (threads, np, ctx,
    ngl, host) - never port (breaks in-flight dials), model, api_key
    or extra (raw argv = the shell hole).

Run:
    python3 -m pytest tests/test_llm_threads.py -q
"""

from __future__ import annotations

import importlib.util
import json
import os
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CLI = REPO / "public_html" / "hivv-cli.py"


def _load_cli():
    spec = importlib.util.spec_from_file_location("hivv_cli_threads", CLI)
    mod = importlib.util.module_from_spec(spec)
    sys.argv = ["hivv"]
    try:
        spec.loader.exec_module(mod)
    except SystemExit:
        pass
    return mod


def _half() -> str:
    return str(max(1, (os.cpu_count() or 2) // 2))


# 1. _llm_extra_args: the default every launcher shares ----------------------

class TestThreadsDefault:
    def test_unset_means_half_the_cores(self):
        """THE LAW: no threads key -> -t HALF, never llama.cpp's
        hardware_concurrency() = every core (maria's 400%)."""
        mod = _load_cli()
        args = mod._llm_extra_args({"np": 1})
        assert "-t" in args, "the default must pin a thread count"
        assert args[args.index("-t") + 1] == _half()

    def test_zero_means_every_core(self):
        """threads=0 is the EXPLICIT opt-in - no -t at all, so llama.cpp
        uses every core. Unset and 0 must never mean the same thing."""
        mod = _load_cli()
        args = mod._llm_extra_args({"np": 1, "threads": 0})
        assert "-t" not in args, "threads=0 must mean every core (no -t)"

    def test_spelling_all_means_every_core(self):
        mod = _load_cli()
        args = mod._llm_extra_args({"np": 1, "threads": "all"})
        assert "-t" not in args, '"all" is the readable spelling of 0'

    def test_explicit_number_passes_through(self):
        mod = _load_cli()
        args = mod._llm_extra_args({"np": 1, "threads": 3})
        assert args[args.index("-t") + 1] == "3"

    def test_threads_spec_min_is_zero(self):
        """0 must be a LEGAL config value - the spec min used to be 1,
        which made the opt-in un-writable."""
        mod = _load_cli()
        assert mod._LLM_CFG_SPEC["threads"][1] == 0


# 2. _llm_config_coerce: the ONE validator -----------------------------------

class TestConfigCoerce:
    def test_all_and_max_coerce_to_zero(self):
        mod = _load_cli()
        assert mod._llm_config_coerce("threads", "all") == (0, None)
        assert mod._llm_config_coerce("threads", "MAX") == (0, None)

    def test_integers_validate(self):
        mod = _load_cli()
        assert mod._llm_config_coerce("threads", "2") == (2, None)
        assert mod._llm_config_coerce("ctx", "8192") == (8192, None)

    def test_negative_threads_refused(self):
        mod = _load_cli()
        val, err = mod._llm_config_coerce("threads", "-1")
        assert val is None and err and ">= 0" in err

    def test_non_integer_refused(self):
        mod = _load_cli()
        val, err = mod._llm_config_coerce("np", "lots")
        assert val is None and err and "integer" in err

    def test_unknown_key_names_the_known_ones(self):
        mod = _load_cli()
        val, err = mod._llm_config_coerce("banana", "8080")
        assert val is None and err and "threads" in err

    def test_llm_config_set_uses_the_shared_validator(self, monkeypatch, tmp_path):
        """--set threads=all must land as 0 through the SAME coerce."""
        mod = _load_cli()
        monkeypatch.setattr(mod, "_LLM_CONFIG_FILE", str(tmp_path / "c.json"))
        errs = mod._llm_config_set(["threads=all"])
        assert errs == []
        cfg = json.loads((tmp_path / "c.json").read_text())
        assert cfg["threads"] == 0


# 3. The pushable surface: repair-op validation -----------------------------

class TestRepairValidate:
    def test_resource_knobs_are_the_pushable_set(self):
        mod = _load_cli()
        assert mod.REPAIR_LLM_KEYS == ("threads", "np", "ctx", "ngl", "host")
        # the shell hole and the breakers stay out
        for bad in ("extra", "port", "model", "api_key", "gpu", "split"):
            assert bad not in mod.REPAIR_LLM_KEYS

    def test_llm_config_is_an_allowed_op(self):
        mod = _load_cli()
        assert "llm_config" in mod.REPAIR_OPS

    def test_valid_set_passes(self):
        mod = _load_cli()
        assert mod._repair_llm_config_validate(
            {"op": "llm_config", "set": {"threads": 2, "ctx": 8192}}) == ""

    def test_host_allowlist(self):
        mod = _load_cli()
        assert mod._repair_llm_config_validate(
            {"op": "llm_config", "set": {"host": "0.0.0.0"}}) == ""
        err = mod._repair_llm_config_validate(
            {"op": "llm_config", "set": {"host": "6.6.6.6"}})
        assert err and "0.0.0.0" in err

    def test_non_pushable_key_refused(self):
        mod = _load_cli()
        err = mod._repair_llm_config_validate(
            {"op": "llm_config", "set": {"extra": "-pwned"}})
        assert err and "not pushable" in err

    def test_empty_and_oversized_set_refused(self):
        mod = _load_cli()
        assert mod._repair_llm_config_validate({"op": "llm_config", "set": {}})
        big = {f"k{i}": 1 for i in range(9)}
        assert mod._repair_llm_config_validate({"op": "llm_config", "set": big})

    def test_one_llm_config_per_plan(self):
        """It restarts the LLM to apply itself - two would bounce the
        model twice and report half the story."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        assert "at most one llm_config op per plan" in src


# 4. _llm_sync_unit_argv: baked argv meets the current config ---------------

UNIT = """[Unit]
Description=hivv local LLM - llama-server (qwen3:0.6b)
After=network.target

[Service]
Type=simple
ExecStart=/opt/llama/llama-server -m /models/qwen.gguf -c 4096 --host 127.0.0.1 --port 8080 -np 4 -ngl 99
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
"""


def _write_unit(tmp_path: Path, text: str = UNIT, name: str = "llama.service"):
    d = tmp_path / ".config" / "systemd" / "user"
    d.mkdir(parents=True, exist_ok=True)
    p = d / name
    p.write_text(text)
    return p


class TestUnitSync:
    def test_adds_polite_threads_when_the_unit_has_none(self, monkeypatch, tmp_path):
        """A unit written by the OLD code has no -t at all - that is the
        400% bug. Config silent -> the half-core default is ADDED."""
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path)
        assert mod._llm_sync_unit_argv("llama.service", {}) is True
        txt = p.read_text()
        assert " -t " in txt
        assert txt.split(" -t ")[1].split()[0] == _half()

    def test_config_threads_wins(self, monkeypatch, tmp_path):
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path)
        assert mod._llm_sync_unit_argv("llama.service", {"threads": 2}) is True
        txt = p.read_text()
        assert txt.split(" -t ")[1].split()[0] == "2"

    def test_threads_zero_removes_the_flag(self, monkeypatch, tmp_path):
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path, UNIT.replace("-np 4", "-t 4 -np 4"))
        assert mod._llm_sync_unit_argv("llama.service", {"threads": 0}) is True
        assert " -t " not in p.read_text()

    def test_existing_t_left_alone_when_config_is_silent(self, monkeypatch, tmp_path):
        """Somebody baked -t deliberately - config never spoke, so the
        unit keeps its own value."""
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path, UNIT.replace("-np 4", "-t 3 -np 4"))
        assert mod._llm_sync_unit_argv("llama.service", {}) is False
        assert " -t 3 " in p.read_text()

    def test_present_ctx_is_applied_absent_ctx_is_not(self, monkeypatch, tmp_path):
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path)
        # config silent about ctx -> the baked -c 4096 survives
        assert mod._llm_sync_unit_argv("llama.service", {"np": 1}) is True
        assert "-c 4096" in p.read_text()
        # config speaks -> it wins
        assert mod._llm_sync_unit_argv("llama.service", {"ctx": 8192}) is True
        assert "-c 8192" in p.read_text()
        assert "-c 4096" not in p.read_text()

    def test_host_from_config_reaches_the_unit(self, monkeypatch, tmp_path):
        """The maria path: push host=0.0.0.0, restart, the unit binds
        the LAN again."""
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path)
        assert mod._llm_sync_unit_argv(
            "llama.service", {"host": "0.0.0.0"}) is True
        assert "--host 0.0.0.0" in p.read_text()

    def test_model_and_port_never_move(self, monkeypatch, tmp_path):
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path)
        mod._llm_sync_unit_argv("llama.service",
                                {"threads": 2, "ctx": 8192, "ngl": 0})
        txt = p.read_text()
        assert "-m /models/qwen.gguf" in txt, "the model pin is the unit's"
        assert "--port 8080" in txt, "dials already point at this port"

    def test_ngl_zero_is_written_explicitly(self, monkeypatch, tmp_path):
        """ngl=0 means FORCE CPU - an explicit -ngl 0, never a removal
        that would fall back to a GPU build's default."""
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path)
        assert mod._llm_sync_unit_argv("llama.service", {"ngl": 0}) is True
        assert "-ngl 0" in p.read_text()

    def test_idempotent(self, monkeypatch, tmp_path):
        """Second sync with the same config changes nothing - no
        daemon-reload churn on every start."""
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        _write_unit(tmp_path)
        assert mod._llm_sync_unit_argv("llama.service", {"threads": 2}) is True
        assert mod._llm_sync_unit_argv("llama.service", {"threads": 2}) is False

    def test_foreign_unit_is_untouched(self, monkeypatch, tmp_path):
        """Not a llama ExecStart -> byte-identical, never a guess."""
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path,
                        UNIT.replace("/opt/llama/llama-server", "/usr/bin/something-else"))
        before = p.read_text()
        assert mod._llm_sync_unit_argv("llama.service", {"threads": 2}) is False
        assert p.read_text() == before

    def test_continuation_execstart_is_untouched(self, monkeypatch, tmp_path):
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path, UNIT.replace(
            "-np 4 -ngl 99", "-np 4 \\\n  -ngl 99"))
        before = p.read_text()
        assert mod._llm_sync_unit_argv("llama.service", {"threads": 2}) is False
        assert p.read_text() == before

    def test_percent_specifier_is_untouched(self, monkeypatch, tmp_path):
        """A hand-written % specifier we did not double is not ours to
        re-quote - rewriting it would change its meaning."""
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        p = _write_unit(tmp_path, UNIT.replace("--port 8080", "--port %h8080"))
        before = p.read_text()
        assert mod._llm_sync_unit_argv("llama.service", {"threads": 2}) is False
        assert p.read_text() == before

    def test_missing_unit_is_not_an_error(self, monkeypatch, tmp_path):
        mod = _load_cli()
        monkeypatch.setattr(mod.Path, "home", staticmethod(lambda: tmp_path))
        assert mod._llm_sync_unit_argv("nope.service", {"threads": 2}) is False


# 5. The start path actually calls the sync ----------------------------------

class TestStartPathWired:
    def test_start_syncs_before_starting_the_unit(self):
        """Source-shape: the hook must run inside the unit loop, before
        systemctl start - otherwise config + restart keeps baking argv."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def _llm_start_component(", 1)[1].split("\ndef ", 1)[0]
        assert "_llm_sync_unit_argv(_unit, cfg)" in body
        assert body.index("_llm_sync_unit_argv(_unit, cfg)") < body.index(
            '_systemctl(_scope, "start", _unit)')

    def test_daemon_reload_follows_a_changed_unit(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        body = src.split("def _llm_start_component(", 1)[1].split("\ndef ", 1)[0]
        hook = 'if _llm_sync_unit_argv(_unit, cfg):\n            _systemctl(_scope, "daemon-reload")'
        assert hook in body


# 6. The push command --------------------------------------------------------

class TestRepairSetFlag:
    def test_set_flag_is_registered(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        assert 'sp_rep.add_argument("--set"' in src

    def test_op_is_no_longer_required(self):
        """`hivv repair maria --set threads=2` alone must parse -
        --set implies the llm_config op."""
        src = CLI.read_text(encoding="utf-8", errors="replace")
        block = src.split('sp_rep = sub.add_parser("repair"', 1)[1].split(
            'sp_rep.add_argument("--unit"', 1)[0]
        op_part = block.split('add_argument("--op"', 1)[1].split(")")[0]
        assert "required=True" not in op_part

    def test_set_builds_the_op(self):
        src = CLI.read_text(encoding="utf-8", errors="replace")
        assert 'ops.append({"op": "llm_config", "set": _sm})' in src