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
3. *(Phase 3)* `ae-deep` — nonlinear autoencoder trained offline (Python,
   `scripts/guard-train.py`) and exported as JSON weights; same interface.
4. *(Phase 3)* `gnn-temporal` — temporal GNN over relationship edges
   (principal→node request flows, job dispatch, tool-call edges) to catch
   *relationship* drift: a node whose answer distribution shifts after it
   starts correlating with another node. Interface designed, data edges
   collected from day one (`hivv_guard_edges` is reserved, not yet written).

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
3. **CLI** — `hivv guard [status | node <name> | signals]`.
4. **Routing** *(Phase 2)* — `route-factors.trust` gains guard trust as its
   input (falling back to honey rank when unproven), and a hard
   *quarantine* filter removes nodes with active critical signals from
   candidates — fail-open if guard data is unavailable, never fail-closed.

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

- **Phase 1 (this plan)** — engine, baselines, `stats` + `ae-linear` scorers,
  seven detectors, trust scoring, migration 037, routes, CLI, incidents
  wiring, the authorization-independence test.
- **Phase 2** — routing integration (trust factor + quarantine filter with
  fail-open), Command Center 🛡️ view, signal dismissal/ack flow.
- **Phase 3** — `ae-deep` (offline Python trainer → JSON weights),
  `gnn-temporal` over `hivv_guard_edges`, cross-node correlation analysis.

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
