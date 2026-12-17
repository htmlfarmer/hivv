# HIVV_DATA_CATALOG - what the hive recorded, and what it should record next

> **Generated** by scripts/gen_data_catalog.py - the measured table is
> not hand-edited. Regenerate after adding a table.
> Measured: **2026-12-17 19:31 UTC**

## Why this file exists

On 2026-11-29 one session twice concluded HIVV had no training data:

- *route decisions are not persisted* - **hivv_request_provenance** held
  **4,798 rows** of answered_by_node / success / ttfb_ms.
- *there is no presence history* - **hivv_honey_events** held **249,987**
  minute-level presence events over **65 days**.

Both were written from the SCHEMA and the plan docs, never from the
DATABASE. **Read the data, not the schema**: a gap described as
*nothing is persisted* routinely hides a table thousands of rows deep.

## The inventory

| table | rows | span | what it holds | trains | privacy |
|---|---:|---|---|---|---|
| usage_logs | 62,665 | 2026-09-06 to 2026-12-17 | the long ledger: model, tokens, cost, latency, status, feature, peer_hive, tokens_per_sec, endpoint | NN-4 output-length, NN-15 feature discovery, cost/capacity models | no prompts; ip + user-agent retained |
| hivv_request_provenance | 11,669 | 2026-11-17 to 2026-12-17 | per-request: which bee answered, ttfb, duration, tokens, transport, route_mode, geo, policy receipt - raw prompts never stored, only sha256 digests and byte/token counts | HIVV-NET labels, NN-4, PULSE v1 task-duration, routing | digests only; private half in hivv_review_registry |
| hivv_honey_events | 366,959 | 2026-09-25 to 2026-12-17 | one event per minute a bee is online, plus job / tokens_served / proposal_merged | HIVV-PULSE presence (v0: persistence still wins) | node-level, no user content |
| hivv_incidents | 735 | 2026-09-21 to 2026-12-16 | LABELLED outcomes: type, severity, state, node, evidence, detected_at, resolved_at | NN-6 anomaly, GUARD trust, any supervised failure predictor | node-level evidence |
| hivv_upgrade_reviews | 1,467 | 2026-11-14 to 2026-12-16 | human and model votes on whether an upgrade is safe (verdict, votes, static_findings, attempts) | a quality/safety judge - the richest feedback table we have | findings, no user content |
| hivv_audit | 8,069 | 2026-09-27 to 2026-12-17 | hash-chained policy decisions: capability, tier, verdict, rule, risk | NN-3 injection/policy learning, grant prediction | args summarised, never raw |
| hivv_grants | 3,610 | - | approval lifecycle: pending/approved/denied/used/expired, scope, decided_by | NN-2 tool selection, approval-workflow prediction | args_summary only |
| hivv_telemetry_counters | 563 | - | metric x labels, exact percentiles, 18-class error taxonomy | capacity and demand forecasting, anomaly baselines | LABEL_ALLOW is the privacy boundary |
| hivv_telemetry_spans | 0 / not live | - | trace/span tree with duration and error_class | task-duration and bottleneck prediction | attributes allow-listed |
| hivv_model_perf | 41 | - | EWMA tps / latency / TTFT keyed node::model::via | routing priors, PULSE capacity | node-level |
| ai_models | 187 | - | the universal model registry: provider, model id, context window, capabilities, access type, privacy tier, license, last verified | routing priors, model selection features | model metadata only - never a prompt |
| ai_model_capabilities | 476 | - | what each model can do (reasoning, vision, tools, embeddings, ...) | capability matching for the router | no content |
| ai_provider_quotas | 57 | - | rolling RPM/RPD/TPM/TPD counters and throttle windows per pool+model | quota-aware routing - how much budget a pool has left | counters only - never a prompt |
| ai_provider_health | 56 | - | per pool+model: ok/fail/429 counts, EWMA latency, last verified | reliability priors and the free-pool observatory | no content |
| hivv_task_queue | 15 | - | durable task states, leases, budgets, priorities, receipts | ORBIT scheduling - but see the timestamp gap below | no content |
| hivv_proposals | 134 | - | source-change proposals with study/authorize/test/approve gates | MIND duplicate discovery (needs an embedding over titles) | titles and bodies, public by design |
| hivv_bridge_attempts | 9,885 | 2026-11-22 to 2026-12-17 | hive-to-hive bridge attempts and outcomes | federation reliability models | endpoint metadata |
| hivv_node_stats | 32 | - | per-node honey, minutes_online, jobs, tokens, rank, streak | trust and reputation features | node-level |
| hivv_memory | 4 | - | memory tool store: key, value, tags, expiry | MIND - keys and tags ONLY, values are forbidden as training input | keys ok, VALUES NEVER |
| hivv_mem_items | 76 | - | HIVV-MEMORY records: title, body, category, scope, status, owner | retrieval ranking features - titles/tags/statuses/scopes only | metadata ok, BODIES NEVER |
| hivv_mem_events | 97 | - | append-only history of memory operations (actor, action, before/after) | audit patterns - actions and actors only | action names ok, CONTENT NEVER |
| hivv_mem_evidence | 0 / not live | - | grounds attached to a memory (kind, ref, note) | evidence-quality models - kinds and counts only | kinds/counts ok, NOTES NEVER |
| hivv_mem_access | 0 / not live | - | scope and per-item access grants (who may read/write what) | none - authorization rows are never features | NEVER (authorization truth) |
| hivv_mem_relations | 0 / not live | - | declared relations between memories (related/supports/contradicts/...) | graph structure - kinds only | kinds ok, never paired with bodies |
| hivv_mem_feedback | 0 / not live | - | retrieval usefulness (query as sha256 digest only) | learning-to-rank labels | digests and booleans ok, RAW QUERIES NEVER |
| hivv_mem_scopes | 0 / not live | - | project/community scope registry (key, label, creator) | none - labels are user text | keys and kinds ok, LABELS NEVER |
| hivv_guard_signals | 1,028 | - | GUARD detector output, hub-observed vs node-claimed provenance | trust calibration | evidence class recorded per signal |

