"""tests/test_hivv_pulse.py — HIVV-PULSE data laws (plan: HIVV_PULSE_PLAN.md §2, §11).

P1 (series + sampler) is stdlib-only and always runs. Torch-gated tests
arrive with P3 and skip cleanly without torch — the test_hivv_net.py
discipline: a clone with zero pip installs must pass this file.
"""

from __future__ import annotations

import ast
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "ml"))

from hivv_pulse.series import (  # noqa: E402
    HOUR_MS, MAX_DAYS, SCHEMA, SeriesRefused, build_series, load_roster,
    series_hash, write_series,
)

# A frozen three-hour world: hour 0 observed with activity, hour 1 DARK
# (no source recorded anything — a hub outage), hour 2 observed with a
# registered-but-silent bee (measured absence). A dark hour can only exist
# BETWEEN observed hours: the series ends at the last row.
H0 = 1_790_000_000_000  # an aligned hour (checked by build itself)


def frozen_sources() -> dict:
    return {
        "availability": [
            {"node_id": "alpha", "h": H0, "minutes": 60},
            {"node_id": "alpha", "h": H0 + 2 * HOUR_MS, "minutes": 0},  # observed absence
            {"node_id": "beta", "h": H0, "minutes": 37},
            {"node_id": "beta", "h": H0 + 2 * HOUR_MS, "minutes": 12},
        ],
        "first_seen": [
            {"node_id": "alpha", "first_seen": H0 + 5 * 60_000},      # mid-hour, raw ts
            {"node_id": "beta", "first_seen": H0 - 3 * HOUR_MS},      # before the series
        ],
        "demand": [
            {"h": H0, "requests": 7, "tokens": 700},
            {"h": H0 + 2 * HOUR_MS, "requests": 0, "tokens": 0},
        ],
        "completion": [
            {"node_id": "alpha", "h": H0, "n": 4, "p50": 1200.0, "p95": 3400.0},
        ],
        "capacity": [
            {"node_id": "alpha", "h": H0, "cpu_pct": 41.5, "mem_pct": 62.0, "jobs": 1.5},
        ],
        "congestion": [{"h": H0, "queue_p95": 12.0, "rtt_p95": 88.0}],
        "bridge": [{"h": H0, "p95": 210.0}],
        "storage": [
            {"day": "2026-11-01", "db_bytes": 1000, "files_bytes": 50},
            {"day": "2026-11-03", "db_bytes": 2000, "files_bytes": 60},  # 11-02 gap
        ],
    }


# ---- law 2: a dark hour is UNKNOWN, not zero --------------------------------

def test_dark_hour_is_null_never_zero():
    s = build_series(frozen_sources(), now_ms=1)
    # three hourly buckets: 0 observed, 1 dark (no rows anywhere), 2 observed
    assert s["hours"] == 3
    assert s["observed"] == [True, False, True]
    # demand: measured values/zero in observed hours, None in the dark one
    assert s["global"]["demand"]["requests"] == [7, None, 0]
    assert s["global"]["demand"]["tokens"] == [700, None, 0]
    # alpha: measured minute-count, then dark (unknown), then measured absence
    assert s["nodes"]["alpha"]["online"] == [60, None, 0]


def test_observed_hour_without_usage_row_is_measured_zero():
    src = frozen_sources()
    src["demand"] = []                      # hub up (honey rows exist), zero requests
    s = build_series(src, now_ms=1)
    assert s["global"]["demand"]["requests"] == [0, None, 0]


# ---- law 3: missing ≠ zero ---------------------------------------------------

def test_first_seen_before_series_leaves_no_prehistory_nulls():
    s = build_series(frozen_sources(), now_ms=1)
    beta = s["nodes"]["beta"]
    # first_seen predates the series → no pre-history nulls at the edges:
    # both observed hours carry measured values (the middle None is the
    # dark hour, not pre-history)
    assert beta["online"][0] == 37
    assert beta["online"][2] == 12
    # alpha's first_seen is mid-hour 0 → hour 0 still gets its value
    assert s["nodes"]["alpha"]["online"][0] == 60


def test_first_seen_before_series_does_not_crash_alignment():
    src = frozen_sources()
    src["first_seen"] = [{"node_id": "beta", "first_seen": H0 - 3 * HOUR_MS - 17}]
    s = build_series(src, now_ms=1)          # raw (unaligned) first_seen floors cleanly
    assert s["nodes"]["beta"]["online"][0] == 37


def test_capacity_and_completion_absent_when_no_rows():
    src = frozen_sources()
    del src["capacity"], src["completion"]
    s = build_series(src, now_ms=1)
    assert "capacity" not in s["nodes"]["alpha"]
    assert "completion" not in s["nodes"]["alpha"]
    # nodes with only availability still appear
    assert "alpha" in s["nodes"]


def test_capacity_never_zero_filled():
    s = build_series(frozen_sources(), now_ms=1)
    cap = s["nodes"]["alpha"]["capacity"]
    assert cap["cpu_pct"] == [41.5, None, None]   # no sample → None, never 0


def test_storage_gap_is_null():
    s = build_series(frozen_sources(), now_ms=1)
    st = s["global"]["storage"]
    assert st["days"] == ["2026-11-01", "2026-11-02", "2026-11-03"]
    assert st["db_bytes"] == [1000, None, 2000]


def test_online_minutes_clamped_at_sixty():
    src = frozen_sources()
    src["availability"][0]["minutes"] = 93        # duplicate mints must not exceed an hour
    s = build_series(src, now_ms=1)
    assert s["nodes"]["alpha"]["online"][0] == 60


