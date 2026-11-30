"""ml/pulse/train.py — fit the HIVV-PULSE statistical floor.

Loads series.json, fits every floor model on a TEMPORAL split (law 4),
reports honest metrics, and writes train_report.json (atomic). No torch —
this is the floor that always runs; P3's TCN plugs in beside it and must
beat it (beat-the-floor law).

What gets fitted here
  forecast : demand (requests + tokens) · congestion index · each through
             fit_select (candidates → validation → test → refit-all)
  storage  : Holt linear on daily bytes with a tiny holdout grid
  profiles : availability cells (Beta+Wilson) · capacity cells (empirical
             quantiles) · completion cells (global × shrinkage)
  metrics  : calibration/MAE on the temporal TEST window only — never on
             the data the fit saw
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_pulse import baselines as B  # noqa: E402
from hivv_pulse import tcn as TCN  # noqa: E402 — optional by law (HAS_TORCH guard)
from hivv_pulse.series import SeriesRefused, default_data_dir  # noqa: E402

SCHEMA = "hivv-pulse.train.v1"


class TrainRefused(ValueError):
    pass


def _load_series(path: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as f:
            s = json.load(f)
    except (OSError, ValueError) as e:
        raise TrainRefused(f"series unreadable: {e}") from e
    if s.get("schema") != "hivv-pulse.series.v1":
        raise TrainRefused(f"wrong series schema: {s.get('schema')!r}")
    if not isinstance(s.get("series_hash"), str):
        raise TrainRefused("series has no series_hash")
    return s


def congestion_index(series: dict) -> tuple[list, dict]:
    """The congestion INDEX (an honest blend, not a physical quantity):
    each component normalized by its own p95 scale, clipped to [0,1], averaged
    over whatever components that hour actually measured. Scales travel in the
    report so the derivation stays auditable."""
    cong = series["global"]["congestion"]
    comps = {"queue_p95_ms": cong["queue_p95_ms"],
             "rtt_p95_ms": cong["rtt_p95_ms"],
             "bridge_p95_ms": cong["bridge_p95_ms"]}
    scales: dict[str, float] = {}
    for name, vals in comps.items():
        finite = sorted(v for v in vals if v is not None and math.isfinite(v))
        scales[name] = round(B.quantile(finite, 0.95), 3) if finite else 1.0
        if scales[name] <= 0:
            scales[name] = 1.0

    n = series["hours"]
    index = []
    for h in range(n):
        norms = []
        for name, vals in comps.items():
            v = vals[h] if h < len(vals) else None
            if v is None:
                continue
            norms.append(min(max(v / scales[name], 0.0), 1.0))
        index.append(round(sum(norms) / len(norms), 4) if norms else None)
    return index, scales


def _fit_target(y: list) -> dict:
    """fit_select with a null-tolerant guard: all-null or tiny series produce
    a recorded error, never a crash and never a fabricated path."""
    if all(v is None for v in y):
        return {"error": "no observations"}
    try:
        return B.fit_select(y)
    except Exception as e:                       # noqa: BLE001 — a floor that
        return {"error": f"fit failed: {type(e).__name__}: {e}"}  # crashes is a bug


def availability_metrics(series: dict, cells_by_node: dict, test_start: int) -> dict | None:
    """Calibration on the temporal TEST window: predicted cell fraction vs
    measured minute fraction. MSE — an honest 'how wrong is the typical
    week', computed only on hours the fit never saw."""
    observed = series["observed"]
    start = series["start_ms"]
    sq, cnt = 0.0, 0
    for nid, node in series["nodes"].items():
        cells = cells_by_node.get(nid)
        if not cells:
            continue
        online = node["online"]
        for pos in range(test_start, len(online)):
            v = online[pos]
            if v is None or not observed[pos]:
                continue
            cell = cells[B.hour_of_week(start + pos * B.HOUR_MS)]
            if cell["p"] is None:
                continue
            sq += (cell["p"] - min(v, 60) / 60.0) ** 2
            cnt += 1
    if cnt < 10:
        return None
    return {"calibration_mse": round(sq / cnt, 5), "n": cnt}


