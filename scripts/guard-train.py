#!/usr/bin/env python3
"""guard-train.py — train HIVV-GUARD's ae-deep autoencoder (Phase 3A).

    python3 scripts/guard-train.py                       # pull from a live hub, train, install
    python3 scripts/guard-train.py --from-json exp.json  # offline from an export
    python3 scripts/guard-train.py --dry-run             # train + report, write nothing
    python3 scripts/guard-train.py --check               # verify the installed artifact (watchdog)

Python trains, Node scores — the HIVV-NET law, restated for GUARD:
  · numpy is the ONLY dependency (optional; missing → a friendly exit, never
    a traceback — local-first: nothing auto-installs anything);
  · the artifact lands in $HIVV_DATA_DIR/hivv-guard/ae-deep.json with a
    BYTE-digest sidecar ae-deep.sha256 written LAST, so a crash mid-write
    reads as absent, never as a valid mismatched model;
  · the gateway verifies the sidecar and falls back to ae-linear on every
    failure mode — this script can only improve detection, never break it.

Input: GET /api/guard/export (operator — X-Control-Token or --token), or a
saved copy of that JSON via --from-json.
"""

import argparse
import hashlib
import json
import os
import pathlib
import sys
import urllib.request

FEATURES = ["cpu_pct", "mem_pct", "tps", "tokens_per_job", "latency_p50", "fail_rate"]
FORMAT = "hivv-guard-ae-deep.v1"

try:
    import numpy as np
except ImportError:  # optional dependency — say so kindly, exit 2 (not a crash)
    sys.stderr.write(
        "guard-train: numpy is required to train (scoring needs nothing).\n"
        "             install it once:  python3 -m pip install --user numpy\n"
    )
    raise SystemExit(2)


def data_dir() -> pathlib.Path:
    if os.environ.get("HIVV_DATA_DIR"):
        return pathlib.Path(os.environ["HIVV_DATA_DIR"])
    home = pathlib.Path.home()
    if sys.platform == "darwin":
        return home / "Library" / "Application Support" / "hivv"
    if sys.platform in ("win32", "cygwin"):
        local = os.environ.get("LOCALAPPDATA") or str(home / "AppData" / "Local")
        return pathlib.Path(local) / "hivv"
    return home / ".local" / "share" / "hivv"


def load_export(args):
    if args.from_json:
        with open(args.from_json, "r", encoding="utf-8") as fh:
            return json.load(fh)
    # The EXPORT's min is the PER-BEE floor (guard's MIN_TRAIN_OBS = 50), NOT
    # --min-vectors: that one is the TRAINING POOL threshold. Passing 300 here
    # filtered out every bee with a 200-vector window and reported "no usable
    # windows" against a perfectly good export.
    url = args.url.rstrip("/") + "/api/guard/export?min=50"
    req = urllib.request.Request(url, headers={"accept": "application/json"})
    token = args.token or os.environ.get("HIVV_CONTROL_TOKEN") or ""
    if token:
        req.add_header("x-control-token", token)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)


def node_norm(window):
    """Per-node, per-feature standardization — THE SAME rule the JS scorer
    applies at inference: mean/sd over non-null values; no values → (0, 1);
    zero variance → (mean, 1) so a constant feature contributes ~0, not ∞.
    Missing values standardize to exactly 0 on both sides."""
    cols = [[] for _ in FEATURES]
    for row in window:
        for j, v in enumerate(row):
            if v is not None:
                fv = float(v)
                if fv == fv and abs(fv) != float("inf"):
                    cols[j].append(fv)
    mean, sd = [], []
    for vals in cols:
        if not vals:
            mean.append(0.0)
            sd.append(1.0)
            continue
        m = float(np.mean(vals))
        s = float(np.std(vals))  # population sd (ddof=0) — matches nothing special, just stable
        if s < 1e-9:
            mean.append(m)
            sd.append(1.0)
        else:
            mean.append(m)
            sd.append(s)
    return mean, sd


def standardize(window, mean, sd):
    out = np.zeros((len(window), len(FEATURES)), dtype=np.float64)
    for i, row in enumerate(window):
        for j, v in enumerate(row):
            if v is not None:
                fv = float(v)
                if fv == fv and abs(fv) != float("inf"):
                    out[i, j] = (fv - mean[j]) / sd[j]
    return out


