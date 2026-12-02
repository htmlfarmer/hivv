# HIVV-KNOWLEDGE OBSERVATORY — making the hive wiser over time

**Status:** **BUILD PLAN** · Priority: HIGH
**Companions:** [`HIVV_OBSERVATORY_PLAN.md`](HIVV_OBSERVATORY_PLAN.md) (the corridor this
deepens) · [`HIVV_MEMORY_PLAN.md`](HIVV_MEMORY_PLAN.md) · [`HIVV_NET_PLAN.md`](HIVV_NET_PLAN.md) ·
[`HIVV_PULSE_PLAN.md`](HIVV_PULSE_PLAN.md) · [`HIVV_GUARD_PLAN.md`](HIVV_GUARD_PLAN.md) ·
[`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) · AGENTS.md "live numbers" law

> **What it is:** the layer that asks whether HIVV is *becoming wiser and more
> useful* — memory growth and usefulness, search relevance, duplication,
> verification and staleness, knowledge relationships, model evaluation,
> drift, calibration, routing quality, prediction accuracy — plus the
> **Neural Observatory**: one registry where every intelligence component can
> be inspected on the same eleven fields. Built ON the shipped
> HIVV-OBSERVATORY (13 doors, `hivv.event.v1`, `obs-health`, `obs-advice`),
> not beside it.
>
> **What it is NOT:** no mutation, no second dashboard, no graph database,
> and — the hard rule — **a prediction never becomes an authorization
> decision.** Predictions inform; `policy.gate()` decides. That is already
> the law for GUARD/PULSE/NET (pinned by tests); this plan extends it to
> every eval number this document introduces.

---

## 0. The laws

1. **A prediction may inform, never authorize.** No score, forecast, trust
   band, posterior, novelty value or drift metric produced anywhere under
   this plan may be read by `policy.gate()` or any enforcement path.
   `obs-advice` stays advisory with no write path (existing law); eval
   surfaces are *read-only instruments*. Enforced by a source-scan test
   (the GUARD law pattern), not by convention.
2. **Every number is measured** — `null` means *no data*, never `0`
   (inherited). An eval number additionally carries **its provenance**:
   sample size `n`, the dataset/suite it came from, and when it was
   computed. A metric without `n` and a timestamp is a decoration —
   "68% success" over 3 settled matches must read as `insufficient_data`.
3. **No write-only stores.** Every feedback table must have a reader that
   produces an aggregate somebody looks at. The `hivv_mem_feedback` lesson
   (INSERT since migration 042, zero readers repo-wide) is the founding
   counter-example: collecting ground truth and never computing a number
   from it is worse than collecting nothing, because it looks like progress.
4. **The intelligence layer must be visible to telemetry.** Every
   subsystem below emits counters/histograms through `api/lib/telemetry.js`
   — today mind/mem/match/net/pulse/guard emit **zero** telemetry and are
   invisible to `/api/telemetry/*`, `/metrics`, and the MEASURE tab.
5. **One correlation id, end to end.** An id minted at the edge must join
   provenance ↔ spans ↔ obs-events ↔ task-queue. Today `request_id` is
   minted inline per path and never reused, `traceparent` is inbound-only
   (nothing sends it to relay/bridge/peers), and the task queue's
   `trace_id` column is written by exactly one caller (`a2a-routes.js:443`).
6. **Alerts group by evidence, not by count.** Five warnings that share a
   trace/component/time window describe ONE incident. Correlation requires
   shared ids (law 5) and a dependency registry (K3) — never heuristics
   that merge on similarity alone.
7. **Inherited observatory laws apply wholesale** (`HIVV_OBSERVATORY_PLAN.md`
   §0): read-only doors, public-first by construction, per-source
   degradation, one nav, local libs only, `null` ≠ `0`, every panel states
   its source.
8. **Honest states everywhere** — `absent` is a state with a reason,
   `unknown` is never healthy, `insufficient_data` beats a fabricated
   score. Calibration of a model we cannot measure reports `unknown`, not
   a plausible number.

---

## 1. Why — the three structural holes this plan closes

Surveyed live on 2026-12-01 (see §11 evidence):

1. **The event store has zero producers.** `api/lib/obs-event.js` +
   `api/lib/obs-store.js` + migration `043_hivv_events.sql` shipped
   2026-11-29 as Phase 1 of the observatory roadmap — but grep finds no
   emitter anywhere in `api/`. The canonical event layer is a foundation
   with no floorboards. This plan's K1 *is* the plan's own tasks 4 and 6.
2. **The intelligence layer is blind to telemetry.** Not one metric in
   `mind.js`, `hivv-mem.js`, `match.js`, `hivv-net.js`, `hivv-pulse.js`,
   `guard.js`, `route-factors.js`, `perf.js` touches `telemetry.js`. The
   four SLOs, the 18 error classes, the MEASURE tab — none of them can see
   a search, a settle, a sweep, a refresh, or a forecast.
3. **Ground truth is collected and dropped.** Two write-only eval stores:
   `hivv_mem_feedback` (no reader) and `hivv_match_log.outcome` (settled
   per-row, never aggregated into a rate). Meanwhile GUARD's `dismissed`
   column exists but nobody counts dismissed/detected, so **precision is
   unmeasurable** — and PULSE's `forecast_fit` is training-time only, so
   nobody knows whether yesterday's p50 matched today's reality.

Everything else in the proposal — the five OBSERVE capabilities, the
knowledge graph, the instrumentation list — has *substrate* already (§2)
and needs wiring, not invention.

---

## 2. What already exists — the mapping

### 2.1 The proposal → the repo

| Proposal element | Status in repo | Where |
|---|---|---|
| OBSERVE-HEALTH | ✅ shipped | `api/lib/obs-health.js` — five-state component map, unknown-never-healthy, `depends_on` edges |
| OBSERVE-ANOMALY | 🟡 partial | `api/lib/guard.js` — 8 detectors, but zero false-positive measurement (K2) |
| OBSERVE-PREDICT | 🟡 partial | `api/lib/hivv-pulse.js` — forecasts + `forecast_fit`, no realized-accuracy backtest (K2) |
| OBSERVE-RELATIONS | ❌ missing | static `depends_on` only — no correlation engine (K3) |
| OBSERVE-OPTIMIZE | 🟡 partial | `api/lib/obs-advice.js` — advisory findings, no write path ✅ |
| Memory stats / verification | 🟡 partial | `hivv-mem.stats()` `by_status` covers the lifecycle; usefulness unmeasured (K2) |
| Search relevance | 🟡 partial | MATCH per-result `components` + `why` + posterior; no aggregate rate (K2) |
| Neural component table (NET/MATCH/GUARD/MEMORY/PULSE/ORBIT/CODE) | 🟡 scattered | each exposes *some* state; no unified registry door (K2 model registry) |
| Instrumentation priorities (gateway, identity, policy, router, orchestrator, task-queue, toolkit, relay, bridge, MCP/A2A, GitHub, neural) | 🟡 mixed | see §5.1 table — router/bridge/A2A strong, identity/orchestrator/GitHub/edge **none** |
| Knowledge graph (Human→…→Memory) | 🟡 substrate | `hivv.event.v1` correlation ids: `trace·span·request·task·home·agent·node·domain` (K5) |
| "Predictions never authorize" | ✅ already pinned | `policy.gate()` reads nothing from GUARD/PULSE/NET; obs-advice has no write path — this plan **extends** the test to every new eval surface |

**Note on names:** the proposal's **HIVV-ORBIT** (routing/allocation) exists
today as `router.js` + `route-factors.js` (14 factors, 6 weight modes) +
`perf.js` (EWMA) — no component named ORBIT exists; treat the proposal's
ORBIT rows as router rows. **HIVV-CODE** maps to the coding-job lane
(`coding-routes.js`) and the proposal pipeline (`proposal.js` +
`proposal-funnel.js`).

### 2.2 The observatory this plan deepens (shipped, 2026-11-30 → 12-01)

13 doors at `/api/observatory/*` — `see · understand · predict · improve ·
control · system · network · code · workflow · governance · intelligence ·
recommendations · measure` — and 12 tabs at `/observatory/`. This plan
**does not add a second page**: K4 deepens the existing 🧠 INTELLIGENCE tab
and, where needed, adds doors to the same registry with the same laws.

*Known cleanups (do not silently inherit):* plan §12 of
`HIVV_OBSERVATORY_PLAN.md` is stale (phases 2–6, 8, 9 landed but were never
written back); the manifest declares 13 capabilities but the page has 12
tabs (`recommendations` surfaces inside IMPROVE as `obs-advice`).

---

## 3. The Knowledge & Intelligence Observatory — what it monitors

Every row is *an aggregate someone can look at*, with `n` and a timestamp
(law 2), assembled from sources that already exist or that K1/K2 create.

| Concern | Signal | Source (existing → new) | Phase |
|---|---|---|---|
| **Memory growth** | total · by_scope · by_category · Δ/day | `hivv-mem.stats()` → daily rollup | K1 |
| **Memory usefulness** | feedback useful rate · per-item · per-query digest | `hivv_mem_feedback` **(read for the first time)** | K1 |
| **Search relevance** | settle rate (success/`n`) · engine mix (fts/trgm/ilike) · top-weight multipliers | `hivv_match_log` + `hivv_match_weights` aggregates | K2 |
| **Knowledge duplication** | fingerprint hits · dedupe calls · near-duplicate card pairs | `mind.dedupe` logs + `hivv_match` concept overlap | K2 |
| **Verification rates** | verified/total · by principal · verification velocity · `verify_needs_basis` rate | `hivv_mem.stats().by_status` + events | K1 |
| **Stale knowledge** | `stale`/`superseded` counts · age of oldest unverified · card age_days | memory statuses + MIND card ages | K1 |
| **Knowledge relationships** | link counts by type (`related_to·cites·solves·extends`) · orphan cards · graph density | `mind.links` tables | K3/K5 |
| **Agent learning outcomes** | match posterior movement · memory corrections accepted · `hivv eval` score deltas per bee | `hivv_match_weights` + `hivv eval compare` | K2 |
| **Model evaluation results** | the registry (§4) | K2 | K2 |
| **Neural network performance** | training metrics + freshness + serving signal per component | `hivvNet.state()` · `pulse.state()` · receipts | K2 |
| **Recommendation quality** | match settle rate for `similar/solutions` · chosen-vs-presented | `hivv_match_log.chosen` | K2 |
| **Routing quality** | mode-vs-mode outcome · failover count · counterfactual (Scout, unbuilt) | `perf` EWMA + provenance `answered_by` + `hivv eval compare` | K2 (Scout = later) |
| **Prediction accuracy** | forecast p50 vs realized online bees/demand, per horizon | PULSE ring/series + realized heartbeat counts | K2 |

---

## 4. The Neural Observatory — one registry, eleven fields

One door, `GET /api/observatory/models` (or a block inside the existing
`/intelligence` door), renders **every** intelligence component on the same
eleven fields. A row that cannot answer a field says `unknown` with a
reason — never a plausible guess (law 8).

| # | Field | Meaning | Honest empty |
|---|---|---|---|
| 1 | model/version | artifact version (`graph_hash`, `series_hash`, weights digest) | `absent` |
| 2 | training data | dataset/snapshot id + size | `unknown` |
| 3 | eval dataset | suite/split + `n` | `none` |
| 4 | training history | epochs/loss curve summary + `refresh.json` receipt | `absent` |
| 5 | inference latency | serving-side p50/p95 (telemetry histogram) | `not measured` |
| 6 | resource consumption | RAM/VRAM/disk from receipts or host gauges | `not measured` |
| 7 | accuracy / task metric | the component's primary metric (below) | `insufficient_data` |
| 8 | false positives | where applicable (GUARD: dismissed/detected) | `not measured` |
| 9 | drift | input/weight/age drift (K2 definitions below) | `unknown` |
| 10 | calibration | predicted-vs-realized where a probability exists | `unknown` |
| 11 | last eval / status | timestamp + deployment state (`loaded/absent/stale/rejected`) | `absent` |

### Per-component rows

| Component | Primary metric (today) | Missing → K2 |
|---|---|---|
| **HIVV-NET** | `h1_val_auc`, `h2_{train,val,cold}` + hit@k/MRR (training-time, `export.py`) | serving-quality signal: did affinity pick the home that answered well? · drift = `age_days` + graph_hash change rate |
| **HIVV-MATCH** | per-result `components` + Beta posterior, `GET /api/match/log` | **aggregate settle rate** (`success/(success+fail)`, `n`, window) · MIND searches never auto-settle |
| **HIVV-GUARD** | bands, active signals by (kind,severity), baselines | **precision = dismissed/detected per detector** · per-detector fire rate over time · sweep duration |
| **HIVV-MEMORY** | `by_status` lifecycle, per-hit `why` | feedback usefulness rollup · engine mix · retrieval quality vs labeled set (small, seeded) |
| **HIVV-PULSE** | `forecast_fit {winner,test_mae,floor_mae,bands}` (training-time) | **realized-accuracy backtest**: yesterday's p50 vs today's actual per horizon |
| **HIVV-ORBIT → router** | 14-factor dry-run explainability, EWMA tps/TTFT | failover-attempt counter · mode outcome rollup · counterfactual eval (Scout — later, `HIVV_ROUTING_PLAN.md`) |
| **HIVV-CODE → proposals/coding** | funnel gates, job outcomes, `answered_by` | outcome rates per bee/repo · test-pass rate after merge |

**Calibration (field 10)** applies where a probability is consumed:
MATCH posterior (predicted success vs realized settle) and PULSE bands
(realized count inside p10/p90). Both are computable from data we already
store — the point of K2 is to *compute* them.

---

## 5. K1 — Emitters (the floorboards)

*Objective: every prioritized subsystem emits events + telemetry, and the
edge mints ONE id that everything else inherits. This is observatory plan
tasks 4 + 6 + the edge-middleware gap.*

### 5.1 Instrumentation status and K1 targets

| Subsystem | Today | K1 adds |
|---|---|---|
| Express edge | ❌ no per-request middleware; only quota counter + error ledger | one middleware: duration histogram, `requests_total{endpoint,status}`, root span, **mint `trace_id`/`request_id` once**, propagate `traceparent` |
| identity/auth | ❌ none | `auth.{register,heartbeat,fail}` counters + `identity.*` obs-events |
| policy | 🟡 hash-chained `hivv_audit`, no telemetry | `policy_decisions_total{verdict}` counter (audit already durable) |
| router | ✅ spans, tps/TTFT, `requests_total` | **failover attempts** counter (gap: only final transport labeled) + emit `routing.decision` obs-event |
| orchestrator | ❌ none | node state transitions → obs-events + gauge |
| task-queue | 🟡 `stats()`, trace_id unused | emit `task.{created,claimed,heartbeat,retry,done}` with `task_id` + `trace_id` |
| toolkit | 🟡 counter only | **duration histogram** + span per call |
| relay | 🟡 counter + in-memory stats | latency histogram + `queue_depth{queue:relay}` gauge (exists only in tests) |
| bridge | ✅ gauges + counters + durable rows | — (already good; keep) |
| MCP/A2A | 🟡 inbound A2A only | outbound mcp/a2a-client counters + **send `traceparent` outbound** |
| GitHub relay | ❌ none | `github.{issue,comment,fail}` counters |
| neural systems | ❌ zero | per-subsystem counters: `mind_searches_total`, `memory_writes_total`, `match_settles_total{outcome,source}`, `guard_sweeps_total{ms}`, `net_refresh_total{ok}`, `pulse_forecasts_total{state}` |

### 5.2 The one-id rule (law 5)

```
edge mints trace_id (+ inherits inbound traceparent)
   → provenance.request_id = same id        (today: minted inline, 3 sites)
   → telemetry root span carries it         (exists today)
   → obs-event correlation ids carry it     (schema exists, no producers)
   → task-queue.trace_id = same id          (today: 1 caller)
   → outbound: relay job, bridge X-Hive-Request-Id, mcp/a2a clients
     send formatTraceparent()               (exported, never called)
```

One join key makes the correlation engine (K3) possible and makes
`obs-store.byTrace()` worth having.

### 5.3 Quick win: read the write-only store

`GET /api/memory/feedback-stats` (or a block in `/api/memory/stats`):
useful/not-useful rate per item and overall, `n` + window, respecting the
existing visibility law (owner-scope items only in per-item rolls; totals
may be anonymous counts). This single reader retires law 3's founding
violation before any new store is created.

---

## 6. K2 — Eval ledgers (turning stored ground truth into numbers)

*Objective: every subsystem in §4 answers its primary metric honestly.
All aggregates carry `n` + window (law 2); all are read-only.*

1. **MATCH aggregate settle rate** — `success/(success+fail)` over a
   window, split by `outcome_source` (feedback vs provenance) and engine;
   pending count shown separately (pending is not failure).
2. **MIND auto-settle** — a MIND search returns `match_id`; wire the same
   provenance settle path chat already uses (`server.js` settle sites) so
   MIND searches stop being write-only in effect.
3. **GUARD precision** — per detector: `dismissed / (active + dismissed)`
   with `n`, plus fire-rate time series from existing signal rows.
   *Dismissed ≠ false positive* — label it "dismiss rate" until a human
   confirms dismissal semantics; never print "precision" we cannot defend.
4. **MEMORY usefulness** — the K1 reader + staleness/verification
   velocity rollups (feeds §3 rows 1–6).
5. **PULSE realized-accuracy backtest** — for each expired forecast
   origin, compare p50/p90 bands against realized online-bee counts from
   the heartbeat series; report MAE + band coverage per horizon.
6. **NET serving-quality signal** — join affinity-influenced routing
   decisions to their outcomes (did the chosen home answer well?) as an
   advisory number beside the frozen training metrics.
7. **Model registry door** — §4's eleven fields, one row per component,
   assembled from `state()`/receipts/telemetry with per-source degradation.
8. **Calibration** — MATCH posterior vs realized; PULSE band coverage.
9. **Routing outcome rollup** — mode × outcome from provenance; keep
   `hivv eval compare` as the chat-quality regression bench (it is the
   only drift tool in the repo today — promote it into the registry's
   "last eval" field rather than rebuilding it).
10. **Labeled retrieval set (small, seeded)** — ~30–50 query→relevant-doc
    pairs per store as a JSON fixture; compute precision@k against it on a
    schedule. It will be small; say so (`n` is a field, law 2).

---

## 7. K3 — OBSERVE-RELATIONS (the correlation engine)

*Objective: the API-latency example from the proposal, end to end.*

```
API LATENCY INCREASE
        ├── Database latency increased
        ├── Queue depth increased
        ├── Node B became unavailable
        ├── Router shifted traffic
        └── Remaining nodes became saturated
        → ONE incident, one story, five sources
```

**Prerequisites (K1)**: events exist and share `trace_id`/`node_id`/
`component`/timestamps.

**Design:**

1. **Dependency registry** (observatory plan task 8) — extend
   `obs-health.js` `COMPONENTS` into a real edge table:
   `(from_component, to_component, relation, evidence_source)`, seeded
   from static knowledge (db→gateway, gateway→router, router→bees,
   queue→workers…) and refined by observed co-movement. Stored in
   Postgres, local-first file fallback.
2. **Correlation pass** — group events within a sliding window (e.g. 5
   min) that share a trace **or** are connected by a registry edge and
   overlap in time. Output: `incident_group {root_candidates, members[],
   span, evidence[]}`. Deterministic first (union-find over shared ids +
   edges); no model required — the proposal explicitly allows conventional
   modules.
3. **Surface** — one block in `/api/observatory/improve` (attention list
   becomes grouped) or a `?grouped=1` view; `obs-advice` findings may
   attach to a group as *explanations*, never as verdicts.
4. **Law 6 enforcement** — a group must cite its edges/ids in `evidence`;
   "these look similar" without a shared id or a registry edge is five
   findings, not one incident.

---

## 8. K4 — The page (deepen, don't duplicate)

- 🧠 **INTELLIGENCE tab** grows: Memory (growth · usefulness ·
  verification · staleness · duplication) · Knowledge (relationships ·
  emerging — already in UNDERSTAND, link don't duplicate) · Search
  relevance · **Models registry** (the §4 table) · Prediction accuracy.
- ⚠️ **IMPROVE tab** gains the grouped attention list (K3).
- Every panel: source tooltip, `null` → em dash, `visibilitychange` pause,
  no operator-gated URL ever requested (console law), one nav.
- New doors join `CAPABILITIES` in the manifest with `interval_s` —
  and `api/tests/observatory.test.js`'s manifest-id pin must be updated
  **in the same commit** (it asserts the exact id list).

---

## 9. K5 — Knowledge graph v1 (Postgres, no graph DB)

The proposal's spine: `HUMAN → IDENTITY → AGENT → TASK → ROUTING DECISION
→ NODE → MODEL → TOOL → RESULT → MEMORY`, with side-edges to homes,
projects, permissions, policies, repositories, events, evidence, neural
networks.

**Design:**

1. **Generic edge table** (migration, next free number):
   `hivv_graph_edges (src_kind, src_id, dst_kind, dst_id, relation,
   evidence_ref, observed_at, weight)` + CHECK on kinds (closed vocab,
   like obs-event's), indexes on `(src_kind, src_id)` and `(dst_kind,
   dst_id)`. Local-first: file-backed ring when `pool === null`.
2. **Writers are emitters, not a crawler** — K1's obs-events already
   carry the correlation ids; a small projector turns task/routing/tool/
   result/memory events into edges. Append-only; `evidence_ref` points at
   the event id (law 2: every edge traceable).
3. **Reads: recursive CTEs** — WHY explanations ("why did this answer
   come from node B?" → task → routing decision → factors → node → model)
   and change-impact queries (observatory plan §10 items 1–3). Depth-bounded
   (e.g. 6 hops) and time-bounded in every query.
4. **Privacy** — the graph never stores prompt text or memory bodies
   (digests only, the existing law); per-node visibility follows the
   memory/mind laws or it does not ship.

Not in v1: a dedicated graph DB, embeddings over the graph, GNN training
on it. HIVV-NET already embeds structure; this graph is for *explanation*,
not prediction.

---

## 10. Tests — the laws pinned

| Law | Test |
|---|---|
| Predictions never authorize | source scan: `policy.js` imports nothing from eval/registry/advice modules; new eval doors are GET-only |
| No write-only stores | for each feedback/eval table: a test asserts a reader function exists and is referenced by a route |
| `n` + timestamp on eval numbers | registry/aggregate shapes: every metric object carries `n` (or `state: insufficient_data`) and `at` |
| One correlation id | edge middleware → provenance → span → obs-event share the id (integration, local mode) |
| Outbound traceparent | relay/bridge/mcp/a2a clients call `formatTraceparent` (the exported-but-never-called gap) |
| Correlation honesty (K3) | a group without shared id/edge evidence is refused; five similar findings stay five |
| Inherited observatory laws | existing `tests/test_observatory.py` + `api/tests/observatory.test.js` keep passing; manifest id pin updated in-lockstep |
| Local-first | every new door works with `pool === null` (ring/file sources), degradation to `absent` |

---

## 11. Evidence — what the survey found (2026-12-01)

- `obs-store.js` / `obs-event.js` / migration 043: **zero producers** in
  `api/` (only `tests/test_obs_events.py` references them).
- Telemetry grep over mind/mem/match/net/pulse/route-factors/perf:
  **zero** `telemetry` usage (guard.js: match is a comment).
- `hivv_mem_feedback`: CREATE + index + INSERT only — **no reader**.
- `hivv_match_log.outcome`: settled per-row; **no aggregate** anywhere.
- `guard.js`: `dismissed`/`dismissed_by` columns exist; **no query counts
  them** → precision unmeasurable.
- `telemetry.js:396` `formatTraceparent()` exported, called only by
  `telemetry.test.js`.
- `request_id` minted inline at `server.js:2668/2905/3137` — never joined
  to spans or obs-events.
- `task-queue` `trace_id` written only by `a2a-routes.js:443`.
- Provenance `recordAsync` call sites: **three, all chat**
  (`server.js:2667, 2904, 3136`).
- `hivv eval` (`hivv-cli.py`) = the only regression/drift bench; Scout/HRP
  in `HIVV_ROUTING_PLAN.md` has **zero code**.
- SLO inventory: exactly four (`chat.availability`, `chat.latency`,
  `tool.availability`, `relay.availability`) — none intelligence-related.

---

## 12. What ships when

**ALL FIVE PHASES SHIPPED 2026-12-01** — branch `ai-knowledge-obs`,
commits `6467e9d` (K1) · `66282f8` (K2) · `b3b121b` (K3+K4) · `19e6601` (K5),
ff to main; gate 2487 pytest + 278 node green; the status table below is
the plan AS WRITTEN (pre-build), kept for the ordering rationale it
still teaches. One deviation recorded at §9.3: the WHY reads are
depth-layered BFS over indexed fetches, not recursive CTEs — one
implementation for both the SQL and local-first paths so they cannot
drift. Migration 050; a concurrent session's collision renumbered theirs
to 051 (contiguity intact).

| | |
|---|---|
| **K1 — Emitters** | edge middleware + one id end-to-end · obs-event producers for task/routing/identity/orchestrator · intelligence counters (law 4) · toolkit duration + relay latency histograms · outbound `traceparent` · **read `hivv_mem_feedback`** · policy decision counter |
| **K2 — Eval ledgers** | match aggregate settle rate · MIND auto-settle · guard dismiss-rate per detector · memory usefulness/staleness rollups · PULSE realized backtest · NET serving signal · **the model registry door** · calibration · routing outcome rollup · small labeled retrieval fixture |
| **K3 — Relations** | dependency registry table · deterministic correlation pass · grouped attention list · evidence-cited incident groups |
| **K4 — Page** | INTELLIGENCE tab deepened · grouped IMPROVE · manifest pins updated |
| **K5 — Graph v1** | `hivv_graph_edges` + projector + recursive-CTE WHY queries + change-impact answers |

Order matters: **K1 before K3** (correlation needs shared ids), **K1 before
K2** (aggregates need emissions — though MATCH/MEMORY feedback aggregates
can start immediately since their stores are already populated), K4 after
K2 so the page has real numbers to show, K5 last (it consumes K1's events).

**Explicitly out of scope:** graph database, GNN on the knowledge graph,
counterfactual routing eval (Scout), controlled automation (advice stays
read-only — observatory plan §10), federation of eval ledgers across hives.
