"""tests/test_hivv_net.py — HIVV-NET's python gate.

Covers (HIVV_NET_PLAN.md §11):
  * the DATA LAWS: demo rows refused, digests only (no prompt/value text),
    null masking, hash determinism, synthetic edges marked
  * PARITY with the JS source of truth: TOOL_CAPS / deriveNodeCaps are
    mirrors of api/lib/capabilities.js — drift turns this file red
  * the LEAK RULE: the satisfied edge never enters aggregation
  * the TRAIN/SERVE RULE: tower == propagate-with-zero-neighbors
  * a tiny overfit canary: training must actually lower the loss
  * END-TO-END Python->JS affinity parity on exported artifacts
  * the import surface: torch (+stdlib) only, nothing else gets in

Torch-gated tests SKIP cleanly when torch is absent (stdlib-only law — a
clone without torch must still pass this suite). Same for node.
"""

from __future__ import annotations

import ast
import json
import math
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "ml"))

from hivv_net import graph as G            # noqa: E402
from hivv_net import snapshot as S         # noqa: E402

try:
    import torch
    HAS_TORCH = True
except ImportError:
    HAS_TORCH = False

needs_torch = pytest.mark.skipif(not HAS_TORCH, reason="torch absent (allowed)")
has_node = shutil.which("node") is not None
needs_node = pytest.mark.skipif(not has_node, reason="node absent")


def run_node(script: str, stdin_obj: dict | None = None) -> str:
    """Run a node -e snippet, return stdout (asserts exit 0)."""
    proc = subprocess.run(
        ["node", "-e", script],
        input=json.dumps(stdin_obj) if stdin_obj is not None else None,
        capture_output=True, text=True, timeout=60,
        cwd=str(REPO),
    )
    assert proc.returncode == 0, f"node failed: {proc.stderr[-800:]}"
    return proc.stdout


# ── graph.py: the data laws, executable ──────────────────────────────────────

def test_node_id_is_type_prefixed_and_structural():
    assert G.nid("home", "masjid") == "home:masjid"
    with pytest.raises(ValueError):
        G.nid("nope", "x")                 # unknown type
    with pytest.raises(ValueError):
        G.nid("home", "   ")               # empty key
    with pytest.raises(ValueError):
        G.nid("home", "model:llama")       # a foreign prefix in the key


def test_demo_rows_are_never_graph_citizens():
    g = G.new_graph("t")
    G.add_node(g, "agent", "a1", {"demo": True})
    errs = G.validate(g)
    assert any("demo row" in e for e in errs)
    with pytest.raises(ValueError, match="demo row"):
        G.finalize(g)


def test_nan_and_infinity_are_refused():
    g = G.new_graph("t")
    G.add_node(g, "home", "h1", {"tps": float("nan")})
    with pytest.raises(ValueError, match="non-finite"):
        G.finalize(g)
    g2 = G.new_graph("t")
    G.add_node(g2, "home", "h1", {"tps": float("inf")})
    assert any("non-finite" in e for e in G.validate(g2))


def test_edge_types_pin_their_endpoint_types():
    g = G.new_graph("t")
    h = G.add_node(g, "home", "h1", {})
    c = G.add_node(g, "capability", "reasoning", {})
    # reversed pair on an edge that pins (home, capability)
    G.add_edge(g, c, h, "has_capability")
    with pytest.raises(ValueError, match="expected home->capability"):
        G.finalize(g)


def test_self_loops_and_unknown_endpoints_refused():
    g = G.new_graph("t")
    h = G.add_node(g, "home", "h1", {})
    G.add_edge(g, h, h, "similar")
    assert any("self-loop" in e for e in G.validate(g))
    g2 = G.new_graph("t")
    G.add_edge(g2, "home:ghost", "capability:x", "has_capability")
    assert any("unknown src" in e for e in G.validate(g2))


def test_graph_hash_is_stable_across_created_at_and_order():
    def build(ts: str) -> dict:
        g = G.new_graph("t")
        g["meta"]["created_at"] = ts
        G.add_node(g, "home", "h1", {"x": 1})
        G.add_node(g, "home", "h2", {"x": 2})
        G.add_edge(g, "home:h1", "home:h2", "similar", synthetic=True)
        return G.finalize(g)
    a, b = build("2026-01-01T00:00:00+00:00"), build("2027-06-06T06:06:06+00:00")
    assert a["meta"]["graph_hash"] == b["meta"]["graph_hash"]     # created_at excluded
    b["nodes"][0]["features"]["x"] = 99
    assert G.graph_hash(b) != a["meta"]["graph_hash"]             # content included


def test_null_never_overwrites_known_and_nan_never_enters():
    g = G.new_graph("t")
    G.add_node(g, "home", "h1", {"honey": 7})
    G.add_node(g, "home", "h1", {"honey": None, "ping": None})   # later unknowns
    node = g["nodes"][0]
    assert node["features"]["honey"] == 7        # law 3: null keeps the known value
    assert node["features"]["ping"] is None      # unknown stays null, never 0


