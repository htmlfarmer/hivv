# HIVV.org — HIVV-NET: the hive's own graph brain

> Written 2026-11-28 · Last updated 2026-11-29 · Status: **☑ P1–P3 shipped
> (graph builder · GraphSAGE · the neutral factor)** · Priority: **CRITICAL**
> Architecture: **GraphSAGE** (shipped goal) · **GAT** (experimental) · **TGN** (later)
> Legend: ☐ not started · ◐ in progress · ☑ done

HIVV is fundamentally a graph of interconnected capabilities, resources and
relationships. **HIVV-NET** gives that graph a learned mind: every home, user,
agent, model, capability, skill, API, task and knowledge fragment becomes a
node in one vector space, so the hive can answer *"who is best suited to
THIS?"* — including for homes it has never seen before.

> Companion work: [`HIVV_NN_PLAN.md`](HIVV_NN_PLAN.md) catalogs the sibling
> small-NN fleet + the benchmark harness (`scripts/nn-bench/`) — same repo,
> different brain: that one CLASSIFIES, this one EMBEDS THE GRAPH.

> **This is the first learned model in the repo.** `HIVV_ROUTING_PLAN.md:353`
> currently reads *"No ML model for routing (the Scout **is** the model;
> p_wise is Bayes + lookup, not learned weights)"*. HIVV-NET **amends that
> non-goal**: p_wise stays the statistical prior, the factor vector stays the
> decision — and one new *neutral* factor carries what the graph has learned.

---

## §0 What already exists (build on it, don't fork it)

| Substrate | Where | What HIVV-NET takes |
|---|---|---|
| The factor vector | `api/lib/route-factors.js` — `FACTORS` (40–52), `DEFAULT_WEIGHTS` (62–100), `computeFactors` (266–286), `weightsFor` (289–300), `scoreWith` (306–317) | eleven factors, weights-as-data, gates-stay-gates — HIVV-NET adds **factor #12, `affinity`, weight 0 by default** |
| The scorer | `api/lib/router.js` `_scoreTargets` (731–874) — per-candidate feature dict → `computeFactors` (833–849) | the exact place a per-candidate affinity enters |
| The explainability contract | `routePreview` (router.js 942–1017) → `GET /api/capabilities/route/dry-run` (capability-routes.js 53–67) → `hivv route` (hivv-cli.py 8609–8677) | where HIVV-NET must show its work, in the shape users already read |
| Node roster + liveness | `orchestrator.js` — `registerNode` (251–437), `updateHeartbeat` (439–578), `isLive` (599), `HIVV_NODES_FILE` JSON (145/169) | home nodes: `local_models`, `tools`, `gpus`, `location`, `current_load` — **and the no-DB loader path** |
| Capabilities | `capabilities.js` — `deriveNodeCaps` (144–165), `hiveSummary` (168–193) | home → capability edges, derived from hub-observed truth; capability×node view already exists |
| Perf EWMA | `perf.js` (`node::model::via` keyed) + `hivv_model_perf` | measured speed/TTFT per home·model edge |
| Honey / trust | `honey.js` + `hivv_node_stats` + `trust.js` (`no data is null, never 0`) | trust features; the null-law is inherited verbatim |
| Task foundation | `task-queue.js` + `hivv_task_queue` | task → worker edges, kind/priority |
| **Provenance ledger** | `hivv_request_provenance` — **4,485 real rows** (`answered_by_node`, `route_mode`, `model`, tokens, success, TTFT) | **the training labels** |
| Agents / relationships | `hivv_agents` + `hivv_relationships` (typed weighted edges, migration 003:94) | agent nodes + edges — **`is_demo` rows excluded** (migration 033 law: the seeded graph was fiction) |
| Knowledge | `hivv_memory` (022:27 — key, value, tags) | knowledge nodes from **keys/tags only, never values** |
| Local-first law | `tests/local_install/` + stdlib-only import discipline (`hivv-cli.py:4`) | no DB, no net, no torch ⇒ gateway boots, factor neutral |

**Not present today:** any learned model anywhere. Adjacent: `EMBED_MODEL_RE`
in `model-kind.js` (embedders exist as node models but are excluded from chat
routing), the only `import torch` in the repo is `scripts/whisper-stt-server.py`
/ `kokoro-tts-server.py`. There is **no** `requirements.txt`/`pyproject` — the
repo's contract is a clone runs with zero pip installs.

## §1 The question HIVV-NET answers

