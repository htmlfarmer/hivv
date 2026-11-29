# HIVV-ORBIT — THE ORCHESTRATION BRAIN: a declared DAG of tasks, scheduled across the hive

**Purpose:** determine *how* to accomplish a task using available resources — which bees/models/tools
should be used, which tasks can run simultaneously, which depend on which, where each executes, what
happens when a computer disconnects, and how results are validated.

Status: **v1 build plan** (2026-11-29) · priority: **HIGH** · graph source v1: **caller-declared DAG**
Companions: [`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) (placement brain) ·
[`HIVV_TELEMETRY_TASKS_PLAN.md`](HIVV_TELEMETRY_TASKS_PLAN.md) (task foundation + traces) ·
[`HIVV_NET_PLAN.md`](HIVV_NET_PLAN.md) (the learned model, later a consumer of our ledger) ·
[`HIVV_DASHBOARD_SPEC.md`](HIVV_DASHBOARD_SPEC.md) §9 (the graph UI this feeds)

Sequencing law (stated by the requester, kept by this plan): **conventional optimization and
scheduling first; reinforcement learning only after enough reliable execution data exists.**
GNN likewise — HIVV-NET's GraphSAGE is already in the repo as an *advisory, weight-0* factor;
ORBIT's job is to earn the data that would ever justify raising it.

---

## 0. WHAT WAS ALREADY THERE, AND WHY IT WAS NOT ENOUGH

| existing surface | gives us | does NOT give us |
|---|---|---|
| `api/lib/task-queue.js` | 7 states, leases, TTL, idempotent submit, priority, retries, interrupt/resume, budget *stored* | **no dependency awareness**; budget never enforced anywhere; PG mirror is write-only (no rehydration) |
| `api/lib/route-factors.js` + `router.routePreview()` | per-candidate factor vector, mode weight tables, dry-run placement **with explanation** | nothing schedules a *sequence* of tasks |
| `api/lib/policy.js` + `capabilities.js` | the one door: allow / ask→grant→`hivv approve` / deny, hash-chained audit | no notion of a multi-task run waiting on one approval |
| `api/lib/telemetry.js` | spans, W3C traceparent, one-request-one-trace | nothing joins *task records* to spans |
| `api/routes/coding-routes.js` + inbox long-poll | a working dispatch→bee→result example | in-memory; on disconnect the job **expires**, no re-queue, no re-placement; least-busy-random placement |
| `api/lib/hive-clients.js` | 4 adapters (blnq/mcp/a2a/bridge), tested | **unwired** — zero production importers; header documents a 5th (`local`) that does not exist |
| `fast-scan` · `test-runner` · `degenerate` · `proposal-funnel` | deterministic validation primitives, "cannot verify → we do not know" | no generic per-task validator contract |
| `orchestrator.enqueueTask` → :8899 | a **vestigial v1 queue** (hivv_node.js only) | competing partial implementation of this exact job description |

**The honest inventory (repo-wide search): there is no DAG, no dependency graph, no topological
scheduler, no goal decomposer anywhere in code.** Two near-misses live in docs only:
`HIVV_SWARM_PLAN.md` quotes external advice to "define work as structured proposals" (never
implemented), and `HIVV_DASHBOARD_SPEC.md` §9 contains a full ASCII mock-up of exactly ORBIT's
output — `HUMAN REQUEST → PLANNING AGENT → {SEARCH…} → SYNTHESIS` — which is our ready-made UI
contract. `HIVV_ROADMAP.md` carries the open item *"/v1/jobs + webhooks — the task-queue already
exists"*; ORBIT is that facade's brain.

**Numbered gaps this plan closes:** (1) the graph · (2) dependency-aware parallel scheduling ·
(3) disconnect survival with **re-placement** (not just retry) · (4) run-level budget enforcement ·
(5) declared result validation · (6) task→trace join · (7) an execution ledger for later learning ·
(8) supersession of the :8899 queue.

---

## 1. THE LAWS

> Every law is pinned by tests. Source files repeat them in their header comment under a
> `THE LAWS` divider, the way `task-queue.js` and `proposal-funnel.js` do.

- **O1 — The graph is data, never an instruction.** A run is a JSON document of tasks and edges,
  schema-validated. Nothing in it is interpreted as code (the proposal law I5, applied to
  scheduling).
- **O2 — Validate before you schedule.** Cycles, unknown deps, self-deps, duplicate ids, cap
  violations → refused at plan time. A malformed graph **never half-runs**.
- **O3 — Dependencies gate; independent work runs together.** A task enters the task-queue only
  when every dependency is `done`; ready tasks run in parallel up to the run's `max_parallel`.
  Parallelism is the point of the whole feature.
- **O4 — A dead dependency rejects its dependents; it never retries them.** Downstream of a
  permanently failed task → `rejected` (terminal, never retried — *the input will never exist*).
  Siblings continue. `optional: true` tasks never fail the run.
- **O5 — Placement is re-decided per attempt.** Each attempt re-runs placement, preferring a
  *different* bee than the one that just failed. Sticky placement after a disconnect is how you
  re-fail.
- **O6 — Gates stay gates.** Every task passes `policy.gate` before executing. ASK →
  `interrupt` with kind `auth` (the task stays **alive**, the run goes `waiting`); approval →
  `resume`; deny → `reject`. A placement score can never buy back a gate.
- **O7 — One run, one trace.** The run mints the trace at intake; every task span is a child;
  `GET /api/telemetry/traces/:id` renders the whole run as one waterfall.
- **O8 — Validation is declared, and "cannot validate" never reads as "passed."** The sink task
  must declare validators (or the caller must say `allow_unvalidated_sink: true` out loud).
  A validator that errors → we do not know → task fails with error class `validation`.
- **O9 — The run enforces what the queue only stores.** task-queue holds budget fields it never
  enforces; ORBIT sums usage per run and stops launching when exhausted — an unenforced budget is
  a wish.
- **O10 — Local-first.** Pure graph functions, in-memory run store, debounced JSON persistence
  under `$HIVV_DATA_DIR/orbit/`. No database, no network required to plan, validate, schedule.
- **O11 — The ledger before the learner.** Every attempt appends placement factors, duration,
  outcome, and validation to an append-only JSONL ledger. No RL/GNN policy ships until the ledger
  has real volume — and when one does, it enters **advisory, weight 0**, the HIVV-NET law.

## 2. THE MODEL — runs, tasks, edges (`api/lib/orbit.js`)

### 2.1 The run document (v1 contract)

```jsonc
POST /api/orbit/runs
{
  "goal": "compare X vs Y using these two docs, then synthesize",
  "mode": "balanced",                    // default route mode; each task may override
  "max_parallel": 6,                     // run-level concurrency cap
  "on_fail": "fail_run",                 // or "continue" (siblings keep going)
  "budget": { "max_tokens": 200000, "max_cost_usd": 1.0, "max_duration_s": 600 },
  "tasks": [
    { "id": "r1", "kind": "tool", "tool": "web_search",
      "args": { "query": "X benchmarks" }, "mode": "fast" },
    { "id": "r2", "kind": "tool", "tool": "web_search",
      "args": { "query": "Y benchmarks" }, "mode": "fast" },
    { "id": "f1", "kind": "tool", "tool": "web_fetch", "needs": ["r1"],
      "args": { "url": "{{r1.top_url}}" } },
    { "id": "p1", "kind": "tool", "tool": "text_parser", "needs": ["f1"],
      "args": { "text": "{{f1}}" } },
    { "id": "s1", "kind": "chat", "needs": ["r1", "r2", "p1", "p2"],
      "mode": "quality",                 // ← 2nd model: strong one for synthesis
      "prompt": "Synthesize:\nX: {{r1}}\nY: {{r2}}\nDocs: {{p1}} {{p2}}",
      "validators": [ { "type": "nonempty" }, { "type": "max_bytes", "n": 65536 } ] }
  ]
}
```

- **Edges are `needs`** — one-way, ids only. `{{id}}` / `{{id.path}}` placeholders in `prompt` /
  `args` are resolved from upstream results at execution time (Actions-style, deterministic,
  no model in the loop).
- **`kind` v1:** `chat` (prompt → routeWithFailover) · `tool` (toolkit.execute, which carries its
  own gate). Later: `code` (sandbox), `hive` (hive-clients adapters, P4).
- **`requires`** (hard): capability, tools, privacy, model, node — filtered before scoring.
  **`mode`** (weights): the existing six route-factors tables. Hard filter first, weights second —
  "a weight can never buy back a gate" applies per task.
- **`optional: true`** — failure does not fail the run (O4).

### 2.2 States

```
task:  blocked ──► queued ──► running ──► done │ failed │ rejected │ canceled │ expired
           ▲          │           │
           │          │     interrupted{kind:'auth'|'input'}   ← stays ALIVE (task-queue law)
           └──────────┴─ (re-queue on lease expiry, attempts+1)

run:   planned ──► running ──► done │ failed │ canceled
                   ▲    │
                   │    └── waiting   (nothing runnable, ≥1 interrupted for auth/input)
                   └───────── derived on every read — never stored twice (single source of
                               truth: the task records; the run record stores DAG + snapshots)
```

- ORBIT owns exactly **one** state: `blocked` (deps unsatisfied — not yet in the queue). Everything
  else is the task-queue's; ORBIT never forks the state machine.
- Run `failed` = any non-optional task terminally failed (after its queue retries), with
  propagation settled (O4). `reason` carries the class: `task_failed` · `budget_exhausted` · …

### 2.3 Validation of the graph itself (O2)

Caps: **256 tasks · 1024 edges · 8 KB per task payload** (a DAG is data — hostile input
defense). Checks: schema, unique ids, `needs` reference existing ids, no self-edges, **cycle
detection** (iterative DFS with colors — no recursion on caller input), roots/sink sanity, budget
shape, `max_parallel` 1..64. Refusals return `400` with the offending ids — never a partial plan.

### 2.4 Scheduling — conventional optimization, exactly as ordered

1. **Leveling (waves).** `level(t) = 1 + max(level(deps))` — the plan output shows the waves;
   execution itself is readiness-driven (a task whose deps finish early starts early; waves are
   the *plan display*, not a barrier).
2. **Critical-path priority.** Longest path through the DAG using per-task `estimate_s` if
   declared, else perf EWMA for the placed node::model, else a neutral prior — **the plan output
   labels which source was used** (no fake precision; "no 0s lies"). Critical-path tasks get a
   task-queue priority boost so the queue drains the spine first.
3. **Ready-set submission.** Ready tasks are submitted with idempotent ids
   `<run_id>:<task_id>` (a repeat submit returns `created:false` — restart-safe by
   construction).
4. **Concurrency.** Per-run `max_parallel` counts queued+running; placement's capacity factor
   naturally spreads load across bees.

---

## 3. PLACEMENT — where each task executes

**v1 = per-task route selection with explanation, not hard pinning** (honest scope — see the
open-items list):

1. At claim time, the runner calls `routePreview({capability, mode, privacy, principal, intent})`
   for the task → candidate list with factors and scores.
2. The top candidate becomes **placement intent**: passed downstream as `route: {mode, privacy}`
   plus `preferredModel` / `preferredProvider` (the soft levers `routeWithFailover` already
   accepts). The preview's full candidate table is recorded in the ledger — later learning needs
   the *alternatives*, not just the winner.
3. `requires.node` ("run this on bee X") works today via `preferredProvider` when the candidate
   set allows; a **hard `route.node` pin** in the router is a small companion change (open item).
4. **Re-placement (O5):** on a retry after lease expiry, the preview is re-run with the failed
   node deprioritized when alternatives exist.

The canonical scenario — **3 computers, 2 models, web research, document processing, synthesis**:

```
r1  web_search "X"   ─┐
r2  web_search "Y"   ─┤  wave 1 · parallel · mode=fast        → spread over bee A, bee B
                      │
f1  fetch doc1 ← r1  ─┤
f2  fetch doc2 ← r2  ─┤  wave 2 · parallel                    → bee C (both fetches)
                      │
p1  parse ← f1       ─┤
p2  parse ← f2       ─┤  wave 3 · parallel                    → hub toolkit (local.computation)
                      │
s1  synthesize ← r1,r2,p1,p2 ┘  wave 4 · mode=quality        → strongest model · SINK-validated

bee B dies mid-wave 1 → r2's lease expires → task-queue re-queues (attempts+1)
→ ORBIT re-previews with bee B deprioritized → r2 lands on bee A or C (O5) → waves proceed.
bee B dies for good and r2 exhausts retries → r2 failed → f2, p2, s1 REJECTED (O4),
r1, f1, p1 still complete; the run ends failed with the surviving partial results intact.
```

## 4. EXECUTION — the loop (`api/lib/orbit-exec.js`)

**Runner:** event-driven tick on task completion **plus** a 5 s safety timer (the bridge-drain
pattern). One runner serves all runs in the process (single Node, synchronous store mutations —
the task-queue precedent).

Per tick, per run:

1. **Propagate** — a just-completed task unblocks dependents; a just-failed one rejects its
   dependents (O4) and, if `on_fail` is `fail_run`, cancels not-yet-started tasks.
2. **Budget gate (O9)** — sum usage across tasks; projected overrun → cancel remaining with
   `budget_exhausted`, run `failed`.
3. **Ready set** — `blocked` tasks with all deps `done`, minus the `max_parallel` cap.
4. **Place + submit** — routePreview → intent (§3) → `taskQueue.submit` with
   `kind:'orbit'`, `context_id: run_id`, `trace_id`, payload, priority, ttl.
5. **Claim + execute** — `claimId` (the a2a-runner pattern, worker `orbit-runner`) →
   executor → validators → `complete` / `fail` / `reject`.
6. **Gate inside the executor path (O6):**
   - `chat` → `routeWithFailover` (its gate already returns `asked:true`) →
     interrupt the task with kind `auth`;
   - `tool` → `toolkit.execute` (gate inside; a MAYBE answer → same interrupt);
   - the 5 s tick checks interrupted tasks' grants: **approved → `resume`** ·
     **denied → `reject('policy_denied')`** · still pending → run stays `waiting`.
7. **Record** — append the attempt line to the ledger (§7) and the result snapshot to the run
   record.

**Executors (a registry — adding one is a function, not a framework):**

| kind | v1 handler | gate | notes |
|---|---|---|---|
| `chat` | `router.routeWithFailover` with resolved prompt | inside router | task `mode` → `route:{mode}`; inputs assembled from snapshots |
| `tool` | `toolkit.execute(name, args)` | inside toolkit | `{{...}}` resolution before the call |
| `code` | *(P3+)* sandbox / coding path | fail-closed `coding.execute` | validator `fast_scan` |
| `hive` | *(P4)* `hive-clients.submit` | per adapter | first real consumer of the unwired layer |

**Disconnect survival** is inherited, not reinvented: task-queue's 5 s janitor reclaims expired
leases (re-queue with attempts+1, or terminal `lease_expired`) — ORBIT adds the *re-placement*
half (O5) and the *propagation* half (O4). `orchestrator.isLive` (heartbeat within 3 min) is the
liveness truth; the existing `node_offline` incident monitor keeps reporting the node-level story.

---

## 5. VALIDATION — how results are checked (O8)

Declared per task, checked on completion, before `complete()`:

| validator | checks | phase |
|---|---|---|
| `nonempty` | result is a non-blank string/object | P1 |
| `max_bytes` | size cap (also the snapshot bound) | P1 |
| `json` | parses as JSON (for `{{...}}` chains) | P1 |
| `regex` | matches a declared pattern | P1 |
| `fast_scan` | deterministic source screen on code results | P3 |
| `degenerate` | garbage-output detector on model results | P3 |

Rules: a validator that errors → **we do not know** → task fails with error class `validation`
(retryable by default — model output is flaky — capped by the queue's `max_attempts`). A
validator that cannot run (missing tool, timeout) is a failure, never a skip — the
`test-runner.js` law, generalized. The **sink** must declare at least one validator, or the run
must declare `allow_unvalidated_sink: true`; the refusal names the task.

---

## 6. SURFACE — API, CLI, dashboard (`api/routes/orbit-routes.js`)

| endpoint | purpose |
|---|---|
| `POST /api/orbit/runs` | declare → validate (O2) → **default mode `plan`** returns waves + placement previews + critical path, executes nothing; mode `run` starts the runner |
| `GET /api/orbit/runs` | list, principal-scoped (visitor id / user id — the dashboard-routes pattern) |
| `GET /api/orbit/runs/:id` | full run: DAG, task states, placements + explanations, budget usage, trace id, derived run state |
| `POST /api/orbit/runs/:id/cancel` | cancel remaining; terminal tasks keep their results |

No run-creation gate: **each task gates at execution** (O6) — bundling tasks cannot launder a
denial, and a plan-only POST has no side effects anywhere.

**CLI** (`public_html/hivv-cli.py`): `hivv orbit run dag.json` (default prints the plan; add
`--run` to execute), `hivv orbit status <id>`, `hivv orbit runs`, `hivv orbit cancel <id>`,
later `hivv orbit stats` (P5, the ledger meter).

**Dashboard:** `GET /api/orbit/runs/:id` feeds the AI Brain / Task Graph panel specced in
`HIVV_DASHBOARD_SPEC.md` §9 — that mock-up is the UI contract, no new design needed.

## 7. THE LEDGER — earning the right to learn (P5)

`$HIVV_DATA_DIR/orbit/ledger.jsonl` — append-only, one line per **attempt**:

```jsonc
{ "ts": 1796000000000, "run_id": "run_abc", "task_id": "r2", "attempt": 2, "kind": "tool",
  "mode": "fast", "wave": 1, "critical_path": true,
  "placement": { "node": "beeB", "model": "...", "alternatives": 3 },
  "factors": { "latency": 0.71, "speed": 0.60 },   // …all 13 numbers
  "duration_ms": 8123, "tokens": 540, "outcome": "done",
  "validation": { "ok": true, "validators": ["nonempty"] },
  "disconnect": false, "error_class": null }
```

No prompt content, no result content (digests only) — the provenance law applies.
`hivv orbit stats` reports volume + success rate + placement diversity: **the meter that answers
"is there enough data yet?"** Gate for the learned phases: **≥100 runs · ≥1000 attempts ·
≥3 distinct failure classes observed.**

---

## 8. THE LATER BRAIN — GNN and RL, both gated (P6/P7, not v1)

- **P6 — learned placement.** Train offline on the ledger: first a *supervised* duration/failure
  predictor (the boring, honest first model), then HIVV-NET-style embedding of task features into
  the `affinity` factor — **weight 0 in every mode at entry** (already the shipped default),
  promoted only by measured A/B, exactly how `affinity` itself was introduced.
- **P7 — RL scheduling.** Only past the §7 gate. Entry shape: **shadow mode first** — the policy
  proposes waves/priorities/placements next to the conventional scheduler and the ledger records
  *both*, so its counterfactual is measurable before it ever actuates. Advisory → measured →
  actuation, one promotion at a time. A GNN that has never seen a run is a guess with matrix
  multiplication; the ledger is what makes it evidence.

---

## PHASES

- **P1 ☐ Graph core + plan API** — `orbit.js` pure functions (validate, level, critical path,
  derived states), run store (in-memory + debounced JSON under `$HIVV_DATA_DIR/orbit/`),
  `POST /api/orbit/runs` in plan mode. Hermetic tests. *No execution yet — the plan is
  reviewable.*
- **P2 ☐ Execution** — runner tick, readiness gating, `chat` + `tool` executors, placeholder
  resolution, policy ask→interrupt→resume→deny, O5 re-placement, O9 budget, O7 trace, ledger
  append, mode `run` + status/cancel endpoints, openapi.
- **P3 ☐ Validation + synthesis polish** — the six validators, sink rule, `fast_scan` /
  `degenerate` delegations, CLI `hivv orbit`, dashboard graph feed.
- **P4 ☐ Cross-hive + facade** — `hive` executor over hive-clients (**its first consumer**; fix
  the 5-vs-4 adapter doc drift, add the missing `local` adapter), hard `route.node` pin,
  `/v1/jobs` + webhooks (the roadmap item), restart drill: rehydrate run → re-submit
  non-terminal tasks.
- **P5 ☐ The ledger** — JSONL writer finalized, `hivv orbit stats`, volume-gate reporting.
- **P6 ☐ Learned placement** — *gated on P5 volume.* Supervised predictor → `affinity` advisory.
- **P7 ☐ RL scheduling** — *gated on P5 volume.* Shadow mode → measured → actuation.

## FILES

| file | what |
|---|---|
| `HIVV_ORBIT_PLAN.md` | this plan |
| `api/lib/orbit.js` | graph model, validation, waves, critical path, run store, budget (P1) |
| `api/lib/orbit-exec.js` | runner, executors, placement, gate wiring, validators, ledger (P2/P3) |
| `api/routes/orbit-routes.js` | the four endpoints (P2) |
| `public_html/hivv-cli.py` | `hivv orbit ...` (P3) |
| `api/tests/orbit.test.js` | ~30 tests: O1/O2 graph laws, leveling, critical path, derived run states, O4 propagation, O9 budget, idempotent ids — hermetic |
| `api/tests/orbit-exec.test.js` | ~20 tests: readiness gating, placement via stubbed preview, O6 interrupt→resume→deny, **the disconnect drill**, validators |
| `tests/test_orbit.py` | ~15 tests (repo-level, static): openapi coverage, laws (no eval, gate not bypassed, ledger carries no prompt/result content), CLI wiring |
| `$HIVV_DATA_DIR/orbit/` | runtime state: `runs.json` + `ledger.jsonl` (not in git) |

**Tests — the three that matter most:** *the disconnect drill* (a bee dies mid-run → dependents
re-placed, run completes — the requester's question, pinned); *the no-half-run* (cyclic/hostile DAG
refused before any task submits); *the ask stall* (one MAYBE task → run `waiting` → approve →
resume → sink validates → `done`).

## COMPANION FIXES (the four conflicts this plan found — separate small PRs)

1. **task-queue's PG mirror is write-only** (zero SELECTs) — add the rehydration read path. ORBIT
   does **not** block on it: JSON snapshots make runs restart-safe meanwhile (attempt counters
   reset on re-submit — a documented caveat until this lands).
2. **hive-clients: 5 documented adapters, 4 shipped, zero importers** — fix the header, add
   `local`, and let P4 be the first consumer.
3. **The :8899 queue** (`orchestrator.enqueueTask` and the `/api/think`, `/api/stream`,
   `/api/nodes/:id/{tasks,results,dispatch}` endpoints) — mark superseded in place, do **not**
   delete (hivv_node.js still uses it); removal later with a `MOVES.md` entry.
4. **`HIVV_ROUTING_PLAN.md` says "eleven factors"; the FACTORS array has thirteen** — doc fix.

## Non-goals (v1)

LLM/goal decomposition (goal → DAG) — a **phase-2 layer on top**, with schema+cycle+capability
validation, per the agreed sequencing · RL/GNN scheduling (P6/P7, gated) · deleting the :8899
queue · multi-hub coordination · streaming partial results to clients · fairness/multi-tenant
quotas · cross-hive *scheduling policy* (P4 does cross-hive *execution* only).

## Risks

| risk | mitigation |
|---|---|
| hostile/degenerate DAG (cycles, giant graphs, payload abuse) | O2 caps + validation at plan time; graph is data (O1); principal-scoped runs |
| run-store growth | terminal runs expire after 7 d (the proposal-TTL precedent); snapshots bounded by `max_bytes` + a per-run cap with a `truncated` flag |
| over-parallelism saturating the hive | `max_parallel` per run + capacity factor + per-node active caps (the coding-routes `MAX_ACTIVE_PER_NODE` precedent) |
| one MAYBE stalls a whole run | O6 keeps the task alive; run shows `waiting`; the existing grant notifier already pushes approvals to inboxes |
| restart mid-run loses in-flight tasks | JSON run snapshots + idempotent `<run>:<task>` ids; full fix = companion #1 |
| placement churn (re-place bounces) | O5 deprioritizes only the *failed* node, keeps the rest of the ranking stable |
| scope creep toward "workflow engine for everything" | the `kind` registry stays `chat`+`tool` until P4; the dashboard §9 mock is the only UI contract |

## Effort

P1 ~1.5 d · P2 ~2.5 d · P3 ~1.5 d · P4 ~2 d · P5 ~1 d · P6/P7 gated on ledger volume.
**v1 (P1–P3) ≈ 5.5 days** to a plan-then-run loop with validation, traces, budget, and the
disconnect drill green. P1–P3 ship behind nothing — there is no flag on a feature that did not
exist; plan mode being the default *is* the safety.