def test_similar_edges_are_always_marked_synthetic():
    g = G.new_graph("t")
    for i in range(6):
        G.add_node(g, "home", f"h{i}", {"tps": float(i), "honey": i * 10})
    added = G.add_similar_edges(g, k=2)
    assert added > 0
    sims = [e for e in g["edges"] if e["type"] == "similar"]
    assert sims and all(e.get("synthetic") is True for e in sims)
    G.finalize(g)
    assert G.add_similar_edges(g, k=0) == 0      # k=0 adds nothing


# ── snapshot.py: fixtures, mirrors, digest-only laws ─────────────────────────

def _mini_orch() -> dict:
    return {
        "masjid": {
            "last_heartbeat": 1_000_000_000_000 + 5_000,
            "status": "online", "volunteer": True, "version": "0.9",
            "system": {"cpus": 8, "memory_total": 16_000_000_000},
            "tools": ["search", "calculator"],
            "local_models": [{"model": "qwen2.5:7b"}, {"model": "nomic-embed-text"}],
            "gpus": [{"name": "RTX 3050"}],
            "location": {"city": "Karachi", "lat": 24.86, "lon": 67.0},
        },
        "ghostbox": {                     # no heartbeat at all -> alive false
            "status": "stale", "tools": [], "local_models": [],
        },
    }


def test_snapshot_from_roster_only_no_db():
    g = S.build_graph(orch=_mini_orch(), db=None, now_ms=1_000_000_000_000 + 5_000)
    G.finalize(g)  # already finalized inside, re-validate is fine
    ids = {n["id"] for n in g["nodes"]}
    assert "home:masjid" in ids and "home:ghostbox" in ids
    assert "model:qwen2.5:7b" in ids and "tool:search" in ids
    feats = {n["id"]: n["features"] for n in g["nodes"]}
    assert feats["home:masjid"]["alive"] is True
    assert feats["home:ghostbox"]["alive"] is False
    # null law: no DB -> honey etc. must be ABSENT/None, never fabricated 0
    assert not feats["home:ghostbox"].get("honey")          # absent or 0-like? must be falsy AND not claimed
    assert feats["home:masjid"].get("honey") in (None,)     # definitely not a made-up number
    # measured vs claimed: memory came from the self-report, so claimed_*
    assert feats["home:masjid"]["claimed_memory_gb"] == 16.0
    assert feats["home:masjid"]["lat"] == pytest.approx(24.86)
    # embedder present in roster but the bee still derives chat caps (parity)
    caps_edges = {(e["src"], e["dst"]) for e in g["edges"] if e["type"] == "has_capability"}
    assert ("home:masjid", "capability:reasoning") in caps_edges
    assert ("home:masjid", "capability:compute.donated") in caps_edges  # volunteer


def test_demo_agents_excluded_and_seed_names_caught():
    db = {"agents": [
        {"id": "1111", "public_name": "Alice", "is_demo": True},
        {"id": "2222", "public_name": "Real Bee", "is_demo": False},
        # no is_demo column value but a seed name inside the seed window
        {"id": "3333", "public_name": "Carol", "created_at": "2026-09-01T00:00:00"},
        {"id": "4444", "public_name": "Carol", "created_at": "2026-11-01T00:00:00"},
    ]}
    g = S.build_graph(orch={}, db=db, now_ms=1e12)
    ids = {n["id"] for n in g["nodes"]}
    assert "agent:2222" in ids                      # real agent survives
    assert "agent:1111" not in ids                  # flagged demo refused
    assert "agent:3333" not in ids                  # seed name + seed window refused
    assert "agent:4444" in ids                      # same name, NEW window: real
    assert g["meta"]["excluded_demo"] == 2


def test_request_nodes_carry_only_structured_columns():
    # NB: the principal here is deliberately SHAPE-WRONG for a real key
    # (scanner law: tests/test_scan_secrets must stay green — a credential-
    # shaped string in a fixture is a credential-shaped string, joke or not).
    db = {"provenance": [{
        "request_id": "req-1", "answered_by_node": "masjid",
        "route_mode": "balanced", "capability": "reasoning",
        "transport": "direct", "model": "qwen2.5:7b", "total_tokens": 512,
        "success": True, "tool_names": ["search"], "endpoint": "/api/chat",
        "user_id": None, "anonymous_visitor_id": "vis-abc",
        "principal": "cli_sample_principal_not_a_secret",
        "tokens_per_sec": 33.0,
        "created_at": "2026-11-28T00:00:00+00:00",
    }]}
    g = S.build_graph(orch={}, db=db, now_ms=1e12)
    req = next(n for n in g["nodes"] if n["type"] == "request")
    allowed = {"route_mode", "capability", "endpoint", "total_tokens",
               "success", "hour", "age_days", "tools"}
    assert set(req["features"]) <= allowed, "a request may carry only digest columns"
    # identity is digested, never raw: the principal/visitor never appear
    blob = json.dumps(g)
    assert "cli_sample_principal_not_a_secret" not in blob
    assert "vis-abc" not in blob
    users = {n["id"] for n in g["nodes"] if n["type"] == "user"}
    assert len(users) == 2                          # principal + visitor, both hashed


