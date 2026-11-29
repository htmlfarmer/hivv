#!/usr/bin/env python3
"""ml/ablate.py — the missing baseline: does the G in GNN earn its keep?

HIVV_NET_PLAN.md P2's done-when promised cold-start hit@k would "beat the
feature-only baseline", and section 4.1 reported cold-start numbers WITHOUT
that baseline — a promise nobody can check is theater. This tool scores the
SAME trained checkpoint two ways, on the SAME request splits:

    propagated    homes embedded with full graph aggregation (the GNN claim)
    feature-only  homes through the SAME encoder + self-layers with the
                  neighbor term zeroed — what you get with no graph at all
                  (and exactly what the gateway runs for requests)

    python3 ml/ablate.py [--graph G] [--model M] [--cold-homes K] [--seed S]

Cold holdout derivation mirrors train.main EXACTLY (sorted homes, sample
seeded with seed+99), so the cold pairs are the ones training never saw.
Evaluation only — no training, no randomness beyond those splits.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys

# package module: imported as hivv_net.ablate (the ml/ wrapper owns argv)

import torch  # noqa: E402

from hivv_net.export import _full_agg  # noqa: E402
from hivv_net.model import HIVVNet, fit, vectorize  # noqa: E402
from hivv_net.train import h2_pairs, load_graph, ranks, recall_at  # noqa: E402


def cold_set(graph: dict, k: int, seed: int) -> set:
    """Mirror of train.main's holdout — same sort, same seeded sample."""
    if k <= 0:
        return set()
    homes = sorted(n["id"] for n in graph["nodes"] if n["type"] == "home")
    return set(random.Random(seed + 99).sample(homes, min(k, len(homes))))


def _stats(pos: torch.Tensor, all_s: torch.Tensor) -> dict:
    r = ranks(pos, all_s)
    return {"n": int(r.numel()),
            "mrr": round(float((1.0 / r.float()).mean().item()), 5),
            "hit@1": round(recall_at(r, 1), 5),
            "hit@5": round(recall_at(r, 5), 5),
            "hit@10": round(recall_at(r, 10), 5)}


def evaluate(graph: dict, model_path: str, cold_k: int = 0,
             seed: int | None = None, cap: int = 2000) -> dict:
    """Score one checkpoint two ways. Returns the full report."""
    ckpt = torch.load(model_path, map_location="cpu", weights_only=True)
    fitted = ckpt["fitted"]
    model = HIVVNet(fitted, dim=int(ckpt.get("dim", 64)))
    model.load_state_dict(ckpt["state_dict"])
    model.eval()
    metrics = ckpt.get("metrics") or {}
    seed = int(metrics.get("seed") or 7) if seed is None else seed
    vec = vectorize(graph, fitted)
    # h2_pairs reads the lazy index train() normally builds — same contract
    if "nodes_by_id" not in graph:
        graph["nodes_by_id"] = {n["id"]: n for n in graph["nodes"]}
    cold = cold_set(graph, cold_k, seed)
    pairs = h2_pairs(graph, vec, cold or None)

    with torch.no_grad():
        h0 = model.embed_inputs(vec)
        a_src, a_dst = _full_agg(graph, vec)
        h_prop = model.propagate(h0, a_src, a_dst)
        # feature-only: the SAME weights, neighbor term zeroed everywhere
        h_feat = model.sage2.tower_forward(model.sage1.tower_forward(h0))
        h_req = model.request_tower(vec)
        home_idx = sorted(vec["index"][n["id"]] for n in graph["nodes"]
                          if n["type"] == "home")

        out: dict = {"seed": seed, "cold_homes": len(cold),
                     "trained_on": metrics.get("trained_on"),
                     "report_h2_val": metrics.get("h2_val"),
                     "report_h2_cold": metrics.get("h2_cold"),
                     "variants": {}}
        for vname, hs in (("propagated", h_prop), ("feature_only", h_feat)):
            v: dict = {}
            for split in ("val", "val_cold"):
                triples = pairs[split][:cap]
                if not triples or not home_idx:
                    v[split] = None
                    continue
                r = torch.tensor([vec["index"][p[0]] for p in triples])
                hp = torch.tensor([vec["index"][p[1]] for p in triples])
                pos = model.score(h_req[r], hs[hp])
                all_s = h_req[r] @ hs[home_idx].T / math.sqrt(model.dim)
                v[split] = _stats(pos, all_s)
            out["variants"][vname] = v
    return out


def verdict(report: dict) -> list:
    """One honest line per split: does aggregation beat feature-only?"""
    v = report.get("variants", {})
    lines = []
    for split, label in (("val", "warm val"), ("val_cold", "cold-start")):
        p = (v.get("propagated") or {}).get(split)
        f = (v.get("feature_only") or {}).get(split)
        if not p or not f:
            lines.append(f"{label}: no pairs (pass --cold-homes K for a "
                         f"trained cold holdout)")
            continue
        d_mrr = p["mrr"] - f["mrr"]
        d10 = p["hit@10"] - f["hit@10"]
        word = ("WINS" if d_mrr > 0.0005
                else "TIES" if abs(d_mrr) <= 0.0005 else "LOSES")
        lines.append(f"{label}: propagated mrr {p['mrr']:.4f} vs feature-only "
                     f"{f['mrr']:.4f} -> {word} (d_mrr {d_mrr:+.4f}, "
                     f"d_hit@10 {d10:+.4f})")
    return lines


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="GNN vs feature-only ablation")
    ap.add_argument("--graph", default=None)
    ap.add_argument("--model", default=None)
    ap.add_argument("--cold-homes", type=int, default=0,
                    help="cold holdout K (must equal the training-time choice)")
    ap.add_argument("--seed", type=int, default=None)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    from hivv_net.export import default_data_dir
    out = (os.path.dirname(os.path.abspath(args.model)) if args.model
           else os.path.join(default_data_dir(), "hivv-net"))
    graph = load_graph(args.graph or os.path.join(out, "graph.json"))
    model_path = args.model or os.path.join(out, "model.pt")

    report = evaluate(graph, model_path, cold_k=args.cold_homes,
                      seed=args.seed)
    report["verdict"] = verdict(report)
    if args.json:
        print(json.dumps(report, indent=1))
    else:
        for vname, v in report["variants"].items():
            print(f"== {vname} ==")
            for split, s in v.items():
                print(f"  {split:<9} {s}")
        for line in report["verdict"]:
            print(f"  {line}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
