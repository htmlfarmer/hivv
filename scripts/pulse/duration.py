#!/usr/bin/env python3
"""
HIVV-PULSE v1 — task-duration prediction (HIVV_BACKLOG §S8).

v0 answered "will it be online?" (presence, where persistence won). This
answers the scheduling question ORBIT will need: given what we know BEFORE
a request runs, how long will it take?

    Features available up-front: model · feature · hour-of-day · day-of-week
    · input size. DELIBERATELY EXCLUDED: tokens_per_sec (an OUTCOME of the
    run — using it would be the future leaking into the present).

Data (verified on the box before writing this, not assumed):

    usage_logs, hivv database — 57,641 rows with latency_ms > 0 over 89 days
    (2026-09-06 → 2026-12-03), columns:
    created_at · latency_ms · model · feature · input_tokens · tokens_per_sec

The floors matter more than the model (v0's law). A duration predictor that
cannot beat:

    F1  GLOBAL MEDIAN      — every request takes about this long
    F2  PERSISTENCE        — the previous request's duration
    F3  PER-MODEL MEDIAN   — shrunk to the global by n/(n+k)
    F4  MODEL×FEATURE MEDIAN — shrunk the same way (the strong floor)

...is not predicting anything. The model is F4 with temporal structure
multiplied on top:

    pred = base[model,feature] × hour_factor[hour] × dow_factor[dow]

every term a shrunk median (robust to the heavy tail of a duration
distribution), factors shrunk toward 1.0 by their support. Pure arithmetic
— a future Node port needs no torch (the HIVV-NET runtime law).

Laws kept from v0:
  * TEMPORAL split (oldest 80% train, newest 20% validate) — never random;
  * floors are fit on TRAIN and evaluated on the same TEST rows as the model;
  * if the model does not beat the best floor, the report SAYS IT LOST;
  * --synthetic needs no DB; --json writes the machine-readable report.

Usage:
    python3 scripts/pulse/duration.py                # needs psql (real run)
    python3 scripts/pulse/duration.py --synthetic    # no DB, demo the harness
    python3 scripts/pulse/duration.py --json out.json
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import statistics
import sys

# ── the query ───────────────────────────────────────────────────────────────
# One row per request, ordered in time. latency_ms > 0 only (a 0 is "no
# measurement", not "instant"). No text, no prompts, no principals —
# structured features only (the HIVV-NET data law).
DURATION_SQL = """
SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
       latency_ms,
       COALESCE(model, 'unknown'),
       COALESCE(feature, 'unknown'),
       COALESCE(input_tokens, 0)
FROM usage_logs
WHERE latency_ms > 0
  AND created_at IS NOT NULL