def train(Z, args):
    rng = np.random.default_rng(args.seed)
    n, d = Z.shape
    h = args.hidden
    W1 = rng.normal(0.0, np.sqrt(1.0 / d), size=(h, d))
    b1 = np.zeros(h)
    W2 = rng.normal(0.0, np.sqrt(1.0 / h), size=(d, h))
    b2 = np.zeros(d)

    idx = rng.permutation(n)
    n_val = max(1, int(n * args.holdout)) if n > 10 else 0
    val_idx = idx[:n_val]
    tr_idx = idx[n_val:] if n_val else idx

    # Adam
    params = [W1, b1, W2, b2]
    m = [np.zeros_like(p) for p in params]
    v = [np.zeros_like(p) for p in params]
    lr, b1e, b2e, eps = args.lr, 0.9, 0.999, 1e-8
    loss_first = None
    loss_best = None
    batch = max(8, min(64, len(tr_idx)))

    def forward(x):
        hAct = np.maximum(0.0, x @ W1.T + b1)
        return hAct @ W2.T + b2, hAct

    for epoch in range(args.epochs):
        perm = rng.permutation(tr_idx)
        total, seen = 0.0, 0
        for start in range(0, len(perm), batch):
            b = perm[start:start + batch]
            x = Z[b]
            xhat, hAct = forward(x)
            err = xhat - x
            total += float(np.mean(err ** 2)) * len(b)
            seen += len(b)
            g_xhat = (2.0 / len(b)) * err                    # dMSE/dxhat (mean over batch)
            g_W2 = g_xhat.T @ hAct
            g_b2 = g_xhat.sum(axis=0)
            g_h = g_xhat @ W2
            g_pre = g_h * (hAct > 0)
            g_W1 = g_pre.T @ x
            g_b1 = g_pre.sum(axis=0)
            grads = [g_W1, g_b1, g_W2, g_b2]
            for k, (p, g) in enumerate(zip(params, grads)):
                m[k] = b1e * m[k] + (1 - b1e) * g
                v[k] = b2e * v[k] + (1 - b2e) * (g * g)
                mh = m[k] / (1 - b1e ** (epoch + 1))
                vh = v[k] / (1 - b2e ** (epoch + 1))
                p -= lr * mh / (np.sqrt(vh) + eps)
        loss = total / max(1, seen)
        if loss_first is None:
            loss_first = loss
        loss_best = loss if loss_best is None else min(loss_best, loss)

    xhat, _ = forward(Z[tr_idx] if len(tr_idx) else Z)
    tr_err = np.sqrt(np.mean((xhat - (Z[tr_idx] if len(tr_idx) else Z)) ** 2, axis=1))
    err_mean = float(np.mean(tr_err))
    err_sd = float(np.std(tr_err))
    val_mse = None
    if n_val:
        vx, _ = forward(Z[val_idx])
        val_mse = float(np.mean((vx - Z[val_idx]) ** 2))
    return params, {"loss_first": loss_first, "loss_best": loss_best, "val_mse": val_mse,
                    "error_mean": err_mean, "error_sd": err_sd}