# ---- law 5: determinism -------------------------------------------------------

def test_frozen_inputs_produce_identical_hash():
    a = build_series(frozen_sources(), now_ms=111)
    b = build_series(frozen_sources(), now_ms=222)   # generation time excluded
    assert a["series_hash"] == b["series_hash"] == series_hash(a)


def test_hash_changes_when_data_changes():
    a = build_series(frozen_sources(), now_ms=1)
    src = frozen_sources()
    src["demand"][0]["requests"] = 8
    b = build_series(src, now_ms=1)
    assert a["series_hash"] != b["series_hash"]


# ---- law 7: NaN/Inf refused at the door --------------------------------------

def test_nan_refused_with_path():
    src = frozen_sources()
    src["capacity"][0]["cpu_pct"] = float("nan")
    with pytest.raises(SeriesRefused, match=r"capacity"):
        build_series(src, now_ms=1)


def test_inf_refused():
    src = frozen_sources()
    src["completion"][0]["p95"] = float("inf")
    with pytest.raises(SeriesRefused):
        build_series(src, now_ms=1)


def test_no_hourly_sources_refused():
    with pytest.raises(SeriesRefused, match="no hourly sources"):
        build_series({"storage": [{"day": "2026-11-01", "db_bytes": 1}]}, now_ms=1)


def test_range_cap_refused():
    src = {"availability": [
        {"node_id": "a", "h": H0, "minutes": 1},
        {"node_id": "a", "h": H0 + (MAX_DAYS + 1) * 24 * HOUR_MS, "minutes": 1},
    ]}
    with pytest.raises(SeriesRefused, match="exceeds"):
        build_series(src, now_ms=1)


def test_unaligned_hour_bucket_refused():
    src = frozen_sources()
    src["demand"][0]["h"] = H0 + 123            # not an hour boundary
    with pytest.raises(SeriesRefused, match="not UTC-hour-aligned"):
        build_series(src, now_ms=1)


# ---- law 8: no principal, no prompt ------------------------------------------

_FORBIDDEN = ("principal", "visitor", "prompt", "user_id", "api_key", "secret",
              "anonymous")


def test_series_carries_no_requester_identity():
    s = build_series(frozen_sources(), now_ms=1)

    def walk(obj, path="$"):
        if isinstance(obj, dict):
            for k, v in obj.items():
                lk = str(k).lower()
                for bad in _FORBIDDEN:
                    assert bad not in lk, f"law 8: {bad!r} leaked at {path}.{k}"
                walk(v, f"{path}.{k}")
        elif isinstance(obj, list):
            for i, v in enumerate(obj):
                walk(v, f"{path}[{i}]")

    walk(s)


def test_schema_and_timezone_travel_with_the_series():
    s = build_series(frozen_sources(), now_ms=1)
    assert s["schema"] == SCHEMA
    assert s["timezone"] == "UTC"
    assert s["bucket"] == "1h"


# ---- roster flag (optional context, None when unknown) ------------------------

def test_roster_flag():
    s = build_series(frozen_sources(), roster={"alpha"}, now_ms=1)
    assert s["nodes"]["alpha"]["roster"] is True
    assert s["nodes"]["beta"]["roster"] is False
    s2 = build_series(frozen_sources(), roster=None, now_ms=1)
    assert s2["nodes"]["alpha"]["roster"] is None


def test_load_roster_flat_dict(tmp_path):
    p = tmp_path / "nodes.json"
    p.write_text(json.dumps({"a": {"status": "online"}, "b": {}}))
    assert load_roster(str(p)) == {"a", "b"}
    assert load_roster(str(tmp_path / "missing.json")) is None
    p.write_text("not json")
    assert load_roster(str(p)) is None


# ---- write: atomic + valid JSON ----------------------------------------------

def test_write_series_atomic_and_valid(tmp_path):
    s = build_series(frozen_sources(), now_ms=1)
    out = str(tmp_path / "sub" / "series.json")
    write_series(s, out)
    assert not (tmp_path / "sub" / "series.json.tmp").exists()
    back = json.loads(Path(out).read_text())
    assert back["series_hash"] == s["series_hash"]


# ---- CLI: no database → honest refusal (exit 1) -------------------------------

def test_cli_refuses_without_database(tmp_path):
    """A clone with no reachable PostgreSQL must exit 1 with a reason —
    PULSE predicts from history and cannot invent it."""
    env = dict(os.environ)
    env.update({"DB_HOST": "127.0.0.1", "DB_PORT": "1",   # nothing listens there
                "HIVV_DATA_DIR": str(tmp_path)})
    env.pop("HIVV_DB_PASSWORD", None)
    r = subprocess.run(
        [sys.executable, str(REPO / "ml" / "build_series.py")],
        capture_output=True, text=True, env=env, cwd=str(REPO), timeout=60)
    assert r.returncode == 1, r.stdout + r.stderr
    assert "REFUSED" in r.stderr and "no database" in r.stderr
    assert not (tmp_path / "hivv-pulse" / "series.json").exists()


# ---- import surface: stdlib only (torch optional later, never required) -------

