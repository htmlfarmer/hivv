"""ml/hivv_net/train.py — the training loop: losses, masking, eval.

Two objectives, sharing one embedding space:

  H1  link prediction on structure edges (serves/needs/has_capability/...),
      held-out 10% NEVER enters aggregation — otherwise the model reads the
      answer in the neighborhood and validation is theater.
  H2  request -> home ranking on provenance, TEMPORAL split (oldest 80% of
      requests train, newest 20% validate — past predicts future, never the
      reverse). Negatives are other homes; the positive is reward-weighted
      (a failed answer teaches less than a successful one).

The satisfied edge is excluded from aggregation in EVERY pass (model.py
leak rule). The request side of H2 runs through request_tower() — the same
zero-neighbor path the gateway uses at inference — so validation measures
what will actually ship.

Reports every metric it freezes; exports nothing (export.py does that).
Deterministic under --seed on CPU: same graph + same seed = same report.
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import os
import random
import sys
import time
from collections import defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import torch  # noqa: E402
import torch.nn.functional as F  # noqa: E402

from hivv_net.graph import EDGE_RULES  # noqa: E402
from hivv_net.model import (EMBED_DIM, HIVVNet, fit, vectorize)  # noqa: E402

FAIL_WEIGHT = 0.25   # a failed answer still teaches — just less than a success


# ------------------------------------------------------------------ inputs ---

def load_graph(path: str) -> dict:
    with open(path, "r", encoding="utf-8") as f:
        return json.load(f)


def _type_pools(vec: dict) -> dict[str, list[int]]:
    return {t: list(range(sl[0], sl[1])) for t, sl in vec["slices"].items()}


def _rebuild_agg(graph: dict, vec: dict, exclude_pairs: set[tuple[str, str]]) -> tuple:
    """Aggregation index with held-out edges REMOVED (both directions)."""
    srcs, dsts = [], []
    for e in graph["edges"]:
        if e["type"] in ("satisfied",):
            continue
        key = (e["src"], e["dst"])
        if key in exclude_pairs or (e["dst"], e["src"]) in exclude_pairs:
            continue
        a, b = vec["index"].get(e["src"]), vec["index"].get(e["dst"])
        if a is None or b is None:
            continue
        srcs += [a, b]; dsts += [b, a]
    return (torch.tensor(srcs, dtype=torch.long),
            torch.tensor(dsts, dtype=torch.long))


def split_structure(graph: dict, vec: dict, holdout: float,
                    rng: random.Random) -> dict:
    """Split non-label edges into train/val; val edges leave aggregation."""
    edges = [e for e in graph["edges"]
             if e["type"] != "satisfied"
             and e["src"] in vec["index"] and e["dst"] in vec["index"]]
    edges.sort(key=lambda e: (e["src"], e["type"], e["dst"]))  # seeded shuffle
    rng.shuffle(edges)
    n_val = max(1, int(len(edges) * holdout)) if edges else 0
    val, train = edges[:n_val], edges[n_val:]
    exclude = {(e["src"], e["dst"]) for e in val}
    agg_src, agg_dst = _rebuild_agg(graph, vec, exclude)
    return {"train": train, "val": val,
            "agg_src": agg_src, "agg_dst": agg_dst,
            "exclude": exclude}


def h1_pairs(graph: dict, vec: dict, edges: list[dict], k_neg: int,
             rng: random.Random) -> tuple:
    """Positives = given edges; negatives = same type-pair, non-adjacent."""
    pools = _type_pools(vec)
    by_rule: dict[str, list[int]] = defaultdict(list)
    for etype, (a, b) in EDGE_RULES.items():
        by_rule[etype] = None  # resolved lazily below
    occupied = set()
    for e in graph["edges"]:
        occupied.add((e["src"], e["dst"]))
        occupied.add((e["dst"], e["src"]))
    node_type = {n["id"]: n["type"] for n in graph["nodes"]}

    pos_a, pos_b = [], []
    neg_a, neg_b = [], []
    type_cache: dict[str, tuple[list[int], list[int]]] = {}
    for e in edges:
        etype = e["type"]
        if etype not in type_cache:
            wa, wb = EDGE_RULES[etype]
            type_cache[etype] = (pools.get(wa, []), pools.get(wb, []))
        pool_a, pool_b = type_cache[etype]
        if not pool_a or not pool_b:
            continue
        pos_a.append(vec["index"][e["src"]])
        pos_b.append(vec["index"][e["dst"]])
        tries = 0
        got = 0
        while got < k_neg and tries < k_neg * 20:
            tries += 1
            na = rng.choice(pool_a)
            nb = rng.choice(pool_b)
            # map row -> id only when needed: rebuild reverse index once
            a_id = vec["ids"][na]
            b_id = vec["ids"][nb]
            if a_id == b_id or (a_id, b_id) in occupied:
                continue
            neg_a.append(na); neg_b.append(nb)
            got += 1
    return (torch.tensor(pos_a, dtype=torch.long),
            torch.tensor(pos_b, dtype=torch.long),
            torch.tensor(neg_a, dtype=torch.long),
            torch.tensor(neg_b, dtype=torch.long))


def h2_pairs(graph: dict, vec: dict, cold_homes: set[str] | None = None
             ) -> dict:
    """(request, home, success) triples, TEMPORALLY split: oldest train."""
    triples = []
    for e in graph["edges"]:
        if e["type"] != "satisfied":
            continue
        req, home = e["dst"], e["src"]
        if req not in vec["index"] or home not in vec["index"]:
            continue
        req_node = graph["nodes_by_id"][req]
        age = req_node["features"].get("age_days")
        success = req_node["features"].get("success")
        triples.append((float(age) if isinstance(age, (int, float)) else 0.0,
                        req, home, bool(success)))
    triples.sort(key=lambda t: (-t[0], t[1]))   # oldest first (age desc)
    cold = cold_homes or set()
    train, val_cold, val_warm = [], [], []
    n_train = int(len(triples) * 0.8)
    for i, (_, req, home, ok) in enumerate(triples):
        pair = (req, home, ok)
        if home in cold:
            if i >= n_train:
                val_cold.append(pair)          # never trained on, ever
        elif i < n_train:
            train.append(pair)
        else:
            val_warm.append(pair)
    return {"train": train, "val": val_warm, "val_cold": val_cold}


# ------------------------------------------------------------------- metrics -

def auc(pos: torch.Tensor, neg: torch.Tensor) -> float | None:
    """P(pos > neg) + 0.5 ties — Mann-Whitney, no scipy (import surface law)."""
    if pos.numel() == 0 or neg.numel() == 0:
        return None
    # chunked comparison to bound memory
    wins = 0.0
    ties = 0
    for i in range(0, pos.numel(), 512):
        chunk = pos[i:i + 512].unsqueeze(1)
        wins += (chunk > neg.unsqueeze(0)).sum().item()
        ties += (chunk == neg.unsqueeze(0)).sum().item()
    total = pos.numel() * neg.numel()
    return (wins + 0.5 * ties) / total


def ranks(scores_pos: torch.Tensor, all_scores: torch.Tensor) -> torch.Tensor:
    """1-based rank of the positive among all candidates (ties = best rank)."""
    return 1 + (all_scores > scores_pos.unsqueeze(1)).sum(dim=1)


def recall_at(r: torch.Tensor, k: int) -> float:
    return float((r <= k).float().mean().item())


# ------------------------------------------------------------------- training -

def train(graph: dict, epochs: int = 300, seed: int = 7, k_neg: int = 4,
          holdout: float = 0.1, cold_homes: set[str] | None = None,
          device: str = "cpu", agg: str = "mean", log=print) -> dict:
    """Train HIVVNet. Returns {model, fitted, vec, metrics} — never writes.

    agg ("mean" | "gat") picks the aggregator behind the same class
    boundary (model.py). Splits are IDENTICAL across aggregators: all
    pair generation runs on seeded python random.Random streams that
    model construction (torch RNG) never touches — the A/B law.
    """
    t0 = time.time()
    random.seed(seed)
    torch.manual_seed(seed)
    rng = random.Random(seed)

    if "nodes_by_id" not in graph:
        graph["nodes_by_id"] = {n["id"]: n for n in graph["nodes"]}

    fitted = fit(graph)
    vec = vectorize(graph, fitted)
    vec["ids"] = [None] * vec["n_nodes"]
    for nid_, i in vec["index"].items():
        vec["ids"][i] = nid_

    split = split_structure(graph, vec, holdout, rng)
    h2 = h2_pairs(graph, vec, cold_homes)

    model = HIVVNet(fitted, dim=EMBED_DIM, agg=agg).to(device)
    a_src, a_dst = split["agg_src"].to(device), split["agg_dst"].to(device)

    h1_pa, h1_pb, h1_na, h1_nb = h1_pairs(graph, vec, split["train"], k_neg, rng)
    h1 = {k: v.to(device) for k, v in
          dict(pa=h1_pa, pb=h1_pb, na=h1_na, nb=h1_nb).items()}

    # validation pairs (H1): held-out structure edges vs fresh negatives
    v1_pa, v1_pb, v1_na, v1_nb = h1_pairs(graph, vec, split["val"], k_neg, rng)
    v1 = {k: v.to(device) for k, v in
          dict(pa=v1_pa, pb=v1_pb, na=v1_na, nb=v1_nb).items()}

    # H2 tensors; validation capped (bounded eval cost on huge graphs)
    def h2_tensor(pairs):
        if not pairs:
            return (torch.zeros(0, dtype=torch.long), torch.zeros(0, dtype=torch.long),
                    torch.zeros(0, dtype=torch.bool))
        r = [vec["index"][p[0]] for p in pairs]
        h = [vec["index"][p[1]] for p in pairs]
        ok = [p[2] for p in pairs]
        return (torch.tensor(r, dtype=torch.long), torch.tensor(h, dtype=torch.long),
                torch.tensor(ok, dtype=torch.bool))

    tr_r, tr_h, tr_ok = h2_tensor(h2["train"])
    va_r, va_h, va_ok = h2_tensor(h2["val"][:2000])
    vc_r, vc_h, vc_ok = h2_tensor(h2["val_cold"][:2000])
    tr = {k: v.to(device) for k, v in dict(r=tr_r, h=tr_h, ok=tr_ok).items()}
    homes = torch.tensor(
        sorted(vec["index"][n["id"]] for n in graph["nodes"]
               if n["type"] == "home"), dtype=torch.long).to(device)
    rng_neg = random.Random(seed + 1)

    opt = torch.optim.Adam(model.parameters(), lr=1e-3, weight_decay=1e-5)
    best_score = -1.0
    best_state = None
    best_metrics: dict = {}
    loss_last = None
    loss_first = None
    epochs_run = 0

    def evaluate(m) -> dict:
        m.eval()
        out: dict = {}
        with torch.no_grad():
            h0 = m.embed_inputs(vec)
            h = m.propagate(h0, a_src, a_dst)
            # H1 validation AUC
            if v1["pa"].numel():
                sp = m.score(h[v1["pa"]], h[v1["pb"]])
                sn = m.score(h[v1["na"]], h[v1["nb"]])
                out["h1_val_auc"] = auc(sp, sn)
            else:
                out["h1_val_auc"] = None
            # H2 ranking (tower vs aggregated homes)
            def h2_stats(r_idx, h_idx, ok_idx, tag):
                if r_idx.numel() == 0 or homes.numel() == 0:
                    out[tag] = None
                    return
                hr = m.request_tower(vec)[r_idx]
                hs = h[homes]
                pos = m.score(hr, h[h_idx])
                all_s = hr @ hs.T / math.sqrt(m.dim)
                rr = ranks(pos, all_s)
                out[tag] = {
                    "n": int(r_idx.numel()),
                    "mrr": float((1.0 / rr.float()).mean().item()),
                    "hit@1": recall_at(rr, 1),
                    "hit@5": recall_at(rr, 5),
                    "hit@10": recall_at(rr, 10),
                    "success_rate_of_pos": float(ok_idx.float().mean().item()),
                }
            h2_stats(va_r, va_h, va_ok, "h2_val")
            h2_stats(vc_r, vc_h, vc_ok, "h2_cold")
            h2_stats(tr["r"][:2000], tr["h"][:2000], tr["ok"][:2000],
                     "h2_train")
        m.train()
        return out

    for epoch in range(epochs):
        epochs_run = epoch + 1
        opt.zero_grad()
        h0 = model.embed_inputs(vec)
        h = model.propagate(h0, a_src, a_dst)
        loss = h0.new_zeros(())

        # ---- H1: structure link prediction --------------------------------
        if h1["pa"].numel():
            pos_logit = model.score(h[h1["pa"]], h[h1["pb"]])
            neg_logit = model.score(h[h1["na"]], h[h1["nb"]])
            logits = torch.cat([pos_logit, neg_logit])
            labels = torch.cat([torch.ones_like(pos_logit),
                                torch.zeros_like(neg_logit)])
            loss = loss + F.binary_cross_entropy_with_logits(logits, labels)

        # ---- H2: ranking, reward-weighted, tower-path requests -------------
        if tr["r"].numel():
            hr = model.request_tower(vec)[tr["r"]]
            hs = h[tr["h"]]
            pos_logit = model.score(hr, hs)
            neg_idx = torch.tensor(
                [homes[rng_neg.randrange(homes.numel())]
                 for _ in range(tr["r"].numel() * k_neg)],
                dtype=torch.long, device=device)
            neg_logit = model.score(
                hr.repeat_interleave(k_neg, dim=0), h[neg_idx])
            logits = torch.cat([pos_logit, neg_logit])
            labels = torch.cat([torch.ones_like(pos_logit),
                                torch.zeros_like(neg_logit)])
            weights = torch.cat([
                torch.where(tr["ok"], 1.0, FAIL_WEIGHT),
                torch.ones_like(neg_logit)])
            loss = loss + (F.binary_cross_entropy_with_logits(
                logits, labels, reduction="none") * weights).mean()

        loss.backward()
        opt.step()
        loss_last = float(loss.item())
        if loss_first is None:
            loss_first = loss_last

        if epoch % 10 == 0 or epoch == epochs - 1:
            m = evaluate(model)
            score = (m.get("h1_val_auc") or 0.0) +                 (m.get("h2_val") or {}).get("mrr", 0.0)
            if score > best_score:
                best_score = score
                best_state = copy.deepcopy(model.state_dict())
                best_metrics = dict(m, loss=loss_last, epoch=epoch)
            if log and epoch % 50 == 0:
                log(f"  epoch {epoch:>4}  loss {loss_last:.4f}  "
                    f"h1_auc {m.get('h1_val_auc')}  "
                    f"mrr {(m.get('h2_val') or {}).get('mrr')}")

    if best_state is not None:
        model.load_state_dict(best_state)
    final = dict(evaluate(model))
    final.setdefault("loss", loss_last)

    homes_ids = [n["id"] for n in graph["nodes"] if n["type"] == "home"]
    report = {
        "seed": seed,
        "epochs_run": epochs_run,
        "device": device,
        "agg": agg,
        "wall_time_s": round(time.time() - t0, 2),
        "loss_first": loss_first,
        "loss_best": best_metrics.get("loss", loss_last),
        "loss_last": loss_last,
        "h1_val_auc": final.get("h1_val_auc"),
        "h2_train": final.get("h2_train"),
        "h2_val": final.get("h2_val"),
        "h2_cold": final.get("h2_cold"),
        "trained_on": {
            "nodes": vec["n_nodes"],
            "structure_edges_train": len(split["train"]),
            "structure_edges_val": len(split["val"]),
            "h2_pairs_train": len(h2["train"]),
            "h2_pairs_val": len(h2["val"]),
            "h2_pairs_cold_val": len(h2["val_cold"]),
            "homes": len(homes_ids),
            "requests": sum(1 for n in graph["nodes"]
                            if n["type"] == "request"),
        },
        "graph_hash": graph["meta"].get("graph_hash"),
    }
    return {"model": model, "fitted": fitted, "vec": vec,
            "metrics": report, "agg": (a_src, a_dst)}


# ---------------------------------------------------------------------- CLI --

def default_data_dir() -> str:
    env = os.environ.get("HIVV_DATA_DIR")
    if env:
        return env
    home = os.path.expanduser("~")
    if sys.platform == "darwin":
        return os.path.join(home, "Library", "Application Support", "hivv")
    if sys.platform in ("win32", "cygwin"):
        base = os.environ.get("LOCALAPPDATA") or os.path.join(home, "AppData", "Local")
        return os.path.join(base, "hivv")
    return os.path.join(home, ".local", "share", "hivv")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Train the HIVV-NET GraphSAGE model")
    ap.add_argument("--graph", default=None, help="graph.json to train on")
    ap.add_argument("--synthetic", action="store_true",
                    help="generate the synthetic hive instead of reading --graph")
    ap.add_argument("--homes", type=int, default=10_000,
                    help="synthetic hive size (default 10000)")
    ap.add_argument("--epochs", type=int, default=300)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--agg", choices=("mean", "gat"), default="mean",
                    help="aggregator: mean-GraphSAGE (default) or GAT v1 (P4)")
    ap.add_argument("--cuda", action="store_true",
                    help="use the GPU (default CPU — the 3050 also serves the LLM)")
    ap.add_argument("--cold-homes", type=int, default=0, metavar="K",
                    help="hold K homes out of H2 training entirely (cold-start eval)")
    ap.add_argument("--out", default=None, help="model output dir")
    args = ap.parse_args(argv)
    out_dir = args.out or os.path.join(default_data_dir(), "hivv-net")
    os.makedirs(out_dir, exist_ok=True)

    if args.synthetic:
        from hivv_net.synth import generate
        print(f"[train] generating synthetic hive: {args.homes} homes ...")
        graph = generate(n_homes=args.homes, seed=args.seed)
        # export must see THE SAME graph — write it beside the model
        with open(os.path.join(out_dir, "graph.json"), "w", encoding="utf-8") as f:
            json.dump(graph, f, ensure_ascii=False, indent=1, allow_nan=False)
    elif args.graph:
        graph = load_graph(args.graph)
    else:
        ap.error("--graph or --synthetic required")

    cold: set[str] = set()
    if args.cold_homes:
        homes = sorted(n["id"] for n in graph["nodes"] if n["type"] == "home")
        cold = set(random.Random(args.seed + 99).sample(
            homes, min(args.cold_homes, len(homes))))
        print(f"[train] cold-start holdout: {len(cold)} homes")

    device = "cuda" if args.cuda and torch.cuda.is_available() else "cpu"
    result = train(graph, epochs=args.epochs, seed=args.seed,
                   cold_homes=cold or None, device=device, agg=args.agg)

    torch.save({
        "state_dict": result["model"].state_dict(),
        "fitted": result["fitted"],
        "metrics": result["metrics"],
        "dim": EMBED_DIM,
        "agg": args.agg,   # export reads this into manifest "aggregator"
        "torch_version": str(torch.__version__),  # plain str: weights_only-safe
    }, os.path.join(out_dir, "model.pt"))
    with open(os.path.join(out_dir, "train_report.json"), "w") as f:
        json.dump(result["metrics"], f, indent=1)

    m = result["metrics"]
    print(f"[train] done in {m['wall_time_s']}s on {m['device']} "
          f"(agg {m['agg']}, loss {m['loss_best']:.4f})")
    print(f"  h1_val_auc : {m['h1_val_auc']}")
    print(f"  h2_val     : {m['h2_val']}")
    if m["h2_cold"]:
        print(f"  h2_cold    : {m['h2_cold']}")
    print(f"[train] wrote {out_dir}/model.pt + train_report.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