> A request arrives: *"Python programming assistance, GPU capacity,
> scientific research."* Which home — or which **combination of homes** — is
> best suited to it?

Today the eleven factors answer per-candidate with hand-tuned weights, and
each candidate is seen **in isolation**: a bee's neighborhood (its models, its
tools, its history of serving this kind of work) only enters as a flat feature
row. A GNN sees the **neighborhood** — this home sits next to `qwen2.5`,
advertises `code_interpreter`, has satisfied 40 similar requests, is one hop
from a GPU — and GraphSAGE aggregates exactly that, then generalizes to homes
whose own history is thin, because their *neighbors* carry the signal.

## §2 The graph — schema and data laws

Heterogeneous, projected into one shared space (§3). Node types:

| Type | Source | Features (measured; `null` = no data, never 0) |
|---|---|---|
| `home` | orchestrator roster + `hivv_node_stats` + heartbeats | alive(`isLive`), honey, rank(one-hot), minutes_online, jobs, tokens, streak, tps, ping, free_vram, cpu/mem, gpus, geo (only if shared), volunteer, `claimed_*` kept separate from observed |
| `user` | `users` (aggregate only) | request-volume bucket, tenure bucket — stable id, nothing else |
| `agent` | `hivv_agents` (**`is_demo = false` only**) | trust score, kind, active flag |
| `model` | `node.local_models[]` + `hivv_model_perf` | family(hashed), ctx bucket, quality tier (`router._qualityOf`), served-locally flag |
| `provider` | `ai_providers` | cost bucket, active flag — cloud APIs the hive can call |
| `capability` | `hivv_capabilities` | tier one-hot, default verdict |
| `tool`/`skill` | `toolkit.js` catalog + `.opencode/skills/` | capability key, runs-on, source (tool vs skill) |
| `request` | `hivv_request_provenance` | **digest features only**: route_mode, capability, transport, token bucket, tool_names (hashed), time bucket, success |
| `task` | `hivv_task_queue` + `hivv_tasks` | kind, state, priority bucket; project clusters = task subgraphs (P6) |
| `knowledge` | `hivv_memory` | **keys + tags only — values never enter the graph** |

Edges: `home -SERVES-> model` · `home -HAS-> capability` · `home -HAS-> tool` ·
`home -SATISFIED-> request` (**label edge**) · `home -WORKED_ON-> task` ·
`home -BELONGS_TO-> user` · `agent -RUNS_ON-> home` ·
`request -NEEDS-> capability` · `request -USED-> model` ·
`provider -OFFERS-> model` · `knowledge -TAGGED-> capability` ·
`home -SIMILAR_TO-> home` (kNN in feature space, **marked synthetic** — exists
only to give the aggregator neighbors while the real graph is sparse).

### The data laws (executable, same family as the live-numbers law)

1. **Raw prompts and raw outputs NEVER enter the graph.** Provenance stores
   only SHA-256 digests and token counts; request nodes are structured
   columns, never text.
2. **`is_demo` rows are never graph citizens** — not nodes, not edges, not
   training examples (migration 033 law; `hivv_relationships` was seeded
   fiction).
3. **`null` ≠ `0`.** Unknown TTFT is masked (`known=0` flag + neutral impute),
   never zero-filled into a confident lie.
4. **Measured beats declared.** Heartbeat-observed capacity only; bee
   self-reports stay named `claimed_*`.
5. **Every snapshot is hashed.** Export carries `graph_hash`, `trained_at`,
   `trained_on: {requests, homes}`, and frozen eval metrics. An embedding
   without provenance is not shipped.

## §3 Architecture — GraphSAGE, hand-rolled in pure torch

**No PyG, no DGL, no onnxruntime** — `torch` + `numpy` only, behind
`try/except ImportError` (the `hivv_worker.py:56` pattern). Why this is the
right call for a *first major custom neural network*:

1. **GraphSAGE is ~150 lines.** Mean-aggregate → linear → ReLU → repeat. Owning
   every line between the hive and its own brain is the point — no black box.
2. **Zero new dependencies.** The repo contract is a clone runs with zero pip
   installs; pinning `torch_geometric` would break it. Tests **skip** when
   torch is absent (stdlib-only import law for everything else).
3. **Inductive by construction** — the property matrix factorization cannot
   offer: a brand-new home gets an embedding from features + neighbors alone.
   At 10,000 homes that is the difference between a brain and a lookup table.