def test_pulse_imports_are_stdlib_only():
    # The law: ml/ imports stdlib only, plus the two DOCUMENTED optional
    # packages (torch/numpy for training, psycopg2 for the bridge) and the
    # repo's own packages. stdlib is COMPUTED, not hand-listed — a hand
    # allowlist rots the moment someone imports `random`.
    _fallback = {"__future__", "argparse", "collections", "copy", "datetime",
                 "hashlib", "json", "math", "os", "random", "re",
                 "subprocess", "sys", "time"}
    stdlib = getattr(sys, "stdlib_module_names", None) or _fallback
    # `data` = ml/data, the LLM factory's corpus package — repo-local like
    # hivv_net/hivv_pulse, not a third-party dependency (HIVV_LLM_FACTORY_PLAN).
    allowed_top = set(stdlib) | {"psycopg2", "hivv_pulse", "torch", "numpy",
                                 "hivv_net", "data"}
    bad = []
    for py in sorted((REPO / "ml").rglob("*.py")):
        tree = ast.parse(py.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            mods = []
            if isinstance(node, ast.Import):
                mods = [a.name.split(".")[0] for a in node.names]
            elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
                mods = [node.module.split(".")[0]]
            for m in mods:
                if m not in allowed_top:
                    bad.append(f"{py.relative_to(REPO)}: import {m}")
    assert not bad, "unexpected imports:\n" + "\n".join(bad)


# ═══════════════ P2 — the floor: baselines, train, export, refresh ═══════════

from datetime import datetime, timezone  # noqa: E402

from hivv_pulse import baselines as B  # noqa: E402
from hivv_pulse.export import ExportRefused, _apply_band, export  # noqa: E402
from hivv_pulse.refresh import check, run_refresh  # noqa: E402
from hivv_pulse.train import TrainRefused, congestion_index, train  # noqa: E402

# A SUNDAY 00:00 UTC anchor: with this start, position h maps to cell h
# (for h < 168) — hand-computable cell expectations without datetime.weekday.
SUN = int(datetime(2026, 11, 29, tzinfo=timezone.utc).timestamp() * 1000)


def synth_series(hours=600, start_ms=SUN, with_storage=False) -> dict:
    """A deterministic mini-hive: every hour observed, one bee with a
    night-owl availability pattern, demand with weekly seasonality, a
    congestion index that actually measures something."""
    import math as _m
    assert B.hour_of_week(start_ms) == 0, "anchor must be a Sunday"
    demand = [10 + int(5 * _m.sin(2 * _m.pi * h / 168)) for h in range(hours)]
    tokens = [v * 100 for v in demand]
    online = [60 if (h % 24) >= 17 or (h % 24) < 6 else 0 for h in range(hours)]
    return {
        "schema": "hivv-pulse.series.v1",
        "series_hash": "synthhash",
        "generated_at_ms": 1,
        "timezone": "UTC",
        "start_ms": start_ms,
        "hours": hours,
        "bucket": "1h",
        "sources": {},
        "observed": [True] * hours,
        "nodes": {
            "hive-a": {"first_seen_ms": start_ms, "roster": True,
                       "online": online},
        },
        "global": {
            "demand": {"requests": demand, "tokens": tokens},
            "congestion": {"queue_p95_ms": [5.0 + (h % 3) for h in range(hours)],
                           "rtt_p95_ms": [30.0] * hours,
                           "bridge_p95_ms": [None] * hours},
            "storage": ({"days": [f"2026-11-{d:02d}" for d in range(1, 21)],
                         "db_bytes": [1000 + i * 10 for i in range(20)],
                         "files_bytes": [100] * 20}
                        if with_storage else None),
        },
    }


# ---- the calendar law (the JS port is pinned by pulse.test.js) ---------------

def test_hour_of_week_hand_computed():
    # epoch day 0 = Thursday → cell 96; first Sunday (1970-01-04) → cell 0
    assert B.hour_of_week(0) == 96
    assert B.hour_of_week(3 * 86400_000) == 0
    assert B.hour_of_week(SUN) == 0
    assert B.hour_of_week(SUN + 13 * HOUR_MS) == 13
    assert B.hour_of_week(SUN + 167 * HOUR_MS) == 167
    assert B.hour_of_week(SUN + 168 * HOUR_MS) == 0   # wraps to next Sunday


# ---- bands -------------------------------------------------------------------

def test_wilson_honest_at_small_n():
    assert B.wilson(0, 0) == (0.0, 1.0)          # no data → full uncertainty
    lo, hi = B.wilson(3, 3)
    assert 0.4 < lo < 1.0 and hi == 1.0           # perfect record, honest floor
    lo2, hi2 = B.wilson(1, 3)
    assert lo2 < lo                              # fewer successes → lower band
    assert 0.0 <= lo2 <= hi2 <= 1.0


def test_quantile_linear():
    assert B.quantile([1.0, 2.0, 3.0, 4.0], 0.5) == 2.5
    assert B.quantile([7.0], 0.9) == 7.0
    assert B.quantile([0.0, 10.0], 0.1) == 1.0


# ---- availability cells (laws 3 + 6) ----------------------------------------

def test_availability_cells_beta_and_min_sample():
    # start is Sunday 00:00 → position h maps to cell h; THREE observations
    # of the same cell therefore live 168h apart (three Sundays)
    hours = 500
    observed = [True] * hours
    online = [None] * hours
    online[0] = 60
    online[168] = 60
    online[336] = 0                                    # cell 0: 3 Sundays
    online[1] = 30
    online[169] = 30
    online[337] = 60
    observed[337] = False                              # cell 1's third is DARK
    cells = B.availability_cells(online, observed, SUN, min_hours=3)

    c0 = cells[0]
    assert c0["n"] == 3
    expected_p = (120 + 1) / (3 * 60 + 2)         # Beta(1,1) smoothing
    # cells round to 4dp in the artifact — compare at the schema's precision
    assert abs(c0["p"] - expected_p) < 1e-4
    assert 0.0 <= c0["lo"] <= c0["p"] <= c0["hi"] <= 1.0
    # cell 1: the dark hour did NOT count → only 2 obs → below law 6 → null
    assert cells[1]["p"] is None and cells[1]["n"] == 2


# ---- seasonal naive: recursion, not an overrun -------------------------------

def test_seasonal_naive_recurses_beyond_one_period():
    y = [1.0, 2.0, 3.0]
    assert B.seasonal_naive(y, 3, 5) == [1.0, 2.0, 3.0, 1.0, 2.0]
    # a hole propagates as unknown — never an invented zero (law 3)
    y2 = [1.0, None, 3.0]
    assert B.seasonal_naive(y2, 3, 4) == [1.0, None, 3.0, 1.0]


# ---- Holt-Winters: the sparse-start scan-forward -----------------------------

def test_holt_winters_fits_despite_sparse_prehistory():
    # 400 hours of NOTHING (the pre-honey era), then a dense weekly pattern
    import math as _m
    tail = [20 + 8 * _m.sin(2 * _m.pi * t / 168) for t in range(500)]
    y = [None] * 400 + tail
    p = B.fit_holt_winters(y, 168)
    assert p is not None, "scan-forward init must rescue a sparse start"
    fc = B.forecast_hw({**p, "n": len(y)}, 5)
    assert len(fc) == 5 and all(v is not None for v in fc)


def test_holt_winters_refuses_hopeless_series():
    assert B.fit_holt_winters([None] * 400, 168) is None
    assert B.fit_holt_winters([1.0, 2.0], 168) is None


# ---- fit_select: span-based split + bands ------------------------------------

def test_fit_select_on_dense_seasonal_series():
    import math as _m
    y = [10 + 5 * _m.sin(2 * _m.pi * h / 168) for h in range(700)]
    r = B.fit_select(y)
    assert "error" not in r, r.get("error")
    assert r["winner"] in B.CANDIDATES
    assert r["y0"] == 0
    assert set(r["selection"]) == set(B.CANDIDATES)
    assert r["test_mae"] is not None and r["floor_mae"] is not None
    assert set(r["bands"]) == {"1-6h", "7-24h", "25-72h", "73-168h"}
    for b in r["bands"].values():
        assert b["n"] >= B.MIN_TEST_POINTS
        assert b["p10"] <= b["p90"]


def test_fit_select_span_split_rescues_late_arriving_series():
    # congestion's shape: nothing for 500 hours, then 250 observed hours
    y = [None] * 500 + [0.5 if h % 3 else 0.2 for h in range(250)]
    r = B.fit_select(y)
    assert "error" not in r, r.get("error")
    assert r["y0"] == 500
    assert r["n"] == 250


def test_fit_select_refuses_short_history():
    r = B.fit_select([1.0] * 50)
    assert "error" in r and "insufficient history" in r["error"]


# ---- capacity + completion cells ---------------------------------------------

def test_capacity_cells_absent_or_quantiles():
    hours = 400
    obs = [True] * hours
    node_no_cap = {"online": [0] * hours}
    assert B.capacity_cells(node_no_cap, obs, SUN) is None
    # three observations of cell 0 (three Sundays), none of cell 1
    none400 = [None] * hours
    cpu, mem, jobs = list(none400), list(none400), list(none400)
    for pos, v in ((0, 10.0), (168, 20.0), (336, 30.0)):
        cpu[pos] = v
        mem[pos] = 50.0
        jobs[pos] = 0.0
    node = {"capacity": {"cpu_pct": cpu, "mem_pct": mem, "jobs": jobs}}
    cap = B.capacity_cells(node, obs, SUN, min_obs=3)
    c0 = cap["cpu_pct"][0]
    assert c0["n"] == 3 and c0["p10"] <= c0["p50"] <= c0["p90"]
    assert c0["p10"] >= 10.0 and c0["p90"] <= 30.0
    # cell 1 has no observations → nulls with n=0 (never 0%) — law 3/6
    assert cap["cpu_pct"][1]["p50"] is None and cap["cpu_pct"][1]["n"] == 0


def test_completion_shrinks_toward_global():
    comp_a = {"p50_ms": [1000.0, 1000.0, None], "p95_ms": [2000.0, 2000.0, None],
              "n": [50, 50, None]}
    comp_b = {"p50_ms": [4000.0, 4000.0, None], "p95_ms": [5000.0, 5000.0, None],
              "n": [1, 1, None]}
    nodes = {
        "hive-a": {"online": [0, 0, 0], "completion": comp_a},
        "drone-b": {"online": [0, 0, 0], "completion": comp_b},
    }
    out = B.completion_profiles(nodes, [True] * 3, SUN, min_n=5)
    assert out is not None
    # the global cell pools BOTH bees (n-weighted), so it sits between them
    g = out["global_p50"]
    assert 1000.0 < g < 4000.0
    cell_b = out["nodes"]["drone-b"]["cells"][0]
    assert cell_b["shrunk"] is True
    # shrunk value sits BETWEEN the pooled global and the bee's own 4000
    assert g < cell_b["p50"] < 4000.0
    # hive-a's cell has n=50 ≥ min_n → NOT shrunk, exactly its own value
    cell_a = out["nodes"]["hive-a"]["cells"][0]
    assert cell_a["shrunk"] is False and cell_a["p50"] == 1000.0
    assert B.completion_profiles({"x": {"online": [0]}}, [True], SUN) is None


# ---- congestion index ---------------------------------------------------------

def test_congestion_index_clips_and_leaves_gaps():
    s = synth_series(hours=48)
    s["global"]["congestion"] = {
        "queue_p95_ms": [10.0, 500.0, None] + [None] * 45,
        "rtt_p95_ms": [20.0, None, None] + [None] * 45,
        "bridge_p95_ms": [None] * 48,
    }
    idx, scales = congestion_index(s)
    assert scales["queue_p95_ms"] > 0
    assert all(0.0 <= v <= 1.0 for v in idx if v is not None)
    assert idx[0] is not None and idx[2] is None   # nothing measured → None
    # a spike clips at 1.0 instead of blowing the scale
    assert idx[1] <= 1.0


# ---- train: partial honesty ---------------------------------------------------

def test_train_records_refusals_instead_of_crashing():
    s = synth_series(hours=60)
    r = train(s, now_ms=1)
    assert r["schema"] == "hivv-pulse.train.v1"
    # <96h → every dated forecast refuses with a REASON, profiles still built
    for k in ("demand_requests", "demand_tokens", "congestion"):
        assert "error" in r["forecast"][k], k
    assert "availability" in r["profiles"]
    blob = json.dumps(r, allow_nan=False)          # law 7: no NaN may escape
    assert "NaN" not in blob


def test_train_full_length_builds_forecasts():
    s = synth_series(hours=700)
    r = train(s, now_ms=1)
    for k in ("demand_requests", "demand_tokens", "congestion"):
        assert "error" not in r["forecast"][k], r["forecast"][k]
    # no storage samples → recorded as collecting, not as zero
    assert "error" in r["storage"]


def test_train_rejects_wrong_schema():
    with pytest.raises(TrainRefused):
        train({"schema": "nope"}, now_ms=1)


# ---- export: transactionality + bands ----------------------------------------

def test_export_refuses_stale_report():
    s = synth_series(hours=700)
    r = train(s, now_ms=1)
    r["series_hash"] = "different-hash"
    with pytest.raises(ExportRefused, match="stale report"):
        export(s, r, now_ms=1)


def test_export_manifest_sha_matches_blob():
    import hashlib
    s = synth_series(hours=700)
    r = train(s, now_ms=1)
    profiles, manifest, blob = export(s, r, now_ms=42)
    assert manifest["schema"] == "hivv-pulse.manifest.v1"
    assert manifest["files"]["profiles"]["sha256"] == \
        hashlib.sha256(blob.encode("utf-8")).hexdigest()
    assert profiles["forecast"]["origin_ms"] == \
        s["start_ms"] + s["hours"] * HOUR_MS
    # paths are full-horizon with bands applied
    dr = profiles["forecast"]["demand_requests"]
    assert len(dr["p50"]) == len(dr["p10"]) == len(dr["p90"]) == 168
    for lo, p, hi in zip(dr["p10"], dr["p50"], dr["p90"]):
        assert lo <= hi
        assert lo - 0.01 <= p <= hi + 0.01


def test_apply_band_passes_holes_through_and_refuses_missing_buckets():
    bands = {"1-6h": {"p10": -1.0, "p90": 1.0, "n": 10}}
    out = _apply_band([5.0, None], bands)
    assert out["p50"] == [5.0, None] and out["p10"][1] is None
    with pytest.raises(ExportRefused, match="no band"):
        _apply_band([1.0], {})                    # horizon 1 needs 1-6h


# ---- refresh: the receipt always lands ---------------------------------------

class _FakeProc:
    def __init__(self, code, err=""):
        self.returncode = code
        self.stderr = err
        self.stdout = ""


def test_refresh_writes_receipt_even_when_a_stage_fails(tmp_path):
    out = str(tmp_path / "hivv-pulse")

    def runner(cmd, timeout):
        if any("pulse_train" in c for c in cmd):
            return _FakeProc(1, "boom: train exploded")
        return _FakeProc(0)

    receipt = run_refresh(out, runner=runner)
    assert receipt["ok"] is False
    assert receipt["stages"]["build_series"]["ok"] is True
    assert receipt["stages"]["train"]["ok"] is False
    assert "export" not in receipt["stages"]         # stopped at first failure
    assert "train exploded" in receipt["error"]
    on_disk = json.loads((tmp_path / "hivv-pulse" / "refresh.json").read_text())
    assert on_disk["ok"] is False                    # the receipt ALWAYS lands


def test_refresh_success_receipt_and_check(tmp_path):
    out = str(tmp_path / "hivv-pulse")
    receipt = run_refresh(out, runner=lambda cmd, t: _FakeProc(0))
    assert receipt["ok"] is True
    # no manifest was produced by the fake runner → check sees absent
    assert check(out)["state"] == "absent"

    # now a manifest + ok receipt → fresh and ok
    manifest = {"schema": "hivv-pulse.manifest.v1",
                "generated_at_ms": int(datetime.now(timezone.utc)
                                       .timestamp() * 1000)}
    (tmp_path / "hivv-pulse" / "manifest.json").write_text(json.dumps(manifest))
    res = check(out)
    assert res["state"] == "fresh" and res["ok"] is True

    # an UNREADABLE receipt never reads as fine (garbage ≠ green)
    (tmp_path / "hivv-pulse" / "refresh.json").write_text("{broken")
    res = check(out)
    assert res["ok"] is False and "unreadable" in res["receipt_error"]

    # stale manifest → not ok even with a green receipt
    (tmp_path / "hivv-pulse" / "refresh.json").write_text(
        json.dumps({"ok": True}))
    manifest["generated_at_ms"] -= 3 * 86400_000
    (tmp_path / "hivv-pulse" / "manifest.json").write_text(json.dumps(manifest))
    res = check(out, max_age_days=1)
    assert res["state"] == "stale" and res["ok"] is False


# ═══════════════ P3 — the ceiling: the TCN and the beat-the-floor law ════════

from hivv_pulse import tcn as TCN  # noqa: E402

needs_torch = pytest.mark.skipif(not TCN.HAS_TORCH,
                                 reason="torch absent (allowed — floor ships)")


def _noisy_series(hours=700) -> dict:
    """A seasonal series with deterministic noise — the floor has real error
    to beat (a perfectly periodic series gives seasonal-naive a zero floor,
    which the gate honestly refuses to contest)."""
    s = synth_series(hours=hours)
    req = s["global"]["demand"]["requests"]
    s["global"]["demand"]["requests"] = [
        max(0, v + ((h * 7) % 5) - 2) for h, v in enumerate(req)]
    return s


def test_gate_skips_before_torch_when_floor_is_perfect():
    # fit_select on a PERFECT series → floor_mae 0 → nothing to beat
    import math as _m
    y = [10 + 5 * _m.sin(2 * _m.pi * h / 168) for h in range(700)]
    fit = B.fit_select(y)
    assert fit.get("floor_mae") == 0.0, "perfect series must have a zero floor"
    rec = _tcn_gate_helper(fit, y, SUN, None, "demand_requests")
    assert rec["skipped"] == "floor error is zero — nothing to beat"


def _tcn_gate_helper(fit, y, start_ms, out_dir, key):
    from hivv_pulse.train import _tcn_gate
    return _tcn_gate(fit, y, start_ms, out_dir, key)


def test_export_rejected_gate_ships_floor_and_records_the_verdict():
    s = _noisy_series()
    r = train(s, now_ms=1)                       # no out_dir → no TCN training
    r["tcn"]["demand_requests"] = {
        "passed": False, "test_mae": 999.0, "floor_mae": 10.0,
        "margin": 0.98, "epochs": 300, "loss_best": 0.1,
        "reason": "did not beat the floor by 2%", "checkpoint": "/no/such.pt",
    }
    profiles, manifest, _ = export(s, r, now_ms=1)
    blk = profiles["forecast"]["demand_requests"]
    assert blk["method"] != "tcn"                # the floor serves
    tc = profiles["forecast_fit"]["demand_requests"]["tcn"]
    assert tc["passed"] is False and tc["test_mae"] == 999.0
    assert "checkpoint" not in tc                # state-dir internals stay out
    assert manifest["tcn"]["demand_requests"]["passed"] is False


def test_export_falls_back_with_reason_when_checkpoint_is_gone():
    s = _noisy_series()
    r = train(s, now_ms=1)
    r["tcn"]["demand_requests"] = {
        "passed": True, "test_mae": 1.0, "floor_mae": 10.0,
        "checkpoint": "/definitely/gone.pt", "margin": 0.98,
    }
    profiles, _, _ = export(s, r, now_ms=1)
    blk = profiles["forecast"]["demand_requests"]
    assert blk["method"] != "tcn"                # fail-open: floor ships
    # the reason differs by matrix (torch present → checkpoint gone; CI has
    # no torch → the torch-absent refusal) — BOTH end in "(floor ships)"
    assert "tcn_fallback" in blk
    assert "floor ships" in blk["tcn_fallback"], blk["tcn_fallback"]


@needs_torch
def test_tcn_trains_and_rollouts_with_ordered_quantiles(tmp_path):
    import math as _m
    y = [10 + 5 * _m.sin(2 * _m.pi * h / 168) for h in range(700)]
    ckpt = str(tmp_path / "t.pt")
    trained = TCN.train_tcn(y, SUN, epochs=15, checkpoint_path=ckpt)
    assert trained is not None
    assert trained["loss_best"] <= trained["loss_first"] + 1e-9
    loaded = TCN.load_model(ckpt)
    assert loaded is not None
    model, mean, std = loaded
    roll = TCN.rollout(model, y, SUN, mean, std, from_pos=600, steps=24)
    assert len(roll["p10"]) == len(roll["p50"]) == len(roll["p90"]) == 24
    for i in range(24):                           # ordered triples per hour
        assert roll["p10"][i] <= roll["p50"][i] <= roll["p90"][i]


@needs_torch
def test_tcn_no_leakage_output_s_predicts_only_inputs_before_s_plus_1():
    """The convention: input at index s carries y[s]; output at s predicts
    y[s+1]. Perturbing y[250] must leave inputs[0..249] byte-identical —
    if it did not, the model would read the answer."""
    y = [float(i % 7) for i in range(300)]
    y2 = list(y)
    y2[250] = 999.0
    a = TCN.build_tensors(y, SUN, 0.0, 1.0)
    b = TCN.build_tensors(y2, SUN, 0.0, 1.0)
    for ch in range(4):
        assert a[ch][:250] == b[ch][:250], f"channel {ch} leaks the future"
    # ...while the value channel AT 250 does see it (output[250] predicts y[251])
    assert a[0][250] != b[0][250]


@needs_torch
def test_train_records_the_gate_end_to_end(tmp_path, monkeypatch):
    monkeypatch.setattr(TCN, "EPOCHS", 15)        # fast canary, same code path
    s = _noisy_series()
    r = train(s, now_ms=1, out_dir=str(tmp_path))
    rec = r["tcn"]["demand_requests"]
    assert "skipped" not in rec, rec
    assert isinstance(rec["passed"], bool)
    assert rec["test_mae"] is not None and rec["floor_mae"] is not None
    assert rec["floor_mae"] > 0
    assert (tmp_path / "tcn_demand_requests.pt").exists()
    # congestion's span is too short for LAGS — an honest skip, not a crash
    assert "skipped" in r["tcn"]["congestion"]


@needs_torch
def test_export_ships_the_validated_tcn_path(tmp_path):

    """The positive path: a real checkpoint + a passed gate → the served
    block is the TCN's own rollout (method 'tcn')."""
    import math as _m
    y = [10 + 5 * _m.sin(2 * _m.pi * h / 168) for h in range(700)]
    ckpt = str(tmp_path / "real.pt")
    assert TCN.train_tcn(y, SUN, epochs=15, checkpoint_path=ckpt) is not None

    s = _noisy_series()
    r = train(s, now_ms=1)                        # fast, no TCN inside
    r["tcn"]["demand_requests"] = {
        "passed": True, "test_mae": 1.0, "floor_mae": 10.0,
        "checkpoint": ckpt, "margin": 0.98, "epochs": 15,
    }
    profiles, _, _ = export(s, r, now_ms=1)
    blk = profiles["forecast"]["demand_requests"]
    assert blk["method"] == "tcn"
    assert len(blk["p50"]) == 168
    assert all(v is None or v >= 0 for v in blk["p50"])   # requests ≥ 0
    for i in range(168):
        if blk["p50"][i] is None:
            continue
        assert blk["p10"][i] <= blk["p50"][i] <= blk["p90"][i]


# ═══════════════ P5 — the bee tier: ring, GRU, offline self ═════════════════

import importlib.util as _ilu
import random as _rand
import time as _time

CLI_PATH = REPO / "public_html" / "hivv-cli.py"


def _load_cli():
    spec = _ilu.spec_from_file_location("hivv_pulse_cli", str(CLI_PATH))
    mod = _ilu.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _gru_fixture(seed=7):
    """A full-shape artifact with seeded weights — both rollouts read EXACTLY
    this, so the parity test compares math, not training luck."""
    rng = _rand.Random(seed)
    H, F = 16, 3
    mat = lambda r, c: [[round(rng.gauss(0, 0.1), 4) for _ in range(c)]
                        for _ in range(r)]
    return {
        "schema": "hivv-pulse.gru.v1", "hidden": H, "features": F,
        "horizon": 24,
        "weights": {
            "Wxz": mat(F, H), "Wxr": mat(F, H), "Wxn": mat(F, H),
            "Whz": mat(H, H), "Whr": mat(H, H), "Whn": mat(H, H),
            "bz": [0.0] * H, "br": [0.0] * H, "bn": [0.0] * H,
            "Wo": [round(rng.gauss(0, 0.1), 4) for _ in range(H)], "bo": 0.0,
        },
        "bands": {"p10": [-0.1] * 24, "p90": [0.1] * 24},
        "meta": {"val_brier": 0.01}, "trained_at_ms": 1,
    }


# ---- the ring (agent-side, one row per UTC hour) -----------------------------

def test_ring_tick_writes_one_row_per_hour(tmp_path, monkeypatch):
    cli = _load_cli()
    monkeypatch.setattr(cli, "STATE_DIR", tmp_path)
    monkeypatch.setattr(cli, "PULSE_RING", tmp_path / "pulse-ring.json")
    monkeypatch.setattr(cli, "PULSE_GRU", tmp_path / "pulse-gru.json")
    st = {}
    assert cli._pulse_ring_tick(st) is True
    rows = json.loads((tmp_path / "pulse-ring.json").read_text())
    assert len(rows) == 1 and rows[0]["up"] == 1
    assert isinstance(st.get("pulse_ring_hour"), int)
    # same hour → no-op: one row per HOUR, not one per heartbeat
    st2 = dict(st)
    assert cli._pulse_ring_tick(st2) is False
    assert len(json.loads((tmp_path / "pulse-ring.json").read_text())) == 1


def test_ring_tick_recovers_from_corruption_and_caps(tmp_path, monkeypatch):
    cli = _load_cli()
    monkeypatch.setattr(cli, "STATE_DIR", tmp_path)
    monkeypatch.setattr(cli, "PULSE_RING", tmp_path / "pulse-ring.json")
    monkeypatch.setattr(cli, "PULSE_GRU", tmp_path / "pulse-gru.json")
    ring = tmp_path / "pulse-ring.json"

    ring.write_text("{corrupt — not json")
    st = {}
    assert cli._pulse_ring_tick(st) is True        # corrupt → fresh, never a crash
    assert len(json.loads(ring.read_text())) == 1

    # 3000 old rows → capped at 90 days (2160), newest hour kept
    ring.write_text(json.dumps([{"h": h, "up": 1} for h in range(3000)]))
    st2 = {}
    assert cli._pulse_ring_tick(st2) is True
    rows = json.loads(ring.read_text())
    assert len(rows) == 2160
    assert rows[-1]["h"] == st2["pulse_ring_hour"]


# ---- the GRU (torch-gated) ---------------------------------------------------

@needs_torch
def test_gru_trains_small_with_bands(tmp_path):
    from hivv_pulse import gru as GRU
    out = str(tmp_path / "gru.json")
    rec = GRU.train_gru(synth_series(hours=700), out_path=out, epochs=25)
    assert rec is not None and rec["trained"] is True, rec
    assert rec["bytes"] < GRU.MAX_BYTES            # the <50 KB law
    art = json.loads(Path(out).read_text())
    assert art["schema"] == "hivv-pulse.gru.v1"
    assert len(art["weights"]["Wo"]) == 16
    assert len(art["bands"]["p10"]) == 24 and len(art["bands"]["p90"]) == 24
    assert all(a <= b for a, b in zip(art["bands"]["p10"], art["bands"]["p90"]))


@needs_torch
def test_gru_refuses_oversize_artifact(tmp_path, monkeypatch):
    from hivv_pulse import gru as GRU
    monkeypatch.setattr(GRU, "MAX_BYTES", 50)      # anything bigger is REFUSED
    out = str(tmp_path / "big.json")
    rec = GRU.train_gru(synth_series(hours=700), out_path=out, epochs=3)
    assert rec is not None and rec["trained"] is False
    assert "exceeds" in rec["skipped"]
    assert not Path(out).exists()                  # refused = not written


def test_gru_skips_without_torch(monkeypatch):
    from hivv_pulse import gru as GRU
    monkeypatch.setattr(GRU, "HAS_TORCH", False)
    assert GRU.train_gru(synth_series(hours=300)) is None


@needs_torch
def test_gru_stdlib_rollout_matches_torch_under_2e3():
    """THE PARITY LAW: hivv-cli.py's pure-python rollout must match the
    torch reference to < 2e-3 — HIVV-NET's tower-parity law applied to time.
    A bee runs the stdlib half on a box with no torch; it must be the SAME
    model, not an approximation of it."""
    from hivv_pulse import gru as GRU
    cli = _load_cli()
    art = _gru_fixture()
    epoch = SUN + 5 * HOUR_MS                      # a fixed Sunday hour
    std = cli._gru_rollout(art, 0.7, epoch, steps=24)
    ref = GRU.reference_rollout(art, 0.7, epoch, steps=24)
    assert len(std) == len(ref) == 24
    worst = max(abs(a - b) for a, b in zip(std, ref))
    assert worst < 2e-3, f"parity drift {worst}"


# ---- the done-when: a bee forecasts itself OFFLINE ---------------------------

def test_hivv_pulse_self_works_offline_from_cache(tmp_path):
    """THE P5 DONE-WHEN: next-24h availability, from this box, with the hub
    UNREACHABLE (HIVV_HUB points at a dead port) — local ring + cached
    gru.json are enough."""
    ring = [{"h": int(_time.time() // 3600) - k, "up": 1} for k in range(48)]
    (tmp_path / "pulse-ring.json").write_text(json.dumps(ring))
    (tmp_path / "pulse-gru.json").write_text(json.dumps(_gru_fixture()))
    env = dict(os.environ)
    env.update({"HIVV_STATE_DIR": str(tmp_path),
                "HIVV_HUB": "http://127.0.0.1:1"})   # nothing listens there
    r = subprocess.run([sys.executable, str(CLI_PATH), "pulse", "self", "--json"],
                       capture_output=True, text=True, env=env, timeout=60)
    assert r.returncode == 0, r.stdout + r.stderr
    out = json.loads(r.stdout)
    assert out["source"] == "local" and out["fetched_now"] is False
    assert out["ring"]["hours"] == 48
    assert len(out["forecast"]["p50"]) == 24
    assert all(lo <= hi for lo, hi in
               zip(out["forecast"]["p10"], out["forecast"]["p90"]))
    assert out["law"].startswith("local model")


def test_hivv_pulse_self_human_format_prints(tmp_path):
    """The --json path was tested; the HUMAN format crashed on a KeyError
    (art['val_brier'] vs meta.val_brier) in live smoke — this pins it."""
    ring = [{"h": int(_time.time() // 3600) - k, "up": 1} for k in range(48)]
    (tmp_path / "pulse-ring.json").write_text(json.dumps(ring))
    (tmp_path / "pulse-gru.json").write_text(json.dumps(_gru_fixture()))
    env = dict(os.environ)
    env.update({"HIVV_STATE_DIR": str(tmp_path),
                "HIVV_HUB": "http://127.0.0.1:1"})
    r = subprocess.run([sys.executable, str(CLI_PATH), "pulse", "self"],
                       capture_output=True, text=True, env=env, timeout=60)
    assert r.returncode == 0, r.stdout + r.stderr
    assert "next 24h availability (THIS bee)" in r.stdout
    assert "val brier 0.01" in r.stdout          # meta.val_brier, not top-level
    assert "works offline" in r.stdout


def test_hivv_pulse_self_refuses_without_cache_or_hub(tmp_path):
    ring = [{"h": int(_time.time() // 3600), "up": 1}]
    (tmp_path / "pulse-ring.json").write_text(json.dumps(ring))
    env = dict(os.environ)
    env.update({"HIVV_STATE_DIR": str(tmp_path),
                "HIVV_HUB": "http://127.0.0.1:1"})
    r = subprocess.run([sys.executable, str(CLI_PATH), "pulse", "self", "--json"],
                       capture_output=True, text=True, env=env, timeout=60)
    assert r.returncode == 1                      # a refusal, not a guess
    combined = r.stdout + r.stderr
    assert "no cached gru.json" in combined
    assert "once while online" in combined