def profile_test_mae(series: dict, cells_by_node: dict, key: str,
                     test_start: int) -> dict | None:
    """MAE of a per-cell profile (capacity/completion) on the TEST window."""
    observed = series["observed"]
    start = series["start_ms"]
    sq, cnt = 0.0, 0
    for nid, node in series["nodes"].items():
        cells = (cells_by_node.get(nid) or {}).get("cells")
        if not cells:
            continue
        src = (node.get("capacity") or node.get("completion") or {})
        vals = src.get(key if key in src else "p50_ms")
        if not vals:
            continue
        for pos in range(test_start, len(vals)):
            v = vals[pos]
            if v is None or not observed[pos]:
                continue
            cell = cells[B.hour_of_week(start + pos * B.HOUR_MS)]
            p50 = cell.get("p50")
            if p50 is None:
                continue
            sq += abs(float(v) - float(p50))
            cnt += 1
    if cnt < 10:
        return None
    return {"mae": round(sq / cnt, 3), "n": cnt}


def _tcn_gate(fit: dict, y: list, start_ms: int, out_dir: str | None,
               key: str) -> dict:
    """The beat-the-floor gate (plan §4): train the TCN on the SAME temporal
    window the floor used (oldest 80% of the target's span), roll it out over
    the SAME test window the floor was scored on, and require ≤ 0.98× the
    floor's error. Never raises — every outcome is a recorded dict:
    passed · rejected · skipped (with the reason)."""
    if "error" in fit:
        return {"skipped": f"floor refused: {fit['error']}"}
    y0, n = fit.get("y0", 0), fit.get("n", len(y))
    te = fit.get("te")
    # the reference: seasonal-naive's test error, else the classical winner's
    # (congestion's naive cannot run — its data starts too late)
    ref = fit.get("floor_mae")
    if ref is None:
        ref = fit.get("test_mae")
    if te is None or ref is None or (n - te) < 8:
        return {"skipped": "no comparable test window",
                "floor_mae": fit.get("floor_mae"),
                "test_mae": fit.get("test_mae")}
    if ref <= 0:
        # a perfect floor cannot be beaten by 2% — training would only
        # produce a loss to record. Say so instead of burning the cycles.
        return {"skipped": "floor error is zero — nothing to beat",
                "floor_mae": ref}
    if not TCN.HAS_TORCH:
        return {"skipped": "torch absent (the floor ships alone)",
                "floor_mae": ref}
    if not out_dir:
        return {"skipped": "no output dir for checkpoints",
                "floor_mae": ref}

    yc = y[y0:y0 + n]
    start_c = start_ms + y0 * B.HOUR_MS
    ckpt = os.path.join(out_dir, f"tcn_{key}.pt")
    trained = TCN.train_tcn(yc, start_c, upto=te, checkpoint_path=ckpt)
    if trained is None:
        return {"skipped": "series too short for the TCN "
                           f"({n}h span, {te}h train)"}
    loaded = TCN.load_model(ckpt)
    if loaded is None:
        return {"skipped": "checkpoint unreadable"}
    model, mean, std = loaded
    steps = n - te
    roll = TCN.rollout(model, yc, start_c, mean, std, from_pos=te, steps=steps)
    tcn_mae = B.mae(list(zip(yc[te:], roll["p50"])))
    if tcn_mae is None:
        return {"skipped": "no comparable test points",
                "floor_mae": ref}
    passed = tcn_mae <= TCN.BEAT_MARGIN * ref
    rec = {
        "passed": passed,
        "test_mae": round(tcn_mae, 3),
        "floor_mae": round(ref, 3),
        "margin": TCN.BEAT_MARGIN,
        "checkpoint": ckpt,
        "epochs": trained["epochs"],
        "loss_best": trained["loss_best"],
        "trained_on": "train+val (80% of span) — validated is what ships",
        "window": {"test_start": te, "steps": steps},
    }
    if not passed:
        rec["reason"] = ("did not beat the floor by 2% — the beat-the-floor "
                         "law ships the baseline instead")
    return rec