### Biggest sources, ranked

| table | rows |
|---|---:|
| hivv_honey_events | 366,959 |
| usage_logs | 62,665 |
| anonymous_sessions | 56,338 |
| hivv_graph_edges | 42,027 |
| system_load_history | 23,838 |
| hivv_pulse_samples | 22,204 |
| hivv_observatory_events | 12,554 |
| hivv_request_provenance | 11,669 |
| hivv_bridge_attempts | 9,885 |
| hivv_audit | 8,069 |
| hivv_guard_edges | 5,680 |
| hivv_grants | 3,610 |

## GATHERING GAPS - start recording these before they are needed

The point of this file is as much *what to collect next* as *what
exists*. Each gap names the call site so the next builder does not
have to hunt for it.

### 1. Route verdicts - features at decision time

- **Why it matters:** computeFactors() builds an 11-dim vector per candidate per request and exports it only in dry-run dbg.factors. The LABEL exists (provenance has answered_by_node, success and ttfb); the FEATURES are thrown away.
- **The fix:** Write the winning candidate factors beside the outcome in router.js _scoreTargets, about 8 lines. Cheapest unblock in the repo.

### 2. Timestamps on tasks and proposals

- **Why it matters:** hivv_task_queue and hivv_proposals carry NO timestamp column, so nothing temporal can be trained about orchestration or review - exactly where ORBIT would need history.
- **The fix:** created_at and updated_at on both. One migration, about 10 lines.

### 3. Heartbeat metric history

- **Why it matters:** orchestrator.js updateHeartbeat receives vram, cpu, load and gpu data every 60s, but only the LATEST value is kept on the node record - there is no series per bee, only the honey presence bit. tests/test_data_catalog.py rejects this gap for naming no site.
- **The fix:** Append a downsampled or hourly rollup row beside the roster write in orchestrator.js updateHeartbeat. Unblocks capacity, congestion and congestion forecasting.

