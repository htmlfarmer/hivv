"""ml/pulse/baselines.py — HIVV-PULSE's statistical floor. Stdlib only.

The floor is not a placeholder: it is what ships when torch is absent, what
the TCN must beat (HIVV_PULSE_PLAN.md §4 — beat the floor or fall back), and
what a local clone runs with zero pip installs.

Contents
  hour_of_week   — the shared calendar law (Sunday=0 … Saturday=6, UTC), one
                   formula for Python AND JavaScript (parity by construction:
                   epoch arithmetic, never datetime.weekday()/getUTCDay())
  wilson         — honest binomial band for availability cells
  availability_cells / capacity_cells / completion_cells — hour-of-week
                   descriptive profiles (law 6: min-sample or null)
  holt_winters / holt / seasonal_naive — the forecast candidates; selection
                   happens on a TEMPORAL validation window (law 4), never a
                   shuffle
  residual_bands — p10/p90 offsets by horizon bucket, from the temporal test
                   window (law: bands or nothing)

Missing-data rule: nulls (dark hours, pre-history) are SKIPPED in every fit
and every statistic — never imputed to 0 (law 3).
"""

from __future__ import annotations

import math

HOUR_MS = 3_600_000
HORIZON_HOURS = 168                 # 7 days of dated forecast
FORECAST_VALID_MS = 36 * 3600 * 1000  # the dated block expires 36h after origin
PARAM_MAX_AGE_MS = 30 * 24 * 3600 * 1000  # profiles (typical week) live 30 days

MIN_CELL_HOURS = 3                  # law 6: an availability cell needs 3 observed occurrences
MIN_CAPACITY_OBS = 3                # law 6: empirical quantiles need 3 hourly observations
MIN_COMPLETION_N = 5                # shrink toward global below this pooled n
MIN_TRAIN_HOURS = 96                # ≥4 days before any dated forecast
MIN_TEST_POINTS = 10                # fewer test residuals → no bands → no forecast
MIN_STORAGE_DAYS = 14               # Holt needs a trend before it may speak

# horizon buckets for residual bands: (lo, hi) inclusive, in hours ahead
BAND_BUCKETS = ((1, 6), (7, 24), (25, 72), (73, 168))


# ---- the calendar law --------------------------------------------------------

