#!/usr/bin/env python3
"""
HIVV-PULSE v0 — "predict what the network will need before it needs it."

Priority 4 of Asher's roadmap. The one honest question v0 answers:

    Given everything we have already recorded about a home, can we beat
    the two dumbest possible predictors of "will it be online next hour"?

Data (verified on the box before writing this, not assumed):

    hivv_honey_events WHERE kind='online_minute'
      249,796 events / 65 days / per-node minute-level presence.
      Honey already mints one event per minute a bee is online, so the
      network has been recording its own presence time series all along.

The two baselines matter more than the model. A presence predictor that
cannot beat:

    1. PERSISTENCE  — it is online now, so it will be online in an hour
    2. CLIMATOLOGY  — it is usually online at this hour on this weekday

...is measuring autocorrelation and calling it intelligence. Honey minutes
come in contiguous runs, so persistence is a *strong* baseline and beating
it is the actual result.

Layout deliberately mirrors what HIVV-NET proved:
  * TEMPORAL split (oldest 80% train, newest 20% validate) — never random,
    or the model reads the future;
  * no raw text, no prompts — structured features only;
  * pure arithmetic at inference, so a future Node port needs no torch.

Usage:
    python3 scripts/pulse/pulse.py                 # needs psql (the real run)
    python3 scripts/pulse/pulse.py --synthetic      # no DB, demo the harness
    python3 scripts/pulse/pulse.py --json out.json
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import statistics
import subprocess
import sys
import time

# ── the query ───────────────────────────────────────────────────────────────
# Hourly presence: how many of the 60 minutes in each (node, hour) the bee
# was online. Aggregating HERE keeps the raw 250k-event table out of Python.
HOURLY_SQL = """
SELECT node_id,
       date_trunc('hour', created_at) AS hr,
       count(*) AS online_minutes