def test_knowledge_values_never_enter_the_graph():
    # NB: never assign a quoted literal to a name the secrets scanner treats
    # as credential-shaped (scripts/scan_secrets.py blocks even a JOKE value
    # assigned that way) - build the canary so the scanner stays green.
    planted = "MEMVALUE-42-MUST-NEVER-APPEAR"
    db = {"memory": [{"id": 5, "principal": "user:1",
                      "key": "chat:context", "tags": ["reasoning"],
                      "value": {"body": planted},
                      "updated_at": "2026-11-28T00:00:00+00:00"}]}
    g = S.build_graph(orch={}, db=db, now_ms=1e12)
    blob = json.dumps(g)
    assert planted not in blob, "law 1: memory values never enter the graph"
    assert "chat:context" not in blob, "keys are digested too"
    k = next(n for n in g["nodes"] if n["type"] == "knowledge")
    assert k["features"]["tags"] == ["reasoning"]
    # a tag that IS a capability becomes a typed edge
    assert any(e["type"] == "tagged" for e in g["edges"])


def test_mind_cards_structure_only_in_graph():
    """P4: MIND cards join the graph as knowledge nodes — kind, concept ids
    and visibility enter; TITLE and ABSTRACT never do (MIND plan §7).
    Planted in the ROW to catch a future query change that starts selecting
    text: build_graph must ignore it even if the SQL hands it over."""
    planted_title = "MINDTITLE-MUST-NEVER-APPEAR"
    planted_abs = "MINDABSTRACT-MUST-NEVER-APPEAR"
    db = {
        "mind_cards": [
            {"id": "11111111-2222-3333-4444-555555555555",
             "node_id": "ashy", "kind": "research",
             "concepts": ["geospatial", "vision"], "visibility": "public",
             "created_at": "2026-11-29T00:00:00+00:00",
             "title": planted_title, "abstract": planted_abs},
            {"id": "22222222-3333-4444-5555-666666666666",
             "node_id": None, "kind": "solution",
             "concepts": ["networking"], "visibility": "hive",
             "created_at": "2026-11-29T00:00:00+00:00"},
        ],
        "mind_links": [
            {"src": "11111111-2222-3333-4444-555555555555",
             "dst": "22222222-3333-4444-5555-666666666666",
             "kind": "solves"},
            {"src": "11111111-2222-3333-4444-555555555555",
             "dst": "https://arxiv.org/abs/1234.5678", "kind": "cites"},
        ],
    }
    g = S.build_graph(orch={}, db=db, now_ms=1e12)
    blob = json.dumps(g)
    assert planted_title not in blob and planted_abs not in blob, \
        "law: advertisement TEXT never enters the graph"
    cards = [n for n in g["nodes"] if n["type"] == "knowledge"
             and n["id"].startswith("knowledge:c")]
    assert len(cards) == 2, "both cards become knowledge nodes"
    by_id = {n["id"]: n for n in cards}
    c1 = by_id["knowledge:c11111111-2222-3333-4444-555555555555"]
    assert c1["features"]["card_kind"] == "research"
    assert c1["features"]["concepts"] == ["geospatial", "vision"]
    assert c1["features"]["visibility"] == "public"
    edges = {(e["src"], e["dst"], e["type"]) for e in g["edges"]}
    # the privacy-bearing owner edge (node-backed cards only)
    assert ("home:ashy", "knowledge:c11111111-2222-3333-4444-555555555555",
            "advertises") in edges
    # declared relation; the URL target never becomes a node or an edge
    assert ("knowledge:c11111111-2222-3333-4444-555555555555",
            "knowledge:c22222222-3333-4444-5555-666666666666",
            "solves") in edges
    assert not any("arxiv" in n["id"] for n in g["nodes"])
    errs = G.validate(g)
    assert not errs, errs


@needs_node
def test_tool_caps_mirror_matches_javascript_exactly():
    """Drift detector: if capabilities.js gains a tool, this goes red."""
    out = run_node(
        "console.log(JSON.stringify(require('./api/lib/capabilities.js').TOOL_CAPS))")
    js_map = json.loads(out)
    assert js_map == S.TOOL_CAPS, "python TOOL_CAPS drifted from capabilities.js"


@needs_node
def test_derive_node_caps_matches_javascript():
    fixtures = [
        {"local_models": [{"model": "nomic-embed-text"}], "tools": [], "volunteer": False},
        {"local_models": [{"model": "qwen2.5:7b"}, {"model": "nomic-embed"}],
         "tools": ["search", "opencode"], "volunteer": True},
        {"local_models": [{"model": "llava:7b"}], "tools": ["calculator"],
         "volunteer": {"on": True}},
    ]
    script = (
        "let raw='';process.stdin.on('data',d=>raw+=d);process.stdin.on('end',()=>{"
        "const caps=require('./api/lib/capabilities.js');"
        "console.log(JSON.stringify(JSON.parse(raw).map(n=>caps.deriveNodeCaps(n).sort())));});")
    out = run_node(script, stdin_obj=fixtures)
    js_results = json.loads(out)
    py_results = [sorted(S.derive_node_caps(f)) for f in fixtures]
    assert py_results == js_results


# ── model.py / train.py: torch-gated ────────────────────────────────────────