### 4. Multi-step task outcomes

- **Why it matters:** hivv_honey_events has 77 job events ever. RL for ORBIT needs thousands of completed multi-step runs before it can learn anything, so the counter starts now and pays off in a year.
- **The fix:** Log every task_queue transition with timings, from today.

## CLOSED - reported as gaps, verified already done

Recorded so nobody burns effort re-finding them. One session did it on both of these: a gap described as missing can be one someone already closed, or a signal never looked for at all.

### 1. Tool names per request

- **The claim:** REPORTED AS A GAP AND ALREADY FIXED - one session spent real effort documenting it as missing. server.js writes tool_call_count and tool_names at 3107-3108, 3155 and 3262-3263, and request-provenance.js:283/288 build them from the input.
- **The reality:** Genuinely open part was narrower: tool_calls_total was declared in telemetry SLO_DEFS and never incremented by anything, so the tool.availability SLO measured nothing. Now bumped by _countToolCall() in api/lib/toolkit.js at the three run-it exits - policy denials excluded, because an approval prompt is not an availability failure.

### 2. Presence history for forecasting

- **The claim:** REPORTED AS MISSING before PULSE. hivv_honey_events held 249,987 minute-level presence events across 65 days the whole time.
- **The reality:** Nothing to gather; it was a discovery, not a gap.

## The laws that bind whatever we collect

- Raw prompts and raw model output are NEVER stored - provenance keeps sha256 digests and byte/token counts only.
- LABEL_ALLOW in telemetry.js is the privacy boundary for labels; anything outside it is dropped and counted.
- hivv_memory values are forbidden as training input; keys and tags only (the HIVV-NET law, adopted here). HIVV-MEMORY extends it: hivv_mem_items BODIES, event CONTENT, evidence NOTES and raw queries are never training input - metadata (titles, tags, statuses, kinds) only.
- is_demo rows are excluded everywhere (migration 033) - seeded samples are not training data.
- The private half of a review (email, phone, exact IP, coordinates) lives in hivv_review_registry and is never published.
- No data is NOT zero: absent measurements train on null, they do not impute 0 - the routers reliability-floor law.
- A home may advertise a capability without exposing the document behind it (the MIND constraint, already the bridges behaviour).

## Query recipes

~~~sql
-- presence for PULSE (the 65-day series v0 used)
SELECT node_id, date_trunc(quote_literal(q), created_at), count(*)
FROM hivv_honey_events GROUP BY 1, 2;   -- q = hour, see psql \h
-- simpler:
SELECT node_id, extract(hour FROM created_at), count(*)
FROM hivv_honey_events WHERE kind = $$online_minute$$ GROUP BY 1, 2;

-- routing labels: who answered, how fast, did it work
SELECT answered_by_node, route_mode, model, success, ttfb_ms
FROM hivv_request_provenance ORDER BY created_at DESC LIMIT 100;

-- the long ledger for cost / length / capacity models
SELECT model, endpoint, feature, total_tokens, latency_ms,
       tokens_per_sec, status, created_at
FROM usage_logs ORDER BY created_at DESC;

-- labelled failures for supervised anomaly work
SELECT incident_type, severity, state, node_id, detected_at
FROM hivv_incidents ORDER BY detected_at DESC;

-- human and model verdicts on upgrades (a feedback signal)
SELECT verdict, count(*) FROM hivv_upgrade_reviews GROUP BY 1;
~~~

## For the next AI

1. **Run the queries above before claiming data is missing.** That one
   rule would have prevented two wrong conclusions in one session.
2. **Regenerate this file** after any migration that adds a table:
   python3 scripts/gen_data_catalog.py
3. **New gaps go in the generator, not in this markdown** - the next
   regeneration erases hand edits to the measured sections.
4. Cross-reference HIVV_NN_PLAN.md for which model each table trains,
   and HIVV_NET_PLAN.md / HIVV_GUARD_PLAN.md for models already built.