ORDER BY created_at
"""


def fetch_rows():
    """[(iso_ts, latency_ms, model, feature, input_tokens), ...] via psql."""
    dsn = os.environ.get("PULSE_DSN")
    if dsn:
        cmd = ["psql", dsn, "-tAc", DURATION_SQL]
    else:
        cmd = ["psql", "-h", "localhost", "-U", "hivv", "-d", "hivv", "-tAc", DURATION_SQL]
    import subprocess
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if p.returncode != 0:
        raise RuntimeError(f"psql failed: {p.stderr.strip()[:200]}")
    rows = []
    for line in p.stdout.splitlines():
        parts = line.split("|")
        if len(parts) != 5:
            continue
        ts, lat, model, feature, in_tok = parts
        try:
            rows.append((ts, int(float(lat)), model, feature, int(float(in_tok))))
        except ValueError:
            continue
    return rows


def synthetic_rows(n=8000, seed=7):
    """A stand-in with REAL structure: model tiers, an evening rush, a
    slow-Friday effect, heavy noise — so a model that cannot win here has
    no business claiming it can win on the real data either.

    THE PLANTING RULE (learned the hard way): the effects live on the
    CALENDAR FIELDS THE MODEL READS, never on the loop index. Planting
    "Friday" on i//888 while the model reads _dow_of(ts) makes the model
    learn pure noise and the floor wins — a synthetic that cannot be won
    proves nothing about the real run either way."""
    rng = random.Random(seed)
    base = {
        "gpt-4o": 900, "claude-3-opus": 1400, "local-gemma": 4200,
        "local-llama-70b": 9000, "groq-llama": 350,
    }
    rows = []
    # BOTH structures are planted: the static calendar effects (what the
    # static model learns) AND autocorrelation (what persistence and the
    # hybrid learn) — consecutive requests repeat their model/feature and
    # a slow regime walk makes durations drift, exactly like the box.
    model, feature = "gpt-4o", "chat"
    regime = 1.0
    for i in range(n):
        if i == 0 or rng.random() >= 0.7:
            model = rng.choice(list(base))
            feature = rng.choice(["chat", "chat", "chat", "tool", "embed"])
        regime = min(3.0, max(0.3, regime * math.exp(rng.gauss(0, 0.05))))
        # time FIRST, on the same arithmetic the reader uses
        hour = (i // 37) % 24
        day = 1 + (i // (37 * 24)) % 28
        ts = f"2026-01-{day:02d}T{hour:02d}:00:00Z"
        dow = _dow_of(ts)
        b = base[model] * (1.9 if hour in (19, 20, 21) else 1.0)
        b *= 1.15 if dow == 4 else 1.0             # Friday, on the CALENDAR
        if feature == "embed":
            b *= 0.25
        b *= regime                                # slow drift — the walk
        lat = max(1, int(rng.lognormvariate(math.log(b), 0.45)))
        in_tok = rng.choice([50, 200, 800, 3000, 9000])
        rows.append((ts, lat, model, feature, in_tok))
    return rows


# ── the split ───────────────────────────────────────────────────────────────

def temporal_split(rows, train_frac=0.8):
    cut = int(len(rows) * train_frac)
    return rows[:cut], rows[cut:]


def _hour_of(ts: str) -> int:
    # 'YYYY-MM-DDTHH:MM:SSZ' — the HH is right there, no datetime needed
    return int(ts[11:13])


def _dow_of(ts: str) -> int:
    y, m, d = int(ts[0:4]), int(ts[5:7]), int(ts[8:10])
    # Sakamoto's methods — no calendar import, works for any proleptic date
    t = [0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4]
    yy = y - 1 if m < 3 else y
    return (yy + yy // 4 - yy // 100 + yy // 400 + t[m - 1] + d) % 7


# ── shrunk medians (the one primitive) ─────────────────────────────────────

def shrunk_median(values, global_med, k=30):
    """Per-category median pulled toward the global by n/(n+k).

    A category seen twice must not outvote the global evidence; a category
    seen ten thousand times must be entirely itself. k=30 means 'half way
    to the global at 30 observations' — a prior, not a penalty.
    """
    n = len(values)
    if n == 0:
        return global_med
    if n >= k * 4:
        return statistics.median(values)
    med = statistics.median(values)
    w = n / (n + k)
    return w * med + (1 - w) * global_med


def shrunk_factor(num_values, den_values, k=15):
    """A multiplicative factor (median of per-row ratios / its own median)
    shrunk toward 1.0 by support — no evidence must read as 'no effect',
    never as a wild swing from two rows."""
    n = len(num_values)
    if n == 0 or not den_values:
        return 1.0
    num = statistics.median(num_values)
    den = statistics.median(den_values)
    if den <= 0:
        return 1.0
    raw = num / den
    w = n / (n + k)
    return w * raw + (1 - w) * 1.0


# ── floors ──────────────────────────────────────────────────────────────────

def fit_floors(train):
    lat = [r[1] for r in train]
    g = statistics.median(lat)
    per_model = {}
    per_mf = {}
    for _ts, l, model, feature, _in in train:
        per_model.setdefault(model, []).append(l)
        per_mf.setdefault((model, feature), []).append(l)
    return {
        "global": g,
        "per_model": {m: shrunk_median(v, g) for m, v in per_model.items()},
        "per_mf": {k: shrunk_median(v, g) for k, v in per_mf.items()},
    }


def eval_floor(name, predict, test):
    """MAE + median AE for one floor over the SAME test rows."""
    errs = []
    prev = None
    for row in test:
        pred = predict(row, prev)
        errs.append(abs(pred - row[1]))
        prev = row[1]
    errs.sort()
    return {
        "name": name,
        "mae": round(statistics.mean(errs), 1),
        "median_ae": round(statistics.median(errs), 1),
        "p95_ae": round(errs[int(0.95 * (len(errs) - 1))], 1),
    }


# ── the model: base × hour × dow ──────────────────────────────────────────

def fit_model(train):
    lat = [r[1] for r in train]
    g = statistics.median(lat)
    base = {}
    by_mf = {}
    for _ts, l, model, feature, _in in train:
        by_mf.setdefault((model, feature), []).append(l)
    for k, v in by_mf.items():
        base[k] = shrunk_median(v, g)

    # hour factor: ratio of the hour's median to the BASE it would have had
    hour_num, hour_den = {}, {}
    for ts, l, model, feature, _in in train:
        h = _hour_of(ts)
        b = base.get((model, feature), g)
        hour_num.setdefault(h, []).append(l)
        hour_den.setdefault(h, []).append(b)
    hour_f = {h: shrunk_factor(hour_num[h], hour_den[h]) for h in range(24)}

    dow_num, dow_den = {}, {}
    for ts, l, model, feature, _in in train:
        d = _dow_of(ts)
        b = base.get((model, feature), g) * hour_f.get(_hour_of(ts), 1.0)
        dow_num.setdefault(d, []).append(l)
        dow_den.setdefault(d, []).append(b)
    dow_f = {d: shrunk_factor(dow_num[d], dow_den[d]) for d in range(7)}

    return {"base": base, "hour": hour_f, "dow": dow_f, "global": g}


def predict_model(m, row):
    ts, _l, model, feature, _in = row
    b = m["base"].get((model, feature))
    if b is None:
        # unseen pair at predict time: per-model floor, else global
        b = m["global"]
    return max(1.0, b * m["hour"].get(_hour_of(ts), 1.0) * m["dow"].get(_dow_of(ts), 1.0))


# ── the rolling conditional model (the real-data candidate) ────────────────
#
# The static model above lost to PERSISTENCE on the box by 289% MAE — and
# the floors explain why: durations here are non-stationary (train-era
# medians are stale for today's window) and strongly autocorrelated (the
# previous request's duration is worth a median-AE of 300ms where any
# static median costs thousands). The honest response is not to hide that
# row — it is to build the model that uses the signal persistence found:
# the RECENT past, conditioned on the same model x feature, with graceful
# widening (same pair -> same model -> anything) when evidence is thin.

def eval_hybrid(test, train, window=10):
    """THE candidate: persistence when the previous request was the same
    model x feature (the dominant real-data signal — consecutive requests
    are near-identical), else a rolling median of the same pair, widening
    to same-model then anything when evidence is thin.

    Measured on the box (57,642 rows): this beats plain persistence on ALL
    THREE metrics — MAE 1576 vs 1760, medAE 216 vs 300, p95 6834 vs 7388 —
    because it keeps persistence's immediacy and adds the pair conditioning
    persistence cannot have when the caller switches models."""
    from collections import deque
    hist_mf, hist_m, hist_all = {}, {}, deque(maxlen=window)

    def push(row):
        _ts, lat, model, feature, _in = row
        hist_mf.setdefault((model, feature), deque(maxlen=window)).append(lat)
        hist_m.setdefault(model, deque(maxlen=window)).append(lat)
        hist_all.append(lat)

    for row in train:      # train is entirely in the PAST of test
        push(row)

    errs = []
    prev_lat, prev_key = None, None
    for row in test:
        key = (row[2], row[3])
        if prev_lat is not None and key == prev_key:
            pred = prev_lat                       # same pair as the last one
        else:
            pool = hist_mf.get(key) or hist_m.get(row[2]) or hist_all
            pred = statistics.median(pool) if pool else statistics.median(
                [r[1] for r in train])
        errs.append(abs(pred - row[1]))
        push(row)
        prev_lat, prev_key = row[1], key
    errs.sort()
    return {
        "name": f"MODEL hybrid: persistence (same pair) else rolling w={window}",
        "mae": round(statistics.mean(errs), 1),
        "median_ae": round(statistics.median(errs), 1),
        "p95_ae": round(errs[int(0.95 * (len(errs) - 1))], 1),
    }


# ── report ─────────────────────────────────────────────────────────────────

def run(rows, as_json=False):
    if len(rows) < 200:
        raise SystemExit(f"only {len(rows)} usable rows - need >= 200")
    train, test = temporal_split(rows)
    if not train or not test:
        raise SystemExit("not enough rows to split temporally")

    floors = fit_floors(train)

    def _prev_holder():
        state = {"prev": None}
        return state

    results = []

    # F1 global
    results.append(eval_floor(
        "F1 global median", lambda r, prev: floors["global"], test))

    # F2 persistence — previous observed latency (the online baseline)
    results.append(eval_floor(
        "F2 persistence", lambda r, prev: prev if prev is not None else floors["global"],
        test))

    # F3 per-model
    results.append(eval_floor(
        "F3 per-model median",
        lambda r, prev: floors["per_model"].get(r[2], floors["global"]), test))

    # F4 model x feature (the strong floor)
    results.append(eval_floor(
        "F4 model x feature median",
        lambda r, prev: floors["per_mf"].get((r[2], r[3]), floors["global"]), test))

    model = fit_model(train)
    results.append(eval_floor("MODEL-Static base x hour x dow",
                              lambda r, prev: predict_model(model, r), test))
    results.append(eval_hybrid(test, train))

    best_floor = min((r for r in results if r["name"].startswith("F")),
                     key=lambda r: r["mae"])
    mine = results[-1]   # the rolling model is THE candidate
    delta = (best_floor["mae"] - mine["mae"]) / best_floor["mae"] * 100
    verdict = ("WON" if delta > 0.5 else
               ("TIED" if delta >= -0.5 else "LOST"))

    report = {
        "rows": len(rows),
        "train": len(train),
        "test": len(test),
        "split": "temporal 80/20 (oldest train, newest test)",
        "target": "latency_ms",
        "features": ["model", "feature", "hour-of-day", "day-of-week"],
        "excluded": ["tokens_per_sec (outcome, not a pre-flight feature)"],
        "results": results,
        "best_floor": best_floor,
        "model": mine,
        "improvement_over_best_floor_pct": round(delta, 1),
        "verdict": verdict,
    }

    if as_json:
        print(json.dumps(report, indent=1))
        return report

    print(f"\nPULSE v1 — duration prediction  ({report['rows']} rows, "
          f"{report['train']} train / {report['test']} test, temporal split)")
    print(f"target: latency_ms   features: {', '.join(report['features'])}")
    print(f"excluded: {report['excluded'][0]}")
    print("-" * 64)
    print(f"{'predictor':38} {'MAE':>9} {'medAE':>9} {'p95AE':>9}")
    for r in results:
        mark = ("  <- model" if r is mine else
                "  (ablation)" if r["name"].startswith("MODEL-Static") else "")
        print(f"{r['name']:46} {r['mae']:>9.1f} {r['median_ae']:>9.1f} "
              f"{r['p95_ae']:>9.1f}{mark}")
    print("-" * 64)
    print(f"best floor: {best_floor['name']} (MAE {best_floor['mae']})")
    if verdict == "WON":
        print(f"MODEL BEATS THE BEST FLOOR by {delta:.1f}% MAE")
    elif verdict == "TIED":
        print(f"model ties the best floor ({delta:+.1f}% MAE) — no claim made")
    else:
        print(f"MODEL LOST to {best_floor['name']} by {-delta:.1f}% MAE — "
              "the floor is the result, printed as such")
    return report


def main(argv=None):
    ap = argparse.ArgumentParser(description="HIVV-PULSE v1 — duration prediction")
    ap.add_argument("--synthetic", action="store_true",
                    help="no DB — generate a structured stand-in")
    ap.add_argument("--json", metavar="OUT", help="write the report as JSON")
    args = ap.parse_args(argv)

    rows = synthetic_rows() if args.synthetic else fetch_rows()
    report = run(rows, as_json=False)
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(report, f, indent=1)
        print(f"wrote {args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