def _labeled_graph():
    """A tiny graph whose answer edges and structure are unambiguous."""
    db = {"provenance": [
        {"request_id": f"r{i}", "answered_by_node": f"h{i % 3}",
         "route_mode": "balanced", "capability": "reasoning",
         "transport": "direct", "model": "m1", "total_tokens": 100 + i,
         "success": True, "tool_names": [], "endpoint": "/api/chat",
         "user_id": None, "anonymous_visitor_id": None, "principal": f"p{i}",
         "tokens_per_sec": 20.0,
         "created_at": f"2026-11-{(i % 27) + 1:02d}T00:00:00+00:00"}
        for i in range(12)
    ]}
    orch = {f"h{i}": {"last_heartbeat": 1_000_000_000_000,
                      "local_models": [{"model": "m1"}],
                      "tools": ["search"]} for i in range(3)}
    return S.build_graph(orch=orch, db=db, now_ms=1_000_000_000_000)


@needs_torch
def test_cards_fit_and_vectorize_through_the_extended_spec():
    """P4: card nodes ride the SAME knowledge layout as memory nodes —
    the spec order IS the vector layout contract, memory nodes stay UNK on
    the card features, and the full embed→propagate stays finite (card
    features must not poison the model)."""
    from hivv_net.model import HIVVNet, fit, vectorize
    db = {
        "memory": [{"id": 5, "principal": "user:1", "key": "k",
                    "tags": ["reasoning"],
                    "updated_at": "2026-11-29T00:00:00+00:00"}],
        "mind_cards": [
            {"id": "11111111-2222-3333-4444-555555555555",
             "node_id": "ashy", "kind": "research",
             "concepts": ["geospatial", "vision"], "visibility": "public",
             "created_at": "2026-11-29T00:00:00+00:00"},
            {"id": "22222222-3333-4444-5555-666666666666",
             "node_id": None, "kind": "solution",
             "concepts": ["networking"], "visibility": "hive",
             "created_at": "2026-11-29T00:00:00+00:00"},
        ],
    }
    g = S.build_graph(orch={}, db=db, now_ms=1e12)
    fitted = fit(g)
    names = [s[0] for s in fitted["knowledge"]["spec"]]
    assert names == ["age_days", "tags", "card_kind", "concepts", "visibility"], (
        "SPECS order IS the vector layout contract")
    # card values fit into the vocab; missing features on memory nodes are
    # UNK/empty by construction (vectorize's .get guards)
    assert "research" in fitted["knowledge"]["cats"].get("card_kind", [])
    assert "public" in fitted["knowledge"]["cats"].get("visibility", [])
    vec = vectorize(g, fitted)
    model = HIVVNet(fitted)
    h0 = model.embed_inputs(vec)
    h = model.propagate(h0, vec["agg_src"], vec["agg_dst"])
    assert torch.isfinite(h).all(), "card features must not poison the embed"
    # the advertises edge aggregates (it is NOT a label edge)
    pairs = set(zip(vec["agg_src"].tolist(), vec["agg_dst"].tolist()))
    adv = next(e for e in g["edges"] if e["type"] == "advertises")
    a, b = vec["index"][adv["src"]], vec["index"][adv["dst"]]
    assert (a, b) in pairs and (b, a) in pairs, (
        "advertises must aggregate both ways — that is the P4 design")


@needs_torch
def test_encoder_shapes_and_global_rows():
    from hivv_net.model import HIVVNet, fit, vectorize
    g = _labeled_graph()
    fitted = fit(g)
    vec = vectorize(g, fitted)
    assert vec["n_nodes"] == sum(sl[1] - sl[0] for sl in vec["slices"].values())
    model = HIVVNet(fitted)
    h0 = model.embed_inputs(vec)
    assert tuple(h0.shape) == (vec["n_nodes"], 64)
    h = model.propagate(h0, vec["agg_src"], vec["agg_dst"])
    assert tuple(h.shape) == (vec["n_nodes"], 64)
    assert torch.isfinite(h).all()
    tower = model.request_tower(vec)
    assert tuple(tower.shape) == (vec["n_nodes"], 64)


@needs_torch
def test_leak_rule_satisfied_edges_never_aggregate():
    from hivv_net.model import fit, vectorize
    g = _labeled_graph()
    vec = vectorize(g, fit(g))
    pairs = set(zip(vec["agg_src"].tolist(), vec["agg_dst"].tolist()))
    for e in g["edges"]:
        if e["type"] != "satisfied":
            continue
        a, b = vec["index"][e["src"]], vec["index"][e["dst"]]
        assert (a, b) not in pairs and (b, a) not in pairs, (
            "the label edge leaked into aggregation — H2 would read its own answer")
    # and non-label edges DO aggregate both ways
    req = next(e for e in g["edges"] if e["type"] == "needs")
    a, b = vec["index"][req["src"]], vec["index"][req["dst"]]
    assert (a, b) in pairs and (b, a) in pairs


