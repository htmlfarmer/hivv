"""ml/hivv_pulse/gru.py — the lightweight tier: a small GRU a BEE runs itself.

PLAN §3/§5 (HIVV_PULSE_PLAN.md). The TCN and the floor serve the HUB
(materialized paths, hub data). This model exists for the bee that CANNOT
reach the hub: it keeps its own hourly ring in its own state dir, and
forecasts ITS OWN next-24h availability from a <50 KB artifact with
pure-stdlib inference — no torch on the bee, ever.

DESIGN — deliberately tiny (one artifact, one rollout, honest bands):
  input per step : [prev_online, sin(hour-of-week), cos(hour-of-week)]  → 3
  cell           : hand-rolled GRU (gate order z,r,n is OURS — torch.nn.GRU
                   orders them differently, and parity is easier to keep when
                   both sides run the SAME equations), hidden 16
  output         : sigmoid → P(online next hour)
  rollout        : autoregressive 24 steps (p feeds back as prev)
  bands          : per-horizon residual quantiles (p10/p90) from the temporal
                   validation window — the artifact carries them so the bee's
                   OFFLINE answer still has a band (law: bands or nothing)

PARITY LAW (pinned by test): the stdlib rollout in hivv-cli.py must match
this module's torch rollout to < 2e-3 — HIVV-NET's tower-parity law applied
to time. A bee's ring GAPS mean "I was down" → prev fills 0 on the bee; a
hub DARK hour means "unknown" → those samples are masked out of training
(the two are different truths and neither may teach the other).

Training data: series.json's per-bee `online` arrays (minutes/60 → fraction),
all bees flattened into one node-agnostic model — every bee feeds its OWN
lags at inference, so one artifact serves the whole hive.
"""

from __future__ import annotations

import json
import math
import os
import random
import time

try:                                  # optional by law (requirements-nn.txt)
    import torch
    import torch.nn as nn
    HAS_TORCH = True
except ImportError:                    # pragma: no cover
    torch = None
    nn = None
    HAS_TORCH = False

HIDDEN = 16
FEATURES = 3                           # prev, sin(how), cos(how)
HORIZON = 24                           # next-24h, the done-when
EPOCHS = 60
MAX_SAMPLES = 6_000                    # per-epoch budget: the cell is a python loop
                                   # (live 2026-11-29: 12k x 120 = 584s of the
                                   # 600s stage timeout, ~370us/sample-epoch)
LR = 1e-2
SEED = 7
MAX_BYTES = 50_000                     # the plan's <50 KB law
SCHEMA = "hivv-pulse.gru.v1"


