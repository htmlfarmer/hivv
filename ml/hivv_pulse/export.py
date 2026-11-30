"""ml/pulse/export.py — assemble the HIVV-PULSE artifacts the gateway serves.

Reads series.json + train_report.json (refusing on a series_hash mismatch —
the staleness law: a report fitted to an older series never rides along with
a newer one), materializes the dated forecast paths, and writes:

    profiles.json   the served artifact (profiles + forecast + metrics)
    manifest.json   LAST — schema, series_hash, sha256 of profiles.json

Transactionality by construction (the HIVV-NET export law): a crash before
the manifest leaves the old manifest pointing at files whose sha256 no
longer matches → the loader reports `absent` with the reason, never a
mismatched pair served as valid.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from hivv_pulse import baselines as B  # noqa: E402
from hivv_pulse.series import default_data_dir  # noqa: E402

SCHEMA = "hivv-pulse.profiles.v1"
MANIFEST_SCHEMA = "hivv-pulse.manifest.v1"
STORAGE_FORECAST_DAYS = 30


class ExportRefused(ValueError):
    pass


def _load(path: str, what: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError) as e:
        raise ExportRefused(f"{what} unreadable: {e}") from e


def _bucket_for(horizon: int) -> tuple[int, int] | None:
    for b in B.BAND_BUCKETS:
        if b[0] <= horizon <= b[1]:
            return b
    return None


def _apply_band(path: list, bands: dict, lo_clamp: float | None = None,
                hi_clamp: float | None = None) -> dict:
    """p10/p90 = p50 + the test-window residual offset for that horizon
    bucket (law: bands or nothing — a missing bucket refuses the path)."""
    p10, p50, p90 = [], [], []
    for i, v in enumerate(path):
        if v is None:
            # a path hole is the dark-hour law travelling into the future:
            # last week's source hour was unknown → this hour is unknown too
            p10.append(None)
            p50.append(None)
            p90.append(None)
            continue
        b = _bucket_for(i + 1)
        band = bands.get(f"{b[0]}-{b[1]}h") if b else None
        if band is None:
            raise ExportRefused(f"no band for horizon {i + 1}h")
        lo, hi = v + band["p10"], v + band["p90"]

        def _clamp(x):
            # BOTH bounds get BOTH clamps: a monotone clamp preserves order,
            # so p10 <= p50 <= p90 survives (the old code applied only a
            # floor, to the ceiling too — congestion p90 shipped as 1.136)
            if lo_clamp is not None:
                x = max(x, lo_clamp)
            if hi_clamp is not None:
                x = min(x, hi_clamp)
            return x

        p10.append(round(_clamp(lo), 3))
        p50.append(round(_clamp(v), 3))
        p90.append(round(_clamp(hi), 3))
    return {"p10": p10, "p50": p50, "p90": p90}


def _tcn_rollout(series: dict, report: dict, key: str, y: list,
                  rec: dict, lo_c, hi_c):
    """Materialize the TCN's OWN 168h rollout from its checkpoint — the
    validated model is the one that ships (train+val fit, test-gated).
    Returns ({p10,p50,p90}, None) or (None, reason) — the caller falls back
    to the floor with the reason recorded (fail-open: torch absent at export
    or a lost checkpoint must never crash the artifact)."""
    try:
        from hivv_pulse import tcn as TCN
    except Exception as e:  # noqa: BLE001
        return None, f"tcn import failed: {type(e).__name__}: {e}"
    if not TCN.HAS_TORCH:
        return None, "torch absent at export (floor ships)"
    loaded = TCN.load_model(rec.get("checkpoint") or "")
    if loaded is None:
        return None, "checkpoint missing or unreadable (floor ships)"
    model, mean, std = loaded
    fit = report.get("forecast", {}).get(key) or {}
    y0 = fit.get("y0", 0)
    yc = (y or [])[y0:]
    start_c = series["start_ms"] + y0 * B.HOUR_MS
    try:
        roll = TCN.rollout(model, yc, start_c, mean, std,
                           from_pos=len(yc), steps=B.HORIZON_HOURS)
    except Exception as e:  # noqa: BLE001
        return None, f"rollout failed: {type(e).__name__}: {e}"

    def _cl(v):
        x = round(v, 3)
        if lo_c is not None:
            x = max(x, lo_c)                     # monotone: order preserved
        if hi_c is not None:
            x = min(x, hi_c)
        return x

    return ({"p10": [_cl(v) for v in roll["p10"]],
             "p50": [_cl(v) for v in roll["p50"]],
             "p90": [_cl(v) for v in roll["p90"]]}, None)


def materialize_forecast(series: dict, report: dict) -> dict:
    """The dated block: paths for the next HORIZON hours from the end of the
    series, bands applied per horizon bucket. Every failure is a recorded
    {error} — partial honesty, never a crash."""
    n = series["hours"]
    origin = series["start_ms"] + n * B.HOUR_MS
    out: dict = {
        "origin_ms": origin,
        "valid_ms": origin + B.FORECAST_VALID_MS,
        "horizon_hours": B.HORIZON_HOURS,
    }

    targets = {
        "demand_requests": (series["global"]["demand"]["requests"],
                            "requests/hour", 0.0, None),
        "demand_tokens": (series["global"]["demand"]["tokens"],
                          "tokens/hour", 0.0, None),
        "congestion": (None, "index", 0.0, 1.0),   # series built inside train
    }
    index_y = None

    for key, (y, unit, lo_c, hi_c) in targets.items():
        fit = report["forecast"].get(key) or {"error": "not fitted"}
        if "error" in fit:
            err = fit["error"]
            if "observed" in fit:
                err += f" ({fit['observed']} observed hours)"
            out[key] = {"error": err, "unit": unit}
            continue
        if key == "congestion":
            # rebuild the same index train used (deterministic from series)
            from hivv_pulse.train import congestion_index
            if index_y is None:
                index_y, _ = congestion_index(series)
            y = index_y
        # THE CEILING first: a gate-passed TCN ships its own validated
        # rollout; otherwise the floor materializes, with the fallback
        # reason recorded (never a silent swap either way).
        tcn_rec = (report.get("tcn") or {}).get(key) or {}
        tcn_note = None
        if tcn_rec.get("passed") and tcn_rec.get("checkpoint"):
            rolled, why = _tcn_rollout(series, report, key, y, tcn_rec,
                                       lo_c, hi_c)
            if rolled is not None:
                out[key] = {**rolled, "unit": unit, "method": "tcn"}
                continue
            tcn_note = why

        try:
            # fit_select dropped leading pre-history (y0) — seasonal_naive
            # must see the SAME compacted series it was fitted on
            y_serve = y[fit.get("y0", 0):] if y is not None else None
            path = B.forecast_path(fit["params"], y_serve, B.HORIZON_HOURS)
            block = {**_apply_band(path, fit["bands"], lo_c, hi_c),
                     "unit": unit, "method": fit["winner"]}
            if tcn_note:
                block["tcn_fallback"] = tcn_note
            out[key] = block
        except ExportRefused as e:
            out[key] = {"error": str(e), "unit": unit}
        except Exception as e:  # noqa: BLE001 — never let export crash
            out[key] = {"error": f"path failed: {type(e).__name__}: {e}",
                        "unit": unit}
        if tcn_note:
            out[key]["tcn_fallback"] = tcn_note

    # storage: 30 days past the last sampled day
    st = report.get("storage") or {"error": "not fitted"}
    if "error" in st:
        out["storage"] = {"error": st["error"], "unit": "bytes/day"}
    else:
        try:
            last = datetime.strptime(series["global"]["storage"]["days"][-1],
                                     "%Y-%m-%d").replace(tzinfo=timezone.utc)
            days = [(last + timedelta(days=i + 1)).strftime("%Y-%m-%d")
                    for i in range(STORAGE_FORECAST_DAYS)]
            path = B.forecast_storage(st, STORAGE_FORECAST_DAYS)
            band = st["band"]
            out["storage"] = {
                "days": days,
                "p50": [round(v, 0) for v in path],
                "p10": [round(max(v + band["p10"], 0.0), 0) for v in path],
                "p90": [round(max(v + band["p90"], 0.0), 0) for v in path],
                "unit": "bytes", "method": "holt",
            }
        except Exception as e:  # noqa: BLE001
            out["storage"] = {"error": f"path failed: {type(e).__name__}: {e}",
                              "unit": "bytes"}

    return out


def export(series: dict, report: dict, now_ms: int | None = None) -> tuple[dict, dict, str]:
    """Pure assembly: (profiles, manifest). Raises ExportRefused on law
    violations; the caller writes them (manifest LAST)."""
    if series.get("schema") != "hivv-pulse.series.v1":
        raise ExportRefused(f"wrong series schema: {series.get('schema')!r}")
    if report.get("schema") != "hivv-pulse.train.v1":
        raise ExportRefused(f"wrong report schema: {report.get('schema')!r}")
    if report.get("series_hash") != series.get("series_hash"):
        raise ExportRefused(
            f"stale report: fitted to {str(report.get('series_hash'))[:12]}, "
            f"series is {str(series.get('series_hash'))[:12]}")

    now = int(now_ms) if now_ms is not None else int(
        datetime.now(timezone.utc).timestamp() * 1000)

    profiles = {
        "schema": SCHEMA,
        "model": "seasonal_baseline",
        "timezone": "UTC",
        "generated_at_ms": now,
        "series_hash": series["series_hash"],
        "trained_at_ms": report.get("trained_at_ms"),
        "forecast": materialize_forecast(series, report),
        "nodes": {
            nid: {
                "first_seen_ms": node.get("first_seen_ms"),
                "roster": node.get("roster"),
                "availability": report["profiles"]["availability"].get(nid),
                "capacity": report["profiles"]["capacity"].get(nid),
                "completion": (report["profiles"]["completion"] or {})
                    .get("nodes", {}).get(nid),
            }
            for nid, node in sorted(series["nodes"].items())
        },
        "congestion_scales": report.get("congestion_scales"),
        "metrics": report.get("metrics"),
        "forecast_fit": {
            k: ({**{kk: vv for kk, vv in v.items() if kk in
                    ("winner", "test_mae", "floor_mae", "selection", "bands")}
                 } if "error" not in v else {"error": v["error"]})
            for k, v in report.get("forecast", {}).items()
        },
        "min_samples": report.get("min_samples"),
    }

    # the TCN gate record travels (minus checkpoint paths — state-dir
    # internals have no business in a served artifact)
    tcn_pub = {k: {kk: vv for kk, vv in t.items() if kk != "checkpoint"}
               for k, t in (report.get("tcn") or {}).items()}
    for k, entry in profiles["forecast_fit"].items():
        if k in tcn_pub:
            entry["tcn"] = tcn_pub[k]

    _refuse_nonfinite(profiles)

    blob = json.dumps(profiles, ensure_ascii=False, allow_nan=False)
    manifest = {
        "schema": MANIFEST_SCHEMA,
        "model": "seasonal_baseline",
        "generated_at_ms": now,
        "series_hash": series["series_hash"],
        "trained_at_ms": report.get("trained_at_ms"),
        "files": {"profiles": {
            "sha256": hashlib.sha256(blob.encode("utf-8")).hexdigest(),
            "bytes": len(blob.encode("utf-8")),
        }},
        "forecast_origin_ms": profiles["forecast"].get("origin_ms"),
        "forecast_valid_ms": profiles["forecast"].get("valid_ms"),
        "metrics": report.get("metrics"),
        "forecast_fit": profiles["forecast_fit"],
        "tcn": tcn_pub,
    }
    return profiles, manifest, blob


def _refuse_nonfinite(obj, path="$"):
    if isinstance(obj, float) and not math.isfinite(obj):
        raise ExportRefused(f"non-finite value at {path}: {obj}")
    if isinstance(obj, dict):
        for k, v in obj.items():
            _refuse_nonfinite(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            _refuse_nonfinite(v, f"{path}[{i}]")


def _atomic_write(path: str, text: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Export HIVV-PULSE artifacts")
    ap.add_argument("--series", default=None)
    ap.add_argument("--report", default=None)
    ap.add_argument("--out", default=None,
                    help="artifact dir (default: $HIVV_DATA_DIR/hivv-pulse)")
    args = ap.parse_args(argv)

    base = args.out or os.path.join(default_data_dir(), "hivv-pulse")
    series_path = args.series or os.path.join(base, "series.json")
    report_path = args.report or os.path.join(base, "train_report.json")

    try:
        series = _load(series_path, "series")
        report = _load(report_path, "train_report")
        profiles, manifest, blob = export(series, report)
    except ExportRefused as e:
        print(f"[export] REFUSED: {e}", file=sys.stderr)
        return 1

    # the bee tier's artifact travels in the manifest too (sha256 recorded
    # the moment it exists — GET /api/pulse/gru serves the file itself)
    gru_path = os.path.join(base, "gru.json")
    if os.path.exists(gru_path):
        with open(gru_path, "rb") as f:
            raw = f.read()
        manifest["files"]["gru"] = {
            "sha256": hashlib.sha256(raw).hexdigest(),
            "bytes": len(raw),
        }

    # profiles FIRST, manifest LAST — the transactionality law
    _atomic_write(os.path.join(base, "profiles.json"), blob)
    _atomic_write(os.path.join(base, "manifest.json"),
                  json.dumps(manifest, ensure_ascii=False, indent=1,
                             allow_nan=False))

    fc = profiles["forecast"]
    def _state(k):
        v = fc.get(k) or {}
        return "ok" if "error" not in v else f"refused: {v['error']}"
    print(f"[export] wrote {base}/profiles.json + manifest.json "
          f"(sha {manifest['files']['profiles']['sha256'][:12]})")
    print(f"[export] forecast: demand={_state('demand_requests')} · "
          f"congestion={_state('congestion')} · storage={_state('storage')}")
    for k, t in (profiles.get("forecast_fit") or {}).items():
        tc = (t or {}).get("tcn")
        if not tc:
            continue
        if tc.get("passed"):
            print(f"[export] tcn {k}: shipping TCN path "
                  f"({tc['test_mae']} vs floor {tc['floor_mae']})")
        elif "test_mae" in tc:
            print(f"[export] tcn {k}: gate REJECTED — floor ships")
        else:
            print(f"[export] tcn {k}: {tc.get('skipped')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