def main() -> int:
    ap = argparse.ArgumentParser(description="train GUARD's ae-deep autoencoder")
    ap.add_argument("--url", default="http://127.0.0.1:3011", help="hub base URL")
    ap.add_argument("--token", default=None, help="X-Control-Token (else HIVV_CONTROL_TOKEN env)")
    ap.add_argument("--from-json", default=None, help="train from a saved GET /api/guard/export file")
    ap.add_argument("--out", default=None, help="artifact path (default: $HIVV_DATA_DIR/hivv-guard/ae-deep.json)")
    ap.add_argument("--epochs", type=int, default=300)
    ap.add_argument("--hidden", type=int, default=16)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--lr", type=float, default=1e-2)
    ap.add_argument("--holdout", type=float, default=0.1)
    ap.add_argument("--min-vectors", type=int, default=300, help="refuse to train below this pool size")
    ap.add_argument("--dry-run", action="store_true", help="train + report, write nothing")
    ap.add_argument("--check", action="store_true",
                    help="verify the installed artifact's sidecar digest (0 ok · 1 stale/absent)")
    args = ap.parse_args()

    out = pathlib.Path(args.out) if args.out else data_dir() / "hivv-guard" / "ae-deep.json"
    sidecar = out.parent / (out.name[: -len(".json")] + ".sha256") if out.name.endswith(".json") else out.parent / (out.name + ".sha256")

    if args.check:
        try:
            blob = out.read_bytes()
            want = sidecar.read_text().split()[0].lower()
            got = hashlib.sha256(blob).hexdigest()
            if got == want:
                model = json.loads(blob)
                print(f"OK {out} · {model.get('trained', {}).get('vectors', '?')} vectors · digest {got[:12]}")
                return 0
            print(f"STALE/CORRUPT {out}: digest {got[:12]} != sidecar {want[:12]}")
            return 1
        except FileNotFoundError as e:
            print(f"ABSENT: {e.filename}")
            return 1

    export = load_export(args)
    if export.get("format") != "hivv-guard-export.v1":
        print(f"guard-train: unexpected export format {export.get('format')!r}", file=sys.stderr)
        return 1
    if export.get("features") != FEATURES:
        print("guard-train: feature order mismatch — refusing to train", file=sys.stderr)
        return 1

    nodes = export.get("nodes") or {}
    all_rows, norms, per_node = [], {}, {}
    for nid, payload in nodes.items():
        window = payload.get("window") or []
        if len(window) < 10:
            continue
        mean, sd = node_norm(window)
        norms[nid] = {"mean": mean, "sd": sd}
        Zn = standardize(window, mean, sd)
        all_rows.append(Zn)
        per_node[nid] = Zn.shape[0]
    if not all_rows:
        print("guard-train: no usable windows in the export", file=sys.stderr)
        return 1
    Z = np.vstack(all_rows)
    if Z.shape[0] < args.min_vectors:
        print(f"guard-train: only {Z.shape[0]} vectors (< {args.min_vectors}) — "
              "the model would overfit; wait for more sweeps", file=sys.stderr)
        return 1

    (W1, b1, W2, b2), metrics = train(Z, args)
    if not (metrics["error_sd"] > 0):
        print("guard-train: zero error dispersion — refusing to write a model "
              "that could never score", file=sys.stderr)
        return 1

    payload = {
        "format": FORMAT,
        "features": FEATURES,
        "arch": [6, args.hidden, 6],
        "weights": {"W1": W1.tolist(), "b1": b1.tolist(), "W2": W2.tolist(), "b2": b2.tolist()},
        "error": {"mean": metrics["error_mean"], "sd": metrics["error_sd"]},
        "normalization": norms,
        "trained": {
            "vectors": int(Z.shape[0]), "nodes": len(norms), "per_node": per_node,
            "epochs": args.epochs, "seed": args.seed,
            "loss_first": metrics["loss_first"], "loss_best": metrics["loss_best"],
            "val_mse": metrics["val_mse"],
            "trained_at": __import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
        },
    }
    blob = json.dumps(payload, indent=1).encode()

    if args.dry_run:
        print(f"dry-run: {len(norms)} bee(s) · {Z.shape[0]} vectors · "
              f"loss {metrics['loss_first']:.5f} → {metrics['loss_best']:.5f} · "
              f"val_mse {metrics['val_mse']} · error sd {metrics['error_sd']:.4f} — nothing written")
        return 0

    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_bytes(blob)
    os.replace(tmp, out)                      # json FIRST …
    tmp_s = sidecar.with_name(sidecar.name + ".tmp")
    tmp_s.write_text(hashlib.sha256(blob).hexdigest() + "  " + out.name + "\n")
    os.replace(tmp_s, sidecar)                # … sidecar LAST (crash → absent, never half-valid)
    print(f"trained: {len(norms)} bee(s) · {Z.shape[0]} vectors · "
          f"loss {metrics['loss_first']:.5f} → {metrics['loss_best']:.5f} · "
          f"val_mse {metrics['val_mse']}\n"
          f"installed: {out}\n"
          f"digest: {hashlib.sha256(blob).hexdigest()[:16]}… (sidecar {sidecar.name})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
