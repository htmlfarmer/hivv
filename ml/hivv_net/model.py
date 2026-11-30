"""ml/hivv_net/model.py — GraphSAGE, hand-rolled in pure torch.

No PyG, no DGL (HIVV_NET_PLAN.md §3): GraphSAGE is ~150 lines and this is
the project's first custom neural network — every line between the hive and
its brain is owned here.

Architecture
    h0_v  = TypeEncoder_type(features_v)          per-type linear encoders
    h^(k) = ReLU(W_self h^(k-1) + W_neigh MEAN_{u in N(v)} h^(k-1))   [agg=mean]
    h^(k) = ReLU(sum_{j in N(v) U {v}} alpha_ij W h_j)                [agg=gat]
    H1    dot(h_a, h_b)                            link prediction (self-supervised)
    H2    dot(h_req, h_home)                       request->home ranking (provenance)

THE AGGREGATOR IS THE CLASS BOUNDARY (plan P4): SageLayer (mean-GraphSAGE)
is the default; GATLayer (GAT v1, single head) is the alternative behind the
same forward()/tower_forward() interface — same heads, same splits, A/B'd.

THE LEAK RULE: the satisfied edge is the ANSWER (home answered request).
It is excluded from aggregation entirely — otherwise a request node would
aggregate its own answerer and H2 would score 1.0 by cheating. The label
edge is used ONLY as supervision. This is the single most important line
in the file; tests pin it.

THE TRAIN/SERVE RULE: at inference the request is NEW — it has no
neighbors in the snapshot. So H2 trains the request tower with the
neighbor term ZEROED (the tower()), exactly as the gateway will run it:
    h_req = W_self2( relu( W_self1( enc(features) ) ) )
while home embeddings are precomputed with full aggregation (homes ARE in
the graph). Two towers, one space, no train/serve skew. This holds for BOTH
aggregators: GAT's softmax runs over neighbors UNION SELF, so a node with
zero non-self neighbors has alpha = 1 and propagates exactly W h + b — the
identical tower math. Hence api/lib/hivv-net.js needs NO change for gat.

Feature specs are the EXPORT CONTRACT: SPECS order defines the vector
layout the gateway rebuilds in JS (api/lib/hivv-net.js) — a reordering
here silently invalidates every exported embedding, so the export writes
the spec into the manifest and the JS loader asserts on it.
"""

from __future__ import annotations

import math
from collections import Counter, defaultdict

import torch
import torch.nn as nn
import torch.nn.functional as F

EMBED_DIM = 64
CAT_DIM = 4
LABEL_EDGE = "satisfied"          # supervision only — never aggregation (leak rule)
AGG_EXCLUDE = frozenset({LABEL_EDGE})

# (name, kind[, vocab_cap]) — order IS the vector layout (export contract).
SPECS: dict[str, list[tuple]] = {
    "home": [
        ("hb_age_s", "num"), ("registered_age_days", "num"),
        ("claimed_cpus", "num"), ("claimed_memory_gb", "num"),
        ("claimed_disk_gb", "num"), ("cpu_percent", "num"),
        ("mem_percent", "num"), ("uptime_s", "num"),
        ("active_jobs", "num"), ("max_jobs", "num"),
        ("load_cpu", "num"), ("load_mem", "num"),
        ("quality_score", "num"), ("exam_score", "num"),
        ("flap_count", "num"), ("tasks_completed", "num"),
        ("tokens_processed", "num"), ("lat", "num"), ("lon", "num"),
        ("gpu_count", "num"), ("tool_count", "num"), ("model_count", "num"),
        ("honey", "num"), ("minutes_online", "num"),
        ("jobs_completed", "num"), ("tokens_served", "num"),
        ("streak_days", "num"), ("tokens_per_sec", "num"),
        ("avg_ping_ms", "num"), ("first_seen_age_days", "num"),
        ("answered_count", "num"), ("answer_success_rate", "num"),
        ("answer_tps_avg", "num"),
        ("alive", "bool"), ("volunteer", "bool"),
        ("quarantined", "bool"), ("selftest_ok", "bool"),
        ("bee_rank", "cat", 6), ("status", "cat", 8),
        ("gpu_names", "list", 16),
    ],
    "request": [
        ("total_tokens", "num"), ("age_days", "num"),
        ("capability", "cat", 24),     # known on BOTH sides: provenance
        ("hour", "cat", 24),           # stores it, the dry-run is given it
        ("route_mode", "cat", 8),
        ("endpoint", "cat", 16),
        ("tools", "list", 32),
        # transport is DELIBERATELY absent: routing is what CHOOSES it, so
        # training on it would be circular (and it is unknown before routing).
        # success is the LABEL — it never enters the request's own features
        # (it is absent at inference; training on it would skew the tower).
    ],
    "model": [
        ("ctx_slot", "num"), ("embed", "bool"), ("locked", "bool"),
        ("provider", "cat", 16),
    ],
    "capability": [
        ("tier", "cat", 8), ("default_verdict", "cat", 4),
    ],
    "tool": [
        ("capability", "cat", 32), ("source", "cat", 4),
    ],
    "provider": [
        ("is_active", "bool"), ("is_cloud", "bool"),
        ("cost_in_per_mtok", "num"), ("cost_out_per_mtok", "num"),
    ],
    "user": [
        ("requests", "num"), ("successes", "num"),
        ("last_seen_age_days", "num"),
    ],
    "agent": [
        ("agent_type", "cat", 8), ("state", "cat", 8),
    ],
    "task": [
        ("priority", "num"), ("kind", "cat", 16), ("state", "cat", 8),
    ],
    "knowledge": [
        ("age_days", "num"), ("tags", "list", 32),
        # MIND cards (P4): memory nodes lack these (cat → UNK, list → empty
        # multi-hot — vectorize tolerates missing features by construction)
        ("card_kind", "cat", 8), ("concepts", "list", 32),
        ("visibility", "cat", 2),
    ],
}