```
per-type linear encoders (home/user/agent/model/provider/capability/tool/request/task/knowledge)
        │   → every node in R^64, one shared space
        ▼
GraphSAGE ×2    h_v^(k) = W_k · CONCAT( h_v^(k-1) , MEAN_{u∈N(v)} h_u^(k-1) )
        ▼
heads:
  H1  link prediction    σ(h_a · h_b)                 ← self-supervised, always trainable
  H2  request→home rank  σ(MLP([h_req ; h_home]))     ← supervised on provenance
```

- **H1 = pretraining.** Mask observed edges (`home-model`, `home-capability`,
  `home-satisfied-request`, `request-capability`), predict them. Trains on
  structure alone — the brain forms even while outcome labels are thin
  (today: 4 answering homes).
- **H2 = fine-tune.** Positive = home that answered; negatives = homes that
  *passed the gates but weren't picked*; **reward-weighted by observed
  outcome** (success, TTFT, tok/s) so it learns *what worked*, not merely
  *what the old router chose*. Honest framing in §10.

**Class boundary designed for the alternatives:** the aggregator is one class
(`MeanSageAggregator`). **P4 swaps in GAT** (attention over neighbors, same
heads, same eval splits, A/B'd). **P5 adds TGN** — provenance `created_at`
already timestamps every request; the temporal substrate exists, the model
doesn't yet.

## §4 Training strategy — including the 10,000-home question

The real graph today is small (4 answering homes, ~100s of nodes). Two honest
tracks:

1. **Real graph** — H1 self-supervision over all observed structure + H2
   fine-tune on the 4,485 provenance rows. Metrics printed, not overclaimed.
2. **Synthetic scale proof** (`ml/hivv_net/synth.py`) — generate a
   **10,000-home** hive with realistic degree distribution, capability
   clusters and request traffic; train the *same* code; run the experiment
   that matters: **leave-K-homes-out cold start** — hold homes out entirely,
   re-insert with features only, measure hit@k of the correct homes. The
   "imagine 10,000 homes" scenario made falsifiable *before* the hive has
   10,000 homes.

Metrics (measured, frozen into the export): link-pred AUC (held-out edges) ·
MRR / hit@k on request→home ranking · cold-start hit@k · wall-time.

### §4.1 Measured (2026-11-29, first honest numbers) ◐

| run | H1 val AUC | H2 val hit@1 | hit@5 | hit@10 | cold hit@10 |
|---|---|---|---|---|---|
| **real hive** (26 homes · 4,838 req) | 0.777 | 27.5% | 100% | 100% | n/a |
| synth 500 homes | 0.975 | 1.8% (9× rand) | 8.8% | 17.2% (8.6× rand) | n/a |
| synth **10,000 homes** | **0.835** | 0.05% (5× rand) | 0.45% | 0.70% (7× rand) | **0.0% (211 pairs)** |

Read them honestly, all three:
- **Structure scales** — H1 (self-supervised link prediction) stays strong at
  10k nodes: the graph representation is real.
- **Real-hive hit@5=100% is FLATTERING, not wise** — only ~4 homes have ever
  answered, so top-5 is nearly a two-horse race. §trained_on (homes ·
  requests) rides in the dry-run precisely so nobody mistakes it for wisdom.
- **The specialty ceiling explains 10k warm** — with 1,667 homes per
  specialty, "find the right specialty" caps hit@10 near 10/1667 ≈ 0.6%,
  and we measured 0.70%: specialty identification WORKS, within-specialty
  discrimination does not (yet).
- **COLD START AT 10k IS THE OPEN PROBLEM: 0/211 top-10.** The imitation
  trap (risk 2) was observed live: H2 concentrates on the few homes that
  historically answer, and a home held out of H2 never receives that pull —
  its embedding is structure-only, which today ranks it no better than
  random among 10,000. This is recorded, not hidden: **it is a principal
  reason the factor ships weight 0** (§6), and the named work of P4–P7
  (richer aggregation · temporal signal · reward diversity · combination
  scoring over specialty-clusters instead of point ranking).
- **Ablation — the baseline P2 promised, finally measured**
  (`ml/ablate.py»): same checkpoint, same splits, propagated vs
  **feature-only** (SAME weights, neighbor term zeroed — what no graph at
  all would give):

  | model | split | propagated | feature-only | verdict |
  |---|---|---|---|---|
  | 10k synth | warm val (n=2000) | mrr 0.0052 · hit@10 0.70% | 0.0032 · 0.35% | **WINS** (2× hit@10) |
  | 10k synth | cold (n=211) | mrr 0.0026 | 0.0015 | **WINS ~1.75×** — yet both ≈ random |
  | real hive | warm val (n=485) | mrr 0.679 | 0.664 | **WINS** |

  Honest reading: **aggregation beats feature-only in every measured cell**
  — the G in GNN earns its keep — while the cold-start ABSOLUTE number
  remains where it was: the relative claim is won, the usable-top-k claim
  is the P4–P7 objective still standing.

### §4.2 P4 A/B — mean-GraphSAGE vs GAT (2026-11-29) ☑

Identical graph (synth 500 homes), identical seed (7), identical splits,
identical hyperparameters (400 epochs · lr 1e-3 · CPU) — **only the
aggregator differs** (`--agg mean` vs `--agg gat`):

| agg | h1_val_auc | h2 val MRR | hit@1 | hit@5 | hit@10 | loss (best = last) | wall |
|---|---|---|---|---|---|---|---|
| **mean** (GraphSAGE) | **0.985** | **0.0754** | **1.4%** | **8.2%** | **16.6%** | **0.336** | 71.0 s |
| gat (GAT v1) | 0.888 | 0.0378 | 0.6% | 2.6% | 6.0% | 0.624 | 69.4 s |

**Verdict: GAT is WORSE at this budget** — mean wins every metric while
costing the same wall time. GAT's loss was still descending at epoch 400
(0.624 vs mean converged ~0.34), so it converges *slower* at lr 1e-3; it
ships as the opt-in `--agg gat` behind the same class boundary, default
unchanged. Honest reading: attention over neighbors is not free performance
on this graph — the mean aggregator stays the shipped brain until a
different budget/hyperparameter sweep says otherwise.

## §5 Runtime — Python trains, Node scores

```
  (manual now · timer in P7)                       $HIVV_DATA_DIR/hivv-net/
  ml/build_snapshot.py ─► graph.json                     ├── manifest.json   graph_hash · metrics · vocab
  ml/train.py ─────────► checkpoint                      ├── weights.json    encoder + head (KB, JSON)
  ml/export.py ─────────────────────────────────────►    └── embeddings.json  home/model/… vectors
                                                                │
  gateway hot path — no torch, no subprocess, no new deps ◄─────┘
  api/lib/hivv-net.js:  request features → MLP (JS matmul) → · home embeddings → affinity ∈ [0,1]
```

- **No torch in the request path.** Importing torch costs seconds; a two-layer
  encoder is matrix multiplication, which Node does in microseconds. Python
  *trains*; the hub *scores*.
- **Artifacts live in `$HIVV_DATA_DIR/hivv-net/`** (state-dir law) — derived
  files never enter git.
- **Absent = neutral = no lie.** No manifest / stale manifest / no torch / no
  DB / corrupt file — every failure lands on the same result: `affinity` is
  `null`, weight 0, dry-run says `hivv-net: absent` (**not** `0`).
- **Request features are structured, never text**: capability multi-hot over
  the exported vocab, tool-name hashes, token bucket, mode — computed by the
  hub from context it already has, mirroring provenance discipline.

## §6 The factor — `affinity`, and the laws it keeps

| Law | How `affinity` keeps it |
|---|---|
| **Gates stay gates** | `affinity` ranks candidates that **already passed** privacy/capability/cost filters (`_orderByMode` 876–889 runs first). It can never buy back a gate. |
| **Weights are data** | `DEFAULT_WEIGHTS.<mode>.affinity = 0` in all six modes + `gateway_config.routing.weights.<mode>.affinity` overlay — **nothing changes until an operator turns it on**. |
| **Explainable** | `routePreview`'s `routing` block gains `hivv-net: {state, graph_hash, trained_at, trained_on, hit_at_k, source: file\|absent}`; each candidate's `factors` carries `affinity`; `hivv route` prints both. |
| **Unknown ≠ measured** | model absent → factor `null` (route-factors' NaN belt maps it to neutral 0.5, and weight 0 means it contributes nothing regardless). |
| **Fail-open** | loader throws → caught → `null`, gateway unaffected (mirrors policy fail-open for chat). |
| **Local-first** | no artifacts + no DB ⇒ boots clean; `tests/local_install` stays green. |
| **Mode intent contracts** | with `affinity = 0` everywhere, `scoreWith` totals are arithmetically unchanged — `route-factors.test.js`'s 45 contracts (fast → lowest TTFT, private → LAN > public > cloud, …) stay green by construction. |

## §7 Files (all new except two surgical diffs)

```
ml/                                  ← new top-level dir (the repo's first ML tree)
├── hivv_net/
│   ├── __init__.py
│   ├── graph.py        # schema + validation + hashing — the data laws in code
│   ├── snapshot.py     # loaders: orchestrator JSON (no DB) · PostgreSQL (optional) · fixtures
│   ├── model.py        # per-type encoders · MeanSageAggregator · GAT stub · heads H1/H2
│   ├── train.py        # losses, edge masking, eval, metrics — prints what it will freeze
│   ├── export.py       # manifest + weights + embeddings JSON (the Node contract)
│   └── synth.py        # 10,000-home synthetic hive + cold-start experiment
├── build_snapshot.py   # CLI entry
├── train.py            # CLI entry  (--synthetic / --epochs / --cuda)
└── export.py           # CLI entry

api/lib/hivv-net.js              # loader + scorer (pure JS math) — the hot-path half
api/lib/route-factors.js         # DIFF 1: factor #12 `affinity`, weight 0 in every mode
api/lib/router.js                # DIFF 2: _scoreTargets passes affinity into computeFactors;
                                 #          routePreview gains the `hivv-net` block
tests/test_hivv_net.py           # python gate (skips without torch)
api/tests/hivv-net-factor.test.js  # neutral default, mode contracts, fail-open
requirements-nn.txt              # FIRST requirements file in the repo — torch/numpy pins,
                                 # documentation only, nothing installs it (noted in AGENTS.md)
```

No migration needed (no new tables — artifacts are files), no `server.js`
change (dry-run already mounts at capability-routes 53–67).

## §8 Phases

### P1 · the graph — the data laws in code ☑ (2026-11-29)
`graph.py` + `snapshot.py` (+ fixtures): hub state (orchestrator JSON when no
DB, PostgreSQL when present) → validated, hashed `graph.json`.
**Done when:** `python3 ml/build_snapshot.py` produces a graph from this
box's real state; demo rows absent; digests-only verified; `graph_hash`
stable under re-run. **Effort:** M (half day).

### P2 · the brain — GraphSAGE trains ☑ (2026-11-29)
`model.py` + `train.py`: H1+H2 train on the real graph, metrics printed.
`synth.py` proves 10,000 homes + cold-start hit@k.
**Done when:** loss falls on a tiny-overfit canary ✓; held-out AUC > 0.5 on
structure ✓ (0.777 real / 0.835 at 10k); metrics land in the export manifest
✓ — **cold-start hit@k at 10k NOT met (0/211)** → measured, diagnosed and
carried as the named objective of P4–P7 (§4.1). **Effort:** M–L (one day).

### P3 · the nerve — the factor goes live (neutral) ☑ (2026-11-29)
`export.py` → `api/lib/hivv-net.js` → `affinity` in `route-factors.js` →
`hivv-net` block in `routePreview` → `hivv route` shows it.
**Done when:** with no artifacts every existing test stays green and dry-run
reads `hivv-net: absent`; with artifacts, candidates carry a real `affinity`
and `hivv route` prints graph_hash + metrics. **Effort:** M (half day).

### P4 · GAT alternative ☑ (2026-11-29) — GATLayer (GAT v1, single head,
explicit self-loop) behind the same class boundary; A/B against
mean-GraphSAGE on identical splits: **GAT is worse at 400 epochs on every
metric** (§4.2), so mean stays the default and gat ships opt-in via
`--agg gat`. *Effort: M.*
### P5 · TGN — time ☐ — temporal snapshots from provenance `created_at`;
learn drift ("fast yesterday ≠ fast today"). *Effort: L.*
### P6 · combinations — the 10k example end-to-end ☑ (2026-11-29) — score
**sets** of homes, so *"Python + GPU + research → which combination?"*
becomes a first-class answer. The design split that keeps it honest:
**coverage is GRAPH TRUTH** (exported `home_profile` = the same
`has_capability` edges routing's gate derives — `export.py`) while
**affinity only RANKS** homes that hold the capability (greedy weighted set
cover, 0.25·affinity tiebreak, deterministic). An impossible need is
REPORTED in `uncovered` (the no-data law applied to teams); a home with
unknown GPU count never satisfies `--gpu` (unknown ≠ proven). Surfaces:
`hivvNet.selectCombo(needs, {features, homes, minGpu})` ·
`GET .../route/dry-run?needs=a,b,c&gpu=1` → `routing.hivv_net.combo` ·
`hivv route --needs coding,compute.donated,web.search --gpu 1`.
No model loaded → combo still answers from the profile (`source: profile`);
no graph at all → `combo: null`, never a fake team. *Effort: L (done).*
### P7 · the loop ☑ (2026-11-29) — the brain keeps itself fresh.
`ml/refresh.py` runs snapshot → train → export as **three isolated
subprocesses** (a crash inside one cannot corrupt the parent); transactionality
is by construction, no locks: graph.json swaps before training (so a dead
train leaves an old checkpoint naming an old `graph_hash` → export refuses it),
and export renames weights/embeddings first with **manifest LAST** — a crash
mid-swap leaves a sha mismatch the loader refuses → NEUTRAL, a lie-free gap,
never a mismatched pair scored as valid. Every attempt — success or failure —
lands in `refresh.json`, surfaced by `state()` into the dry-run and `hivv
route` (a FAILED refresh shouts amber **before** the 14-day horizon silently
neutralizes the factor). Watchdog: `python3 ml/refresh.py --check` → exit 0
fresh · 1 stale/absent/failed (cron-readable); an UNREADABLE receipt counts as
failed — garbage never reads as fine. Also fixed en route: a graph with NO
request nodes (fresh local install) exports `request_encoder: null` instead
of crashing — affinity neutral by absence, combinations still work.
First live run: 95.5s (snapshot 2.5 · train 89.3 · export 3.7), receipt at
`$HIVV_DATA_DIR/hivv-net/refresh.json`. Cron shape (installs when this
reaches production):
`17 */6 * * *  cd <repo> && python3 ml/refresh.py >> logs/hivv-net-refresh.log 2>&1`.
*Effort: M (done).*

## §9 Non-goals (v1)

- Not replacing the factor vector, the router, or any gate — **one factor,
  weight 0 by default**.
- No raw text, no prompts, no embeddings of user prose — structured features
  only (§2 law 1). Memory values and provenance digests stay what they are.
- No online/incremental learning this push — retrain + reexport, periodic.
- No Python process, no torch, no new npm dependency in the gateway hot path.
- No claim the model beats the router until an eval says so (§10.2).
- `/v1/embeddings` API and pgvector (HIVV_ROADMAP gaps) are **out** — HIVV-NET
  embeds the *network*, not user documents.

## §10 Risks

| # | Risk | Mitigation |
|---|---|---|
| 1 | **Thin supervision** — 4 answering homes | H1 self-supervision carries the representation; H2 stays low-weight until reward data grows; synthetic cold-start proves the mechanism at scale; dry-run shows `trained_on: N requests / K homes` so a small sample is never mistaken for a wise brain |
| 2 | **Imitation trap** — H2 first learns the current router's choices | reward weighting (outcome, not choice) + P7 feedback loop; plan never claims H2 beats the router until an eval does |
| 3 | **Staleness** — embeddings age | `graph_hash` + `trained_at` in every manifest; loader refuses artifacts older than a horizon → neutral |
| 4 | **GPU contention** — RTX 3050 (6 GB) also serves the local LLM | default device CPU; `--cuda` opt-in; graph ≤10k nodes trains in seconds either way |
| 5 | **Dependency creep** — one `torch_geometric` pin and a clone stops being a clone | import surface asserted `torch`/`numpy` only by test; tests skip cleanly without torch; `requirements-nn.txt` documents, never installs |
| 6 | **Demo contamination** — the seeded relationship graph was fiction | `is_demo` filter at the loader, tested with fixture rows |

## §11 Tests

- `tests/test_hivv_net.py` — snapshot laws (demo exclusion, digest-only,
  null-masking), graph-hash determinism (seeded), model forward shapes, tiny
  overfit canary (loss must fall), gradient flow, export→load byte contract,
  absent-model neutrality, **import surface = torch/numpy only**, skips
  without torch (stdlib-only law).
- `api/tests/hivv-net-factor.test.js` — `affinity` defaults 0/`null` in every
  mode, mode-intent contracts from `route-factors.test.js` stay green,
  dry-run block shape, fail-open on corrupt artifacts.
- `tests/local_install/` stays green: a clone with no DB, no net, no torch
  boots and routes.
- `python3 tests/gen_testmap.py` after adding tests (freshness law — the map
  rots loudly or not at all).
- Ship the usual way: branch → push → `scripts/deploy.sh` (its pytest gate +
  rollback are the guard).
