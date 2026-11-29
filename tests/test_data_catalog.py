#!/usr/bin/env python3
"""Tests for scripts/gen_data_catalog.py + HIVV_DATA_CATALOG.md.

CI has NO DATABASE, so nothing here touches psql. What can be checked
offline is exactly what matters most:

  * the generator and the committed file agree (no hand edits drifting);
  * every NN family the catalog names is a family HIVV_NN_PLAN.md defines;
  * the privacy laws survive every regeneration — they are the
    non-negotiables and a regenerated file must never lose them;
  * the no-database path renders instead of crashing or inventing zeros,
    because local-first is a hard promise;
  * the --check staleness gate actually detects a stale file.
"""
from __future__ import annotations

import importlib.util
import os
import re
import sys

import pytest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GEN = os.path.join(REPO, "scripts", "gen_data_catalog.py")
CATALOG = os.path.join(REPO, "HIVV_DATA_CATALOG.md")


def _load():
    spec = importlib.util.spec_from_file_location("gen_data_catalog", GEN)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


gen = _load()


def _catalog_text() -> str:
    assert os.path.exists(CATALOG), (
        "HIVV_DATA_CATALOG.md missing — run scripts/gen_data_catalog.py")
    with open(CATALOG, encoding="utf-8") as f:
        return f.read()


# ── the file says what it must say ──────────────────────────────────────────

REQUIRED_SECTIONS = [
    "## Why this file exists",
    "## The inventory",
    "## GATHERING GAPS",
    "## The laws that bind whatever we collect",
    "## Query recipes",
    "## For the next AI",
]


@pytest.mark.parametrize("section", REQUIRED_SECTIONS)
def test_required_section_present(section):
    assert section in _catalog_text(), f"missing section: {section}"


def test_generated_banner_present():
    assert "Generated" in _catalog_text()
    assert "Measured:" in _catalog_text(), "measured-at timestamp missing"


# ── generator and output must agree ─────────────────────────────────────────

def test_every_inventory_table_is_in_the_file():
    text = _catalog_text()
    missing = [t for (t, _h, _t, _p) in gen.INVENTORY if t not in text]
    assert not missing, f"tables in the generator but not the file: {missing}"


def test_hand_added_table_would_be_caught():
    """A table IN THE INVENTORY SECTION but not in the generator is a hand
    edit that the next regeneration would silently erase.

    Scoped deliberately: the ranked-sources table below the inventory
    legitimately lists tables (anonymous_sessions, hivv_review_registry, ...)
    that are real data but not model-facing enough to inventory, so
    scanning the whole file produced three false positives on first run.
    """
    text = _catalog_text()
    start = text.find("## The inventory")
    end = text.find("### Biggest sources")
    section = text[start:end] if start != -1 and end != -1 else ""
    declared = {t for (t, _h, _t, _p) in gen.INVENTORY}
    mentioned = set(re.findall(r"\| (hivv_[a-z_]+|usage_logs) \|", section))
    stray = mentioned - declared
    assert not stray, (
        f"tables written into the markdown but not declared in the "
        f"generator (they would be erased on regeneration): {stray}")


def test_generator_agrees_with_output_via_render():
    """render(None) — the no-DB path — must still produce the inventory."""
    out = gen.render(None)
    assert len(out) > 500
    for (t, _h, _t, _p) in gen.INVENTORY:
        assert t in out


# ── every NN family named here is one the plan defines ─────────────────────

def test_named_nn_families_exist_in_the_plan():
    plan = os.path.join(REPO, "HIVV_NN_PLAN.md")
    if not os.path.exists(plan):
        pytest.skip("HIVV_NN_PLAN.md not present on this branch")
    with open(plan, encoding="utf-8") as f:
        defined = {int(n) for n in re.findall(r"\*\*NN-(\d+) ·", f.read())}
    named = {int(n) for n in re.findall(r"NN-(\d+)", _catalog_text())}
    assert defined, "no NN families found in HIVV_NN_PLAN.md"
    unknown = named - defined
    assert not unknown, (
        f"the catalog trains models HIVV_NN_PLAN.md never defines: {unknown}")


def test_generator_only_names_defined_families():
    plan = os.path.join(REPO, "HIVV_NN_PLAN.md")
    if not os.path.exists(plan):
        pytest.skip("HIVV_NN_PLAN.md not present")
    with open(plan, encoding="utf-8") as f:
        defined = {int(n) for n in re.findall(r"\*\*NN-(\d+) ·", f.read())}
    blob = " ".join(name + holds + trains
                     for (name, holds, trains, _p) in gen.INVENTORY)
    named = {int(n) for n in re.findall(r"NN-(\d+)", blob)}
    assert not (named - defined), f"undefined families in INVENTORY: {named - defined}"


# ── the laws are non-negotiable and must never be regenerated away ─────────

def test_at_least_seven_laws():
    assert len(gen.LAWS) >= 7


def test_raw_prompts_never_stored_is_a_law():
    blob = " ".join(gen.LAWS).lower()
    assert "raw prompts" in blob and "never" in blob


