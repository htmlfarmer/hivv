"""ml/hivv_net/synth.py — a synthetic hive where the ground truth is PLANTED.

The real graph has 4 answering homes; the question HIVV-NET must answer is
what happens at 10,000. This generator plants the answer:

  * every home has a latent SPECIALTY (code / gpu / research / translate /
    vision / general) that is deliberately NOT a feature — it must be
    recovered from the neighborhood (which caps, which models, GPU count)
    plus noisy proxies (speed, honey, load);
  * every request needs a specialty's capabilities and is answered by a
    home of that specialty, weighted by measured speed, with 10% noise so
    the task is not trivially separable;
  * success follows from matching the specialty (that is what makes
    hit@k MEAN something).

Train with --cold-homes K and the held-out homes' answer pairs never enter
H2: their hit@k is the cold-start claim, measured — GraphSAGE embedding a
bee it has never seen answer for.
"""

from __future__ import annotations

import os
import random
import sys

try:
    from .graph import add_edge, add_node, finalize, new_graph, nid
except ImportError:  # direct run: python3 ml/hivv_net/synth.py
    sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    from hivv_net.graph import add_edge, add_node, finalize, new_graph, nid

# specialty -> declared structure (caps/models/tools a real bee announces)
SPECIALTIES: dict[str, dict] = {
    "code": {"caps": ["coding", "coding.execute", "reasoning"],
             "models": ["qwen2.5-coder:7b", "deepseek-coder:6.7b"],
             "tools": ["code_interpreter", "file_read", "python"],
             "mode": "balanced", "gpu": (0, 1), "tps": (18, 45)},
    "gpu": {"caps": ["reasoning", "coding", "compute.donated"],
            "models": ["llama3.1:70b-q", "mixtral:8x7b"],
            "tools": ["code_interpreter", "run_code"],
            "mode": "fast", "gpu": (1, 2), "tps": (12, 30)},
    "research": {"caps": ["reasoning", "web.search", "web.fetch"],
                 "models": ["qwen2.5:14b", "gemma2:9b"],
                 "tools": ["web_search", "web_fetch", "file_search"],
                 "mode": "quality", "gpu": (0, 1), "tps": (10, 28)},
    "translate": {"caps": ["translation", "reasoning"],
                  "models": ["nllb:1.3b", "opus-mt:small"],
                  "tools": ["translate", "text_parser"],
                  "mode": "balanced", "gpu": (0, 0), "tps": (25, 60)},
    "vision": {"caps": ["vision", "reasoning"],
               "models": ["llava:7b", "qwen2.5-vl:7b"],
               "tools": ["file_read"],
               "mode": "balanced", "gpu": (1, 1), "tps": (8, 22)},
    "general": {"caps": ["reasoning"],
                "models": ["gemma2:2b", "qwen2.5:0.5b"],
                "tools": ["calculator", "current_time", "sysinfo"],
                "mode": "balanced", "gpu": (0, 0), "tps": (6, 25)},
}
GENERIC_CAPS = ("reasoning", "local.computation")
RANKS = ["larva", "worker", "forager", "scout", "royal-jelly", "queen-bee"]
GPU_NAMES = {0: [], 1: ["NVIDIA GeForce RTX 3050"], 2: ["NVIDIA GeForce RTX 3090"]}
MODES = ["balanced", "fast", "quality", "cost", "private", "trusted"]


