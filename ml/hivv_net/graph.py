"""ml/hivv_net/graph.py — the HIVV-NET graph: schema, validation, hashing.

THE DATA LAWS live here (HIVV_NET_PLAN.md §2), executable:

  1. no raw prompts/outputs — request nodes carry structured columns only;
     nothing in this file ever accepts free text from a prompt.
  2. is_demo rows are never graph citizens — validation REJECTS them.
  3. null != 0 — null is a legal feature value (unknown); NaN/Inf are not
     (canonical JSON with allow_nan=False makes NaN a hard error).
  4. measured beats declared — self-reported values arrive named claimed_*.
  5. every snapshot carries a stable graph_hash over nodes+edges only
     (created_at is excluded so a re-run of the same state hashes the same).

The graph is heterogeneous: nodes are typed, edges are typed, and an edge
type pins the (src_type, dst_type) pair it may connect. Node ids are
type-prefixed ("home:masjid", "model:qwen2.5") so global uniqueness is
structural, not a convention.
"""

from __future__ import annotations

import hashlib
import json
import math
from datetime import datetime, timezone

SCHEMA = "hivv-net.graph.v1"

NODE_TYPES = frozenset({
    "home", "user", "agent", "model", "provider",
    "capability", "tool", "request", "task", "knowledge",
})

# edge type -> (src_type, dst_type). A graph edge may only connect what the
# rule allows; anything else is a bug in the builder, caught at finalize.
EDGE_RULES = {
    "serves":         ("home", "model"),       # home runs this model
    "has_capability": ("home", "capability"),  # derived (deriveNodeCaps mirror)
    "has_tool":       ("home", "tool"),        # advertised tools
    "satisfied":      ("home", "request"),     # THE label edge: who answered
    "worked_on":      ("home", "task"),        # task lease worker
    "asked_by":       ("user", "request"),     # who asked
    "runs_on":        ("agent", "home"),       # agent deployed on a home
    "has_skill":      ("agent", "tool"),       # agent's skills jsonb
    "uses_model":     ("agent", "model"),
    "owned_by":       ("agent", "user"),
    "needs":          ("request", "capability"),
    "used_model":     ("request", "model"),
    "offers":         ("provider", "model"),   # cloud provider serves model
    "tagged":         ("knowledge", "capability"),
    "similar":        ("home", "home"),        # kNN — ALWAYS synthetic=True
    # HIVV-MIND (P4): a home's ADVERTISEMENT + declared relations between
    # advertisements. "advertises" aggregates BOTH ways (every edge except
    # "satisfied" does) — by design: a home's embedding is shaped by what
    # it advertises. ONLY kind/concept-ids/visibility enter the node; title
    # and abstract never do (MIND plan section 7, pinned by
    # test_mind_cards_structure_only_in_graph).
    "advertises":     ("home", "knowledge"),
    "related_to":     ("knowledge", "knowledge"),
    "cites":          ("knowledge", "knowledge"),
    "solves":         ("knowledge", "knowledge"),
    "extends":        ("knowledge", "knowledge"),
}

DEMO_FEATURE = "demo"  # a node carrying demo=true is rejected by validate()


def nid(node_type: str, key) -> str:
    """Type-prefixed node id. Empty keys are a builder bug, not a node."""
    if node_type not in NODE_TYPES:
        raise ValueError(f"unknown node type: {node_type!r}")
    k = str(key).strip()
    if not k:
        raise ValueError(f"empty node key for type {node_type}")
    if ":" in k and k.split(":", 1)[0] in NODE_TYPES:
        raise ValueError(f"node key {k!r} already carries a type prefix")
    return f"{node_type}:{k}"