FROM hivv_honey_events
WHERE kind = 'online_minute'
GROUP BY 1, 2
ORDER BY 1, 2;
"""


def fetch_hourly(dsn: str = "") -> list:
    """[(node, hour_epoch, minutes_online_0_60), ...] via psql, no ORM."""
    cmd = ["psql", "-h", "localhost", "-U", "hivv", "-d", "hivv",
           "-tAc", HOURLY_SQL]
    if dsn:
        cmd = ["psql", dsn, "-tAc", HOURLY_SQL]
    out = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if out.returncode != 0:
        raise RuntimeError(f"psql failed: {out.stderr.strip()[:200]}")
    rows = []
    for line in out.stdout.splitlines():
        parts = line.split("|")
        if len(parts) != 3:
            continue
        node, hr, mins = parts
        # '2026-11-28 21:00:00-08' -> epoch seconds (best-effort, local tz)
        rows.append((node, _parse_hour(hr), int(mins)))
    return rows


def _parse_hour(s: str) -> int:
    from datetime import datetime
    s = s.strip()
    for fmt in ("%Y-%m-%d %H:%M:%S%z", "%Y-%m-%d %H:%M:%S",
                "%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%S"):
        try:
            return int(datetime.strptime(s[:19] + (s[19:] or ""), fmt)
                       .timestamp())
        except ValueError:
            continue
    try:
        return int(datetime.fromisoformat(s).timestamp())
    except ValueError:
        return 0


# ── synthetic stand-in (no DB) ──────────────────────────────────────────────
def synthetic(rows: int = 4000, seed: int = 7) -> list:
    """Two homes with opposite rhythms, plus noise — so the harness proves
    it can FIND a pattern, not merely report one."""
    rng = random.Random(seed)
    out = []
    hour = 3600
    t0 = 1_700_000_000
    for node, phase, duty in (("alpha", 0, 0.85), ("beta", 12, 0.35)):
        for i in range(rows):
            hr = t0 + i * hour
            h = ((hr // hour) + phase) % 24
            # busy 08-21 for alpha, busy 20-04 for beta — opposite rhythms
            busy = (8 <= h <= 21) if node == "alpha" else (h >= 20 or h <= 4)
            base = duty if busy else (1 - duty)
            p = min(0.98, max(0.02, base + rng.uniform(-0.12, 0.12)))
            mins = 60 if rng.random() < p else 0
            if rng.random() < 0.15:          # partial-hour churn
                mins = max(0, min(60, mins + rng.randint(-25, 25)))
            out.append((node, hr, mins))
    return out


# ── features ────────────────────────────────────────────────────────────────
HOUR = 3600
LOOKBACKS = (1, 6, 24)          # hours


def build_examples(rows: list, min_hours: int = 24):
    """One example per (node, hour) AFTER the lookback window.

    Label = fraction of the NEXT hour the bee was online (>0 counts as
    available for scheduling — the question a scheduler actually asks).
    """
    by_node: dict = {}
    for node, hr, mins in rows:
        by_node.setdefault(node, {})[hr] = mins

    # NODES FIRST, rows SECOND. The one-hot has to be the same width for
    # every example; deriving it while the node list was still growing made
    # each home's earliest rows shorter than its later ones — ragged input
    # sklearn cannot align, and it fails silently into garbage.
    nodes = sorted(
        node for node, series in by_node.items()
        if len(series) >= min_hours
        and sorted(series)[-1] - sorted(series)[0]
        >= (max(LOOKBACKS) + 2) * HOUR
    )
    X, y, meta, nidx = [], [], [], []
    for node in nodes:
        series = by_node[node]
        hours = sorted(series)
        span = hours[-1] - hours[0]
        if span < (max(LOOKBACKS) + 2) * HOUR:
            continue
        ni = nodes.index(node)
        # DENSE GRID. The SQL is a GROUP BY hour, so it only emits hours
        # that actually had >= 1 presence event — an hour a home was
        # OFFLINE is not a row at all. Iterating the present hours
        # therefore sampled a dataset that was 99.1% positive: every
        # predictor, including a constant one, tied at F1 0.982, and the
        # question PULSE exists to answer (when is this home offline) was
        # never once asked. Materialise every hour in the observed span
        # with 0 minutes for the missing ones, and the negatives appear.
        dense = {}
        t = hours[0]
        while t <= hours[-1]:
            dense[t] = series.get(t, 0)
            t += HOUR
        #
        # TWO FEATURES PERSISTENCE CANNOT SEE:
        #   streak_hours     how long this run of being online has lasted
        #   hours_since_off  how long since it was last down
        # Presence is autocorrelated, so "online now" is a near-perfect
        # predictor by itself — beating it needs the STATE of the run, not
        # just its existence. A bee 40 hours into a streak at 03:00 is not
        # the same risk as one that came up five minutes ago.
        streak, since_off = {}, {}
        run, last_down = 0, None
        for t in sorted(dense):
            run = run + 1 if dense[t] > 0 else 0
            streak[t] = run
            if dense[t] == 0:
                last_down = t
            since_off[t] = 0.0 if last_down is None else \
                min((t - last_down) / HOUR, 96.0)
        for hr in sorted(dense):
            if hr - max(LOOKBACKS) * HOUR < hours[0]:
                continue
            nxt = hr + HOUR
            if nxt > hours[-1]:
                continue
            label = 1 if dense.get(nxt, 0) > 0 else 0
            from datetime import datetime
            dt = datetime.fromtimestamp(hr)
            feats = [
                math.sin(2 * math.pi * dt.hour / 24),
                math.cos(2 * math.pi * dt.hour / 24),
                math.sin(2 * math.pi * dt.weekday() / 7),
                math.cos(2 * math.pi * dt.weekday() / 7),
                dt.hour / 24.0,
                dt.weekday() / 6.0,
                1.0 if dt.weekday() >= 5 else 0.0,
            ]
            # presence fraction over each lookback window (the persistence
            # signal, made numeric instead of being the whole answer)
            for lb in LOOKBACKS:
                # dense, not series: a missing hour is an OFFLINE hour
                # (0), not an unknown to be dropped from the denominator
                window = [dense.get(hr - k * HOUR, 0)
                          for k in range(1, lb + 1)]
                feats.append(sum(1 for v in window if v > 0) / len(window))
            feats.append(1.0 if dense.get(hr, 0) > 0 else 0.0)  # online NOW
            feats.append(min(streak.get(hr, 0), 96) / 96.0)
            feats.append(since_off.get(hr, 0.0) / 96.0)
            # NODE IDENTITY, added after v0 lost to climatology for a
            # structural reason: climatology gets (node, hour-of-day) for
            # free, while one shared coefficient set had to fit homes with
            # OPPOSITE rhythms. Node one-hot gives the intercept; the
            # node x hour interactions give each home its own rhythm.
            # A home never seen in training encodes as all-zero -> falls
            # back to the global shape, which is the cold-start law.
            onehot = [1.0 if k == ni else 0.0 for k in range(len(nodes))]
            feats.extend(onehot)
            feats.extend(c * h for c in onehot for h in
                         (feats[0], feats[1]))   # node x sin/cos hour
            X.append(feats)
            y.append(label)
            meta.append((node, hr))
            nidx.append(ni)
    return X, y, meta, nidx, nodes


BASE_FEAT_NAMES = (["sin_hour", "cos_hour", "sin_dow", "cos_dow", "hour",
                    "dow", "weekend"]
                   + [f"online_frac_{lb}h" for lb in LOOKBACKS]
                   + ["online_now", "streak_hours", "hours_since_off"])


def feat_names(nodes: list) -> list:
    """BASE + node one-hot + node x {sin,cos}_hour — matches the vector."""
    return (BASE_FEAT_NAMES
            + [f"node:{n}" for n in nodes]
            + [f"node:{n}*{h}" for n in nodes for h in ("sin_hour",
                                                        "cos_hour")])


# ── baselines (the whole point) ─────────────────────────────────────────────
ONLINE_NOW_IDX = BASE_FEAT_NAMES.index("online_now")

def persistence_pred(X, y):
    # It is online now -> it will be online next hour.
    #
    # Indexed BY NAME, not by -1: node one-hot and the node x hour
    # interactions were appended after online_now, so the last column
    # stopped BEING online_now and this floor silently started predicting
    # off an interaction term (F1 fell 0.657 -> 0.306). A broken baseline
    # makes every comparison above it meaningless, so index by name.
    return [int(round(r[ONLINE_NOW_IDX])) for r in X]


def climatology_pred(X, y, meta, train_idx):
    """Mean presence for (node, hour-of-day), learned on TRAIN only.

    train_idx must be the temporal train INDICES, not range(cut): examples
    are built node-major (all of home A, then all of home B), so the first
    rows of the array are not the oldest. Training on range(cut) fit the
    first home's history and then scored every home with it.
    """
    from collections import defaultdict
    hits = defaultdict(lambda: [0, 0])
    for i in train_idx:
        node, hr = meta[i]
        key = (node, int(hr // HOUR) % 24)
        hits[key][0] += y[i]
        hits[key][1] += 1
    global_rate = (sum(y[i] for i in train_idx)
                   / max(1, len(train_idx)))
    preds = []
    for node, hr in meta:
        key = (node, int(hr // HOUR) % 24)
        s = hits.get(key)
        preds.append(int((s[0] / s[1]) >= 0.5) if s and s[1] >= 3
                     else int(global_rate >= 0.5))
    return preds


# ── metrics ─────────────────────────────────────────────────────────────────
def score(y_true, y_pred):
    tp = sum(1 for a, b in zip(y_true, y_pred) if a == 1 and b == 1)
    fp = sum(1 for a, b in zip(y_true, y_pred) if a == 0 and b == 1)
    fn = sum(1 for a, b in zip(y_true, y_pred) if a == 1 and b == 0)
    tn = sum(1 for a, b in zip(y_true, y_pred) if a == 0 and b == 0)
    prec = tp / (tp + fp) if tp + fp else 0.0
    rec = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
    acc = (tp + tn) / max(1, len(y_true))
    return {"acc": round(acc, 4), "f1": round(f1, 4),
            "precision": round(prec, 4), "recall": round(rec, 4),
            "n": len(y_true), "n_pos": sum(y_true)}


def auc(y_true, scores):
    pos = [s for s, t in zip(scores, y_true) if t == 1]
    neg = [s for s, t in zip(scores, y_true) if t == 0]
    if not pos or not neg:
        return None
    wins = sum(1.0 if p > n else 0.5 if p == n else 0.0
               for p in pos for n in neg)
    return round(wins / (len(pos) * len(neg)), 4)


def latency(fn, items, iters=300, warm=30):
    for i in range(warm):
        fn(items[i % len(items)])
    s = []
    for i in range(iters):
        t = items[i % len(items)]
        t0 = time.perf_counter()
        fn(t)
        s.append((time.perf_counter() - t0) * 1000.0)
    s.sort()
    return {"p50_ms": round(statistics.median(s), 5),
            "p95_ms": round(s[int(len(s) * 0.95) - 1], 5)}


def main():
    ap = argparse.ArgumentParser(description="HIVV-PULSE v0 presence predictor")
    ap.add_argument("--synthetic", action="store_true",
                    help="no DB — generate two homes with opposite rhythms")
    ap.add_argument("--rows", type=int, default=4000)
    ap.add_argument("--json", default=None)
    ap.add_argument("--model", default="logreg",
                    choices=["logreg", "mlp", "none"])
    args = ap.parse_args()

    rows = synthetic(args.rows) if args.synthetic else fetch_hourly()
    nodes = sorted({r[0] for r in rows})
    print(f"presence rows: {len(rows)}  ·  homes: {len(nodes)}  "
          f"({', '.join(nodes[:6])}{'…' if len(nodes) > 6 else ''})")

    X, y, meta, nidx, node_list = build_examples(rows)
    NAMES = feat_names(node_list)
    if len(X) < 200:
        print("not enough history to train — need >= 200 examples",
              file=sys.stderr)
        return 1
    print(f"examples: {len(X)}  ·  positive rate: {sum(y)/len(y):.3f}  "
          f"·  features: {len(NAMES)}")

    # TEMPORAL split, oldest 80% -> train (the HIVV-NET law)
    order = sorted(range(len(X)), key=lambda i: meta[i][1])
    cut = int(len(order) * 0.8)
    tr, te = order[:cut], order[cut:]
    Xtr = [X[i] for i in tr]; ytr = [y[i] for i in tr]
    Xte = [X[i] for i in te]; yte = [y[i] for i in te]
    mte = [meta[i] for i in te]
    print(f"split: temporal 80/20  ·  train {len(tr)}  ·  test {len(te)}")

    results = {}

    # ── the floors ──
    pers = [int(round(X[i][ONLINE_NOW_IDX])) for i in te]
    results["persistence"] = score(yte, pers)

    clim_full = climatology_pred(X, y, meta, tr)
    clim = [clim_full[i] for i in te]
    results["climatology"] = score(yte, clim)

    # ── the model ──
    if args.model != "none":
        try:
            from sklearn.linear_model import LogisticRegression
            from sklearn.neural_network import MLPClassifier
        except ImportError:
            print("sklearn missing — baselines only", file=sys.stderr)
        else:
            if args.model == "logreg":
                m = LogisticRegression(max_iter=1000)
            else:
                m = MLPClassifier(hidden_layer_sizes=(32,), max_iter=300,
                                  early_stopping=True, random_state=0)
            # THRESHOLD chosen on a temporal validation tail carved from
            # TRAIN ONLY. AUC 0.97 while F1 sits below a dumb floor says
            # the scores are good and the CUT is wrong: with 82.7% of
            # hours positive, 0.5 is not obviously the right line.
            # Tuning on the test set would read the answer, so the tail
            # comes from the training window and the model is then refit
            # on ALL of train before it ever sees the test.
            # THRESHOLD: plain 0.5, deliberately. Three measurements on
            # the real hive, kept as a lab note so nobody repeats them:
            #
            #   default 0.5                    F1 0.953
            #   tuned on val tail, model refit F1 0.948   (threshold tuned
            #                                            under a DIFFERENT
            #                                            model — a bug)
            #   tuned on val tail, same model  F1 0.942   (correct, and
            #                                            still worse)
            #   persistence floor              F1 0.959   <- champion
            #
            # Threshold tuning HURTS here: the validation tail is a
            # different regime from the test window, so the cut we pick
            # there does not transfer. A knob that only ever makes the
            # result worse does not get shipped — it gets written down.
            thr = 0.5
            t0 = time.perf_counter()
            m.fit(Xtr, ytr)
            train_s = time.perf_counter() - t0
            if hasattr(m, "predict_proba"):
                proba = m.predict_proba(Xte)[:, 1]
            else:
                proba = m.decision_function(Xte)
            pred = [int(p >= thr) for p in proba]
            results[f"pulse-{args.model}"] = score(yte, pred)
            results[f"pulse-{args.model}"]["auc"] = auc(yte, list(proba))
            results[f"pulse-{args.model}"]["threshold"] = round(thr, 2)
            results[f"pulse-{args.model}"]["train_s"] = round(train_s, 3)
            results[f"pulse-{args.model}"]["latency"] = latency(
                lambda r: m.predict([r]), Xte)
            if args.model == "logreg" and hasattr(m, "coef_"):
                pairs = sorted(zip(NAMES, m.coef_[0]),
                               key=lambda kv: -abs(kv[1]))
                results[f"pulse-{args.model}"]["top_features"] = [
                    (k, round(v, 4)) for k, v in pairs[:5]]

    # ── report ──
    print()
    print("=" * 74)
    print(f"{'predictor':<22}{'acc':>8}{'f1':>8}{'precision':>11}"
          f"{'recall':>8}{'auc':>8}")
    print("-" * 74)
    for name, s in results.items():
        print(f"{name:<22}{s['acc']:>8.3f}{s['f1']:>8.3f}"
              f"{s['precision']:>11.3f}{s['recall']:>8.3f}"
              f"{(s.get('auc') if s.get('auc') is not None else 0):>8.3f}")
    print("=" * 74)

    base = max(results.get("persistence", {}).get("f1", 0),
               results.get("climatology", {}).get("f1", 0))
    best = None
    for k in results:
        if k.startswith("pulse-"):
            if best is None or results[k]["f1"] > results[best]["f1"]:
                best = k
    if best:
        gain = results[best]["f1"] - base
        verdict = "BEATS both baselines" if gain > 0 else                   "does NOT beat the baselines — report it honestly"
        print(f"\n{best} vs best baseline: "
              f"{results[best]['f1']:.3f} vs {base:.3f} "
              f"({gain:+.3f}) -> {verdict}")
        if results[best].get("latency"):
            lat = results[best]["latency"]
            print(f"inference: p50 {lat['p50_ms']:.3f} ms  "
                  f"p95 {lat['p95_ms']:.3f} ms")
        if results[best].get("top_features"):
            print("what it learned:")
            for k, v in results[best]["top_features"]:
                print(f"    {k:<18} {v:+.4f}")

    if args.json:
        with open(args.json, "w") as f:
            json.dump({"rows": len(rows), "examples": len(X),
                       "nodes": nodes, "results": results}, f, indent=2)
        print(f"\nwrote {args.json}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