def hour_of_week(epoch_ms: int) -> int:
    # the calendar law (identical to baselines.hour_of_week / hivv-pulse.js)
    eh = epoch_ms // 3_600_000
    return ((eh // 24 + 4) % 7) * 24 + (eh % 24)


def _cal_feats(epoch_ms: int) -> tuple[float, float]:
    ang = 2 * math.pi * hour_of_week(epoch_ms) / 168
    return math.sin(ang), math.cos(ang)


if HAS_TORCH:
    class GRUCell(nn.Module):
        """Gate order z, r, n — OUR order, hand-rolled so the stdlib port
        runs literally the same equations (no torch.nn.GRU guesswork)."""

        def __init__(self, inp: int = FEATURES, hid: int = HIDDEN):
            super().__init__()
            self.Wxz = nn.Parameter(torch.randn(inp, hid) * 0.1)
            self.Wxr = nn.Parameter(torch.randn(inp, hid) * 0.1)
            self.Wxn = nn.Parameter(torch.randn(inp, hid) * 0.1)
            self.Whz = nn.Parameter(torch.randn(hid, hid) * 0.1)
            self.Whr = nn.Parameter(torch.randn(hid, hid) * 0.1)
            self.Whn = nn.Parameter(torch.randn(hid, hid) * 0.1)
            self.bz = nn.Parameter(torch.zeros(hid))
            self.br = nn.Parameter(torch.zeros(hid))
            self.bn = nn.Parameter(torch.zeros(hid))

        def step(self, x, h):
            z = torch.sigmoid(x @ self.Wxz + h @ self.Whz + self.bz)
            r = torch.sigmoid(x @ self.Wxr + h @ self.Whr + self.br)
            n = torch.tanh(x @ self.Wxn + (r * h) @ self.Whn + self.bn)
            return (1 - z) * n + z * h

    class PulseGRU(nn.Module):
        def __init__(self):
            super().__init__()
            self.cell = GRUCell()
            self.out = nn.Linear(HIDDEN, 1)

        def forward_seq(self, xs, h0=None):
            """xs: (T, 3) → hidden states (T, H)"""
            h = torch.zeros(HIDDEN) if h0 is None else h0
            hs = []
            for t in range(xs.shape[0]):
                h = self.cell.step(xs[t], h)
                hs.append(h)
            return torch.stack(hs)


def _sigmoid(x: float) -> float:
    return 1.0 / (1.0 + math.exp(-x))


def _features(prev: float, epoch_ms: int) -> list[float]:
    s, c = _cal_feats(epoch_ms)
    return [prev, s, c]


def build_samples(series: dict, start_ms: int):
    """(xs, ys, mask, calendar_epochs) for ONE-STEP teacher forcing across
    every bee: sample at position t uses prev=online[t-1] → target online[t].
    Nulls (dark/pre-history) are MASKED — a hub outage never teaches 'down'."""
    xs, ys, mask, epochs = [], [], [], []
    for node in series["nodes"].values():
        online = node.get("online") or []
        for t in range(1, len(online)):
            prev_v, target = online[t - 1], online[t]
            epoch = start_ms + t * 3_600_000
            if prev_v is None or target is None:
                xs.append(_features(0.0, epoch))
                ys.append(0.0)
                mask.append(0.0)
            else:
                xs.append(_features(min(prev_v, 60) / 60.0, epoch))
                ys.append(min(target, 60) / 60.0)
                mask.append(1.0)
            epochs.append(epoch)
    return xs, ys, mask, epochs


def train_gru(series: dict, out_path: str | None = None,
              epochs: int | None = None, seed: int = SEED,
              val_frac: float = 0.2) -> dict | None:
    """Fit on the oldest (1-val_frac) of every bee's samples, band the rollout
    on the newest slice (temporal, law 4), write gru.json (atomic, <50 KB —
    a BIGGER artifact is a REFUSED artifact). Returns the record dict or None
    when torch is absent / there is nothing to learn."""
    if not HAS_TORCH:
        return None
    epochs = EPOCHS if epochs is None else epochs
    start_ms = series.get("start_ms")
    xs_l, ys_l, mask_l, epochs_l = build_samples(series, start_ms)
    n_orig = len(ys_l)
    # Bound the per-epoch cost: the cell runs as a PYTHON loop over samples
    # (a GRU is sequential — no C fast path like the TCN's conv), so the real
    # hive's 48k samples x 200 epochs blew past the 600s stage timeout, found
    # live 2026-11-29. Stride keeps prev->target transitions intact (prev is
    # read from the UNSTRIDED series inside build_samples) and still visits
    # every calendar cell across days.
    stride = max(1, n_orig // MAX_SAMPLES)
    if stride > 1:
        keep = list(range(0, n_orig, stride))
        xs_l = [xs_l[i] for i in keep]
        ys_l = [ys_l[i] for i in keep]
        mask_l = [mask_l[i] for i in keep]
        epochs_l = [epochs_l[i] for i in keep]
    n = len(ys_l)
    split_orig = int(n_orig * (1 - val_frac))   # bands sample the UNSTRIDED span
    n_train = int(n * (1 - val_frac))
    if n_train < 500 or sum(mask_l) < 200:
        return None

    torch.manual_seed(seed)
    random.seed(seed)

    X = torch.tensor(xs_l, dtype=torch.float32)
    Y = torch.tensor(ys_l, dtype=torch.float32)
    M = torch.tensor(mask_l, dtype=torch.float32)

    model = PulseGRU()
    opt = torch.optim.Adam(model.parameters(), lr=LR)

    def loss_over(lo: int, hi: int):
        hs = model.forward_seq(X[lo:hi])
        p = torch.sigmoid(model.out(hs).squeeze(-1))
        bce = torch.nn.functional.binary_cross_entropy(
            p, Y[lo:hi], reduction='none')
        m = M[lo:hi]
        return (bce * m).sum() / m.sum().clamp(min=1.0), p

    for _ in range(epochs):
        opt.zero_grad()
        loss, _ = loss_over(0, n_train)
        loss.backward()
        opt.step()

    # validation: ONE-STEP error for the record + ROLLOUT bands per horizon
    with torch.no_grad():
        val_loss, p_val = loss_over(n_train, n)
        val_bce = float(val_loss)
        # per-position one-step Brier for the record
        vm = M[n_train:]
        brier = float((((p_val - Y[n_train:]) ** 2) * vm).sum()
                      / vm.sum().clamp(min=1.0))

    bands = _rollout_bands(model, series, start_ms, split_orig, val_frac)

    # ---- serialize (pure lists — the stdlib port reads exactly this) -------
    sd = {k: v.detach().tolist() for k, v in model.state_dict().items()}
    artifact = {
        "schema": SCHEMA,
        "trained_at_ms": int(time.time() * 1000),
        "series_hash": series.get("series_hash"),
        "hidden": HIDDEN,
        "features": FEATURES,
        "horizon": HORIZON,
        "calendar": "hour_of_week sin/cos (Sunday=0 UTC, epoch arithmetic)",
        "weights": {
            "Wxz": sd["cell.Wxz"], "Wxr": sd["cell.Wxr"], "Wxn": sd["cell.Wxn"],
            "Whz": sd["cell.Whz"], "Whr": sd["cell.Whr"], "Whn": sd["cell.Whn"],
            "bz": sd["cell.bz"], "br": sd["cell.br"], "bn": sd["cell.bn"],
            "Wo": sd["out.weight"][0], "bo": sd["out.bias"][0],
        },
        "bands": bands,
        "meta": {
            "bees": len(series.get("nodes") or {}),
            "samples": n, "train": n_train, "epochs": epochs, "seed": seed,
            "stride": stride, "samples_before_stride": n_orig,
            "val_bce": round(val_bce, 5), "val_brier": round(brier, 5),
            "note": "node-agnostic: every bee feeds its OWN lags at inference",
        },
    }

    blob = json.dumps(artifact, ensure_ascii=False, allow_nan=False)
    size = len(blob.encode("utf-8"))
    if size > MAX_BYTES:
        return {"trained": False,
                "skipped": f"artifact {size}B exceeds the {MAX_BYTES}B law"}
    if out_path:
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        tmp = out_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(blob)
        os.replace(tmp, out_path)

    return {"trained": True, "bytes": size, "hidden": HIDDEN,
            "epochs": epochs, "val_bce": round(val_bce, 5),
            "val_brier": round(brier, 5), "samples": n,
            "bands": "per-horizon p10/p90", "path": out_path}


def reference_rollout(art: dict, prev0: float, epoch_ms: int,
                      steps: int = HORIZON) -> list[float]:
    """Torch rollout rebuilt from the ARTIFACT's weights — the parity test's
    reference: hivv-cli.py's stdlib rollout must match this to < 2e-3."""
    if not HAS_TORCH:
        raise RuntimeError("torch absent — no reference rollout")
    W = art["weights"]
    hid = int(art.get("hidden", HIDDEN))
    g = {k: torch.tensor(W[k], dtype=torch.float32)
         for k in ("Wxz", "Wxr", "Wxn", "Whz", "Whr", "Whn",
                   "bz", "br", "bn", "Wo")}
    bo = torch.tensor(float(W["bo"]), dtype=torch.float32)
    h = torch.zeros(hid)
    prev = float(prev0)
    out = []
    with torch.no_grad():
        for k in range(steps):
            epoch = epoch_ms + k * 3_600_000
            ang = 2 * math.pi * hour_of_week(epoch) / 168
            x = torch.tensor([prev, math.sin(ang), math.cos(ang)],
                             dtype=torch.float32)
            z = torch.sigmoid(x @ g["Wxz"] + h @ g["Whz"] + g["bz"])
            r = torch.sigmoid(x @ g["Wxr"] + h @ g["Whr"] + g["br"])
            n = torch.tanh(x @ g["Wxn"] + (r * h) @ g["Whn"] + g["bn"])
            h = (1 - z) * n + z * h
            p = float(torch.sigmoid(g["Wo"] @ h + bo).item())
            out.append(p)
            prev = p
    return out


def _rollout_bands(model, series: dict, start_ms: int, split: int,
                   val_frac: float) -> dict:
    """Per-horizon residual quantiles of the 24-step rollout on the temporal
    validation window — the artifact's offline band (law: bands or nothing)."""
    xs_l, ys_l, mask_l, epochs_l = build_samples(series, start_ms)
    per_h: dict[int, list[float]] = {h: [] for h in range(1, HORIZON + 1)}
    step = max(1, int((len(ys_l) - split) / 40))     # sample start positions
    with torch.no_grad():
        for start in range(split + 1, len(ys_l), step):
            if mask_l[start] != 1.0 or mask_l[start - 1] != 1.0:
                continue
            # First step predicts position 'start' from prev = online[start-1]
            # (the ys at start-1) — xs[start-1][0] would be online[start-2],
            # one position too early; the calendar epoch belongs to the TARGET.
            prev = ys_l[start - 1]
            epoch0 = epochs_l[start - 1]
            h = torch.zeros(HIDDEN)
            ok = True
            for k in range(1, HORIZON + 1):
                if start + k - 1 >= len(ys_l):
                    break
                tgt_epoch = epoch0 + k * 3_600_000
                x = torch.tensor(_features(prev, tgt_epoch),
                                 dtype=torch.float32)
                h = model.cell.step(x, h)
                p = float(torch.sigmoid(model.out(h)).item())
                if mask_l[start + k - 1] == 1.0:
                    per_h[k].append(ys_l[start + k - 1] - p)
                prev = p
    p10, p90 = [], []
    for k in range(1, HORIZON + 1):
        rs = sorted(per_h[k])
        if len(rs) >= 5:
            p10.append(round(rs[int(0.10 * (len(rs) - 1))], 4))
            p90.append(round(rs[int(0.90 * (len(rs) - 1))], 4))
        else:
            # pooled fallback (the floor's band law): too few at this horizon
            all_r = sorted(r for v in per_h.values() for r in v)
            p10.append(round(all_r[int(0.10 * (len(all_r) - 1))], 4)
                         if all_r else 0.0)
            p90.append(round(all_r[int(0.90 * (len(all_r) - 1))], 4)
                         if all_r else 0.0)
    return {"p10": p10, "p90": p90}