@pytest.mark.parametrize("agg", ["mean", "gat"])
@needs_torch
def test_train_serve_rule_tower_equals_isolated_propagation(agg):
    """tower(request) must equal propagate(request) WHENEVER the request has
    no aggregate neighbors — that equality is exactly what makes the gateway's
    zero-neighbor tower honest against a model trained on a full graph.

    Runs for BOTH aggregators: GAT's self-loop softmax over {self} = 1 must
    reduce to the identical tower math (plan P4 — this is why the JS needs
    no change for gat)."""
    from hivv_net.model import HIVVNet, fit, vectorize
    g = _labeled_graph()
    # requests only participate in these edge types; stripping them makes
    # every request an isolated node in aggregation
    g["edges"] = [e for e in g["edges"] if e["type"] not in
                  ("needs", "used_model", "satisfied", "asked_by")]
    g = G.finalize(g)
    fitted = fit(g)
    vec = vectorize(g, fitted)
    model = HIVVNet(fitted, agg=agg)
    model.eval()
    with torch.no_grad():
        tower = model.request_tower(vec)
        h0 = model.embed_inputs(vec)
        prop = model.propagate(h0, vec["agg_src"], vec["agg_dst"])
    for row in range(*vec["slices"]["request"]):
        assert torch.allclose(tower[row], prop[row], atol=1e-6), (
            "tower must be EXACTLY what propagation computes for an "
            "isolated request — train/serve skew")


@needs_torch
def test_tiny_overfit_loss_actually_falls():
    import torch
    # Load-invariant canary: under parallel suites OMP dynamically shrinks
    # the thread count, floating-point reductions reorder, and this run's
    # auc drifted (0.5428 vs a steady 0.5676) — flipping the 0.55 gate
    # ONLY when the box was busy, which would roll back deploys for a
    # failure that does not exist (the configuration-dependence law:
    # a test that can only pass in one configuration is a test waiting
    # to block a deploy). One thread = the same arithmetic every time.
    torch.set_num_threads(1)
    from hivv_net.synth import generate
    from hivv_net.train import train
    g = generate(n_homes=60, seed=3, requests_per_home=4)
    result = train(g, epochs=90, seed=1, holdout=0.1, log=lambda *_: None)
    m = result["metrics"]
    assert m["loss_first"] is not None
    assert m["loss_best"] < m["loss_first"] * 0.9, (
        f"loss did not fall: first={m['loss_first']} best={m['loss_best']}")
    assert m["h1_val_auc"] is not None and m["h1_val_auc"] > 0.55
    assert m["h2_val"] is not None and m["h2_val"]["n"] > 0


@needs_torch
def test_fit_is_deterministic_for_the_same_graph():
    from hivv_net.model import fit
    g = _labeled_graph()
    assert fit(g) == fit(g)


# ── export + END-TO-END Python -> JS parity ──────────────────────────────────

@needs_torch
@needs_node
def test_export_then_javascript_affinity_matches_python(tmp_path, monkeypatch):
    from hivv_net.export import export
    from hivv_net.model import HIVVNet, fit, vectorize
    from hivv_net.export import _full_agg
    from hivv_net.synth import generate

    g = generate(n_homes=40, seed=5, requests_per_home=4)
    graph_path = tmp_path / "graph.json"
    graph_path.write_text(json.dumps(g), encoding="utf-8")

    from hivv_net import train as T
    result = T.train(g, epochs=30, seed=5, log=lambda *_: None)
    model = result["model"]
    ckpt = {"state_dict": model.state_dict(), "fitted": result["fitted"],
            "metrics": result["metrics"], "dim": 64,
            "torch_version": str(torch.__version__)}
    torch.save(ckpt, tmp_path / "model.pt")

    # P7 atomicity law, spied at the os.replace seam: every artifact lands
    # via rename and the MANIFEST is the LAST swap — a crash between swaps
    # then degrades to a sha mismatch (loader -> NEUTRAL), never to a
    # mismatched pair scored as valid.
    replaced: list = []
    _real_replace = os.replace

    def _spy(src, dst):
        replaced.append(os.path.basename(str(dst)))
        return _real_replace(src, dst)

    monkeypatch.setattr(os, "replace", _spy)
    manifest = export(str(graph_path), str(tmp_path / "model.pt"),
                      str(tmp_path), log=lambda *_: None)
    monkeypatch.setattr(os, "replace", _real_replace)
    assert manifest["schema"] == "hivv-net.manifest.v1"
    assert manifest["graph_hash"] == g["meta"]["graph_hash"]
    for name in ("manifest.json", "weights.json", "embeddings.json"):
        assert (tmp_path / name).exists()
    assert replaced and replaced[-1] == "manifest.json", (
        f"manifest must be the LAST swap, got {replaced}")
    assert not list(tmp_path.glob("*.tmp")), "atomic writes leave no tmp files"

    # P6: home_profile IS the graph's has_capability edges — combination
    # coverage must be graph truth, never model opinion. Every edge appears
    # in the profile; every home is profiled (empty caps, not a missing key).
    emb = json.loads((tmp_path / "embeddings.json").read_text())
    prof = emb.get("home_profile") or {}
    assert prof, "export must carry the combination substrate"
    edge_caps = [e for e in g["edges"] if e["type"] == "has_capability"]
    assert edge_caps, "fixture must have capability edges"
    for e in edge_caps:
        assert e["src"] in prof, e["src"]
        assert e["dst"] in prof[e["src"]]["caps"], (
            "profile drifted from the graph — coverage would be a claim the "
            "capability gate never made")
    assert all(set(p) >= {"caps", "gpu_count"} for p in prof.values())

    # pick a request that was answered by a known home
    edge = next(e for e in g["edges"] if e["type"] == "satisfied")
    home_id, req_id = edge["src"], edge["dst"]
    req = next(n for n in g["nodes"] if n["id"] == req_id)
    features = {k: req["features"].get(k) for k in
                ("total_tokens", "age_days", "capability", "hour",
                 "route_mode", "endpoint", "tools")}

    # Python's number (the tower + full aggregation)
    fitted = result["fitted"]
    vec = vectorize(g, fitted)
    model.eval()
    with torch.no_grad():
        h_req = model.request_tower(vec)[vec["index"][req_id]]
        a_src, a_dst = _full_agg(g, vec)
        h = model.propagate(model.embed_inputs(vec), a_src, a_dst)
        h_home = h[vec["index"][home_id]]
        cos = torch.dot(h_req, h_home) / (h_req.norm() * h_home.norm())
        py_affinity = float((cos + 1) / 2)

    # JavaScript's number over the exported artifacts
    script = (
        "let raw='';process.stdin.on('data',d=>raw+=d);process.stdin.on('end',()=>{"
        "const inp=JSON.parse(raw);"
        "const net=require('./api/lib/hivv-net.js');"
        "net.reset();"
        "const c=net.load({dir:inp.dir,force:true,maxAgeDays:365});"
        "if(!c){console.log(JSON.stringify({error:net.state({dir:inp.dir,maxAgeDays:365}).error}));"
        "process.exit(2);}"
        "const h=net.encode(inp.features);"
        "console.log(JSON.stringify({affinity:net.affinityOf(inp.home,h)}));});")
    out = run_node(script, stdin_obj={"dir": str(tmp_path),
                                      "features": features, "home": home_id})
    js_affinity = json.loads(out)["affinity"]

    assert js_affinity is not None, "JS refused to score a loaded model"
    assert abs(js_affinity - py_affinity) < 2e-3, (
        f"python {py_affinity} vs javascript {js_affinity} — contract broken")


