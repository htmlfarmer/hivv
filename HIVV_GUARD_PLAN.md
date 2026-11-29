# HIVV-GUARD — Trust & Anomaly Intelligence

> Priority: **CRITICAL**. Purpose: protect the network and recognize suspicious
> behavior across independently operated computers.
>
> Companion docs: [`HIVV_PLAN.md`](HIVV_PLAN.md) (the hive) ·
> [`HIVV_CAPABILITY_POLICY_PLAN.md`](HIVV_CAPABILITY_POLICY_PLAN.md) (the gate) ·
> [`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) (the router).

## 0. The law — three axes, never confused

HIVV answers three different questions about a node, and they must never be
merged:

| Axis | Question | Where it lives | What it can do |
|---|---|---|---|
| **Honey** (reputation) | *How much has this bee contributed?* | `honey.js` → `hivv_node_stats` | Ranks, leaderboards, `trusted` routing preference |
| **GUARD** (trust) | *How much do we believe this bee right now?* | `guard.js` → `hivv_guard_*` | Incidents, operator visibility, routing preference/demotion |
| **Policy** (authorization) | *May this action happen at all?* | `policy.js` → `hivv_grants` + audit chain | ALLOW / ASK / DENY |

> **Reputation is never security authorization.** A queen-bee with a million
> honey can be compromised; a larva can be honest. A high GUARD trust score
> never grants a permission, never consumes a grant, never turns a MAYBE into
> an ALLOW. GUARD is *intelligence about behavior*; the policy gate is the
> *only* door. This is enforced by test
> (`api/tests/guard.test.js` — the policy gate's inputs are exactly
> capabilities + policies + grants + delegations, with zero guard/honey reads),
> not by convention.

Conversely GUARD **may demote**: a node with active critical signals can lose
routing preference or be quarantined from receiving work — that is *isolation*,
one of the foundations named in the mission, and it is a hard filter of the
same family as the privacy gate: a weight can never buy back a gate, and a
trust score can never open one.

## 1. What GUARD watches (vocabulary)

Every detector emits a **signal**: `{ node_id, kind, severity, score,
summary, evidence, provenance }`.

| kind | Detects | Primary evidence |
|---|---|---|
| `counter_regression` | Cumulative counters moving *backwards* (tokens, jobs) — wiped state or spoofed counters; also protects honey from inflation | hub-observed heartbeat diffs (monotonicity) |
| `resource_spike` | Unexpected resource consumption — CPU/mem far above the node's own baseline, or pinned at critical | heartbeat metrics vs per-node baseline |
| `task_failure_streak` | Repeated failed tasks / requests | router perf rows (`ok=0`), task-queue failures, relay outcomes |
| `capability_mismatch` | Suspicious capability advertisements — node claims a model/tool it never successfully serves | advertised `local_models`/`tools` vs hub-observed receipts |
| `behavior_drift` | Unusual change in behavior — feature vector leaves the node's learned subspace (multivariate) | linear-autoencoder reconstruction error + robust per-metric z |
| `traffic_surge` | Unusual traffic patterns — request rate leaves baseline | provenance per-node request rates |
| `registration_churn` | Repeated re-registrations, identity/secret re-issue bursts, version rollback | registration & node-auth events |

Severity: `low | medium | high | critical`. Every signal records **evidence
provenance**: `hub-observed` (the hub measured it — receipts, perf rows,
counter diffs) vs `node-claimed` (the node reported it — heartbeats). A
compromised node can lie about its own CPU; it cannot fake the hub's own
latency and failure receipts. Node-claimed anomalies are weighted as weaker
evidence — they usually mean *broken*, and only escalate with repetition or
corroboration.

## 2. How it learns — baselines and scorers

**Per-node baselines** (`hivv_guard_baselines`): for each metric (cpu_pct,
mem_pct, tps, tokens_per_job, latency_p50, fail_rate, req_per_min,
heartbeat_interval) the hub keeps running stats — EWMA, Welford mean/variance,
and a robust median/MAD sketch — updated from hub-observed truth on every
sweep. A node's own history is its own reference class: we never compare a
home Raspberry Pi to a GPU box.

**Scorers** (pluggable registry, each returns an anomaly score ∈ [0,1] or
`null` = insufficient data → fail-open):

1. `stats` — robust z-score per metric: `z = 0.6745·(x − median)/MAD`.
   One metric wildly off ⇒ signal with that metric as evidence.
2. `ae-linear` — **the autoencoder.** A linear autoencoder over the
   standardized 6-feature behavioral vector is exactly PCA: train top-k
   components on a rolling window of the node's own observations, reconstruct
   new vectors, score = normalized reconstruction error. This catches what
   single-metric z misses — *jointly* weird behavior where every metric alone
   looks normal. Trained per node from ≥50 observations; below that it reports
   `insufficient_data` and never blocks (a new bee must not be locked out
   before it can prove itself — same law as the router's reliability factor).
   Persisted so a gateway restart does not reset a node to "unknown bee".
3. ✅ `ae-deep` — nonlinear autoencoder, **shipped**: Python trains
   (`scripts/guard-train.py`, numpy MLP 6→16→6) and exports JSON weights +
   a byte-digest sidecar; Node scores with pure arithmetic. Preferred over
   `ae-linear` for bees it was trained on; every failure mode (absent ·
   corrupt · sha mismatch · bee not in training) falls back to `ae-linear`.
4. *(Phase 3, open)* `gnn-temporal` — temporal GNN over relationship edges
   to catch *relationship* drift beyond what JSD sees: a node whose answer
   distribution shifts after it starts correlating with another node. The
  **edges are collected now** (`hivv_guard_edges`, digests, hourly); the
  model rides HIVV-NET's snapshot→train→export pipeline.

**Trust score** (`hivv_guard_trust`): `trust = clamp(100 − Σ weight(severity),
0, 100)` over **active** signals — low=1 · medium=3 · high=7 · critical=15.
While a signal keeps re-firing it refreshes (`detected_at` moves, evidence
updates), so an ongoing sin counts full weight; signals expire after 7 days or
on operator dismissal, and trust recovers as they clear. Nodes with no evidence
report `trust: null, unproven: true` — no data is not zero and not a hundred.
Trust is *intelligence*, never a permission.

## 3. Where it shows up (consumers)

1. **Incidents** — `high`/`critical` signals raise `hivv_incidents` rows
   (new guard types added to the vocabulary by migration 037), deduped per
   `(node, kind)` while active, with the signal's evidence attached. The
   existing resolve/dismiss flow works unchanged.
2. **API** — `GET /api/guard/overview` (hive distribution, worst nodes,
   active signals) · `GET /api/guard/node/:id` (trust, baselines, recent
   signals) · `GET /api/guard/signals` (filterable log).
3. **CLI** — `hivv guard [status | node <name> | signals [--kind …] |
   dismiss <id>]` · `hivv route` prints the guard block.
4. **Routing** ✅ *(Phase 2, shipped)* — two seams, one law:
   - **Trust modulation** (`trust.js routerTrustScore`): the router's trust
     score is multiplied by `guardTrust/100` — **DEMOTE ONLY** (factor ∈ [0,1],
     so GUARD can lower a bee's ranking and can never raise it above what
     honey/identity alone would give), and **unproven = factor 1** (no data
     never punishes, never rewards). Cloud/hub-local targets (no nodeId) are
     never modulated.
   - **Quarantine** (`router._orderByMode`): a bee with an ACTIVE CRITICAL
     signal stops receiving work — a hard filter in the privacy family,
     fail-open twice: no guard data → no filtering, and a filter that would
     empty the candidate list keeps the original (routing to the worst bee
     beats routing to nobody). `routePreview` runs the same filter and
     reports `guard.quarantined`, so `hivv route` shows exactly what the
     real route would remove.
   - THE LAW: both seams decide *where work goes* — `policy.gate` reads
     nothing from GUARD; a quarantined bee's tools still need grants.
5. **Command Center** ✅ — the 🛡️ panel: trust bands, severity-coloured
   signals, worst bees, per-signal dismiss (operator view; falls back to
   the public bands/counts view without credentials), the law line as
   footer.

## 4. Threat model (honest limits)

- GUARD reads a mix of hub-observed and node-claimed data. It detects
  *anomalies*, not guilt: a signal means "this bee is behaving unlike
  itself / unlike its claims", and a human decides. False positives are
  expected; that is why severity + decay + dismissal exist.
- A sophisticated adversary that slowly drifts stays below thresholds longer;
  the AE and drift detectors exist precisely to catch slow multivariate
  drift that rules miss.
- GUARD cannot detect an adversary that behaves *perfectly* while idle —
  that is what cryptographic identities, explicit permissions, isolation and
  verifiable task execution are for. GUARD is the tripwire, not the lock.
- GUARD's own state is hub-side and append-only-ish; a compromised node
  cannot write signals or trust about itself (hub-side sweep only, the same
  law as honey).

## 5. Phases

- **Phase 1 ✅** — engine, baselines, `stats` + `ae-linear` scorers, seven
  detectors, trust scoring, migration 037, routes, CLI, incidents wiring,
  the authorization-independence test. Shipped 2026-11-29.
- **Phase 2 ✅** — routing integration: demote-only trust modulation +
  fail-open quarantine hard filter + `routePreview`/`hivv route`
  transparency, Command Center 🛡️ panel, dismiss flow (already in the
  Phase-1 API/CLI). Shipped 2026-11-29.
- **Phase 3 (this pass)**:
  - **`ae-deep` ✅** — `scripts/guard-train.py` (numpy MLP 6→16→6, Adam,
    per-node standardization) → `$HIVV_DATA_DIR/hivv-guard/ae-deep.json` +
    **byte-digest sidecar written LAST** (crash mid-write → absent, never a
    mismatched pair). The gateway's `loadDeepModel` verifies size+mtime +
    sha256 and every failure mode collapses to null → the detector falls
    back to `ae-linear`. `GET /api/guard/export` (operator) is the training
    door; `python3 scripts/guard-train.py --check` is the exit-code
    watchdog (0 fresh · 1 stale/absent/corrupt). **Python→JS parity < 1e-6**
    pinned by `tests/test_guard_deep.py`.
  - **Relationship edges + drift ✅** — `hivv_guard_edges` (migration 041):
    hourly `node × principal_digest × requests/failures`, **digests only**
    (sha256[:16] — raw principals never leave the provenance query). The 8th
    detector `relationship_drift` compares the newest hour vs the prior 24h
    with Jensen–Shannon divergence (≥0.30 medium · ≥0.55 or +40pp failure
    rate → high), volume-gated at 10 requests on both sides, hub-observed.
  - **`gnn-temporal` (still open)** — the model rides HIVV-NET's pipeline
    (snapshot → train → export) over the edges this phase now collects;
    cross-node correlation analysis lands with it.

## 6. Tests

`api/tests/guard.test.js` — pure unit (no gateway needed):
- baseline math (EWMA, Welford, robust median/MAD, decay)
- each detector fires on synthetic evidence and stays silent on healthy data
- AE: trains on coherent data, scores a jointly-weird vector high while
  each metric alone is in-range; `insufficient_data` fail-open below 50 obs
- trust: severity weighting, 24h half-life decay, clamp, `unproven`
- **the law**: policy gate inputs contain no guard/honey reads (source scan +
  behavior probe); guard never writes grants
- incidents wiring: high/critical raise, dedupe, low/medium stay signals only
