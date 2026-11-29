"""ml/hivv_net/export.py — trained model -> the gateway's JSON contract.

Three artifacts in $HIVV_DATA_DIR/hivv-net/:

  manifest.json    schema + graph_hash + trained_at + metrics + file sha256s
  weights.json     the REQUEST TOWER (encoder stats + linear weights) — the
                   only math api/lib/hivv-net.js runs
  embeddings.json  precomputed vectors for every non-request node — the
                   graph half, frozen at export time

Contract choices that are laws, not preferences:

  * graph_hash must match the trained checkpoint — exporting a model against
    a DIFFERENT graph would publish embeddings that were never scored (the
    staleness law). Refused loudly.
  * the tower exports exactly the inference path: enc -> relu(W_self1) ->
    W_self2 with neighbors zeroed (model.py train/serve rule).
  * tensors keep PyTorch (out, in) row-major: JS computes
    out_j = sum_i W[j][i] * v[i] + b[j]. No reshaping surprises.
  * rounding to 5 decimals is lossless for float32 cosine at factor scale.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from collections import defaultdict
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import torch  # noqa: E402

# hivv_net.__init__ registers the TorchVersion allowlist for weights_only loads
from hivv_net.graph import EDGE_RULES  # noqa: E402
from hivv_net.model import (CAT_DIM, EMBED_DIM, HIVVNet,  # noqa: E402
                            vectorize)

MANIFEST_SCHEMA = "hivv-net.manifest.v1"
WEIGHTS_SCHEMA = "hivv-net.weights.v1"
EMBEDDINGS_SCHEMA = "hivv-net.embeddings.v1"


def _round(x, nd: int = 5):
    if isinstance(x, float):
        return round(x, nd)
    if isinstance(x, (list, tuple)):
        return [_round(v, nd) for v in x]
    return x


def _tensor(t: torch.Tensor) -> dict:
    return {"shape": list(t.shape),
            "data": _round(t.detach().cpu().reshape(-1).tolist(), 6)}


def _sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _write_atomic(path: str, text: str) -> None:
    """tmp + rename: a reader never sees a half-written file, and a crash
    never leaves a partial one at the destination. Call order is the law:
    weights, embeddings, MANIFEST LAST — a crash between swaps leaves the old
    manifest whose sha256s no longer match, so the loader goes NEUTRAL (a
    lie-free gap) instead of scoring with a mismatched pair."""
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)


def _full_agg(graph: dict, vec: dict) -> tuple:
    """Aggregation over ALL non-label edges (export sees the whole graph —
    train-time holdouts fold back in, the standard full-data inference step)."""
    srcs, dsts = [], []
    for e in graph["edges"]:
        if e["type"] in ("satisfied",):
            continue
        a, b = vec["index"].get(e["src"]), vec["index"].get(e["dst"])
        if a is None or b is None:
            continue
        srcs += [a, b]
        dsts += [b, a]
    return (torch.tensor(srcs, dtype=torch.long),
            torch.tensor(dsts, dtype=torch.long))


def export(graph_path: str, model_path: str, out_dir: str, log=print) -> dict:
    """Load + verify + write manifest/weights/embeddings. Returns manifest."""
    with open(graph_path, "r", encoding="utf-8") as f:
        graph = json.load(f)
    ckpt = torch.load(model_path, map_location="cpu", weights_only=True)

    trained_hash = (ckpt.get("metrics") or {}).get("graph_hash")
    graph_hash = graph.get("meta", {}).get("graph_hash")
    if trained_hash and graph_hash and trained_hash != graph_hash:
        raise ValueError(
            f"graph_hash mismatch: model trained on {trained_hash[:12]}, "
            f"graph is {graph_hash[:12]} — refusing to publish embeddings "
            "the model never saw (staleness law)")

    fitted = ckpt["fitted"]
    # aggregator travels WITH the checkpoint (train.py saves "agg"); old
    # checkpoints predate the key and are mean by construction
    agg = ckpt.get("agg") or (ckpt.get("metrics") or {}).get("agg") or "mean"
    model = HIVVNet(fitted, dim=int(ckpt.get("dim", EMBED_DIM)), agg=agg)
    model.load_state_dict(ckpt["state_dict"])
    model.eval()

    vec = vectorize(graph, fitted)
    with torch.no_grad():
        h0 = model.embed_inputs(vec)
        a_src, a_dst = _full_agg(graph, vec)
        h = model.propagate(h0, a_src, a_dst)

    # ---- embeddings: every node EXCEPT requests (transient, training-only) --
    vectors = {}
    for node in graph["nodes"]:
        if node["type"] == "request":
            continue
        i = vec["index"].get(node["id"])
        if i is None:
            continue
        vectors[node["id"]] = _round(h[i].tolist(), 5)

    # ---- home profile: capability adjacency + gpu_count (P6 COMBINATIONS).
    # COVERAGE IS GRAPH TRUTH, NOT MODEL OPINION — a team picked from these
    # edges stays correct even when the model is absent; affinity only
    # RANKS homes that actually hold the capability. Derived from
    # has_capability edges (the deriveNodeCaps mirror), so what the combo
    # claims a home can do is the same claim routing's capability gate uses.
    caps_by_home: dict[str, list[str]] = defaultdict(list)
    for e in graph["edges"]:
        if e["type"] == "has_capability" and e["dst"].startswith("capability:"):
            caps_by_home[e["src"]].append(e["dst"])
    home_profile = {}
    for node in graph["nodes"]:
        if node["type"] != "home":
            continue
        gpu = node["features"].get("gpu_count")
        home_profile[node["id"]] = {
            "caps": sorted(caps_by_home.get(node["id"], [])),
            "gpu_count": int(gpu) if isinstance(gpu, (int, float)) else None,
        }
    emb_path = os.path.join(out_dir, "embeddings.json")
    _write_atomic(emb_path, json.dumps(
        {"schema": EMBEDDINGS_SCHEMA, "dim": model.dim,
         "count": len(vectors), "vectors": vectors,
         "home_profile": home_profile},
        ensure_ascii=False, separators=(",", ":")))

    # ---- weights: the request tower, exactly as inference runs it ----------
    # A graph with NO request nodes (fresh local install, provenance-less
    # box) never trained a tower: export NULLS it — the JS side then returns
    # null from encode(), affinity goes NEUTRAL, and combinations still work
    # off the profile. Absence is reported, never faked, never a crash.
    weights = {
        "schema": WEIGHTS_SCHEMA,
        "dim": model.dim,
        "cat_dim": CAT_DIM,
        "request_encoder": None,
        "sage1_self": _tensor(model.sage1.W_self.weight),
        "sage1_bias": _round(model.sage1.W_self.bias.detach().tolist(), 6),
        "sage2_self": _tensor(model.sage2.W_self.weight),
        "sage2_bias": _round(model.sage2.W_self.bias.detach().tolist(), 6),
    }
    if "request" in fitted and "request" in model.encoders:
        enc = model.encoders["request"]
        enc_f = fitted["request"]
        weights["request_encoder"] = {
            "num_names": enc.num_names,
            "num_mean": _round(enc.num_mean.tolist(), 6),
            "num_std": _round(enc.num_std.tolist(), 6),
            "bool_names": enc.bool_names,
            "cat_names": enc.cat_names,
            "cat_vocabs": {nm: enc_f["cats"].get(nm, [])
                           for nm in enc.cat_names},
            # learned lookup tables, one per cat feature, in cat_names order:
            # row 0 is the UNK embedding (index = vocab.indexOf(v) + 1)
            "cat_emb": [_tensor(emb.weight) for emb in enc.cat_emb],
            "list_names": enc.list_names,
            "list_vocabs": {nm: enc_f["lists"].get(nm, [])
                            for nm in enc.list_names},
            "proj": _tensor(enc.proj.weight),
            "proj_bias": _round(enc.proj.bias.detach().tolist(), 6),
        }
    w_path = os.path.join(out_dir, "weights.json")
    _write_atomic(w_path, json.dumps(weights, ensure_ascii=False,
                                     separators=(",", ":")))

    metrics = ckpt.get("metrics") or {}
    manifest = {
        "schema": MANIFEST_SCHEMA,
        "graph_hash": graph_hash,
        "trained_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "torch_version": ckpt.get("torch_version"),
        "seed": metrics.get("seed"),
        "device": metrics.get("device"),
        "aggregator": agg,
        "dim": model.dim,
        "factor": {"name": "affinity", "formula": "(cos+1)/2",
                   "weights_schema": WEIGHTS_SCHEMA,
                   "embeddings_schema": EMBEDDINGS_SCHEMA},
        "metrics": {k: metrics.get(k) for k in
                    ("h1_val_auc", "h2_train", "h2_val", "h2_cold",
                     "loss_best", "wall_time_s", "epochs_run")},
        "trained_on": metrics.get("trained_on"),
        "counts": {"nodes": len(vectors), "homes": sum(
            1 for n in vectors if n.startswith("home:")),
            "profiled_homes": len(home_profile)},
        "files": {
            "weights": {"name": "weights.json",
                        "sha256": _sha256_file(w_path)},
            "embeddings": {"name": "embeddings.json",
                           "sha256": _sha256_file(emb_path)},
        },
    }
    m_path = os.path.join(out_dir, "manifest.json")
    _write_atomic(m_path, json.dumps(manifest, ensure_ascii=False, indent=1))  # LAST

    if log:
        log(f"[export] graph {str(graph_hash)[:12]} -> {out_dir}")
        log(f"  homes {manifest['counts']['homes']} / nodes "
            f"{manifest['counts']['nodes']} embedded")
        log(f"  h1_val_auc {manifest['metrics']['h1_val_auc']}  "
            f"h2_val {manifest['metrics'].get('h2_val')}")
        for name in ("manifest.json", "weights.json", "embeddings.json"):
            p = os.path.join(out_dir, name)
            log(f"  {name:<18} {os.path.getsize(p):>9,} bytes")
    return manifest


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
    import argparse
    ap = argparse.ArgumentParser(description="Export HIVV-NET for the gateway")
    ap.add_argument("--graph", default=None)
    ap.add_argument("--model", default=None)
    ap.add_argument("--out", default=None)
    args = ap.parse_args(argv)
    out = args.out or os.path.join(default_data_dir(), "hivv-net")
    graph = args.graph or os.path.join(out, "graph.json")
    model = args.model or os.path.join(out, "model.pt")
    os.makedirs(out, exist_ok=True)
    try:
        export(graph, model, out)
    except Exception as e:
        # ANY failure — stale graph, corrupt checkpoint (UnpicklingError is
        # not an OSError), a law violation — must be a clean REFUSED line and
        # a nonzero exit (the P7 receipt parses this stderr), never a traceback.
        print(f"[export] REFUSED: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