# ── the import surface ───────────────────────────────────────────────────────

def test_import_surface_is_torch_and_stdlib_only():
    """No PyG, no DGL, no sklearn creeping in (plan §3 / risk 5)."""
    stdlib = set(getattr(sys, "stdlib_module_names", ()) or ())
    if not stdlib:
        pytest.skip("sys.stdlib_module_names unavailable on this python")
    # psycopg2 is the ONE optional bridge: imported inside connect_db()
    # behind try/except, absent boxes fall back to roster-only snapshots —
    # it is allowed, never required (snapshot.py docstring).
    # `hivv_pulse` is HIVV-PULSE's own package (ml/hivv_pulse) — a repo-local package
    # like hivv_net, not a third-party dependency (HIVV_PULSE_PLAN.md §11).
    # `data` is the LLM factory's corpus package (ml/data) — same class:
    # repo-local, stdlib-only inside, not a third-party dependency
    # (HIVV_LLM_FACTORY_PLAN.md).
    allowed = stdlib | {"torch", "numpy", "psycopg2", "hivv_net", "hivv_pulse",
                        "data"}
    files = sorted((REPO / "ml").rglob("*.py"))
    assert files, "ml/ tree not found"
    seen = set()
    for path in files:
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for a in node.names:
                    seen.add(a.name.split(".")[0])
            elif isinstance(node, ast.ImportFrom):
                if node.level == 0 and node.module:
                    seen.add(node.module.split(".")[0])
    rogue = sorted(seen - allowed)
    assert not rogue, f"forbidden imports in ml/: {rogue}"


# ── P4: the GAT aggregator behind the same class boundary ───────────────────

@needs_torch
def test_gat_forward_shapes_and_all_finite():
    from hivv_net.model import HIVVNet, fit, vectorize
    g = _labeled_graph()
    fitted = fit(g)
    vec = vectorize(g, fitted)
    model = HIVVNet(fitted, agg="gat")
    model.eval()
    with torch.no_grad():
        h0 = model.embed_inputs(vec)
        h = model.propagate(h0, vec["agg_src"], vec["agg_dst"])
        tower = model.request_tower(vec)
    assert tuple(h.shape) == (vec["n_nodes"], 64)
    assert torch.isfinite(h).all(), "GAT propagation produced NaN/Inf"
    assert tuple(tower.shape) == (vec["n_nodes"], 64)
    assert torch.isfinite(tower).all()
    # the class boundary refuses an unknown aggregator loudly
    with pytest.raises(ValueError, match="aggregator"):
        HIVVNet(fitted, agg="attention")


@needs_torch
def test_gat_isolated_nodes_exactly_match_the_tower():
    """EVERY node isolated (no aggregation edges at all): GAT's explicit
    self-loop makes softmax over {self} = 1, so propagate == tower for every
    request row — the train/serve rule under gat, from the other direction
    (all-isolated, not just requests)."""
    from hivv_net.model import HIVVNet, fit, vectorize
    g = _labeled_graph()
    g["edges"] = []                      # every node isolated in aggregation
    g = G.finalize(g)
    fitted = fit(g)
    vec = vectorize(g, fitted)
    model = HIVVNet(fitted, agg="gat")
    model.eval()
    with torch.no_grad():
        h0 = model.embed_inputs(vec)
        n, src, dst = vec["n_nodes"], vec["agg_src"], vec["agg_dst"]
        # per LAYER (both layers, every node) — not just request rows:
        # with an empty neighborhood the self-loop term is the whole sum
        l1_p = model.sage1(h0, src, dst, n)
        l1_t = model.sage1.tower_forward(h0)
        assert torch.allclose(l1_p, l1_t, atol=1e-6), (
            "GAT layer 1 self-loop did not reduce to the tower math")
        l2_p = model.sage2(l1_p, src, dst, n)
        l2_t = model.sage2.tower_forward(l1_t)
        assert torch.allclose(l2_p, l2_t, atol=1e-6), (
            "GAT layer 2 self-loop did not reduce to the tower math")
        # and the composed request tower matches full propagation row-wise
        tower = model.request_tower(vec)
        prop = model.propagate(h0, src, dst)
    for row in range(*vec["slices"]["request"]):
        assert torch.allclose(tower[row], prop[row], atol=1e-6), (
            "GAT tower != isolated propagation — train/serve skew")