# ---------------------------------------------------------------- fitting ---

def fit(graph: dict) -> dict:
    """Learn vocabularies + numeric statistics from a graph.

    Deterministic by construction: numeric stats are order-independent
    (sum/sumsq), vocabularies break ties by count then lexicographic — the
    same graph always fits the same contract, so graph_hash + seed make an
    export reproducible.
    """
    by_type: dict[str, list[dict]] = defaultdict(list)
    for n in graph["nodes"]:
        by_type[n["type"]].append(n)

    fitted: dict[str, dict] = {}
    for ntype, nodes in by_type.items():
        spec = SPECS.get(ntype)
        if spec is None:
            continue  # a type with no spec contributes nothing to h0
        nums: dict[str, dict] = {}
        bools: list[str] = []
        cats: dict[str, list[str]] = {}
        lists: dict[str, list[str]] = {}
        cat_counters: dict[str, Counter] = defaultdict(Counter)
        list_counters: dict[str, Counter] = defaultdict(Counter)

        for name, kind, *rest in spec:
            if kind == "num":
                vals = [v["features"].get(name) for v in nodes
                        if isinstance(v["features"].get(name), (int, float))
                        and not isinstance(v["features"].get(name), bool)]
                if vals:
                    mean = sum(vals) / len(vals)
                    var = sum((v - mean) ** 2 for v in vals) / len(vals)
                    std = math.sqrt(var)
                else:
                    mean, std = 0.0, 1.0
                nums[name] = {"mean": mean, "std": max(std, 1e-6)}
            elif kind == "bool":
                bools.append(name)
            elif kind == "cat":
                cap = rest[0] if rest else 16
                for v in nodes:
                    val = v["features"].get(name)
                    if val is not None:
                        cat_counters[name][str(val)] += 1
                top = sorted(cat_counters[name].items(),
                             key=lambda kv: (-kv[1], kv[0]))[:cap]
                cats[name] = [k for k, _ in top]
            elif kind == "list":
                cap = rest[0] if rest else 32
                for v in nodes:
                    val = v["features"].get(name)
                    if isinstance(val, list):
                        for item in val:
                            list_counters[name][str(item)] += 1
                top = sorted(list_counters[name].items(),
                             key=lambda kv: (-kv[1], kv[0]))[:cap]
                lists[name] = [k for k, _ in top]

        fitted[ntype] = {"spec": spec, "nums": nums, "bools": bools,
                         "cats": cats, "lists": lists}
    return fitted


# ------------------------------------------------------------ vectorizing ---

