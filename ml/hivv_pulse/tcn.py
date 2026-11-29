"""ml/pulse/tcn.py — the ceiling: a temporal convolutional network (torch).

PLAN §3/§4 (HIVV_PULSE_PLAN.md): dilated causal convs, kernel 3, dilations
1..64 → receptive field 255 hours ≈ 10.6 days (a full week plus margin),
hand-rolled in pure torch the way the GraphSAGE trunk was — no attention
surface, no new dependencies beyond requirements-nn.txt (nothing installs it;
when torch is absent this module reports HAS_TORCH = False and the floor
ships alone, which is a NORMAL outcome, not a failure).

THE NO-LEAKAGE CONVENTION (pinned by tests)
    model input at index s carries y[s] (scaled, nulls → 0 + a mask channel)
    model output at index s predicts the NEXT position, y[s+1] — so the
    causal stack never sees the value it is predicting. Calendar features
    (hour-of-week sin/cos) are keyed to the TARGET position: clock knowledge
    is not leakage, it is what makes weekly seasonality learnable.

THE GATE (beat-the-floor law)
    the TCN is evaluated the way it is SERVED — a rollout over the temporal
    test window — and must land at ≤ 0.98 × floor_mae (seasonal-naive) to be
    exported. Losing to "same hour last week" is a recorded outcome
    (tcn_rejected), never a crash and never a silent pass.
"""

from __future__ import annotations

import math
import os
import random

try:                                  # optional by law — a clone runs without it
    import torch
    import torch.nn as nn
    HAS_TORCH = True
except ImportError:                    # pragma: no cover - exercised on torch-less boxes
    torch = None
    nn = None
    HAS_TORCH = False

LAGS = 255                 # receptive field: 1 + 2·(1+2+4+8+16+32+64)
CHANNELS = 32
KERNEL = 3
DILATIONS = (1, 2, 4, 8, 16, 32, 64)
QUANTILES = (0.1, 0.5, 0.9)
EPOCHS = 300
LR = 1e-3
SEED = 7
BEAT_MARGIN = 0.98         # must be 2% better than the floor to export