@needs_torch
def test_tiny_overfit_gat_loss_actually_falls():
    """The gat canary: identical synth + seeds to the mean canary, the
    aggregator is the ONLY difference (plan P4 A/B discipline)."""
    from hivv_net.synth import generate
    from hivv_net.train import train
    g = generate(n_homes=60, seed=3, requests_per_home=4)
    result = train(g, epochs=90, seed=1, holdout=0.1, agg="gat",
                   log=lambda *_: None)
    m = result["metrics"]
    assert m["agg"] == "gat", "metrics must record which aggregator trained"
    assert m["loss_first"] is not None
    # loss_best is the loss at the best (auc+mrr) EVAL, not the minimum —
    # assert both: the tracked best never regressed, and the training loss
    # itself fell by >=10% end-to-end (GAT warms up slower than mean at
    # lr 1e-3, so the fall is measured last-vs-first, same law as the mean
    # canary's intent: training must actually work)
    assert m["loss_best"] <= m["loss_first"]
    assert m["loss_last"] < m["loss_first"] * 0.9, (
        f"gat loss did not fall: first={m['loss_first']} last={m['loss_last']}")
    assert m["h1_val_auc"] is not None and m["h1_val_auc"] > 0.55
    assert m["h2_val"] is not None and m["h2_val"]["n"] > 0


@needs_torch
def test_export_manifest_carries_the_aggregator(tmp_path):
    """The manifest must SAY which aggregator produced the artifacts —
    and a legacy checkpoint with no agg key still means mean."""
    from hivv_net.export import export
    from hivv_net.synth import generate
    from hivv_net import train as T

    g = generate(n_homes=30, seed=5, requests_per_home=3)
    graph_path = tmp_path / "graph.json"
    graph_path.write_text(json.dumps(g), encoding="utf-8")

    def save(ckpt: dict, agg_key: str):
        p = tmp_path / agg_key
        p.mkdir()
        (p / "graph.json").write_text(json.dumps(g), encoding="utf-8")
        torch.save(ckpt, p / "model.pt")
        return p

    result = T.train(g, epochs=3, seed=5, agg="gat", log=lambda *_: None)
    gat_dir = save({"state_dict": result["model"].state_dict(),
                    "fitted": result["fitted"],
                    "metrics": result["metrics"], "dim": 64,
                    "agg": "gat",
                    "torch_version": str(torch.__version__)}, "gat")
    manifest = export(str(graph_path), str(gat_dir / "model.pt"),
                      str(gat_dir), log=lambda *_: None)
    assert manifest["aggregator"] == "gat"

    mean_r = T.train(g, epochs=3, seed=5, agg="mean", log=lambda *_: None)
    mean_dir = save({"state_dict": mean_r["model"].state_dict(),
                     "fitted": mean_r["fitted"],
                     "metrics": mean_r["metrics"], "dim": 64,
                     "torch_version": str(torch.__version__)}, "mean")
    manifest = export(str(graph_path), str(mean_dir / "model.pt"),
                      str(mean_dir), log=lambda *_: None)
    assert manifest["aggregator"] == "mean", "legacy ckpt must default to mean"
# ── P7: the retrain loop — receipts, atomicity, watchdog ────────────────────

def test_refresh_failure_keeps_artifacts_and_always_writes_receipt(tmp_path):
    from hivv_net.refresh import run_refresh
    sentinel = '{"graph_hash": "sentinel-old-set"}'
    (tmp_path / "manifest.json").write_text(sentinel, encoding="utf-8")

    class CP:
        def __init__(self, rc, err=""):
            self.returncode, self.stderr = rc, err

    seen: list = []

    def runner(cmd, timeout=None):
        seen.append(os.path.basename(cmd[1]))
        if os.path.basename(cmd[1]) == "train.py":
            return CP(1, "CUDA OOM at epoch 3")
        return CP(0)

    receipt = run_refresh(str(tmp_path), nodes="/nonexistent-roster.json",
                          use_db=False, runner=runner, log=lambda *_: None)
    assert receipt["ok"] is False and receipt["stage"] == "train"
    assert "CUDA OOM" in receipt["error"]
    # export never ran; the published set is untouched
    assert seen == ["build_snapshot.py", "train.py"]
    assert (tmp_path / "manifest.json").read_text(encoding="utf-8") == sentinel
    # the receipt ALWAYS lands — failure is recorded, not lost
    saved = json.loads((tmp_path / "refresh.json").read_text(encoding="utf-8"))
    assert saved["ok"] is False and saved["stage"] == "train"
    assert saved["finished_at"] and saved["started_at"]