def _gru_train(series: dict, out_dir: str | None) -> dict:
    """The lightweight tier (plan §5 P5): the shared GRU a bee runs offline.
    Torch-gated and never-raising — every outcome is a recorded dict, and
    without torch the bee tier simply does not ship (the floor + TCN are
    hub-side and unaffected)."""
    if not out_dir:
        return {"skipped": "no output dir for gru.json"}
    try:
        from hivv_pulse import gru as GRU
    except Exception as e:  # noqa: BLE001
        return {"skipped": f"gru import failed: {type(e).__name__}: {e}"}
    if not GRU.HAS_TORCH:
        return {"skipped": "torch absent (the bee tier ships without it)"}
    try:
        rec = GRU.train_gru(series,
                            out_path=os.path.join(out_dir, "gru.json"))
    except Exception as e:  # noqa: BLE001
        return {"skipped": f"gru train failed: {type(e).__name__}: {e}"}
    if rec is None:
        return {"skipped": "not enough masked samples to learn from"}
    return rec


def train(series: dict, now_ms: int | None = None,
          out_dir: str | None = None) -> dict:
    """Pure: series dict → train_report dict. Raises TrainRefused only when
    the series itself is unusable; per-target failures are RECORDED as
    {error} blocks (partial honesty: profiles may still be valid while a
    forecast refuses)."""
    if series.get("schema") != "hivv-pulse.series.v1":
        raise TrainRefused(f"wrong schema: {series.get('schema')!r}")
    n = series["hours"]
    if n < 24:
        raise TrainRefused(f"series too short: {n}h")
    train_end, test_start = B.temporal_split(n)

    observed = series["observed"]
    start = series["start_ms"]

    # ---- profiles (pure statistics — always computed, law 6 gates cells) ----
    availability: dict[str, list] = {}
    for nid, node in series["nodes"].items():
        availability[nid] = B.availability_cells(node["online"], observed, start)

    capacity: dict[str, dict] = {}
    for nid, node in series["nodes"].items():
        c = B.capacity_cells(node, observed, start)
        if c is not None:
            capacity[nid] = c

    completion = B.completion_profiles(series["nodes"], observed, start)

    # ---- dated forecasts (need MIN_TRAIN_HOURS; errors are recorded) --------
    demand_y = series["global"]["demand"]["requests"]
    tokens_y = series["global"]["demand"]["tokens"]
    index_y, scales = congestion_index(series)

    forecast = {
        "demand_requests": _fit_target(demand_y),
        "demand_tokens": _fit_target(tokens_y),
        "congestion": _fit_target(index_y),
    }

    # ---- the ceiling: TCN + beat-the-floor gate (plan §4) -------------------
    tcn_records = {}
    for key, yv in (("demand_requests", demand_y),
                    ("demand_tokens", tokens_y),
                    ("congestion", index_y)):
        tcn_records[key] = _tcn_gate(forecast.get(key) or {"error": "not fitted"},
                                     yv, start, out_dir, key)

    storage_src = series["global"].get("storage")
    storage: dict
    if not storage_src or not storage_src.get("days"):
        storage = {"error": "no storage samples yet (collecting)"}
    else:
        totals = [(b if b is not None else 0) + (f if f is not None else 0)
                  for b, f in zip(storage_src["db_bytes"], storage_src["files_bytes"])]
        # a day with NEITHER measurement is a gap, not a zero (law 3)
        totals = [t if (b is not None or f is not None) else None
                  for t, b, f in zip(totals, storage_src["db_bytes"],
                                     storage_src["files_bytes"])]
        storage = B.fit_holt_storage(storage_src["days"], totals)
        if storage is None:
            storage = {"error": "insufficient storage history "
                                f"({sum(1 for t in totals if t is not None)} days "
                                f"< {B.MIN_STORAGE_DAYS})"}

    # ---- metrics on the temporal TEST window only ---------------------------
    metrics: dict = {
        "split": {"train_end": train_end, "test_start": test_start, "n": n},
        "availability": availability_metrics(series, availability, test_start),
    }
    if capacity:
        metrics["capacity_cpu"] = profile_test_mae(series, capacity, "cpu_pct",
                                                   test_start)
    if completion and isinstance(completion, dict):
        metrics["completion_p50"] = profile_test_mae(
            series, completion.get("nodes", {}), "p50_ms", test_start)

    report = {
        "schema": SCHEMA,
        "series_hash": series["series_hash"],
        "trained_at_ms": int(now_ms) if now_ms is not None else int(
            datetime.now(timezone.utc).timestamp() * 1000),
        "model": "seasonal_baseline",
        "series": {"hours": n, "start_ms": start,
                   "nodes": len(series["nodes"])},
        "forecast": forecast,
        "tcn": tcn_records,
        "gru": _gru_train(series, out_dir),
        "congestion_scales": scales,
        "storage": storage,
        "profiles": {
            "availability": availability,
            "capacity": capacity,
            "completion": completion,
        },
        "metrics": metrics,
        "min_samples": {
            "availability_cell_hours": B.MIN_CELL_HOURS,
            "capacity_cell_obs": B.MIN_CAPACITY_OBS,
            "completion_shrink_n": B.MIN_COMPLETION_N,
            "forecast_train_hours": B.MIN_TRAIN_HOURS,
            "band_test_points": B.MIN_TEST_POINTS,
            "storage_days": B.MIN_STORAGE_DAYS,
        },
    }
    # law 7: no NaN may escape into an artifact
    _refuse_nonfinite(report)
    return report