def generate(n_homes: int = 10_000, seed: int = 7, requests_per_home: int = 5,
             noise: float = 0.10, log=None) -> dict:
    """Build the synthetic hive. Deterministic under seed."""
    rng = random.Random(seed)
    g = new_graph("synthetic")
    specs = sorted(SPECIALTIES)          # deterministic order
    spec_of: dict[str, str] = {}
    homes_by_spec: dict[str, list[str]] = {s: [] for s in specs}
    home_tps: dict[str, float] = {}
    home_quality: dict[str, float] = {}
    models_of: dict[str, list[str]] = {}

    # ---------------- homes ------------------------------------------------
    for i in range(n_homes):
        spec = specs[i % len(specs)]      # balanced, deterministic
        s = SPECIALTIES[spec]
        home = f"h{i:05d}"
        spec_of[home] = spec
        homes_by_spec[spec].append(home)
        tps = round(rng.uniform(*s["tps"]) * rng.uniform(0.7, 1.3), 1)
        home_tps[home] = tps
        honey = int(abs(rng.gauss(0, 1)) * 900 + (50 if spec != "general" else 100))
        home_quality[home] = 5 + honey / 1500  # observed later as quality_score
        gpu_count = rng.randint(*s["gpu"])
        alive = rng.random() < 0.92
        feats = {
            # noisy proxies — specialty itself is NOT here (the law of the test)
            "alive": alive,
            "hb_age_s": round(rng.uniform(1, 400), 1) if alive else round(rng.uniform(400, 90000), 1),
            "status": "online" if alive else rng.choice(["stale", "offline"]),
            "volunteer": spec in ("gpu", "general") and rng.random() < 0.5,
            "claimed_cpus": rng.choice([4, 8, 12, 16, 32, 64]),
            "claimed_memory_gb": rng.choice([8, 16, 32, 64, 128]),
            "cpu_percent": round(rng.uniform(2, 90), 1),
            "mem_percent": round(rng.uniform(5, 95), 1),
            "active_jobs": rng.randint(0, 4),
            "max_jobs": rng.choice([2, 4, 8]),
            "gpu_count": gpu_count,
            "gpu_names": list(GPU_NAMES[gpu_count]),
            "tool_count": len(s["tools"]),
            "model_count": len(s["models"]),
            "honey": honey,
            "minutes_online": rng.randint(60, 200_000),
            "jobs_completed": rng.randint(0, 3000),
            "tokens_served": rng.randint(0, 5_000_000),
            "streak_days": rng.randint(0, 60),
            "tokens_per_sec": max(1.0, tps * rng.uniform(0.85, 1.15)),
            "avg_ping_ms": round(rng.uniform(3, 400), 1),
            "quality_score": round(5 + honey / 1500 + rng.uniform(-0.8, 0.8), 2),
            "lat": round(rng.uniform(-60, 65), 3),
            "lon": round(rng.uniform(-150, 170), 3),
            "bee_rank": RANKS[min(5, honey // 1200)],
            "registered_age_days": round(rng.uniform(1, 400), 1),
        }
        add_node(g, "home", home, feats)

        # declared structure: specialty caps/models/tools + a generic tail
        for cap in sorted(set(s["caps"]) | set(GENERIC_CAPS)):
            add_node(g, "capability", cap, {})
            add_edge(g, nid("home", home), nid("capability", cap), "has_capability")
        models_of[home] = list(s["models"])
        for model in s["models"]:
            add_node(g, "model", model, {"provider": "local", "embed": False,
                                         "locked": False,
                                         "ctx_slot": rng.choice([4, 8, 16])})
            add_edge(g, nid("home", home), nid("model", model), "serves")
        for tool in s["tools"]:
            add_node(g, "tool", tool, {"source": "toolkit"})
            add_edge(g, nid("home", home), nid("tool", tool), "has_tool")

    # ---------------- requests ---------------------------------------------
    total = n_homes * requests_per_home
    for i in range(total):
        req = f"r{i:07d}"
        spec = specs[rng.randrange(len(specs))]
        s = SPECIALTIES[spec]
        # answerer: same specialty, chosen BY THE REQUEST'S MODE over
        # observable home features — so within-specialty ranking has real
        # signal to learn (fast -> fastest, quality/trusted -> best-scored,
        # cost -> slowest, balanced -> mild speed prior) plus planted noise.
        mode = s["mode"] if rng.random() < 0.8 else rng.choice(MODES)
        pool = homes_by_spec[spec]
        if rng.random() < noise or not pool:
            all_homes = [h for hs in homes_by_spec.values() for h in hs]
            answerer = all_homes[rng.randrange(len(all_homes))]
        else:
            if mode == "fast":
                weights = [home_tps[h] ** 4 for h in pool]
            elif mode in ("quality", "trusted"):
                weights = [max(0.1, home_quality[h]) ** 4 for h in pool]
            elif mode == "cost":
                weights = [1.0 / (0.5 + home_tps[h]) for h in pool]
            else:  # balanced / private
                weights = [home_tps[h] ** 2 for h in pool]
            answerer = rng.choices(pool, weights=weights, k=1)[0]
        answered_models = models_of.get(answerer) or s["models"]
        used_model = answered_models[rng.randrange(len(answered_models))]
        success = rng.random() < (0.97 if spec_of.get(answerer) == spec else 0.80)
        age = round(rng.uniform(0, 60), 3)
        feats = {
            "route_mode": mode,   # THE mode that chose the answerer (no leak,
            "capability": s["caps"][0],   # but learnable: mode x specialty -> home)
            "endpoint": rng.choice(["/api/chat", "/api/chat", "/v1/chat/completions"]),
            "total_tokens": int(abs(rng.gauss(6, 3)) * 128) + 32,
            "success": success,
            "hour": rng.randrange(24),
            "age_days": age,
            "tools": rng.sample(s["tools"], k=min(len(s["tools"]),
                                                  rng.randint(1, 2)))
            if s["tools"] else [],
        }
        rid = add_node(g, "request", req, feats)
        add_edge(g, nid("home", answerer), rid, "satisfied",
                 w=1.0 if success else 0.0)
        needed = list(s["caps"])
        rng.shuffle(needed)
        for cap in (needed + list(GENERIC_CAPS))[:3]:
            add_edge(g, rid, nid("capability", cap), "needs")
        add_edge(g, rid, nid("model", used_model), "used_model")

    if log:
        log(f"[synth] {n_homes} homes, {total} requests")
    return finalize(g)


if __name__ == "__main__":
    import argparse
    import json
    try:
        from hivv_net.graph import stats
    except ImportError:
        stats = None
    ap = argparse.ArgumentParser(description="Generate a synthetic HIVV hive")
    ap.add_argument("--homes", type=int, default=10_000)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--out", default=None, help="write graph.json here")
    ap.add_argument("--print", dest="do_print", action="store_true")
    args = ap.parse_args()
    graph = generate(n_homes=args.homes, seed=args.seed, log=print)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(graph, f, ensure_ascii=False, indent=1, allow_nan=False)
        print(f"[synth] wrote {args.out}")
    if args.do_print and stats:
        print(stats(graph))