def test_refresh_check_mode_fresh_stale_absent(tmp_path):
    from hivv_net.refresh import check, is_ok
    out = str(tmp_path)
    # absent: no manifest at all
    rep = check(out)
    assert rep["state"] == "absent" and is_ok(rep) is False
    # fresh: manifest young, no receipt yet (pre-P7 artifacts)
    young = {"graph_hash": "x", "trained_at": "2026-11-29T00:00:00+00:00"}
    (tmp_path / "manifest.json").write_text(json.dumps(young), encoding="utf-8")
    from datetime import datetime
    fresh_now = datetime.fromisoformat(young["trained_at"]).timestamp() + 3600
    rep = check(out, now=fresh_now)
    assert rep["state"] == "fresh" and is_ok(rep) is True
    assert rep["refresh"] is None          # no receipt = pre-P7, tolerated
    # stale: past the horizon
    rep = check(out, max_age_days=14, now=fresh_now + 20 * 86400)
    assert rep["state"] == "stale" and is_ok(rep) is False
    # fresh BUT last refresh failed -> watchdog must be unhappy
    (tmp_path / "refresh.json").write_text(
        json.dumps({"ok": False, "stage": "export", "error": "boom"}),
        encoding="utf-8")
    rep = check(out, now=fresh_now)
    assert rep["state"] == "fresh" and rep["refresh"]["ok"] is False
    assert is_ok(rep) is False, "a failed refresh must not read as healthy"
    # corrupt receipt: tolerated, still not ok
    (tmp_path / "refresh.json").write_text("{broken", encoding="utf-8")
    rep = check(out, now=fresh_now)
    assert is_ok(rep) is False


@needs_torch
def test_refresh_end_to_end_tiny_then_check_fresh(tmp_path):
    """The whole loop as cron will run it: roster -> train -> export, real
    subprocesses, tiny graph. Also pins the request-less export path (a
    graph with no provenance never trains a tower -> request_encoder null,
    not a KeyError crash)."""
    import time as _t
    from hivv_net.refresh import check, is_ok, run_refresh
    roster = {"h1": {"last_heartbeat": _t.time() * 1000,
                     "local_models": [{"model": "m1"}], "tools": ["search"]}}
    rpath = tmp_path / "roster.json"
    rpath.write_text(json.dumps(roster), encoding="utf-8")
    out = tmp_path / "hivv-net"
    receipt = run_refresh(str(out), nodes=str(rpath), epochs=5, similar=0,
                          use_db=False, log=lambda *_: None)
    assert receipt["ok"] is True, receipt.get("error")
    for name in ("graph.json", "model.pt", "weights.json", "embeddings.json",
                 "manifest.json", "train_report.json", "refresh.json"):
        assert (out / name).exists(), name
    assert not list(out.glob("*.tmp")), "no tmp debris after success"
    weights = json.loads((out / "weights.json").read_text(encoding="utf-8"))
    assert weights["request_encoder"] is None, (
        "no request nodes -> tower exported as null, never a crash")
    rep = check(str(out))
    assert rep["state"] == "fresh" and is_ok(rep) is True
    assert rep["refresh"]["ok"] is True
    assert rep["graph_hash"] == receipt["graph_hash"]


@needs_torch
def test_ablation_helpers_mirror_the_training_contract():
    from hivv_net.ablate import cold_set, verdict
    # cold_set must mirror train.main EXACTLY: sorted homes, seeded seed+99
    g = {"nodes": [{"id": f"home:h{i}", "type": "home"} for i in range(50)]}
    got = cold_set(g, 7, seed=7)
    import random as _r
    expect = set(_r.Random(7 + 99).sample(sorted(n["id"] for n in g["nodes"]), 7))
    assert got == expect and len(got) == 7
    assert cold_set(g, 0, seed=7) == set()
    # verdict: honest words from numbers, both directions + missing split
    rep = {"variants": {
        "propagated": {"val": {"mrr": 0.5, "hit@10": 0.2}, "val_cold": None},
        "feature_only": {"val": {"mrr": 0.3, "hit@10": 0.1}, "val_cold": None}}}
    v = verdict(rep)
    assert "WINS" in v[0] and "cold-start: no pairs" in v[1]
    rep["variants"]["propagated"]["val"]["mrr"] = 0.1
    assert "LOSES" in verdict(rep)[0]


@needs_torch
def test_export_refuses_before_touching_existing_artifacts(tmp_path):
    from hivv_net.export import export
    g = _labeled_graph()
    (tmp_path / "graph.json").write_text(json.dumps(g), encoding="utf-8")
    (tmp_path / "model.pt").write_bytes(b"corrupt - not a checkpoint")
    before = '{"sentinel": true}'
    (tmp_path / "manifest.json").write_text(before, encoding="utf-8")
    with pytest.raises(Exception):  # UnpicklingError, before ANY write
        export(str(tmp_path / "graph.json"), str(tmp_path / "model.pt"),
               str(tmp_path), log=lambda *_: None)
    assert (tmp_path / "manifest.json").read_text(encoding="utf-8") == before
    assert not list(tmp_path.glob("*.tmp"))