def canonical(obj) -> str:
    """Deterministic JSON: sorted keys, no whitespace, UTF-8, NO NaN."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False, allow_nan=False)


def new_graph(source: str) -> dict:
    return {
        "meta": {
            "schema": SCHEMA,
            "source": source,
            "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "graph_hash": None,
            "counts": {},
        },
        "nodes": [],
        "edges": [],
    }


def _merge_features(existing: dict, incoming: dict) -> None:
    """Law 3 in miniature: a null never overwrites a known value."""
    for k, v in (incoming or {}).items():
        if v is None and existing.get(k) is not None:
            continue
        existing[k] = v


def _index(g: dict) -> dict:
    """O(1) lookup for dedupe — the linear scans this replaced were O(n²) per
    build: at 10,000 homes / ~300k edges that is ~45 billion comparisons and
    generation literally never finished (found by the 10k experiment). The
    index lives under a PRIVATE key that finalize() pops, so it never reaches
    a serialized artifact; a graph loaded from JSON rebuilds it lazily."""
    ix = g.get("_index")
    if ix is None:
        ix = {"nodes": {n["id"]: n for n in g["nodes"]},
              "edges": {(e["src"], e["dst"], e["type"]): e for e in g["edges"]}}
        g["_index"] = ix
    return ix


def add_node(g: dict, node_type: str, key, features: dict | None = None) -> str:
    """Create-or-merge a node. Returns its id."""
    node_id = nid(node_type, key)
    n = _index(g)["nodes"].get(node_id)
    if n is not None:
        _merge_features(n["features"], features or {})
        return node_id
    n = {"id": node_id, "type": node_type, "features": dict(features or {})}
    g["nodes"].append(n)
    _index(g)["nodes"][node_id] = n
    return node_id


def add_edge(g: dict, src: str, dst: str, edge_type: str,
             w: float | None = None, synthetic: bool = False,
             feats: dict | None = None) -> None:
    """Create an edge (deduped on src/dst/type).

    w is a measured scalar weight; feats carries per-edge measurements that
    do not belong on either node (e.g. node::model perf lives on the
    serves edge, because a bee serving two models must not smear one
    model's speed onto the other — the route-factors sibling-borrowing law,
    inherited).
    """
    if edge_type not in EDGE_RULES:
        raise ValueError(f"unknown edge type: {edge_type!r}")
    ix = _index(g)
    key_ = (src, dst, edge_type)
    e = ix["edges"].get(key_)
    if e is not None:
        if w is not None:
            e["w"] = float(w)
        if feats:
            e.setdefault("features", {}).update(feats)
        return
    edge = {"src": src, "dst": dst, "type": edge_type}
    if w is not None:
        edge["w"] = float(w)
    if feats:
        edge["features"] = dict(feats)
    if synthetic:
        edge["synthetic"] = True
    g["edges"].append(edge)
    ix["edges"][key_] = edge


def node_map(g: dict) -> dict:
    return {n["id"]: n for n in g["nodes"]}


def validate(g: dict) -> list[str]:
    """Return every law violation found (empty list = the graph is legal)."""
    errors: list[str] = []
    if not isinstance(g, dict) or g.get("meta", {}).get("schema") != SCHEMA:
        return [f"bad schema (expected {SCHEMA})"]

    seen: set[str] = set()
    types = node_map(g)
    for n in g["nodes"]:
        node_id, ntype, feats = n.get("id"), n.get("type"), n.get("features", {})
        if ntype not in NODE_TYPES:
            errors.append(f"{node_id}: unknown type {ntype!r}")
            continue
        if not str(node_id).startswith(f"{ntype}:"):
            errors.append(f"{node_id}: id not prefixed with type {ntype!r}")
        if node_id in seen:
            errors.append(f"{node_id}: duplicate id")
        seen.add(node_id)
        # Law 2: a demo row is not a graph citizen.
        if feats.get(DEMO_FEATURE):
            errors.append(f"{node_id}: demo row is not a graph citizen")
        for k, v in feats.items():
            if isinstance(v, float) and not math.isfinite(v):
                errors.append(f"{node_id}.features.{k}: non-finite value")
            if isinstance(v, str) and len(v) > 4096:
                errors.append(f"{node_id}.features.{k}: suspiciously large string")

    for i, e in enumerate(g["edges"]):
        etype = e.get("type")
        if etype not in EDGE_RULES:
            errors.append(f"edge[{i}]: unknown type {etype!r}")
            continue
        want_src, want_dst = EDGE_RULES[etype]
        s, d = e.get("src"), e.get("dst")
        if s not in types:
            errors.append(f"edge[{i}]: unknown src {s!r}")
            continue
        if d not in types:
            errors.append(f"edge[{i}]: unknown dst {d!r}")
            continue
        if types[s]["type"] != want_src or types[d]["type"] != want_dst:
            errors.append(
                f"edge[{i}] {etype}: expected {want_src}->{want_dst}, "
                f"got {types[s]['type']}->{types[d]['type']}")
        if s == d:
            errors.append(f"edge[{i}]: self-loop on {s}")
        for k, v in (e.get("features") or {}).items():
            if isinstance(v, float) and not math.isfinite(v):
                errors.append(f"edge[{i}].features.{k}: non-finite value")
    return errors


def graph_hash(g: dict) -> str:
    """sha256 over canonical nodes+edges, order-independent (sorted)."""
    payload = {
        "nodes": sorted(g["nodes"], key=lambda n: n["id"]),
        "edges": sorted(g["edges"], key=lambda e: (e["src"], e["type"], e["dst"])),
    }
    return hashlib.sha256(canonical(payload).encode("utf-8")).hexdigest()


def finalize(g: dict) -> dict:
    """Validate, sort, count, hash. Raises ValueError on any law violation."""
    errs = validate(g)
    if errs:
        raise ValueError("graph violates the data laws:\n  " + "\n  ".join(errs))
    g.pop("_index", None)   # private build state — never serialized, never hashed
    g["nodes"].sort(key=lambda n: n["id"])
    g["edges"].sort(key=lambda e: (e["src"], e["type"], e["dst"]))
    by_type: dict[str, int] = {}
    for n in g["nodes"]:
        by_type[n["type"]] = by_type.get(n["type"], 0) + 1
    edge_types: dict[str, int] = {}
    for e in g["edges"]:
        edge_types[e["type"]] = edge_types.get(e["type"], 0) + 1
    g["meta"]["counts"] = {
        "nodes": len(g["nodes"]),
        "edges": len(g["edges"]),
        "nodes_by_type": dict(sorted(by_type.items())),
        "edges_by_type": dict(sorted(edge_types.items())),
    }
    g["meta"]["graph_hash"] = graph_hash(g)
    return g


def stats(g: dict) -> str:
    c = g["meta"].get("counts", {})
    lines = [f"graph {g['meta']['graph_hash'][:12]}  "
             f"({c.get('nodes', 0)} nodes, {c.get('edges', 0)} edges)"]
    for t, n in c.get("nodes_by_type", {}).items():
        lines.append(f"  node {t:<12} {n}")
    for t, n in c.get("edges_by_type", {}).items():
        lines.append(f"  edge {t:<14} {n}")
    return "\n".join(lines)


def add_similar_edges(g: dict, k: int = 3) -> int:
    """Law-compliant kNN edges between homes over their numeric features.

    ALWAYS marked synthetic — these edges exist only to give the aggregator
    neighbors while the real graph is sparse; a learner must be able to tell
    observed structure from interpolated structure. Pure python (no numpy):
    the home count is small and this runs in the snapshot, not the hot path.
    """
    if k <= 0:
        return 0
    homes = [n for n in g["nodes"] if n["type"] == "home"]
    if len(homes) < 3:
        return 0
    keys = sorted({k2 for h in homes for k2, v in h["features"].items()
                   if isinstance(v, (int, float)) and not isinstance(v, bool)
                   and math.isfinite(v)})
    if not keys:
        return 0

    def is_num(v):
        return isinstance(v, (int, float)) and not isinstance(v, bool)

    lo = {k2: min([h["features"][k2] for h in homes if is_num(h["features"].get(k2))]
                  or [0]) for k2 in keys}
    hi = {k2: max([h["features"][k2] for h in homes if is_num(h["features"].get(k2))]
                  or [0]) for k2 in keys}

    def vec(h):
        out = []
        for k2 in keys:
            v = h["features"].get(k2)
            if is_num(v):
                span = hi[k2] - lo[k2]
                out.append((v - lo[k2]) / span if span else 0.0)
            else:
                out.append(0.5)  # unknown sits at the middle, never at 0
        return out

    vecs = {h["id"]: vec(h) for h in homes}
    added = 0
    ids = sorted(vecs)
    for a in ids:
        va = vecs[a]
        dists = sorted(
            (sum((x - y) ** 2 for x, y in zip(va, vecs[b])) ** 0.5, b)
            for b in ids if b != a)
        for dist, b in dists[:k]:
            before = len(g["edges"])
            add_edge(g, a, b, "similar", synthetic=True)
            added += len(g["edges"]) - before
    return added
