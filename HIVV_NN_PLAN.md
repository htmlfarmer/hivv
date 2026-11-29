# HIVV_NN_PLAN.md — the model fleet

> **What this is:** a catalog of the small custom neural networks HIVV should
> own, why each one, what data trains it, and how the whole fleet gets to the
> bees. Companion to [`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) (the
> 11-factor router) and [`HIVV_TOOLKIT_PLAN.md`](HIVV_TOOLKIT_PLAN.md) (the
> 12 tools).
>
> **Status:** catalog + benchmark harness shipped; first model measured.
> Nothing here is wired into the request path yet.

---

## 1. The premise

HIVV already routes with a **hand-written factor vector**. Every candidate bee
is reduced to eleven numbers in [0,1] — latency · speed · capacity · queue ·
reliability · quality · cost · privacy · geography · capability · trust — and a
route mode is just a weight table over them (`route-factors.js`).

That is a model. It is a *linear* model with *human-set* weights, and it has
two ceilings it cannot pass:

1. **It cannot see the prompt.** The factor vector is built from machine state.
   Two requests to the same hive score identically whether one is "hi" and the
   other is a 40-page contract summarisation. The request itself carries the
   strongest signal about which bee will do well — and today it is thrown away
   before scoring.
2. **It cannot learn.** Weights are data in `gateway_config.routing`, but
   nothing ever proposes a new value from outcomes.

A fleet of small models lifts both ceilings, and — this is the part that makes
HIVV the right project for it — **we are already measuring everything a small
model needs**, per request, in tables we own.

The economics are not subtle. The industry's numbers:

| what | who | result |
|---|---|---|
| Learned LLM routing | RouteLLM (LMSYS) | **−85% cost at 95% quality** |
| Predicted-latency routing | llm-d / Google (GKE) | replaces static weights, **~5% MAPE** on TTFT/TPOT |
| Tool retrieval | TinyAgent (Berkeley) | DeBERTa-**small** picks 3.97 tools vs 6 — and accuracy *rose* |
| Prompt-injection guard | Llama Prompt Guard 2 (22M/86M) | **43 ms vs 3,890 ms** for an LLM judge — 90× |
| Production classifier | Airbnb | frontier quality at **~1% of the cost**, <100 ms |
| Speculative decoding | EAGLE-3 / LTD | **2.2×–4.3×** decode speedup |
| Semantic cache | Redis (production) | 0.80 threshold → **87.6% hit rate, −86% latency** |
| Output-length prediction | Prompt2Length / OUTLETS | cuts padding waste on a heavy-tailed distribution |
| Learned index | ALEX / Kraska et al. | **1.4–5×** lookup, order-of-magnitude less memory |

The pattern across all of them: **a small model makes a narrow decision the
large system was over-qualified (and over-priced) to make.**

---

## 2. One design law, borrowed from the toolkit

`api/lib/toolkit.js` is the source of truth for tools; MCP, the chat loop, the
CLI and the bee-side server all read from it so they cannot drift apart.

**The model fleet gets the same law.** One registry — `api/lib/model-fleet.js` —
declaring every model's canonical name, what it decides, its input/output
schema, its capability key (so the **existing policy gate** evaluates it), its
size + sha256, and where it runs. Nothing may call a model that is not in the
registry.

Three consequences that are the whole point:

- **A model is gated, not trusted.** A decision model is an *action*; it goes
  through `policy.gate()` like everything else. `source.modify`-style tiers
  already exist for exactly this.
- **A model is explainable or it is not shipped.** Every model returns a
  confidence and a reason, because `route/dry-run` already prints per-candidate
  `factors` — a black box that cannot explain a route is a regression against
  what we have today.
- **Unknown ≠ measured carries over.** A model with no data on a bee must fall
  back to the current priors (8 t/s speed, 5000 ms latency, reliability 1.0),
  never to `0`. New bees must not be locked out by a model that has never
  seen them.

---

## 3. The catalog

Fourteen families, ordered by **value ÷ effort**. Tiers: **I** = build now,
**II** = build once I is logging, **III** = build when data exists.

### Tier I — the three that pay for everything

**NN-1 · Route scorer** — ⛔ **OWNED BY HIVV-NET, not by this plan.**
A parallel session is already building this, further along, and with a better
answer than the one sketched here. Recorded for coordination, not for building.
- **Who:** `HIVV_NET_PLAN.md` (status *P1–P3 building*, priority CRITICAL) —
  GraphSAGE over a graph of homes · users · agents · models · capabilities ·
  tasks · knowledge, built in `ml/hivv_net/` and scored in pure JS via
  `api/lib/hivv-net.js`.
- **Their shape:** add **factor #12 `affinity`, weight 0 in every mode** —
  *one surgical diff* each to `route-factors.js` and `router.js`, no
  migration, no `server.js` change.
- **Their answer is safer than this plan's first draft.** Where NN-1 proposed
  a learned scorer *replacing* the linear one (needing shadow mode to prove
  it), a neutral-by-default additive factor is **zero behaviour change by
  construction** and reverts by changing one number. Weight 0 *is* the
  shadow — no separate mechanism needed. This plan defers.
- **Both sessions read the same non-goal.** `HIVV_ROUTING_PLAN.md:353` says
  *"No ML model for routing"*. HIVV-NET's resolution — *p_wise stays the
  statistical prior, the factor vector stays the decision, one neutral factor
  carries what the graph learned* — is the correct reading of it: an amendment,
  not a reversal. Adopted here.
- **What this plan still contributes:** the **latency budget**. `affinity`
  lands inside `_scoreTargets`, which runs per request, and HIVV-NET §9
  forbids *"a Python process, torch, or any new npm dependency in the gateway
  hot path"* — so someone must measure whether a pure-JS scorer fits.
  `scripts/nn-bench/` is the harness for that (see §7).
- **Division of labour (confirmed by their §7):** HIVV-NET touches
  `route-factors.js` · `router.js` · `hivv-net.js` · `ml/`. This plan touches
  **none** of those — only `HIVV_NN_PLAN.md`, `scripts/nn-bench/`,
  `tests/test_nn_bench.py`, `tests/TESTMAP.*`. Zero collision.

**NN-2 · Tool selector** *(kill the 2,116-token injection)*
Multi-label classifier: prompt → which of the 12 tools. **This is the single
biggest token win available to us.**
- **The problem it removes:** the hub auto-attaches all 12 tool schemas to
  every request — **~2,116 prompt tokens, 25% of an 8k window and 50% of a 4k
  one, before the user speaks.** Profiles (`fast` = 553, `fast,lean` = 397)
  already cut this, but they are *static*: a `fast` request that actually needs
  `web_search` must name it by hand.
- **What it buys:** attach only what the prompt implies. Berkeley's TinyAgent
  did this with a DeBERTa-**small** multi-label head and *gained* accuracy
  (their tool-RAG selected 3.97 tools on average vs 6 in the baseline).
- **Data:** there is **no tool-call log today** (§5, gap 2). We must start
  one; the schema columns already exist and are simply never written.
- **Graceful shape:** model proposes → policy gate still decides → if
  confidence < threshold, attach everything (today's behaviour). Never worse
  than now.

**NN-3 · Injection / jailbreak guard** *(security, 90× faster)*
22M–86M parameter classifier on every inbound prompt.
- **Why local and small:** Prompt Guard 2 runs at **43 ms (p95 70 ms)**; an
  LLM judge takes **3,890 ms**. A guard that runs on the request path cannot
  be the latter.
- **Honesty requirement:** published detectors are *regime-dependent* — one
  benchmark showed the best-F1 model flagging **59% of benign inputs**. So:
  calibrated threshold, deferral to the policy gate, and **never auto-deny**
  on a low-confidence signal. Our own proposal pipeline learned this rule
  already — *a low-confidence signal routes to a HUMAN; it does not block.*
- **Data:** `hivv_audit` (deny/ask decisions) + `fast-scan.js` findings +
  public corpora for bootstrapping.

### Tier II — high value, blocked on logging

**NN-4 · Output-length predictor** — prompt → expected reply tokens.
The distribution is heavy-tailed and drives padding, batching and VRAM
allocation (OUTLETS, Prompt2Length). Cheap DistilBERT-class head; or reuse the
route scorer's features. **Feeds NN-1 directly** — a bee that will emit 4k
tokens is a different choice than one emitting 40.

**NN-5 · Semantic cache gate** — "is this prompt already answered?"
Embedding + threshold. Redis production data: **0.80 → 87.6% hit rate, −86%
latency; 0.90 → 74.5% hit, −72% cost.** We already run `nomic-embed-text`
locally. The risk is answering a *similar* question with the wrong answer —
hence a conservative threshold and a never-cache list (private prompts).

**NN-6 · Node anomaly detector** — ⛔ **SHIPPED BY HIVV-GUARD, not by this
plan.** `HIVV_GUARD_PLAN.md` is on main; recorded here so this catalog does
not propose building what already exists.
- **What GUARD built:** `behavior_drift` — an autoencoder reconstruction-z
  detector in `api/lib/guard.js`, running in the 60 s hub sweep alongside
  six other detectors, raised as `hivv_incidents` with `guard_*` types. State
  persists in `hivv_guard_models` so a restart does not reset learning.
- **It is honestly named**: the shipped model is *linear* (top-2 components
  by power iteration) — PCA under another name, and the plan says so rather
  than claiming deep learning. Below 50 observations it reports
  `insufficient_data` and never blocks — the same "no data ≠ zero" law the
  router keeps.
- **Why that matches this plan's intent**: NN-6 was specified here as
  *unsupervised, no labels needed, surfaces in the incident system*. GUARD
  does exactly that, with the added law this plan did not have:
  **reputation is never security authorization** — GUARD may raise incidents
  but never mints grants, and `policy.gate()` reads nothing from it.
- **Still open:** GUARD Phase 3 `ae-deep` — a *nonlinear* autoencoder
  trained offline in Python and exported as JSON weights. That is the
  upgrade path this plan would otherwise have proposed (and it is where a
  diffusion score, NN-8, would slot in).

**NN-7 · Hive visualisation encoder** *(your ask — "help us SEE what is going on")*
Makes the hive **legible** instead of merely measurable. Three concrete models,
each earning its place:
- **State projection.** Embed every bee's live vector (11 routing factors +
  tps + TTFT + queue + honey) and reduce to 2D/3D — a *learned* layout where
  distance means "behaves alike". Clusters = healthy / lagging / idle;
  outliers = trouble, visible before any threshold trips. The numbers behind
  it are already served by `GET /api/hivv/stats` and `/api/telemetry/*`;
  this turns them into a map.
- **Log template embedding** (LogAn-style): millions of lines collapse to a
  handful of recurring templates with typed variables, so the dashboard shows
  *"3,412 × connection reset from bee-X"* rather than 3,412 raw lines. Elastic
  measured **94% parse accuracy** this way.
- **Anomaly highlighting** — the same residual signal as NN-6, but rendered as
  *"these three points moved"* rather than an alert line. A number nobody can
  see at a glance is not observability.
- **Honest constraint:** projection must be **incremental** (UMAP/PCA with a
  fixed transform, never re-fit per refresh) or the map jumps around and
  destroys the viewer's mental map — a documented failure of naïve t-SNE on
  streams. And nothing here invents markers: it projects **measured** points
  only, per the repo's live-numbers law.

**NN-8 · Diffusion denoiser → anomaly detection** *(your ask)*
Two distinct uses, worth separating:
- **Anomaly via denoising score** — a diffusion model's noise-prediction error
  on normal data is a strong anomaly score; it catches drift that a
  reconstruction autoencoder misses because it models the *distribution*, not
  just the mean.
- **Reconstruction** — reverse a gradual noise process to recover signal from
  degraded telemetry (lossy heartbeats, partial traces).
- **Honest cost:** diffusion is the most expensive family here to train. Start
  with an autoencoder (NN-6), keep the architecture compatible, upgrade only
  if the AE's false-positive rate earns it.

**NN-9 · Siamese similarity network** *(your ask — "study our LLMs")*
Two inputs → one similarity score. Learns whether two things *represent* the
same thing. Four concrete jobs:
- **Duplicate proposals** — five bees with one idea → one proposal with five
  votes. `proposal-funnel.js` already dedupes; a Siamese net dedupes
  *semantically* ("speed up routing" ≡ "make routing faster"), which string
  matching cannot.
- **Near-duplicate prompts** for NN-5's cache.
- **Response-consistency** — do two bees' answers to the same question agree?
  Cheap judge signal for `p_wise` without paying a frontier model.
- **Regression detection** — is this model's new behaviour like its old one?
- **Data:** pairs are *free* — any two requests from the same user/session are
  a positive pair; random pairs are negatives. Self-supervised, no labelling.

### Tier III — the ambitious ones

**NN-10 · Attention relationship learner / idea recommender** *(your ask)*
Cross-attention over the hive's own artefacts — proposals, docs, incidents,
backlog items — to surface *connections*: "this proposal duplicates work from
March", "this incident is the third of its kind", "these two features compose".
- **Shape:** start with embeddings + similarity (that is NN-9 with a different
  pair source), *then* add a learned re-ranker. A transformer over 13,000
  proposals is not needed to get the first 80% of the value.
- **Why it fits HIVV:** the project's value is genuinely combinatorial —
  `HIVV_BACKLOG.md` is 37 KB of items that reference each other.

**NN-11 · Vision encoder (CNN/ViT)** — relationships between image regions.
Lowest priority: HIVV has no image workload today. Hold until there is one —
`kokoro-tts` and `whisper-stt` exist because there *was* speech demand.

**NN-12 · Speech (STT/TTS/classification)** — **already half-built.**
`scripts/whisper-stt-server.py` and `scripts/kokoro-tts-server.py` are torch
inference servers. This is not a new family; it is *fine-tuning* what runs.
Cheapest real win in Tier III.

**NN-13 · Temporal model (RNN/transformer over time)** — how information
changes while retaining useful history. Reads `hivv_telemetry_spans`,
`hivv_provenance_daily`, `system_load_history`. Predicts load, detects regime
change ("traffic just shifted"), and *explains* it with context rather than a
point anomaly.
- ⚠️ **Partially claimed.** GUARD Phase 3 already plans `gnn-temporal` — a
  temporal GNN over *relationship* edges (principal→node request flows, job
  dispatch, tool calls) to catch a node whose answer distribution shifts
  after it starts correlating with another. `hivv_guard_edges` is reserved
  (not yet written) and the data edges are collected from day one.
- **So the line to draw:** GUARD owns **relationship** drift over time; this
  plan's remaining claim is the **metric** time-series side — load
  forecasting and regime detection over telemetry/provenance rollups,
  feeding routing and capacity rather than trust. Different signal, different
  consumer, no collision — but check `HIVV_GUARD_PLAN.md` before building
  either.

**NN-14 · Tiny generative model** *(your ask — "NN that answers like an LLM")*
Set expectations honestly: a 0.5B model answers *narrow* questions well and
general ones badly. The defensible uses inside HIVV:
- **Triage** — classify/route/summarise before spending a frontier call.
  Airbnb's result (frontier quality at 1% cost on a *narrow* task) is the
  template.
- **Draft/speculative decoding** — a draft model verifies against the target
  and is **lossless**: 2.2×–4.3× decode speedup, identical output.
- **Cache summarisation** — condense a long context into what the next model
  needs.
- We already run `qwen2.5:0.5b` and `nomic-embed-text` locally, so the
  serving path exists.

**NN-15 · Feature discovery** *(your ask)*
Two honest readings, both useful:
- **Meta:** a model that proposes *which* model to build next, from telemetry —
  ranks the backlog by measured pain. Small, cheap, and it makes the fleet
  self-improving.
- **Engineering:** a model over `hivv_request_provenance` that finds
  *unexplained* variance ("why is bee X consistently 3× slower for long
  prompts?") — surfacing real bugs as clusters instead of anecdotes.

---

## 4. Data we already have (audit, 2026-11-28)

| signal | table | granularity | trains |
|---|---|---|---|
| TTFT · tps · latency · ok/err | `hivv_model_perf` (EWMA) | node×model×via | HIVV-NET, HIVV-GUARD |
| per-request timing, tokens, cost, transport, verdict, geo (**4,798 rows**) | `hivv_request_provenance` | request | HIVV-NET, NN-4, NN-15 |
| node / day rollups | `hivv_node_provenance_stats`, `hivv_provenance_daily` | node, day | NN-13 |
| exact p50/p95/p99 + 18-class error taxonomy + traces | `hivv_telemetry_counters`, `hivv_telemetry_spans` | metric×labels, span | HIVV-GUARD, NN-13 |
| policy decisions | `hivv_audit`, `hivv_grants` | decision | NN-3 |
| behaviour / engagement | `hivv_node_stats`, `hivv_honey_events` | node, event | HIVV-GUARD |
| job outcomes | `hivv_task_queue`, `hivv_relay_jobs` | job | NN-13 |
| **routing features** | already computed per candidate | candidate×request | **HIVV-NET** (owns routing) |

**The stack is already installed** on this box — no new dependencies:
`torch 2.5.1+cu124` · `tensorflow 2.21` · `sklearn 1.8` · `onnxruntime 1.23`
· `keras 3.13` · `numpy` · `scipy` · `pandas`. Hardware: 16-core i9-9900,
46 GB RAM, RTX 3050 6 GB (shared with llama.cpp).

**No training code exists anywhere in the repo today.** The only torch users
are the two inference servers above. This plan creates the first.

---

## 5. Gaps to close BEFORE training (in order)

These are logging gaps, not model gaps. A model trained on missing data is a
model that guesses.

1. ~~**Route decisions are not persisted**~~ — **CORRECTED 2026-11-28.**
   This gap was **overstated when first written**: the claim was "we cannot
   label NN-1." That is wrong. `hivv_request_provenance` holds **4,798
   rows** carrying `answered_by_node` · `route_mode` · `model` · `success` ·
   `ttfb_ms` — which node answered and how it went. **The label exists.**
   What genuinely does *not* exist is the **feature vector at decision time**:
   `computeFactors` runs per request and its 11-dim output is only exported
   in dry-run `dbg.factors`, never written anywhere.
   So the real gap is narrower than stated — and cheaper to close:
   - **Label:** available now from provenance (no migration).
   - **Features:** either log them going forward, or **reconstruct** them
     historically from `hivv_model_perf` + heartbeat history (approximate:
     perf and liveness are time-series we already keep, so most factors are
     recoverable; the prompt-derived ones — capability, bigPrompt — are not).
   - **Worth saying out loud:** this is why the label existed and nobody
     noticed. A gap written as *"nothing is persisted"* hides a table that
     is 4,798 rows deep. Verify the claim against the data, not the schema.
2. **Tool calls are not logged.** `hivv_request_provenance.tool_names` /
   `tool_call_count` exist and are **always `[]` / `0`** — no call site writes
   them. `tool_calls_total` is defined in `SLO_DEFS` but **no producer
   increments it**. NN-2 has no labels until this is fixed.
   *Cheapest fix in the plan: one `counter()` and two fields at the existing
   call sites.*
3. **Allow-tier tool calls bypass audit.** `policy.js` fast-paths risk ≤1
   (calculator, clock, parser, memory) with no row, so `hivv_audit` holds only
   gated events. Fine for privacy — but it means "what tools does the hive
   actually use" is currently unanswerable.
4. **No prompt corpus.** Deliberate: raw prompts are never stored, only
   SHA-256 + sizes. NN-2 therefore trains on **synthetic + public data**, or
   on an *opt-in* local corpus. This privacy stance is correct and should not
   be traded away for training data.

---

## 6. Distribution — how a model reaches a bee

Reuses machinery that already works.

- **A model is a versioned, signed bundle**: `manifest.json` (name, version,
  task, input/output schema, sha256, runtime, min CLI version) + the weights
  (`.onnx` preferred — portable, CPU-friendly, no torch on the bee).
- **Served from the hub** at a versioned URL, checksum-verified on download —
  the same shape as the CLI update path, which already does sha256 +
  healthcheck + LLM review before applying.
- **Push through the inbox** when it must be immediate: the repair-plan
  channel (`emergency-update.py`) already pushes signed, HMAC'd, one-shot
  operations to every online bee with an op allowlist. A `model_update` op is
  a new allowlist entry, not a new mechanism.
- **Policy-gated like everything else.** Installing a model is a side effect;
  it goes through `policy.gate()`.
- **Rollback is the deploy script's job** — `scripts/deploy.sh` already rolls
  back on a red gate or dead health. A model that degrades quality must be
  revertible the same way, with the previous version kept.
- **Local-first holds.** No model may be *required* for the gateway to run.
  Missing model → current linear behaviour. `tests/local_install/` enforces
  the no-network, no-DB promise; a model download must never be on the boot
  path.

---

## 7. The benchmark harness

`scripts/nn-bench/bench.py` — measures what actually matters: **does a small
NN beat the floor, and by how much, at what size?**

It builds a 12-tool multi-label dataset (the real toolkit), trains
several runtimes on identical features, and reports latency **including
feature extraction** (that is what the request path pays) alongside quality
and artifact size.

Baselines, in order of honesty:

| row | why it is here |
|---|---|
| `rules` | hand-written keywords — **the floor**. An NN that cannot beat this is not worth shipping (LLMRouterBench found plenty of published routers that don't). |
| `logreg` | the cheapest learned model |
| `sklearn-mlp`, `torch-cpu`, `torch-gpu` | the same MLP across runtimes |
| `onnxruntime-cpu` | **the artifact we would actually ship** |
| `ollama qwen2.5:0.5b` | LLM-as-classifier — ~2,116 prompt tokens per decision |

```bash
python3 scripts/nn-bench/bench.py
python3 scripts/nn-bench/bench.py --n 8000 --iters 500 --skip-ollama
python3 scripts/nn-bench/bench.py --json results.json
```

Results land in §8 as they are measured.

---

## 8. Measured results

*(populated by the harness run — see §7)*

---

## 9. Roadmap

| step | what | unlocks |
|---|---|---|
| **0** | Log route verdicts + tool calls (§5.1, §5.2) | every Tier II model |
| **1** | Ship NN-2 (tool selector) behind a confidence threshold | **−1,500 tokens/request** |
| **2** | Ship NN-3 (injection guard), calibrated, deferral-only | 90× faster screening |
| **3** | ~~NN-1 route scorer~~ → **HIVV-NET** owns routing (factor #12, weight 0); we supply the latency budget | learned routing |
| **4** | Model registry + signed distribution (§6) | the fleet reaches bees |
| **5** | NN-4, NN-5 | caching, output-length prediction |

**Shadow mode first, always.** Every model ships predicting alongside the
existing decision, logging agreement and disagreement, and only takes the
wheel when it has beaten the incumbent on measured outcomes. That is how
`route-factors` earned its 39 tests, and it is how a learned scorer earns
trust without a regression.

---

## 10. Risks

| risk | mitigation |
|---|---|
| **Overfit on tiny samples** — the reason `HIVV_ROUTING_PLAN.md:353` rejected ML routing | minimum-sample clamps; fall back to priors, never to 0; shadow mode before actuation |
| **A model becomes a black box** | every model returns confidence + reason; `route/dry-run` keeps printing the factor vector it replaced |
| **Guard false positives** (59% of benign in one published eval) | calibrated threshold, deferral to a human, never auto-deny on low confidence |
| **Cache answers a *similar* question wrongly** | conservative threshold, never-cache list for private prompts |
| **VRAM pressure** — 5.6/6.1 GB already used by llama.cpp + workers | CPU-first artifacts (ONNX); GPU only where it measurably wins |
| **Model on the boot path** breaks local-first | missing model ⇒ current behaviour; `tests/local_install/` guards it |
| **Privacy** — no prompt corpus exists by design | synthetic + public data; opt-in local corpus only; never weaken "raw prompts are not stored" |

---

## 11. Open questions for the hive

1. ~~Does NN-1 replace the scorer or propose a correction?~~ — **answered by
   HIVV-NET: correction.** One additive neutral factor, weight 0. Question
   retired; the live one is *whose harness measures its hot-path latency* (§7).
2. NN-2: attach only predicted tools, or predicted + a safety margin?
3. Is a **model registry table** (`hivv_models`) worth a migration, or is the
   filesystem + manifest enough at our scale?
4. Which of Tier III earns its compute first — NN-10 (attention recommender) or
   NN-13 (temporal)?