def hour_of_week(epoch_ms: int) -> int:
    """0 = Sunday 00:00 UTC … 167 = Saturday 23:00 UTC.

    Epoch day 0 (1970-01-01) was a Thursday → +4 maps it to Sunday=0.
    Pure epoch arithmetic so the JS port is byte-identical — datetime
    weekday conventions (Mon=0 vs Sun=0) are exactly where parity drifts."""
    eh = epoch_ms // HOUR_MS
    return ((eh // 24 + 4) % 7) * 24 + (eh % 24)


# ---- bands -------------------------------------------------------------------

def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    """Wilson score interval for a proportion — honest at small n (a plain
    p ± 1.96·sqrt goes imaginary at n=0 and overconfident at n=3)."""
    if n <= 0:
        return (0.0, 1.0)
    p = k / n
    denom = 1 + z * z / n
    center = (p + z * z / (2 * n)) / denom
    half = (z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / denom
    return (max(0.0, center - half), min(1.0, center + half))


def quantile(vals: list[float], q: float) -> float:
    """Linear-interpolated quantile on a sorted list (stdlib, no numpy)."""
    if not vals:
        raise ValueError("quantile of empty list")
    if len(vals) == 1:
        return vals[0]
    pos = q * (len(vals) - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return vals[lo]
    return vals[lo] + (vals[hi] - vals[lo]) * (pos - lo)


def mae(pairs: list[tuple[float | None, float | None]]) -> float | None:
    """Mean absolute error over (actual, predicted) pairs, skipping nulls
    (law 3). None when nothing is comparable."""
    errs = [abs(a - p) for a, p in pairs
            if a is not None and p is not None and math.isfinite(a) and math.isfinite(p)]
    if not errs:
        return None
    return sum(errs) / len(errs)


# ---- law 4: time only flows forward -----------------------------------------

def temporal_split(n: int) -> tuple[int, int]:
    """(train_end, test_start) on a series of length n — oldest 70% train,
    next 10% validation, newest 20% test. Never a shuffle."""
    train_end = int(n * 0.7)
    test_start = int(n * 0.8)
    return train_end, test_start


# ---- target #1: availability cells (hour-of-week) ----------------------------

def availability_cells(online: list, observed: list, start_ms: int,
                       min_hours: int = MIN_CELL_HOURS) -> list[dict]:
    """P(online) per hour-of-week cell, from minute counts.

    p    = Beta(1,1)-smoothed minute fraction: (minutes + 1) / (hours·60 + 2)
    lo/hi = Wilson band over HOURS with ≥30 min online — an hour-granular
            band, deliberately wider than a minute-granular one would be
            (minutes within an hour are correlated; pretending 60 independent
            trials would fake confidence)
    n    = observed hours in the cell; below min_hours → all null (law 6)
    """
    minutes = [0] * 168
    hours = [0] * 168
    online_hours = [0] * 168
    for pos, v in enumerate(online):
        if v is None or not observed[pos]:
            continue                       # pre-history or dark → not counted (law 2/3)
        c = hour_of_week(start_ms + pos * HOUR_MS)
        v = min(int(v), 60)
        minutes[c] += v
        hours[c] += 1
        if v >= 30:
            online_hours[c] += 1

    cells = []
    for c in range(168):
        n = hours[c]
        if n < min_hours:
            cells.append({"p": None, "lo": None, "hi": None, "n": n})
            continue
        p = (minutes[c] + 1) / (n * 60 + 2)
        lo, hi = wilson(online_hours[c], n)
        cells.append({"p": round(p, 4), "lo": round(lo, 4), "hi": round(hi, 4), "n": n})
    return cells


# ---- target #2: capacity cells ----------------------------------------------

def capacity_cells(series_node: dict, observed: list, start_ms: int,
                   min_obs: int = MIN_CAPACITY_OBS) -> dict | None:
    """cpu/mem/jobs per hour-of-week, empirical p10/p50/p90 — from hourly
    averages of the 5-min sampler. Returns None when the bee has no samples
    at all (absent, never a stub — the plan's 'collecting since' law)."""
    cap = series_node.get("capacity")
    if not cap:
        return None
    buckets: dict[int, dict[str, list[float]]] = {}
    for pos in range(len(observed)):
        if not observed[pos]:
            continue
        c = hour_of_week(start_ms + pos * HOUR_MS)
        b = buckets.setdefault(c, {"cpu_pct": [], "mem_pct": [], "jobs": []})
        for key in ("cpu_pct", "mem_pct", "jobs"):
            v = cap[key][pos] if pos < len(cap[key]) else None
            if v is not None and math.isfinite(float(v)):
                b[key].append(float(v))

    out: dict[str, dict] = {}
    for key in ("cpu_pct", "mem_pct", "jobs"):
        cells = []
        for c in range(168):
            vals = sorted(buckets.get(c, {}).get(key, []))
            if len(vals) < min_obs:
                cells.append({"p10": None, "p50": None, "p90": None, "n": len(vals)})
                continue
            cells.append({
                "p10": round(quantile(vals, 0.10), 3),
                "p50": round(quantile(vals, 0.50), 3),
                "p90": round(quantile(vals, 0.90), 3),
                "n": len(vals),
            })
        out[key] = cells
    out["_total_obs"] = sum(len(vals) for b in buckets.values()
                            for vals in b.values())
    return out


# ---- target #5: completion profiles (global × shrunk per-bee) ---------------

def _weighted_mean(pairs: list[tuple[float, int]]) -> float | None:
    num = sum(v * max(n, 1) for v, n in pairs)
    den = sum(max(n, 1) for v, n in pairs)
    return num / den if den else None


def completion_profiles(series_nodes: dict, observed: list, start_ms: int,
                        min_n: int = MIN_COMPLETION_N) -> dict | None:
    """p50/p95 per hour-of-week per bee, pooled from hourly provenance stats.

    Small cells shrink toward the GLOBAL cell (weight min_n) — a bee with two
    requests in a cell borrows the hive's rhythm instead of pretending two
    samples are a distribution. The band is [p50, p95] — an honest RANGE of
    observed completion times, not a confidence interval (labelled as such in
    the schema: `range`, never `lo/hi`)."""
    # global cells: n-weighted across bees
    glob: dict[int, list[tuple[float, int]]] = {}
    glob95: dict[int, list[tuple[float, int]]] = {}
    per_node: dict[str, dict[int, list[tuple[float, float, int]]]] = {}
    any_rows = False

    for nid, node in series_nodes.items():
        comp = node.get("completion")
        if not comp:
            continue
        any_rows = True
        for pos in range(len(observed)):
            if not observed[pos] or pos >= len(comp["p50_ms"]):
                continue
            p50, p95, n = comp["p50_ms"][pos], comp["p95_ms"][pos], comp["n"][pos]
            if p50 is None or n is None or n <= 0:
                continue
            c = hour_of_week(start_ms + pos * HOUR_MS)
            glob.setdefault(c, []).append((float(p50), int(n)))
            if p95 is not None:
                glob95.setdefault(c, []).append((float(p95), int(n)))
            per_node.setdefault(nid, {}).setdefault(c, []).append(
                (float(p50), float(p95) if p95 is not None else float(p50), int(n)))

    if not any_rows:
        return None

    g_p50 = {c: _weighted_mean(v) for c, v in glob.items()}
    g_p95 = {c: _weighted_mean(v) for c, v in glob95.items()}

    # one honest global summary: the n-weighted mean of every observed cell
    all_pairs = [p for pairs in glob.values() for p in pairs]
    global_overall = _weighted_mean(all_pairs)

    out: dict[str, dict] = {}
    for nid, cells_map in sorted(per_node.items()):
        cells = []
        for c in range(168):
            rows = cells_map.get(c)
            if not rows:
                cells.append({"p50": None, "p95": None, "n": 0})
                continue
            n = sum(r[2] for r in rows)
            own50 = _weighted_mean([(r[0], r[2]) for r in rows])
            own95 = _weighted_mean([(r[1], r[2]) for r in rows])
            if n < min_n and g_p50.get(c) is not None:
                # shrink toward the global cell with weight min_n
                w = min_n
                p50 = (own50 * n + g_p50[c] * w) / (n + w)
                p95 = ((own95 if own95 is not None else own50) * n
                       + (g_p95.get(c) or g_p50[c]) * w) / (n + w)
                shrunk = True
            else:
                p50, p95, shrunk = own50, own95, False
                if p95 is None:
                    p95 = p50
            cells.append({"p50": round(p50, 1), "p95": round(p95, 1),
                          "n": n, "shrunk": shrunk})
        out[nid] = {"cells": cells}
    return {"nodes": out,
            "global_p50": round(global_overall, 1) if global_overall else None}


# ---- targets #3/#4: forecast candidates -------------------------------------

def seasonal_naive(y: list, period: int, steps: int) -> list:
    """ŷ[j] = y[j - period] (last week same hour for period=168), recursing
    on its OWN predictions beyond one period — indexing y directly would run
    off the end for horizons > period (found live: 403 test steps vs 168).
    The floor's floor: any model that cannot beat this has learned nothing."""
    ext = list(y)
    n = len(y)
    out = []
    for j in range(n, n + steps):
        src = ext[j - period] if j - period >= 0 else None
        out.append(src)
        ext.append(src)
    return out


def fit_holt_winters(y: list, period: int, alpha: float = 0.3,
                     beta: float = 0.05, gamma: float = 0.3) -> dict | None:
    """Additive Holt-Winters, missing-data tolerant: null positions skip the
    update (level/trend/seasonal carry) but keep their seasonal slot, so a
    dark night never imputes a value (law 3).

    Init scans FORWARD to the first dense window: this hive's series begin
    in a sparse pre-history era (honey minting started 19 days after the
    first request), and an init pinned to positions 0..2·period would refuse
    to fit FOREVER — a candidate that can never run is not a candidate.
    Seasonal slots stay keyed by absolute position % period, so a late start
    still lands every slot on its clock cell."""
    n = len(y)
    if n < 2 * period:
        return None
    s0 = None
    for s in range(0, n - 2 * period + 1):
        w1 = [v for v in y[s:s + period] if v is not None]
        if len(w1) >= period // 2:
            s0 = s
            break
    if s0 is None:
        return None
    w1 = [v for v in y[s0:s0 + period] if v is not None]
    level = sum(w1) / len(w1)
    w2 = [v for v in y[s0 + period:s0 + 2 * period] if v is not None]
    trend = (sum(w2) / len(w2) - level) / period if len(w2) >= period // 2 else 0.0
    seasonal = [0.0] * period
    for i in range(s0, s0 + period):
        if y[i] is not None:
            seasonal[i % period] = y[i] - level
    for t in range(s0 + period, n):
        yt = y[t]
        if yt is None:
            continue
        s = seasonal[t % period]
        new_level = alpha * (yt - s) + (1 - alpha) * (level + trend)
        new_trend = beta * (new_level - level) + (1 - beta) * trend
        seasonal[t % period] = gamma * (yt - new_level) + (1 - gamma) * s
        level, trend = new_level, new_trend
    return {"kind": "holt_winters", "period": period, "alpha": alpha,
            "beta": beta, "gamma": gamma, "level": level, "trend": trend,
            "seasonal": [round(s, 6) for s in seasonal]}


def forecast_hw(params: dict, steps: int) -> list:
    """Positions are clock-aligned (series position p ↔ start + p hours), so
    the seasonal slot for future position j is j % period — the exact slot
    that position would have had in training."""
    p = params["period"]
    level, trend = params["level"], params["trend"]
    seasonal = params["seasonal"]
    out = []
    for h in range(1, steps + 1):
        j = params["n"] - 1 + h
        out.append(level + h * trend + seasonal[j % p])
    return out


def fit_holt(y: list, alpha: float = 0.3, beta: float = 0.1) -> dict | None:
    """Double exponential smoothing (level + trend), missing-tolerant."""
    vals = [v for v in y if v is not None]
    if len(vals) < 4:
        return None
    level = vals[0]
    trend = (vals[1] - vals[0]) if len(vals) > 1 else 0.0
    started = False
    for yt in y:
        if yt is None:
            continue
        if not started:
            started = True
            continue
        new_level = alpha * yt + (1 - alpha) * (level + trend)
        new_trend = beta * (new_level - level) + (1 - beta) * trend
        level, trend = new_level, new_trend
    return {"kind": "holt", "alpha": alpha, "beta": beta,
            "level": level, "trend": trend}


def forecast_holt(params: dict, steps: int) -> list:
    return [params["level"] + h * params["trend"] for h in range(1, steps + 1)]


def fit_holt_storage(days: list[str], values: list) -> dict | None:
    """Holt linear trend over daily bytes, tiny grid on the temporal holdout
    (oldest 70% fit → newest 30% picks α/β). Storage is a TREND question —
    the honest tool, not a transformer."""
    pts = [(d, v) for d, v in zip(days, values) if v is not None]
    if len(pts) < MIN_STORAGE_DAYS:
        return None
    ys = [v for _, v in pts]
    split = int(len(ys) * 0.7)
    train, test = ys[:split], ys[split:]
    best = None
    for alpha in (0.1, 0.3, 0.5):
        for beta in (0.01, 0.05, 0.1):
            p = fit_holt(train, alpha=alpha, beta=beta)
            if p is None:
                continue
            pred = forecast_holt(p, len(test))
            err = mae(list(zip(test, pred)))
            if err is not None and (best is None or err < best[0]):
                best = (err, alpha, beta, p)
    if best is None:
        return None
    _, alpha, beta, p = best
    # refit on everything for serving
    p = fit_holt(ys, alpha=alpha, beta=beta)
    if p is None:
        return None
    pred = forecast_holt(p, len(test))
    resid = sorted(a - b for a, b in zip(test, pred))
    return {"kind": "holt", "alpha": alpha, "beta": beta,
            "level": p["level"], "trend": p["trend"],
            "holdout_mae": round(best[0], 2),
            "band": {"p10": round(quantile(resid, 0.10), 2),
                     "p90": round(quantile(resid, 0.90), 2)}}


def forecast_storage(params: dict, steps: int) -> list:
    return [round(v, 0) for v in forecast_holt(params, steps)]


# ---- selection + bands on a temporal window ----------------------------------

CANDIDATES = ("holt_winters_168", "holt_winters_24", "seasonal_naive_168", "holt")


def _fit_candidate(name: str, y: list) -> dict | None:
    if name == "holt_winters_168":
        p = fit_holt_winters(y, 168)
    elif name == "holt_winters_24":
        p = fit_holt_winters(y, 24)
    elif name == "seasonal_naive_168":
        p = {"kind": "seasonal_naive", "period": 168}
    elif name == "holt":
        p = fit_holt(y)
    else:
        return None
    if p is not None:
        p["n"] = len(y)
        p["name"] = name
    return p


def forecast_path(params: dict, y: list, steps: int) -> list:
    """The ONE forecast entrypoint — export materializes paths through this
    so the candidate kinds cannot drift apart."""
    kind = params.get("kind")
    if kind == "holt_winters":
        return forecast_hw(params, steps)
    if kind == "holt":
        return forecast_holt(params, steps)
    if kind == "seasonal_naive":
        return seasonal_naive(y, params["period"], steps)
    raise ValueError(f"unknown forecast kind: {kind!r}")


def _predict(params: dict, steps: int) -> list:
    return forecast_path(params, params["_y"], steps)


def fit_select(y: list) -> dict:
    """Fit every candidate on the oldest 70% of the target's OWN observed
    span, score on the next 10%, refit the winner on the oldest 80%, score
    the newest 20% (the reported metric), then refit on everything.

    WHY THE SPLIT IS SPAN-BASED, NOT POSITIONAL: a target whose history
    starts late (congestion's provenance began 12 days in) would have an
    EMPTY positional training window — "no candidate fit" for data that
    exists. Splitting each target's own non-null span keeps law 4 (time
    only flows forward: every train point precedes every test point) while
    letting late-arriving series fit. Leading pre-history is dropped
    (y0 recorded); interior nulls stay put and are skipped by every fit.

    Returns {winner, params, y0, selection, test_mae, floor_mae, bands, n}
    where floor = seasonal_naive_168 (the plan's mandatory floor)."""
    nz = [i for i, v in enumerate(y)
          if v is not None and math.isfinite(v)]
    if len(nz) < MIN_TRAIN_HOURS:
        return {"error": f"insufficient history: {len(nz)} observed hours "
                         f"< {MIN_TRAIN_HOURS} minimum"}

    y0 = nz[0]
    yc = y[y0:]                                # leading pre-history dropped
    k = len(nz)
    tr = nz[int(k * 0.7)] - y0                 # 70% of observed points
    te = nz[int(k * 0.8)] - y0                 # 80% → the test window

    train_y, val_y, test_y = yc[:tr], yc[tr:te], yc[te:]

    selection: dict[str, float | None] = {}
    for name in CANDIDATES:
        p = _fit_candidate(name, train_y)
        if p is None:
            selection[name] = None
            continue
        p["_y"] = train_y
        pred = _predict(p, len(val_y))
        selection[name] = mae(list(zip(val_y, pred)))

    viable = {k_: v for k_, v in selection.items() if v is not None}
    if not viable:
        return {"error": "no candidate fit",
                "observed": k, "observed_in_train": tr}
    winner = min(viable, key=viable.get)

    # refit winner on train+val, evaluate the temporal TEST window
    wp = _fit_candidate(winner, yc[:te])
    wp["_y"] = yc[:te]
    test_pred = _predict(wp, len(test_y))
    test_mae = mae(list(zip(test_y, test_pred)))

    floor_p = _fit_candidate("seasonal_naive_168", yc[:te])
    floor_p["_y"] = yc[:te]
    floor_pred = _predict(floor_p, len(test_y))
    floor_mae = mae(list(zip(test_y, floor_pred)))

    # bands from test residuals by horizon bucket; POOLED fallback for thin
    # buckets (the 1-6h bucket can hold at most 6 residuals — a hard 10-point
    # per-bucket minimum would refuse every forecast forever). Pooled covers
    # horizons ≤ the served horizon only; law: bands or nothing.
    residuals: dict[tuple[int, int], list[float]] = {b: [] for b in BAND_BUCKETS}
    pooled: list[float] = []
    for i, (a, p_) in enumerate(zip(test_y, test_pred)):
        if a is None or p_ is None:
            continue
        horizon = i + 1
        r = a - p_
        if horizon <= HORIZON_HOURS:
            pooled.append(r)
        for b in BAND_BUCKETS:
            if b[0] <= horizon <= b[1]:
                residuals[b].append(r)
                break

    if len(pooled) < MIN_TEST_POINTS:
        return {"error": f"insufficient test residuals for bands "
                         f"({len(pooled)} points < {MIN_TEST_POINTS})",
                "observed": k}

    bands: dict[str, dict] = {}
    for b in BAND_BUCKETS:
        rs = residuals[b] if len(residuals[b]) >= MIN_TEST_POINTS else pooled
        rs_sorted = sorted(rs)
        bands[f"{b[0]}-{b[1]}h"] = {
            "p10": round(quantile(rs_sorted, 0.10), 3),
            "p90": round(quantile(rs_sorted, 0.90), 3),
            "n": len(rs),
            "pooled": len(residuals[b]) < MIN_TEST_POINTS,
        }

    # final fit on ALL observed data for serving
    final = _fit_candidate(winner, yc)
    final["_y"] = yc

    return {
        "winner": winner,
        "params": {k: v for k, v in final.items() if k != "_y"},
        "y0": y0,
        # the temporal split in COMPACTED coordinates — the TCN gate
        # evaluates on exactly this window so both ceilings are comparable
        "tr": tr,
        "te": te,
        "selection": {k_: (round(v, 3) if v is not None else None)
                      for k_, v in selection.items()},
        "test_mae": round(test_mae, 3) if test_mae is not None else None,
        "floor_mae": round(floor_mae, 3) if floor_mae is not None else None,
        "bands": bands,
        "n": len(yc),
    }