def test_memory_values_forbidden_is_a_law():
    blob = " ".join(gen.LAWS).lower()
    assert "hivv_memory" in blob and "values" in blob and "forbidden" in blob


def test_demo_rows_excluded_is_a_law():
    assert "is_demo" in " ".join(gen.LAWS)


def test_laws_render_into_the_file():
    text = _catalog_text()
    for law in gen.LAWS:
        assert law in text, f"law lost from the generated file: {law[:60]}"


# ── gathering gaps must name a call site, not hand-wave ────────────────────

def test_at_least_three_gathering_gaps():
    assert len(gen.GAPS) >= 3


def test_every_gap_names_something_concrete():
    concrete = re.compile(r"[a-z_]+\.(js|py)|hivv_[a-z_]+|router|telemetry",
                          re.I)
    for title, why, fix in gen.GAPS:
        blob = title + why + fix
        assert concrete.search(blob), f"gap with no call site: {title}"


def test_timestamp_gap_is_documented():
    """Found by measuring: both tables lack timestamps entirely."""
    blob = " ".join(t + w + f for (t, w, f) in gen.GAPS)
    assert "hivv_task_queue" in blob and "hivv_proposals" in blob
    assert "timestamp" in blob.lower()


# ── local-first: no database must still render ─────────────────────────────

def test_no_database_renders_and_does_not_invent_zeros():
    out = gen.render(None)
    assert "unavailable" in out.lower()
    # every data row shows "?" rather than a fabricated count
    assert "| ? |" in out


def test_measured_path_still_renders():
    fake = {"counts": {"usage_logs": 12345, "hivv_honey_events": 999},
            "spans": {"usage_logs": ("2026-01-01", "2026-02-01")}}
    out = gen.render(fake)
    assert "12,345" in out
    assert "2026-01-01 to 2026-02-01" in out
    assert "0 / not live" in out, "a missing table must say so, not show 0"


# ── the staleness gate actually gates ──────────────────────────────────────

FAKE_DATA = {"counts": {"usage_logs": 10, "hivv_honey_events": 5},
             "spans": {}}


def test_check_detects_a_stale_file(tmp_path, monkeypatch, capsys):
    """Staleness is checked against a REAL measurement — a file that does
    not match what we would generate now must exit 1."""
    stale = tmp_path / "HIVV_DATA_CATALOG.md"
    stale.write_text("# different content\n", encoding="utf-8")
    monkeypatch.setattr(gen, "OUT", str(stale))
    monkeypatch.setattr(gen, "measured", lambda: FAKE_DATA)
    monkeypatch.setattr(sys, "argv", ["gen_data_catalog.py", "--check"])
    rc = gen.main()
    assert rc == 1, "a stale file must exit 1"
    assert "STALE" in capsys.readouterr().out


def test_check_without_a_database_says_so_and_exits_zero(tmp_path,
                                                          monkeypatch,
                                                          capsys):
    """You cannot verify a DATABASE-derived file without a database.

    The naive implementation compares render(None) against the committed
    file — which holds measured counts — and would report STALE on every
    box without psql, forever. So it exits 0 and says why. Found by this
    very test failing after the guard was added: the test had been
    asserting stale-detection under conditions where it cannot exist.
    """
    untouched = tmp_path / "HIVV_DATA_CATALOG.md"
    untouched.write_text("anything with measured numbers\n",
                         encoding="utf-8")
    monkeypatch.setattr(gen, "OUT", str(untouched))
    monkeypatch.setattr(gen, "measured", lambda: None)
    monkeypatch.setattr(sys, "argv", ["gen_data_catalog.py", "--check"])
    assert gen.main() == 0
    assert "no database" in capsys.readouterr().out
    # and the file is byte-identical afterwards
    assert untouched.read_text(encoding="utf-8").startswith("anything")


def test_refresh_without_a_database_never_wipes_the_numbers(tmp_path,
                                                            monkeypatch):
    """THE trap this guard exists for: refresh-generated.sh runs every
    generator on whatever box it is invoked on. Without a guard, a
    contributor with no psql would replace 249,987 measured rows with an
    "unavailable" stub — silently destroying the data the catalog is for.
    """
    keep = tmp_path / "HIVV_DATA_CATALOG.md"
    keep.write_text("measured: 249,987 presence events\n",
                    encoding="utf-8")
    monkeypatch.setattr(gen, "OUT", str(keep))
    monkeypatch.setattr(gen, "measured", lambda: None)
    monkeypatch.setattr(sys, "argv", ["gen_data_catalog.py"])
    assert gen.main() == 0
    assert "249,987" in keep.read_text(encoding="utf-8"), (
        "measured numbers were wiped by a box that had no database")


def test_check_passes_on_a_fresh_file(tmp_path, monkeypatch):
    monkeypatch.setattr(gen, "measured", lambda: None)
    fresh = tmp_path / "HIVV_DATA_CATALOG.md"
    fresh.write_text(gen.render(None), encoding="utf-8")
    monkeypatch.setattr(gen, "OUT", str(fresh))
    monkeypatch.setattr(sys, "argv", ["gen_data_catalog.py", "--check"])
    assert gen.main() == 0