def _refuse_nonfinite(obj, path="$"):
    if isinstance(obj, float) and not math.isfinite(obj):
        raise TrainRefused(f"non-finite value at {path}: {obj}")
    if isinstance(obj, dict):
        for k, v in obj.items():
            _refuse_nonfinite(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            _refuse_nonfinite(v, f"{path}[{i}]")


def write_report(report: dict, out: str) -> None:
    os.makedirs(os.path.dirname(out), exist_ok=True)
    tmp = out + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, allow_nan=False)
    os.replace(tmp, out)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Fit the HIVV-PULSE floor")
    ap.add_argument("--series", default=None,
                    help="series.json (default: $HIVV_DATA_DIR/hivv-pulse/series.json)")
    ap.add_argument("--out", default=None,
                    help="train_report.json (default: beside the series)")
    args = ap.parse_args(argv)

    base = os.path.join(default_data_dir(), "hivv-pulse")
    series_path = args.series or os.path.join(base, "series.json")
    out_path = args.out or os.path.join(base, "train_report.json")

    try:
        series = _load_series(series_path)
        report = train(series, out_dir=os.path.dirname(out_path))
    except TrainRefused as e:
        print(f"[train] REFUSED: {e}", file=sys.stderr)
        return 1

    write_report(report, out_path)
    ok = {k: ("ok" if "error" not in v else f"refused: {v['error']}")
          for k, v in report["forecast"].items()}
    print(f"[train] wrote {out_path}")
    print(f"[train] forecast: " + " · ".join(f"{k}={v}" for k, v in ok.items()))
    st = report["storage"]
    print(f"[train] storage: " + ("ok" if "error" not in st else f"refused: {st['error']}"))
    g = report.get("gru") or {}
    if g.get("trained"):
        print(f"[train] gru: trained {g['bytes']}B · val brier {g['val_brier']} "
              f"· {g['samples']} samples (bee tier)")
    else:
        print(f"[train] gru: skipped — {g.get('skipped')}")
    for k, t in (report.get("tcn") or {}).items():
        if t.get("passed"):
            print(f"[train] tcn {k}: PASSED gate "
                  f"({t['test_mae']} ≤ {t['floor_mae']}×{t['margin']})")
        elif "test_mae" in t:
            print(f"[train] tcn {k}: REJECTED — {t['test_mae']} vs floor "
                  f"{t['floor_mae']} (baseline ships)")
        else:
            print(f"[train] tcn {k}: skipped — {t.get('skipped')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