def _hour_of_week(epoch_ms: int) -> int:
    # the calendar law — identical to baselines.hour_of_week (parity by
    # construction: epoch arithmetic only)
    eh = epoch_ms // 3_600_000
    return ((eh // 24 + 4) % 7) * 24 + (eh % 24)


if HAS_TORCH:
    class _CausalConv(nn.Module):
        def __init__(self, in_ch: int, out_ch: int, dilation: int):
            super().__init__()
            self.left_pad = (KERNEL - 1) * dilation
            self.conv = nn.Conv1d(in_ch, out_ch, KERNEL, dilation=dilation)

        def forward(self, x):                     # (B, C, T) → (B, C', T)
            if self.left_pad:
                x = nn.functional.pad(x, (self.left_pad, 0))
            return self.conv(x)

    class _ResBlock(nn.Module):
        def __init__(self, ch: int, dilation: int):
            super().__init__()
            self.c1 = _CausalConv(ch, ch, dilation)
            self.c2 = _CausalConv(ch, ch, dilation)

        def forward(self, x):
            y = torch.relu(self.c1(x))
            y = self.c2(y)
            return torch.relu(x + y)

    class PulseTCN(nn.Module):
        """(B, in_ch, T) → (B, 3, T): p10/p50/p90 logits for the NEXT position."""

        def __init__(self, in_ch: int = 4):   # values · mask · sin · cos
            super().__init__()
            self.stem = _CausalConv(in_ch, CHANNELS, 1)
            self.blocks = nn.ModuleList(
                _ResBlock(CHANNELS, d) for d in DILATIONS)
            self.head = nn.Conv1d(CHANNELS, len(QUANTILES), 1)

        def forward(self, x):
            y = self.stem(x)
            for b in self.blocks:
                y = b(y)
            return self.head(y)


def _scale_params(y: list, upto: int) -> tuple[float, float]:
    vals = [v for v in y[:upto] if v is not None and math.isfinite(v)]
    if not vals:
        return 0.0, 1.0
    mean = sum(vals) / len(vals)
    var = sum((v - mean) ** 2 for v in vals) / len(vals)
    std = math.sqrt(var) or 1.0
    return mean, std


def build_tensors(y: list, start_ms: int, mean: float, std: float):
    """Input scaffolding for every position s: scaled value (null→0) + mask
    + calendar sin/cos keyed to the TARGET position s+1 (clock knowledge is
    not leakage — output[s] predicts y[s+1] from inputs ≤ s). Returns four
    plain lists of length n."""
    n = len(y)
    vals, masks, sins, coss = [], [], [], []
    for s in range(n):
        v = y[s]
        measured = v is not None and math.isfinite(v)
        vals.append(((v - mean) / std) if measured else 0.0)
        masks.append(1.0 if measured else 0.0)
        target_ms = start_ms + (s + 1) * 3_600_000   # output[s] predicts s+1
        how = _hour_of_week(target_ms)
        ang = 2 * math.pi * how / 168
        sins.append(math.sin(ang))
        coss.append(math.cos(ang))
    return vals, masks, sins, coss


def _sequences(vals, masks, sins, coss):
    """Four input channels — values, mask, hour-of-week sin/cos. Day-of-week
    is implied by the 168-hour cycle, so four suffice (documented choice,
    not an omission)."""
    return torch.tensor([vals, masks, sins, coss],
                        dtype=torch.float32).unsqueeze(0)


def _pinball_loss(pred, target, mask):
    """pred (1,3,T) logits→quantiles · target (T,) scaled · mask (T,)."""
    q = torch.tensor(QUANTILES, dtype=torch.float32).view(1, 3, 1)
    err = target.view(1, 1, -1) - pred
    loss = torch.maximum(q * err, (q - 1) * err)    # pinball
    m = mask.view(1, 1, -1)
    denom = m.sum().clamp(min=1.0)
    return (loss * m).sum() / denom


def train_tcn(y: list, start_ms: int, epochs: int | None = None,
              seed: int = SEED, checkpoint_path: str | None = None,
              upto: int | None = None) -> dict | None:
    """Fit on positions [0, upto) (default: the whole series), evaluate
    nothing here — the caller rolls out on its own temporal window.

    Returns {state, mean, std, epochs, loss_first, loss_best} or None when
    torch is absent / the series is too short / nothing is measured."""
    if not HAS_TORCH:
        return None
    epochs = EPOCHS if epochs is None else epochs   # runtime attr: tests pin it
    upto = len(y) if upto is None else upto
    if upto <= LAGS + 24:
        return None
    measured = sum(1 for v in y[:upto]
                   if v is not None and math.isfinite(v))
    if measured < LAGS:
        return None

    torch.manual_seed(seed)
    random.seed(seed)

    mean, std = _scale_params(y, upto)
    vals, masks, sins, coss = build_tensors(y, start_ms, mean, std)
    x = _sequences(vals, masks, sins, coss)

    # targets: output[s] predicts y[s+1] → train s in [LAGS-1, upto-2]
    target_vals = []
    target_mask = []
    for s in range(LAGS - 1, upto - 1):
        v = y[s + 1]
        ok = v is not None and math.isfinite(v)
        target_vals.append(((v - mean) / std) if ok else 0.0)
        target_mask.append(1.0 if ok else 0.0)
    if sum(target_mask) < 48:
        return None
    target = torch.tensor(target_vals, dtype=torch.float32)
    tmask = torch.tensor(target_mask, dtype=torch.float32)

    model = PulseTCN()
    opt = torch.optim.Adam(model.parameters(), lr=LR)
    loss_first = loss_best = None
    for _ in range(epochs):
        opt.zero_grad()
        pred = model(x)[:, :, LAGS - 1:upto - 1]
        loss = _pinball_loss(pred, target, tmask)
        loss.backward()
        opt.step()
        val = float(loss.detach())
        if loss_first is None:
            loss_first = val
        loss_best = val if loss_best is None else min(loss_best, val)

    out = {"state": {k: v.detach().tolist() for k, v in model.state_dict().items()},
           "mean": mean, "std": std, "epochs": epochs, "seed": seed,
           "loss_first": round(loss_first, 6), "loss_best": round(loss_best, 6)}
    if checkpoint_path:
        os.makedirs(os.path.dirname(checkpoint_path), exist_ok=True)
        torch.save({"state": model.state_dict(), "mean": mean, "std": std},
                   checkpoint_path)
        out["checkpoint"] = checkpoint_path
    return out


def rollout(model, y: list, start_ms: int, mean: float, std: float,
            from_pos: int, steps: int) -> dict:
    """Serve the way the gate evaluates: AUTOREGRESSIVE. Predictions feed
    their own p50 back in as the next input (mask 0 — the model can see the
    value is not measured). Returns {'p10','p50','p90'} lists of length
    steps for positions from_pos .. from_pos+steps-1."""
    vals, masks, sins, coss = build_tensors(y, start_ms, mean, std)
    # extend the input scaffolding for future positions (values filled in
    # as we go; calendar is clock-known)
    n = len(y)
    for s in range(n, from_pos + steps):
        target_ms = start_ms + (s + 1) * 3_600_000
        ang = 2 * math.pi * _hour_of_week(target_ms) / 168
        vals.append(0.0)
        masks.append(0.0)
        sins.append(math.sin(ang))
        coss.append(math.cos(ang))

    p10, p50, p90 = [], [], []
    with torch.no_grad():
        for k in range(steps):
            s = from_pos + k                      # predict position s (0-based
            # input ends at s-1 → forward over [0, s), read output at s-1
            x = _sequences(vals[:s], masks[:s], sins[:s], coss[:s])
            pred = model(x)[0, :, -1]              # (3,) for the last position
            q = [float(v) * std + mean for v in pred]
            q = sorted(q)                          # quantile-crossing guard
            p10.append(q[0])
            p50.append(q[1])
            p90.append(q[2])
            # feed the point forecast back for the next step's input
            vals[s] = (q[1] - mean) / std
    return {"p10": p10, "p50": p50, "p90": p90}


def load_model(checkpoint_path: str):
    """Rebuild a fitted model from its checkpoint. None when torch is absent
    or the file is gone — the caller falls back to the floor (fail-open)."""
    if not HAS_TORCH:
        return None
    try:
        blob = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
        model = PulseTCN()
        model.load_state_dict(blob["state"])
        model.eval()
        return model, blob["mean"], blob["std"]
    except Exception:                              # noqa: BLE001 — fail-open
        return None