def vectorize(graph: dict, fitted: dict) -> dict:
    """Graph + fitted contract -> per-type torch tensors + a global index.

    Nulls are masked, never zero-filled into confidence (law 3): numeric
    nulls become value 0 with known=0; the encoder multiplies them out.
    """
    by_type: dict[str, list[dict]] = defaultdict(list)
    for n in graph["nodes"]:
        by_type[n["type"]].append(n)

    index: dict[str, int] = {}
    slices: dict[str, tuple[int, int]] = {}
    x: dict[str, dict] = {}
    cursor = 0
    for ntype in sorted(by_type):
        if ntype not in fitted:
            continue
        nodes = by_type[ntype]          # graph is sorted by id -> deterministic
        f = fitted[ntype]
        n = len(nodes)
        num_names = [name for name, kind, *_ in f["spec"] if kind == "num"]
        bool_names = [name for name, kind, *_ in f["spec"] if kind == "bool"]
        cat_names = [name for name, kind, *_ in f["spec"] if kind == "cat"]
        list_names = [name for name, kind, *_ in f["spec"] if kind == "list"]

        num_raw = torch.zeros(n, len(num_names), dtype=torch.float32)
        num_known = torch.zeros(n, len(num_names), dtype=torch.float32)
        for i, node in enumerate(nodes):
            for j, name in enumerate(num_names):
                val = node["features"].get(name)
                if isinstance(val, (int, float)) and not isinstance(val, bool):
                    num_raw[i, j] = float(val)
                    num_known[i, j] = 1.0

        bool_val = torch.zeros(n, len(bool_names), dtype=torch.float32)
        bool_known = torch.zeros(n, len(bool_names), dtype=torch.float32)
        for i, node in enumerate(nodes):
            for j, name in enumerate(bool_names):
                val = node["features"].get(name)
                if isinstance(val, bool):
                    bool_val[i, j] = 1.0 if val else 0.0
                    bool_known[i, j] = 1.0

        cat_idx = torch.zeros(n, len(cat_names), dtype=torch.long)
        cat_vocabs = []
        for j, name in enumerate(cat_names):
            vocab = f["cats"].get(name, [])
            cat_vocabs.append(vocab)
            pos = {v: i + 1 for i, v in enumerate(vocab)}  # 0 = UNK
            for i, node in enumerate(nodes):
                val = node["features"].get(name)
                if val is not None:
                    cat_idx[i, j] = pos.get(str(val), 0)

        list_widths = [len(f["lists"].get(name, [])) for name in list_names]
        list_mh = torch.zeros(n, sum(list_widths), dtype=torch.float32)
        col = 0
        for j, name in enumerate(list_names):
            vocab = f["lists"].get(name, [])
            pos = {v: col + i for i, v in enumerate(vocab)}
            for i, node in enumerate(nodes):
                val = node["features"].get(name)
                if isinstance(val, list):
                    for item in val:
                        k = pos.get(str(item))
                        if k is not None:
                            list_mh[i, k] = 1.0
            col += len(vocab)

        for i, node in enumerate(nodes):
            index[node["id"]] = cursor + i
        slices[ntype] = (cursor, cursor + n)
        x[ntype] = {"num": num_raw, "num_known": num_known,
                    "bool": bool_val, "bool_known": bool_known,
                    "cat": cat_idx, "list": list_mh,
                    "cat_vocabs": cat_vocabs,
                    "list_vocabs": [f["lists"].get(nm, []) for nm in list_names]}
        cursor += n

    # aggregation edge index over NON-label edges, both directions
    # (a home must see its models' neighborhood and vice versa)
    srcs: list[int] = []
    dsts: list[int] = []
    for e in graph["edges"]:
        if e["type"] in AGG_EXCLUDE:
            continue
        a, b = index.get(e["src"]), index.get(e["dst"])
        if a is None or b is None:
            continue
        srcs.append(a); dsts.append(b)
        srcs.append(b); dsts.append(a)
    agg_src = torch.tensor(srcs, dtype=torch.long)
    agg_dst = torch.tensor(dsts, dtype=torch.long)

    return {"index": index, "slices": slices, "x": x,
            "n_nodes": cursor, "agg_src": agg_src, "agg_dst": agg_dst}


# --------------------------------------------------------------- modules ---

def mean_aggregate(h: torch.Tensor, src: torch.Tensor, dst: torch.Tensor,
                   n: int) -> torch.Tensor:
    out = h.new_zeros(n, h.shape[1])
    if src.numel():
        out.index_add_(0, dst, h[src])
        deg = h.new_zeros(n, 1)
        deg.index_add_(0, dst, h.new_ones(src.numel(), 1))
        out = out / deg.clamp(min=1.0)
    return out


