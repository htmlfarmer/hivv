"""S8 — PULSE v1 duration prediction (HIVV_BACKLOG §S8).

The floors matter more than the model (v0's law), so these tests pin the
harness itself: the temporal split never leaks the future, the report
carries every floor, tokens_per_sec stays excluded (it is an OUTCOME), and
the deterministic synthetic run keeps its WIN — if the model regresses to
something that cannot beat the floors on planted structure, this fails.
"""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
SCRIPT = REPO / "scripts" / "pulse" / "duration.py"


def _load():
    spec = importlib.util.spec_from_file_location("pulse_duration", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    sys.modules["pulse_duration"] = mod
    spec.loader.exec_module(mod)
    return mod


@pytest.fixture(scope="module")
def dur():
    return _load()


# ── the split law ──────────────────────────────────────────────────────────

def test_temporal_split_never_leaks_the_future(dur):
    rows = dur.synthetic_rows(n=1200, seed=3)
    train, test = dur.temporal_split(rows)
    assert train and test
    assert train[-1][0] <= test[0][0], (
        "train must end before test begins — ISO timestamps sort "
        "lexicographically, so this IS the temporal law")
    assert len(train) + len(test) == len(rows)


def test_the_calendar_reader_is_right(dur):
    # today (the box says Thu Dec 03 2026) must read as Sakamoto 4
    assert dur._dow_of("2026-12-03T12:00:00Z") == 4
    assert dur._hour_of("2026-12-03T07:31:00Z") == 7


# ── shrunk medians ─────────────────────────────────────────────────────────

def test_shrunk_median_neither_ignores_nor_obeys_thin_evidence(dur):
    g = 1000.0
    assert dur.shrunk_median([], g) == g, "no evidence = the prior"
    assert dur.shrunk_median([5000] * 500, g) == 5000.0, "abundant evidence = itself"
    halfway = dur.shrunk_median([5000] * 30, g)   # n == k -> half way
    assert 1000 < halfway < 5000


def test_shrunk_factor_neutral_without_evidence(dur):
    assert dur.shrunk_factor([], [1, 2, 3]) == 1.0
    assert dur.shrunk_factor([10, 10, 10], [10, 10, 10]) == pytest.approx(1.0)


# ── the report ─────────────────────────────────────────────────────────────

def test_synthetic_run_reports_every_floor_and_wins(dur):
    report = dur.run(dur.synthetic_rows(n=8000, seed=7))
    names = [r["name"] for r in report["results"]]
    for floor in ("F1 global median", "F2 persistence",
                  "F3 per-model median", "F4 model x feature median"):
        assert any(n.startswith(floor) for n in names), floor
    assert report["verdict"] in ("WON", "TIED", "LOST")
    # THE CANARY: with planted structure (calendar effects + pair
    # autocorrelation + a regime walk), the candidate must win. A model
    # that cannot win here has no business claiming it wins on the box.
    assert report["verdict"] == "WON", (
        f"the model lost its synthetic win: "
        f"{report['improvement_over_best_floor_pct']}% over {report['best_floor']['name']}")
    assert report["split"].startswith("temporal")
    assert "tokens_per_sec (outcome, not a pre-flight feature)" in report["excluded"]
    assert "tokens_per_sec" not in report["features"]


def test_json_report_is_machine_readable(dur, tmp_path):
    out = tmp_path / "report.json"
    rc = dur.main(["--synthetic", "--json", str(out)])
    assert rc == 0
    data = json.loads(out.read_text(encoding="utf-8"))
    assert data["rows"] == 8000
    assert data["verdict"] in ("WON", "TIED", "LOST")
    assert isinstance(data["results"], list) and len(data["results"]) >= 6


def test_not_enough_rows_refuses_honestly(dur):
    with pytest.raises(SystemExit):
        dur.run(dur.synthetic_rows(n=50, seed=1))