class TypeEncoder(nn.Module):
    """Per-type features -> R^EMBED_DIM. Buffers (stats) are not learned."""

    def __init__(self, f: dict, dim: int = EMBED_DIM):
        super().__init__()
        self.num_names = [nm for nm, kind, *_ in f["spec"] if kind == "num"]
        self.bool_names = [nm for nm, kind, *_ in f["spec"] if kind == "bool"]
        self.cat_names = [nm for nm, kind, *_ in f["spec"] if kind == "cat"]
        self.list_names = [nm for nm, kind, *_ in f["spec"] if kind == "list"]
        self.register_buffer(
            "num_mean",
            torch.tensor([f["nums"].get(nm, {"mean": 0.0})["mean"]
                          for nm in self.num_names], dtype=torch.float32)
            if self.num_names else torch.zeros(0))
        self.register_buffer(
            "num_std",
            torch.tensor([f["nums"].get(nm, {"std": 1.0})["std"]
                          for nm in self.num_names], dtype=torch.float32)
            if self.num_names else torch.ones(0))
        self.cat_emb = nn.ModuleList([
            nn.Embedding(len(f["cats"].get(nm, [])) + 1, CAT_DIM)  # 0 = UNK
            for nm in self.cat_names])
        list_width = sum(len(f["lists"].get(nm, [])) for nm in self.list_names)
        in_dim = (len(self.num_names) * 2 + len(self.bool_names) * 2
                  + len(self.cat_names) * CAT_DIM + list_width)
        self.proj = nn.Linear(in_dim, dim)

    def forward(self, x: dict) -> torch.Tensor:
        parts: list[torch.Tensor] = []
        if self.num_names:
            z = (x["num"] - self.num_mean) / self.num_std
            z = z * x["num_known"]          # null -> exactly 0 (law 3)
            parts += [z, x["num_known"]]
        if self.bool_names:
            parts += [x["bool"], x["bool_known"]]
        if self.cat_names:
            embs = [emb(x["cat"][:, j]) for j, emb in enumerate(self.cat_emb)]
            parts.append(torch.cat(embs, dim=1) if embs else x["num"][:, :0])
        if self.list_names:
            parts.append(x["list"])
        if not parts:
            raise ValueError("type encoder has zero features")
        return torch.relu(self.proj(torch.cat(parts, dim=1)))


class SageLayer(nn.Module):
    """h' = act(W_self h + W_neigh mean(neighbors)). activate=False on the
    final layer keeps the embedding space unbounded for dot products."""

    def __init__(self, dim: int, activate: bool = True):
        super().__init__()
        self.activate = activate
        self.W_self = nn.Linear(dim, dim)
        self.W_neigh = nn.Linear(dim, dim, bias=False)

    def forward(self, h: torch.Tensor, src: torch.Tensor, dst: torch.Tensor,
                n: int) -> torch.Tensor:
        out = self.W_self(h) + self.W_neigh(mean_aggregate(h, src, dst, n))
        return torch.relu(out) if self.activate else out

    def tower_forward(self, h: torch.Tensor) -> torch.Tensor:
        """The NO-NEIGHBOR path — what the gateway runs for a brand-new
        request (leak rule + train/serve rule in the module docstring)."""
        out = self.W_self(h)
        return torch.relu(out) if self.activate else out


class GATLayer(nn.Module):
    """GAT v1, single head — P4's alternative aggregator (plan §3).

        h'_i = sum_{j in N(i) U {i}} alpha_ij * (W h_j + b)
        e_ij = leaky_relu(a([W h_i || W h_j]), 0.2)
        alpha = softmax over neighbors UNION SELF

    The EXPLICIT SELF-LOOP is required, not cosmetic: an isolated node then
    has softmax over {self} = 1, so h'_i = relu-or-not(W h + b) — EXACTLY
    SageLayer's tower math, which is what keeps the train/serve rule (and
    therefore api/lib/hivv-net.js) unchanged for both aggregators. Tests
    pin the equality for agg="gat".

    activate mirrors SageLayer: relu after layer 1, linear after layer 2.
    """

    def __init__(self, dim: int, activate: bool = True):
        super().__init__()
        self.activate = activate
        self.W = nn.Linear(dim, dim)            # the shared W, WITH bias
        self.a = nn.Linear(2 * dim, 1, bias=False)   # attention over [Wh_i || Wh_j]

    @property
    def W_self(self):
        """Export-contract alias: weights.json's sage1_self/sage2_self read
        this tensor, so the JS tower weights are the same shape and meaning
        for mean and gat (the gateway never runs attention — only the tower)."""
        return self.W

    def forward(self, h: torch.Tensor, src: torch.Tensor, dst: torch.Tensor,
                n: int) -> torch.Tensor:
        Wh = self.W(h)                                    # (n, dim), bias in
        # edge scores e_ij = leaky_relu(a([Wh_i || Wh_j]), 0.2); dst aggregates
        if src.numel():
            e = F.leaky_relu(
                self.a(torch.cat([Wh[dst], Wh[src]], dim=1)).squeeze(-1), 0.2)
        else:
            e = Wh.new_zeros(0)
        # explicit SELF scores: every node's own [Wh_i || Wh_i] term
        e_self = F.leaky_relu(
            self.a(torch.cat([Wh, Wh], dim=1)).squeeze(-1), 0.2)

        # stable softmax over neighbors UNION self: per-node max over
        # {self} U N(i). Always finite — every node contributes e_self.
        idx = torch.cat([torch.arange(n, device=h.device), dst])
        vals = torch.cat([e_self, e])
        maxes = torch.full((n,), float("-inf"), dtype=Wh.dtype, device=h.device)
        maxes.scatter_reduce_(0, idx, vals, "amax", include_self=True)

        p_self = torch.exp(e_self - maxes)                # alpha_ii numerator
        denom = p_self.clone()
        out = torch.zeros(n, Wh.shape[1], dtype=Wh.dtype, device=h.device)
        if src.numel():
            w = torch.exp(e - maxes[dst])
            denom.index_add_(0, dst, w)
            # h'_i = sum_j alpha_ij * (W h_j + b); W h_j + b is Wh[j]
            out.index_add_(0, dst, (w / denom[dst]).unsqueeze(-1) * Wh[src])
        out += (p_self / denom).unsqueeze(-1) * Wh        # the self-loop term
        return torch.relu(out) if self.activate else out

    def tower_forward(self, h: torch.Tensor) -> torch.Tensor:
        """The NO-NEIGHBOR path. With the self-loop, softmax over {self} = 1
        and this is relu-or-not(W h + b) — EXACTLY what forward() computes
        for an isolated node and exactly SageLayer's tower math (the
        train/serve rule; api/lib/hivv-net.js is unchanged for gat)."""
        out = self.W(h)
        return torch.relu(out) if self.activate else out


class HIVVNet(nn.Module):
    """Encoders + 2 aggregator layers + parameter-free dot-product heads.

    agg="mean" (default) = mean-GraphSAGE, byte-identical to every prior
    run; agg="gat" = GAT v1 behind the same class boundary (plan P4). The
    two layer classes share forward()/tower_forward() signatures, so
    propagate() and request_tower() are aggregator-agnostic.
    """

    def __init__(self, fitted: dict, dim: int = EMBED_DIM, agg: str = "mean"):
        super().__init__()
        if agg not in ("mean", "gat"):
            raise ValueError(f"unknown aggregator {agg!r} (expected mean|gat)")
        self.dim = dim
        self.agg = agg
        self.encoders = nn.ModuleDict(
            {t: TypeEncoder(f, dim) for t, f in fitted.items()})
        layer = GATLayer if agg == "gat" else SageLayer
        self.sage1 = layer(dim, activate=True)
        self.sage2 = layer(dim, activate=False)

    def embed_inputs(self, vec: dict) -> torch.Tensor:
        """Per-type tensors -> one global h0 (row order = graph node order)."""
        h0 = torch.zeros(vec["n_nodes"], self.dim)
        for ntype, sl in vec["slices"].items():
            h0[sl[0]:sl[1]] = self.encoders[ntype](vec["x"][ntype])
        return h0

    def propagate(self, h0: torch.Tensor, src: torch.Tensor,
                  dst: torch.Tensor) -> torch.Tensor:
        n = h0.shape[0]
        h = self.sage1(h0, src, dst, n)
        return self.sage2(h, src, dst, n)

    def request_tower(self, vec: dict, ntype: str = "request") -> torch.Tensor:
        """New-request embedding: encoder + self terms only, neighbors = 0.
        Exactly what api/lib/hivv-net.js computes in JS. Returns a GLOBAL
        row tensor (zeros outside the type's slice) so callers can index
        with plain node row ids next to propagated embeddings."""
        out = torch.zeros(vec["n_nodes"], self.dim)
        if ntype not in vec["slices"]:
            return out
        sl = vec["slices"][ntype]
        h = self.encoders[ntype](vec["x"][ntype])
        h = self.sage2.tower_forward(self.sage1.tower_forward(h))
        out = h.new_zeros(vec["n_nodes"], self.dim)
        out[sl[0]:sl[1]] = h
        return out

    @staticmethod
    def score(a: torch.Tensor, b: torch.Tensor) -> torch.Tensor:
        """Scaled dot product — the ONE scoring function, shared by H1, H2
        and the gateway's affinity (which maps cosine to [0,1])."""
        return (a * b).sum(dim=-1) / math.sqrt(a.shape[-1])
