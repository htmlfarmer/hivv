# AGENTS.md — AI Guide for HIVV

This file helps AI agents quickly understand the HIVV codebase.
Last updated: 2026-11-28

> **Pronunciation:** HIVV is pronounced **HIVE** (like a beehive — /haɪv/), not like the HIV virus.

> **Brand:** HIVV is *a distributed AI network — at home and around the world*.

> **Active to-do list: see [`HIVV_BACKLOG.md`](HIVV_BACKLOG.md)** — release/signing steps for CLI
> binaries, relay rate-limiting, honey v2 extras, tech debt. Plan context: [`HIVV_PLAN.md`](HIVV_PLAN.md).

## Start here — the 60-second version

**Ship like this:** branch → push → `scripts/deploy.sh`. The pytest gate and
**the automatic rollback live inside the deploy** — they are not your job to
re-run first (rule 6 in [Repository topology](#repository-topology--one-code-repo-2026-11-25)).

```bash
scripts/refresh-generated.sh  # AFTER adding/renaming a file: regenerates ALL three
                             # frozen artifacts (TESTMAP.json, TESTMAP.md, FILE_INDEX.md).
                             # One command — discovering them from red builds is slower.
hivv tests-for --diff         # which tests YOUR changed files need — ~90s instead of the full suite
python3 -m pytest tests/ -q   # the full gate (no network, no $HOME writes)
scripts/deploy.sh --dry-run   # what would land, change nothing
scripts/deploy.sh             # land it: rails → merge → restart → health → gate → rollback
```

> **Before you commit: is your working tree lying to you?** In a shared or
> long-lived worktree, `HEAD` can advance (fast-forward) without the files
> following — and then `git add -A` stages **reversions of other sessions'
> work** as if you had deleted it. Twice this happened (35 files once).
> Thirty seconds of checking:
>
> ```bash
> git status --porcelain          # anything you did NOT write? stop.
> git diff --cached --stat        # are you deleting files you never touched?
> git cat-file -e origin/main:<file>   # exists upstream? then it is NOT yours to delete
> ```
>
> If the answer to the third is *yes* for a file your tree calls deleted, your
> tree is stale: `git reset --hard origin/main` (after saving your own files).
> **Stage by path, never `git add -A`, in a worktree you did not start.**

**Never:** commit to `main` from a session · push to `hivv.org` (it is
generated) · share a working tree (`git worktree add ../hivv-<topic> -b
<topic>`) · delete another session's uncommitted work (copy it somewhere
byte-identical first) · commit a secret.

**When you are stuck:** `hivv help <thing>` is fuzzy search · `hivv doctor`
reports the box · `hivv fallback` works with NO network ·
[`docs/SHIPPED.md`](docs/SHIPPED.md) records how the last 53 features were
built — the "why" behind code that looks odd.

**Voice:** this hive talks like a hive. Bees, honey, ranks from larva to
queen-bee, waggle dances. Ship with personality — the fun commands are real
(`hivv hi`, `hivv iq`, `hivv welcome`, `hivv share`).

## What Is This?

HIVV is a **distributed AI network**. A network of computers (bees) shares LLM
capacity; the hub (hivv.org) is a registry and relay broker, not a bottleneck.
Inference traffic goes node → node directly.

**The same gateway runs locally.** A `git clone` of this repo boots a complete
gateway with **no PostgreSQL, no internet, and no secrets** — see
[Local-first mode](#local-first-mode) below. If hivv.org disappears, a local
install keeps working with its own models.

```
┌──────────┐   register/heartbeat   ┌──────────┐
│  Node A   │ ◄───────────────────► │  hivv.org │  ← just a phone book
│  .3:8080  │                       │  :3011    │
└─────┬─────┘                       └──────────┘
      │ LLM requests (direct)          │
      ▼                                │
┌──────────┐                      ┌────┴───────┐
│  Node B   │ ◄──────────────────►│  .33:8080  │
│  :8080    │   peer-to-peer      │  .135:8080 │
└──────────┘                      └────────────┘
```

## Architecture

| Component | Port | What |
|-----------|------|------|
| Gateway (API) | 3011 | Node.js Express server, main API |
| PostgreSQL | 5432 | **Optional** — users, keys, usage, sessions |
| Caddy | 443/80 | Reverse proxy, TLS, static files |
| LLM servers | 8080-8082 | llama.cpp, ollama (on each node) |
| hivv-tools | — | Python helper (search, news, math) |

## Directory Structure

```
/var/www/vhosts/hivv.org/
├── api/                    # Gateway server
│   ├── server.js           # Entry point (PM2 runs this)
│   ├── lib/
│   │   ├── router.js       # AI routing — local endpoints, provider failover
│   │   ├── omni-engine.js  # VRAM-protected universal AI engine
│   │   ├── orchestrator.js # Node registry, job distribution
│   │   ├── context-manager.js  # VRAM monitoring
│   │   ├── providers.js    # Cloud provider clients (OpenAI, Anthropic, etc.)
│   │   ├── circuit-breaker.js  # Fault tolerance
│   │   ├── honey.js        # bee identity: honey accrual, ranks, streaks, goals
│   │   ├── perf.js         # measured tokens/sec EWMA per node+model
│   │   └── relay.js        # NAT relay job queue (volunteer inboxes)
│   │   ├── telemetry.js    # DEEPER TELEMETRY: counters/histograms/gauges/spans/traces/SLOs
│   │   ├── task-queue.js   # THE task foundation: states, leases, budgets, idempotency
│   │   ├── mcp-client.js   # the OUTBOUND MCP client (we can call other MCP servers now)
│   │   ├── a2a-client.js   # the OUTBOUND A2A client (both bindings)
│   │   ├── hive-clients.js # the adapter layer: blnq · mcp · a2a · bridge · local
│   ├── routes/
│   │   ├── control-routes.js   # /api/nodes/*, /api/models, /api/control/*
│   │   ├── inbox-routes.js     # /api/agents/:id/inbox long-poll + ack
│   │   ├── honey-routes.js     # /api/hive/* (leaderboard, perf, share cards, timeline)
│   │   ├── capability-routes.js# /api/capabilities (+ /route/dry-run)
│   │   ├── policy-routes.js    # /api/policy (defaults, grants, audit, stats)
│   │   ├── relay-routes.js     # /api/relay/* (jobs, volunteers, stats)
│   │   ├── files-routes.js     # /api/files/* (upload/serve/delete for chat attachments)
│   ├── migrations/         # SQL schema files (007 = honey/perf/relay · 008 = capabilities/policy/grants/audit)
│   ├── ecosystem.config.js # PM2 config
│   └── package.json
├── public_html/            # Static files (served by Caddy)
│   ├── index.html          # Main website
│   ├── command-center.html # Live dashboard (pulse KPIs, ticker, charts, GPU wall, chain viz)
│   ├── hivv-cli.py         # CLI client (downloaded by nodes)
│   ├── hivv                # Bash wrapper (launcher)
│   ├── install-hivv.sh     # One-line install script
│   ├── install-tailscale.sh # 3-tier Tailscale installer (official → apt → static)
│   ├── api.html            # API documentation
│   ├── docs.html           # Swagger UI
│   ├── openapi.yaml        # OpenAPI spec
│   ├── hivv-page.html      # Website landing page
│   └── chat/                # Advanced chat UI (split into 3 files)
│       ├── index.html        # Shell: CDN libs (marked, highlight.js, DOMPurify), layout, drawer
│       ├── styles.css        # Theme, code blocks, panels, upload UI, drawer, voice
│       └── app.js            # Markdown rendering, streaming, controls, file upload, voice, conversations
├── scripts/
│   ├── update-ip.sh        # Public IP updater
│   ├── update-ip.py        # Python variant
│   ├── emergency-update.py # network-wide signed force CLI update (no per-box login)
│   ├── lib/deps.sh         # shared cross-platform dependency installer (node/python/pg/pm2)
│   ├── setup-local.sh      # clone-and-run setup (Linux/macOS/WSL/Git Bash)
│   └── setup-local.ps1     # clone-and-run setup (Windows PowerShell)
├── tests/                  # Regression tests — python3 -m pytest tests/ -q
│   ├── test_upgrade_review.py  # upgrade-gate FP/FN canaries + display helpers
│   ├── test_setup_scripts.py   # setup scripts MUST auto-install deps, never dead-end
│   ├── test_cli_install.py     # the `hivv` COMMAND on PATH + update never touches source
│   └── local_install/      # clone-and-run harness (no DB, no internet)
├── docs/
│   ├── PARTNER-API.md     # the public /api/partner surface
│   └── SHIPPED.md         # the log of every feature that has landed
├── sdk/                    # Agent SDK
├── setup.sh                # Server setup script
├── restart.sh              # Quick restart
├── status.sh               # Status check
└── AGENTS.md               # This file
```

## Key Patterns

### Node Registration
Nodes (machines running `hivv start`) register with the hub via:
- `POST /api/nodes/register` — initial registration
- `POST /api/nodes/{node_id}/heartbeat` — periodic heartbeat with metrics + local_models

The agent (`hivv-cli.py`) handles this automatically. Node names come from `socket.gethostname()`.

### AI Routing (`router.js`)
1. Check local endpoints (from `HIVV_LOCAL_ENDPOINTS` env var + auto-discovered localhost)
2. Check local provider keys (from database)
3. **Relay fallback** (`relay.js`): queue an `inference_job` into a volunteer node's inbox — works even behind NAT
4. Check cloud providers (OpenAI, Anthropic, etc. from database)
5. Circuit breaker prevents cascading failures

Endpoint order is biased by measured speed (`perf.js` EWMA, epsilon-greedy).
Responses carry `X-Hivv-Answered-By: node/model (direct|relay)` receipts.

**The decision is a factor vector, not a formula** (`api/lib/route-factors.js`, plan
[`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) §7): every candidate is reduced to the SAME
eleven factors in [0,1] — **latency (TTFT) · speed · capacity (free VRAM × free slots) · queue ·
reliability · quality · cost · privacy · geography · capability · trust** — and a route mode is
nothing but a weight table over them: `score = 100·Σ(wᵢfᵢ)/Σ(wᵢ)`.
- **Weights are data** — `gateway_config.routing.weights.<mode>.<factor>` overlays the defaults
  (unknown names/negatives ignored, unknown mode → `balanced`).
- **Gates stay gates**: privacy and capability are hard filters; their *factors* only rank
  candidates that already passed. A weight can never buy back a gate.
- **Unknown ≠ measured.** Capacity/queue/geography/capability are NEUTRAL with no data; speed
  falls back to the low 8 t/s prior and latency to a pessimistic 5000 ms; reliability falls back
  to 1.0 so a new bee is not locked out.
- **TTFT is measured** (stream loop → `perf.record({ttfbMs})` → `hivv_model_perf.ewma_ttfb_ms`,
  migration 030; `latency_ms` is the whole reply and overstates the wait). `perf.seed()`
  rehydrates the EWMA map from the DB on boot, so a restart no longer resets the hive to
  "unknown bee".
- **Explainable**: `GET /api/capabilities/route/dry-run` returns a `routing` block (formula,
  weights, total, hub geo) and every candidate row carries its `factors`; `hivv route` prints
  both. `routing.hub_location` sets the hub's coordinates for the geography factor (`'off'` disables it).
- **Measurements are keyed `node::model`, not `node`** — a bee serving two models must not
  hand both candidates the same tps/latency. Error-only rows (`ok=0`) are KEPT in that map:
  skipping them deleted the exact pair and the candidate fell back to the host, so a model that
  had failed 6/6 borrowed a healthy sibling's tps/TTFT and looked exactly as fast (found live).
  They keep zero counters → the unknown/pessimistic priors, and `okRate=0` → the reliability
  **floor of 0.25** — reachable, never outranking a healthy bee.
- **Non-streaming replies count too.** `/api/chat` defaults to `stream:false` (it is what
  `hivv eval` uses) and a non-streaming upstream sends ONE JSON body with `message.content` —
  no deltas. The loop used to look only for `delta.content`, so those replies recorded **zero
  tokens** (no speed signal at all) and never set a TTFT.
- Tests: `api/tests/route-factors.test.js` (45) — monotone normalizers + the **mode intent
  contracts** (fast → lowest TTFT, quality → best model at equal speed, cost → donated beats
  priced, trusted → honey rank, private → LAN > public > cloud, balanced → faster/healthier/
  less-loaded) + the sibling-borrowing regressions + a real fake-upstream test for the
  non-streaming TTFT path + a canary against the old `switch(mode)` formulas.

### HIVV-NET — the graph brain (GraphSAGE)

Shipped 2026-11-29 — plan: [`HIVV_NET_PLAN.md`](HIVV_NET_PLAN.md).

**The first learned model in the repo** — HIVV as a heterogeneous graph (homes,
users, agents, models, providers, capabilities, tools, requests, tasks,
knowledge) with an inductive GraphSAGE embedding every node into one 64-d
space, so a brand-new home gets a brain from its *features and neighbors*
alone. Architecture: GraphSAGE (hand-rolled, pure torch) → GAT experimental →
Temporal Graph Networks later (P4–P7 in the plan).

- **Python trains, Node scores.** `ml/hivv_net/` builds a hashed snapshot
  (`ml/build_snapshot.py` — orchestrator roster + optional PostgreSQL),
  trains (`ml/train.py --graph … | --synthetic --homes 10000 --cold-homes K`),
  exports (`ml/export.py`) three JSON artifacts into
  `$HIVV_DATA_DIR/hivv-net/` — `manifest.json` (graph_hash · metrics · sha256
  of the files), `weights.json` (the request tower), `embeddings.json`.
  The gateway's hot path `api/lib/hivv-net.js` is plain arithmetic: **no
  torch, no subprocess, no new dependency**. `requirements-nn.txt` documents
  the optional training env; nothing installs it (local-first law).
- **Two rules make it honest** (both pinned by tests): the **leak rule** —
  the `satisfied` edge (home answered request) NEVER enters aggregation, or
  H2 would read its own answer; and the **train/serve rule** — the request
  tower is the zero-neighbor path, exactly what JS runs at inference, so
  `tower == propagate` for an isolated request by construction.
- **Factor #12 `affinity`, advisory by law** — weight **0 in all six modes**
  (default-off is arithmetically inert, asserted per mode), `null → NEUTRAL`
  (an absent model is *no data*, never a 0), gates stay gates, and the
  dry-run carries `routing.hivv_net` (state · graph_hash · trained_at ·
  metrics) which `hivv route` prints. Missing/stale/tampered/wrong-schema
  artifacts all collapse to state `absent` **with the reason** — sha256
  verified, fail-open, never a throw into a request.
- **Two heads**: H1 link prediction over structure (self-supervised — carries
  the representation while outcome labels are thin) and H2 request→home
  ranking on provenance (TEMPORAL split: oldest 80% train, newest 20%
  validate; positives reward-weighted so it learns *what worked*, not merely
  *what the old router chose*). Raw prompts never enter the graph; `is_demo`
  rows are refused; memory keys are digested and values never loaded.
- **P7 the loop** (`ml/refresh.py`): snapshot → train → export as **three
  isolated subprocesses**, transactionality by construction — graph swaps
  BEFORE training (dead train → old checkpoint names an old graph_hash →
  export refuses it) and export renames files with **manifest LAST** (crash
  mid-swap → sha mismatch → NEUTRAL, never a mismatched pair scored as
  valid). Every attempt, success or failure, lands in `refresh.json` which
  `state()` surfaces into the dry-run and `hivv route` — a FAILED refresh
  shouts amber *before* the 14-day horizon silently neutralizes the factor.
  `python3 ml/refresh.py --check` = the exit-code watchdog (0 fresh ·
  1 stale/absent/failed; an UNREADABLE receipt counts as failed — garbage
  never reads as fine). Cron shape: `17 */6 * * * cd <repo> && python3
  ml/refresh.py >> logs/hivv-net-refresh.log 2>&1`. A graph with no request
  nodes exports `request_encoder: null` instead of crashing (affinity
  neutral by absence; P6 combos still work).
- **P4 GAT (experimental, opt-in)**: `--agg gat` behind the same class
  boundary. **A/B measured on identical splits** (synth 500 · seed 7 ·
  400 epochs): mean-GraphSAGE **wins every metric** (H1 0.985 vs 0.888 ·
  H2 MRR 0.075 vs 0.038 · hit@10 16.6% vs 6.0%) → mean stays default,
  GAT ships opt-in as the plan always called it. The explicit self-loop
  makes softmax({self}) = 1 for zero neighbors → tower math IDENTICAL for
  both aggregators → **zero JS changes** (train/serve test parametrized
  over both; mean-default init byte-identical vs pristine main). Table in
  the plan §4.2.
- **The ablation** (`ml/ablate.py`): propagated vs feature-only (same
  weights, neighbors zeroed) — aggregation wins **every measured cell**
  (10k warm hit@10 2×, cold mrr ~1.75×, real 0.679 vs 0.664); the
  cold-start ABSOLUTE gap stays the P4–P7 objective (plan §4.1).
- **Tests**: `tests/test_hivv_net.py` (31 — data laws, `TOOL_CAPS` /
  `deriveNodeCaps` drift-detectors against `capabilities.js`, leak rule,
  tower parity (mean AND gat), overfit canary, **Python→JS affinity
  parity < 2e-3**, refresh receipts/atomicity/watchdog, ablation contract,
  import surface = torch+stdlib only; skips cleanly without torch) ·
  `api/tests/hivv-net-factor.test.js` (17 — factor contract, loader
  fail-open matrix, hand-computed tower math, P6 combos, P7 refresh
  receipt, dry-run block).

### HIVV-PULSE — predictive intelligence (`hivv-pulse.js`)

Shipped 2026-11-29 — plan: [`HIVV_PULSE_PLAN.md`](HIVV_PULSE_PLAN.md). Priority: HIGH.

**Predict what the network will need before it needs it** — which homes will be
online, capacity, demand, congestion, completion times, storage. The first
TEMPORAL model in the repo (HIVV-NET is structural; this is time).

- **Python trains, Node serves** — the HIVV-NET runtime law: `ml/build_series.py`
  → `ml/pulse_train.py` → `ml/pulse_export.py` (three isolated subprocesses)
  behind `ml/pulse_refresh.py` (receipt ALWAYS written · `--check` = exit-code
  watchdog · unreadable receipt counts as failed). Artifacts in
  `$HIVV_DATA_DIR/hivv-pulse/` — `series.json`, `train_report.json`,
  `profiles.json`, `manifest.json` (**written LAST**, carries the sha256),
  `refresh.json`, `tcn_*.pt`. Cron intent: `23 */6 * * *` (documented, not wired).
- **The floor always ships** (stdlib-only, works with zero pip installs):
  Beta+Wilson availability cells per bee per hour-of-week · Holt-Winters with a
  **scan-forward init** (the series begin in a sparse pre-honey era) ·
  seasonal-naive · shrinkage of thin completion cells toward the global ·
  Holt trend for storage. The **TCN** (hand-rolled torch, dilations 1..64 → 255h
  receptive field, output[s] predicts y[s+1] — the causal stack never sees the
  answer) must beat the floor by 2% on the SAME temporal test window or export
  records `tcn_rejected` and ships the baseline (**live: demand 33.3 vs 40.6 —
  passed and serving**). Validated-what-ships: the gate model IS the artifact.
- **The data laws** (each pinned): *a dark hour is UNKNOWN, not zero* (no source
  recorded anything → the HUB was down → nulls everywhere; a hub outage must
  never teach the model the hive is offline) · *missing ≠ zero* (before
  first_seen → null; registered + observed + no minutes → measured 0; no
  capacity sample → null) · *time only flows forward* (temporal splits; each
  target splits its OWN observed span — congestion's data started 12 days in) ·
  determinism (`series_hash`) · NaN refused with the path · **no principal, no
  prompt** — counts and metrics only.
- **The loader** (`api/lib/hivv-pulse.js`) is fail-open: sha256-verified,
  schema-checked, 30-day parameter horizon, **two horizons** — the dated
  forecast expires 36h after origin and REFUSES ("run ml/pulse_refresh.py")
  while the typical-week profile keeps answering. Nothing here throws into a
  request, and **prediction ≠ authorization**: `policy.gate()` never reads PULSE.
- **Surfaces**: `GET /api/pulse/{status,forecast,schedule,node/:id}` ·
  `hivv pulse [status|forecast|schedule|node <id>]` · the **scheduler** ranks
  future windows by the Wilson LOWER bound of expected-online bees, unknown
  cells count as `unknown_bees` (never 0), and a best window that cannot
  promise one bee returns `no_confident_window` **with the bands attached**.
- **The sampler** (`api/lib/pulse-store.js`, migration 039): 5-min per-bee
  capacity rows + daily storage rows — capacity history lived ONLY in RAM
  before this (24h `healthHistory`), and `system_load_history` has been dead
  since 2026-09-05. Hub-observed only; `pool=null` → no-op (local-first).
- **Tests**: `tests/test_hivv_pulse.py` (50) · `api/tests/pulse.test.js` (27) —
  torch tests skip cleanly; the TCN no-leakage canary perturbs y[250] and pins
  inputs[0..249] byte-identical.

### HIVV-MIND — knowledge intelligence (`mind.js`)

Shipped 2026-11-29 — plan: [`HIVV_MIND_PLAN.md`](HIVV_MIND_PLAN.md). Priority: HIGH.

**Discover useful information across independent homes — where every home keeps
a private knowledge base and only ABSTRACTIONS leave it.** A card is an
advertisement (title + declared-public abstract + tags), never a document.

**One engine, no second scorer.** Cards are index source #4 in
`match.buildIndex` (bees · capabilities · tools · **cards**), so `hivv match`
discovers knowledge for free; `hivv mind search` IS
`match.match({kinds:['card']})` and `similar` uses the exported `scoreDocs` —
same tokenizer, same 384-d hashed concept vectors, same IDF space, same named
components, digest-only logs. Publishing invalidates the index immediately
(no 60s TTL wait).

**The laws, enforced in code (pinned, not conventional):**
- **law 1 — a card is an advertisement, never a document.** `mind.sanitize()`
  accepts exactly nine contract fields and **REFUSES** everything else
  (400 `refused_field`) before any store or logger sees the body;
  server-computed fields (`card_id`, `principal`, `concepts`) cannot be forged.
- **law 5 — visibility on EVERY read path.** `hive` (the default) is **404, not
  403**, to an anonymous reader in list · get · search · similar — existence
  itself is what visibility protects. The index stays viewer-independent;
  `match()` cuts hive docs **before** scoring, so they never reach results,
  the log, or the count. Signed identity = `keyScopesOf` scopes only (the raw
  `x-visitor-id` header is never a key).
- **law 6 — fingerprints are query-only, both sides opt in** (`dedupe:true`):
  never listed, never enumerable; anonymous queriers get counts, signed
  identities get holders; the CLI hashes files LOCALLY — only hex travels.
- **law 4 — local-first**: `pool === null` runs everything on a memory ring.
- **writes check identity BEFORE the gate** — gating first would mint pending
  grants keyed to a spoofable header (the 2,187-pending-grants lesson) and
  answer "pending approval" when the truth is "no identity".

**Files**: `api/lib/mind.js` (sanitize · store · visibility · links ·
fingerprints · topics) · `api/routes/mind-routes.js` (ten doors,
`X-Hivv-Policy` receipt everywhere, per-door `req.ip` limiters — a flooder
can rotate a header, never an IP) · migration `039_hivv_mind.sql`
(cards/links/fingerprints + `knowledge.advertise` side-effect/**ask** ·
`knowledge.discover` read/**allow**, mirrored in `BUILTIN_CAPABILITIES`) ·
CLI `hivv mind` (raw words + per-sub parsers; unknown words become a search
and NEVER fall through to chat; `dedupe` hashes on the box).

**Also fixed on the way**: `scoreDocs` read `indexCache.idfOf` — always
`undefined` — so query vectors carried a CONSTANT weight while doc vectors
carried the corpus IDF: two differently-weighted spaces scored against each
other since MATCH shipped. Pinned by a test that fails under the old key.

**Tests**: `api/tests/mind.test.js` (22) · `api/tests/match.test.js` (+2: the
card source, the IDF pin) · `tests/test_mind.py` (17 — the JS laws ride
`node -e` because **pytest is the deploy gate**) · a server-mount pin (deleting
the mount line fails only this) · 36/36 live HTTP smoke on a no-DB gateway.

**P2–P4 next**: solved problems (`solves` links) + expertise profiles ·
emerging ideas (temporal rise + linear-AE novelty) · cards join the HIVV-NET
graph as knowledge nodes (structure only — abstracts never enter the graph).

### The Toolkit — twelve tools for every bee, every AI

Shipped 2026-11-22 — plan: [`HIVV_TOOLKIT_PLAN.md`](HIVV_TOOLKIT_PLAN.md).

**One catalog, one implementation, many surfaces.** `api/lib/toolkit.js` is the
source of truth: every tool declares its canonical name, aliases, the capability
key the policy gate evaluates, a JSON schema, where it can run, and its handler.
MCP, the chat tool loop, `POST /api/tools/:tool/invoke`, the CLI and the bee-side
server all read from it — they cannot drift apart.

| # | tool | capability | verdict | runs on |
|---|---|---|---|---|
| 1 | `web_search` | `web.search` | **ask** | hub + bee |
| 2 | `current_time` | `local.computation` | allow | hub + bee |
| 3 | `calculator` | `local.computation` | allow | hub + bee |
| 4 | `web_fetch` | `web.fetch` | ask | hub + bee |
| 5 | `http_request` | `web.fetch` | ask | hub + bee |
| 6 | `code_interpreter` | `coding.execute` | ask | hub only |
| 7 | `file_read` | `data.file.read` | ask | hub + bee |
| 8 | `file_search` | `data.file.read` | ask | hub + bee |
| 9 | `memory` | `data.memory` | allow | hub only |
| 10 | `text_parser` | `local.computation` | allow | hub + bee |
| 11 | `timezone_convert` | `local.computation` | allow | hub + bee |
| 12 | `translate` | `translation` | allow | hub only |

(plus `sysinfo`, kept alive for the bees that already advertised it.)

- **AUTO-ATTACHED.** The hub attaches the toolkit schemas to every chat request
  when the client sends none — the tool loop only ever ran when a client passed
  `tools` in the body, and nobody does, so no model on the network ever used a
  tool. Opt out with `"tools": false`, `"tools": []`, or `X-Hivv-Tools: off`;
  narrow it with `X-Hivv-Tools: calculator,current_time`. Cost ≈1850 prompt
  tokens per request — **or ask for a PROFILE**:
- **PROFILES — the speed/context-window lever.** Default context is 8192
  (gemma/qwen) and 4096 for llama-class models, so the full payload is **25% of
  an 8k window and 50% of a 4k one** before the user speaks. Two orthogonal
  levers, which compose:

  | spec | schemas | briefing | total |
  |---|---|---|---|
  | *(default, = all)* | ~1845 tok | ~271 tok | ~2116 |
  | `X-Hivv-Tools: fast` | ~430 | ~123 | ~553 |
  | `X-Hivv-Tools: fast,lean` | ~274 | ~123 | ~397 |
  | `X-Hivv-Tools: all,lean` | ~1051 | ~271 | ~1322 |

  `fast` = `calculator, current_time, timezone_convert, translate` — and it is
  **allow-tier ONLY on purpose**: web.search / web.fetch / coding.execute /
  data.file.read are `ask`, so a "fast" request carrying one could stall waiting
  for a human to approve a grant. Add one explicitly when you want it:
  `X-Hivv-Tools: fast,web_search`. Body-level `tool_profile: "fast"` does the
  same for SDKs that cannot set custom headers (header wins when both are set).
  `lean` drops per-property prose and cuts descriptions to one sentence —
  property NAMES/types/enums survive, only the prose goes; it is opt-in because
  that prose does carry signal for tricky tools.

  **The briefing is filtered to the tools actually attached**, so a `fast`
  request is never told to use web_search it was not given (and never claims
  "you have the tools" for news it cannot fetch). With all tools attached the
  briefing is **byte-identical** to the pre-profile text — pinned by
  `api/tests/tool-profiles.test.js`. `/api/chat/continue` now resolves tools
  explicitly instead of injecting a briefing while sending `tools: null`.
- **The streaming path has a REAL tool loop** (`lib/tool-stream.js`): the router
  writes provider frames straight to the socket, so a tool_call used to reach the
  client before the hub could run it — and a client that receives an unexpected
  tool_call executes it itself. `ToolStreamInterceptor` holds the tool frames
  back, forwards content frames live, and lets the hub run the tool and ask the
  model again. The client sees ONE clean answer.
- **The hub is authoritative.** Every bee reaches the hub, so every bee gets
  every tool with nothing to install. `public_html/hivv-tools.py` serves the
  deterministic half locally (clock, calculator, timezones, parser, sysinfo) and
  PROXIES the rest to the hub; `POST /tool/<name>` calls any tool in the catalog.
- **Web search is BUILT and TESTED but NOT granted** (`HIVV_ENABLE_WEB_SEARCH=0`,
  the default): `web.search` is `ask`, so the first call mints a pending grant a
  human approves, and the schema is not advertised to models. Set the flag to 1
  to advertise it and let an operator on loopback run it un-gated.
- **New capabilities** (migration 022): `data.file.read` (ask), `data.memory`
  (allow), plus the `hivv_memory` table. Migration 022 also fixes two bugs:
  `web.search` allow→ask, and `coding.execute` tier `compute`→`side-effect`
  (the verdict had moved to ask in 011 but the TIER had not, so the risk score
  for running code was 1 — the same as plain chat — and the chat tool loop
  skipped the gate for `exec`/`shell`/`run` entirely).
- **No `eval` anywhere.** `api/lib/math.js` and the bee's calculator are
  hand-written recursive-descent parsers. The old hub calculator stripped
  `sqrt(2)` to `(2)`; the old bee calculator used `eval()` on a regex-cleaned
  string — a code-execution primitive wearing a calculator's clothes.
- **Identity, not source IP.** The tool route identifies the caller by the
  signed `hivv_visitor` cookie (or `x-visitor-id`), the same identity the chat
  path uses. It used to fall back to `ip:<req.ip>` — behind a CDN that is the
  edge node's address and it changes between requests, so a standing grant was
  never reusable and every call asked a human again.
- **Surfaces**: `GET /api/tools/catalog` (schema + capability + your verdict) ·
  `GET|POST /api/tools/:tool/invoke` (hub; `{"via":"node"}` proxies to a bee) ·
  `/mcp` (18 tools) · `GET /v1/capabilities` (publishes the catalog) ·
  CLI `hivv tools list` / `hivv call <tool> --json '{...}'` · `hivv exec`.
- Tests: `tests/test_toolkit.py` (57) — catalog integrity, the math evaluator
  against hostile input, the parsers, the timezone converter (offsets, DST,
  differences), the SSRF guard, the memory store, the SSE interceptor, and a
  live round trip that proves an approved grant is reusable.

### The clock and the place — timezones that do not lie (2026-11-28)

A bug report, fixed end to end:

> `$ hivv what time is it now in jinja uganda` → *"The current time in Uganda is
> 2026-11-28 07:08:13 UTC."* Uganda is UTC+03:00. **Three hours wrong, and it
> looked authoritative.**

**Three faults lined up:**

1. **`current_time` answered in UTC and said `ok: true`.**
   `current_time({timezone:"Uganda"})` returned `ok:true` with UTC and a
   `timezone_valid:false` buried in the JSON — a model reads `ok`, takes the
   human-readable time, and stamps it with the place the user named. **A tool
   that cannot do what it was asked must SAY SO:** silent degradation is a lie
   with a green receipt.
2. **Nothing could turn a place into a zone.** The model had to know
   `Jinja, Uganda → Africa/Kampala` itself. It got `karachi` right and
   `jinja` wrong, so it passed *no* timezone at all → UTC → mislabelled.
3. **The CLI's direct-to-bee path sends NO system message at all** — no
   identity message, no briefing, no clock. `hivv …` goes direct whenever a
   bee is reachable, so it never saw any of the hub's prompt.

**The fix — one resolver, three surfaces:**

- **`scripts/gen-place-tz.py` → `api/lib/place-tz-data.js`** — 247 countries
  and 418 zones, GENERATED from the system's canonical tzdata (`zone.tab` +
  `iso3166.tab`), never hand-typed: 249 countries hand-written is exactly how
  Uganda ends up in the wrong hemisphere. 31 countries span several zones (the
  US has 29), so a bare country always NAMES the zone it used. `--check` fails
  if the committed file drifts. The output is deterministic (no timestamps),
  and the file carries `/* eslint-disable */` because reformatting it only
  fights the generator.
- **`api/lib/place-tz.js`** — the resolver. Specificity order: explicit zone →
  city → country. A phrase sitting inside a longer one never wins on its own
  (`st petersburg` is Russia, not America/Indiana/Petersburg); the
  DESTINATION of "from london to paris" wins; two-letter aliases only count as
  acronyms, so "tell us the time" is not a question about America; and the
  curated city table carries **Jinja**, which has no zone of its own and is
  therefore the case that used to fall through to nothing.
- **`api/server.js` — the MEASURED CLOCK.** For time questions ONLY, the hub
  states the measured UTC *and* the resolved local time, then tells the model
  to copy the zone **verbatim** rather than construct one (showing it an
  example zone instead invited it to pattern-match one — a question about
  Uganda came back citing "Africa/Juno"). It returns `[]` for everything else
  on purpose: a system message that changes every second rewrites the prompt
  prefix and throws away the prefix cache (a warm run reports ~2,560 cached
  tokens).
- **`api/lib/toolkit.js`** — `current_time` / `timezone_convert` now ACCEPT
  place names (`Uganda`, `Jinja`) and REFUSE an unlocatable one instead of
  degrading to UTC. `datetime:"now"` is **honoured** — the intent is
  unambiguous, and that refusal is what made a model apologise, invent a
  reason, and answer from memory. Everything else still gets a repair
  instruction (`OMIT the datetime … ISO-8601 like 2026-11-28T07:00:00Z`).
  **`from_timezone` is non-fatal**: a bad optional argument must not be able
  to destroy the answer that was actually asked for — observed live, a model
  passed `from_timezone:"now"`, the whole call failed, and it then invented a
  time for London. The target zone is still delivered, with
  `from_timezone_error` reporting the bad argument.
- **`public_html/hivv-cli.py`** — the direct path now sends what the hub
  sends: the **toolkit briefing** plus the clock line from
  `POST /api/tools/time-context`, ONCE per attempt rather than per port.
  The briefing comes from the catalog the CLI ALREADY fetches, so no new
  dependency. It matters: schemas with no instruction about when to use them
  is how a time question ended up calling a tool with a zone it had made up
  — a controlled A/B against one bee gave *correct* with briefing+clock and
  *nothing usable* with the clock alone. The briefing is dropped again if the
  context pre-flight drops the tools (never instruct a model to use what it
  was not given). The message text is only sent when the question ALREADY
  looks about time — ordinary chat must not start shipping its text down a
  path meant to bypass the hub — and a locally measured UTC line covers the
  hub being unreachable.
- **`public_html/hivv-tools.py`** — the bee's own tool server resolves places
  by asking the hub (`_as_zone` → `hub_call`), never returns UTC with an
  `error` key tucked beside it, and stops shipping `ok:true` with a nested
  `error`.

`GET /api/tools/catalog` also carries the **`briefing`** now, so a client
with no hub prompt of its own can ask for one instead of improvising.

**Tests:** `api/tests/place-tz.test.js` (25) — the reported bug resolves to
Africa/Kampala, no false positives ("tell us the time", "what time does the
center open"), containment / destination / acronym rules, the clock line's
measured values, **the silent-UTC regression**, `datetime:"now"`, the server
wiring at all four message-list sites, and the generator drift check (skipped
where tzdata is absent). The full-set briefing stays **byte-identical** — the
clock is a separate message, pinned by `tool-profiles.test.js`.

### hivv OS (capabilities · route modes · policy gate)

Shipped 2026-09-27 — plan: [`HIVV_CAPABILITY_POLICY_PLAN.md`](HIVV_CAPABILITY_POLICY_PLAN.md).

- **§1 Capabilities** (`lib/capabilities.js`): registry table `hivv_capabilities` (key, tier,
  default_verdict); `deriveNodeCaps(node)` computes what each bee can do from hub-observed truth
  (local_models → reasoning/vision, shared tools → web.search/fetch/local.computation).
  `GET /api/capabilities`, `/api/capabilities/node/:id`, `/api/capabilities/route/dry-run`.
- **§2 Route modes** (`router.js` `_scoreTargets/_orderByMode`): modes
  `balanced|quality|fast|cost|private|trusted` score the SAME candidates differently; transports
  (local→direct→relay→cloud) are interchangeable — `privacy` is a hard filter (localhost/hive/any),
  `max_cost` filters priced cloud providers (`ai_providers.cost_*_per_mtok`). Weights tunable in
  `gateway_config.routing`. CLI: `hivv chat --mode=cheap|fast|private|smart`, `hivv route` (dry-run).
- **§3 Policy gate** (`lib/policy.js`): every action → `gate()` → ALLOW / ASK (mints pending
  grant in `hivv_grants`, human answers `hivv approve|deny`) / DENY. Chat = risk-1 fast-path,
  no DB writes. Standings grants (default 30d) lift ASK. Wire-points: `routeWithFailover`
  (ALL chat + capability envelopes), hub `execToolCall`, `GET /api/tools/:tool/invoke`,
  `POST /api/sandbox/exec`. Decisions → `hivv_audit` hash-chain (`prev_hash`→`hash` via
  canonical-JSON sha256; verify with `GET /api/policy/audit/verify` — survives UPDATE tampering,
  proven with a live UPDATE→verify-flips-red→restore test). Fail-open if registry/DB dies
  (chat), fail-CLOSED for `coding.execute`.
- **MAYBE = push, not just poll** (2026-09-28): `policy.setNotifier()` broadcasts an
  `approval_request` into every online node's long-poll inbox the instant a grant is minted;
  the agent stashes it (`~/.local/share/hivv/approvals.json`) and `hivv up` nudges. High-risk
  caps (`coding.execute`/`financial.transaction`/`physical.world`) require an ADMIN to approve —
  the requesting principal cannot self-approve (403).
- **NEVER hardcode what the gate does — read the policy** (2026-11-28). An
  operator granted standing `allow` for `web.fetch`/`web.search`
  (`hivv_policies` id=1), and every check that asserted *"the first call
  asks"* broke at once: two live tests, `hivv tools test`, and therefore
  **`deploy.sh`’s gate — every deploy rolled back.** The policy was right;
  the hardcoded assumption was the bug. Write the claim so it holds under
  ANY policy: an ASK hands back a grant to approve, an ALLOW **names the
  rule that allowed it** (`policy.rule`), and a 200 with no justification
  is the failure. Same shape for the SSRF check: *gated first (202)* and
  *refused by the guard (400 + "private")* are BOTH safe — only a 200
  that actually fetched the internal address is a failure. A test that
  can only pass in one configuration is a test waiting to block a deploy.
- **§1 Isolated sandbox** (`lib/sandbox.js`, 2026-09-28): `coding.execute` runs ONLY in an
  ephemeral jail — docker preferred (`--network=none` · `--memory`/`--memory-swap` 256m ·
  `--cpus` 0.5 · `--pids-limit` 64 · `--read-only`+tmpfs · `--cap-drop=ALL` ·
  `no-new-privileges` · default seccomp · `--rm`), bwrap fallback (`--unshare-all`), refuse if
  neither. Hard watchdog timeout (SIGKILL), output/size caps, code passed via ro temp file
  (never a shell). Registry verdict deny→**ask** (migration 011). `GET /api/sandbox/status`.
- **Receipts**: `X-Hivv-Policy: ALLOW <rule>` header alongside `X-Hivv-Answered-By` — on
  streaming AND both non-streaming chat paths; sandbox adds `X-Hivv-Sandbox: <runtime>`.
- **API/CLI**: `GET/PUT /api/policy*` (principals: visitor id / user:<id>; admin = localhost,
  HIVV_CONTROL_TOKEN, or admin session) · `hivv cap|policy|approve|deny|route|exec`
  · Command Center 🧬 Capabilities + ⚖️ Policy & Audit views (approve/deny buttons).
- ⚠ `hivv call` was in COMMANDS but never dispatched (smart-default ate it as chat) — fixed 2026-09-27.
- **Tools-share persistence** (2026-09-28, F7): the agent re-announces `tools`+`tools_port` in
  EVERY register + heartbeat, and the hub preserves/applies them — so `web.fetch`/`web.search`
  survive agent restarts (were lost on re-register). `toolToCap` no longer defaults unknown
  tools to allow-tier `local.computation` (→ `tool.<name>` → MAYBE).

### The proposal pipeline — the source changes itself (2026-11-26)

Plan: `HIVV_SELF_MODIFICATION_PLAN.md` — the invariants, the threat model, and
the 4-month / 1-year build plan.

HIVV can already write code (`hivv code`) and already gates every action
(`lib/policy.js`). What it did NOT have is the thing that makes a
self-modifying project safe: **a change travelling from "a diff someone made"
to "a merge that landed", with the evidence attached to every step.**

**One unit of work — the PROPOSAL — and one law:**

> A gate may be marked `passed` only when every earlier gate is `passed`.

There is no `skip`, no `force`. A proposal that tries to merge without a
green test run is refused BY THE MACHINE (`api/lib/proposal.js`), not by a
reviewer remembering to check.

| Gate | Question | Enforced by |
|---|---|---|
| **G1 study** | what does this change DO? | deterministic (fast-scan · secrets · injection) + model votes |
| **G2 authorize** | may it happen at all? | the EXISTING policy gate, capability `source.modify` (side-effect, default **ask**) |
| **G3 test** | does it work? | the **BASELINE** suite from `base_sha` — never the suite the change ships |
| **G4 approve** | do enough independent parties say yes? | quorum + distinct model families + no self-approval + a human for protected paths |
| **G5 merge** | land it, signed, undoable? | Ed25519 receipt + a rollback artifact outside the changed tree |

**The five invariants** (§1 of the plan) are what all of that protects:
**I1** no change lands without evidence · **I2** the reviewer is never the
reviewed · **I3** the verifier is not the verified · **I4** the rollback never
depends on the change · **I5** a diff is DATA, never an instruction.

**The two rules the first implementation taught us** — both pinned by tests:

1. **Scan what the change INTRODUCES, not the whole file.** A diff review is
   about the added lines. Re-scanning the base flagged every `subprocess.run`
   the codebase already had: 32 findings instead of 8, and the real signal
   drowned in the noise of the existing tree.
2. **A low-confidence signal routes to a HUMAN; it does not block.** An
   injection finding (the phrases appear in this project's own docs about
   injection) and a RISKY model vote (a 0.5B called a two-line function
   "undocumented and unused") both set `needs_human`, which the approve gate
   demands a signature for. Only the deterministic findings — `hard_danger` and
   `secrets` — block. Blocking on a model's opinion would make the project
   unmergeable by its own reviewers.

**Files:** `api/lib/proposal.js` (the state machine) ·
`api/routes/proposal-routes.js` (`POST /api/proposals` +
`/:id/{study,authorize,test,approve,merge,reject}` + `/:id/verify`) ·
`api/migrations/034_hivv_proposals.sql` · `identity.proposalReceipt()` ·
capability `source.modify`.

**THE WRITE PATH IS CREDENTIAL-FREE BY DEFAULT.** An agent hands back
`git format-patch`; a machine with write access runs the gates. Zero secrets
are shared with an agent, so there is nothing to leak and nothing to revoke.
A human who already has a repo-scoped PAT can use `hivv propose --push` and
open the PR directly — the same path, just shorter.

**CLI**: `hivv propose [--staged|--file F|--patch FILE|--stdin] [--votes N]
[--no-review] [--dry-run] [--patch-out FILE] [--push] [--no-tests]` (the
study chain, blocked by default, and a push only on authorization) ·
`hivv contribute [--install] [--clone DIR]` (git/gh/clone/gh-auth report +
the whole loop, for someone who already installed).

**Machine-discoverability** (an AI that lands on hivv.org must be able to start
helping without being told): `/ai.txt` carries a `contribute` block (repo,
clone URL, raw doc URLs, the branch-per-task rule, the test commands, the
publish chain, and the write-path policy) · `CONTRIBUTING.md` says yes to
machine PRs in writing and names the protected paths · the homepage footer
links the repo.

**Bugs found and fixed on the way:**
- **`rm -rf` was invisible to the scanner** — in BOTH implementations
  (`fast-scan.js` and the CLI), `-[rf]` matched ONE character and the
  trailing `\b` then failed on the second letter. The most destructive command
  in the shell slipped through. Fixed as `rm\s+-[a-z]*[rf][a-z]*`, parity-pinned
  by `tests/test_fast_scan_parity.py`.
- **The stale-tools-server bug the hive reported was already fixed** in
  `0321868` (the watchdog session) — `hivv tools on` now checks the
  catalog's SHAPE plus a real tool call and replaces a stale server. The report
  came from a pre-fix copy.

**Tests**: `api/tests/proposal.test.js` (31 — the no-skipping law, the five
invariants, the receipt chain + tamper detection) · `tests/test_propose_cli.py`
(13) · `tests/test_dev_tools.py` (24 — the git/gh provisioning) ·
`tests/test_fast_scan_parity.py` (+3 `rm -rf` cases).

#### Stage 2 — the intake funnel and the ONE credential holder (2026-11-27)

A second session built this end while Stage 1 was landing; both halves are in
main now, **reconciled rather than merged blindly** (commit `6f9950e`).

**Theirs** — `api/lib/proposal-funnel.js`: six stages, in order, and the
**order is the law** — `verify → limit → dedupe → screen → review → policy`.
The rule the file keeps: **a stage may only WEAKEN the outcome, never
strengthen it.** Dedupe is the point of the whole thing: five bees with one
idea become **one** proposal with five votes, not five issues. A vote is an
*identity* (`{node_id, principal, at}`), not a counter — a number can be
inflated by a loop, a list of principals can be audited, and the same bee
twice counts once.

**`api/lib/github-relay.js` — the ONLY secret-holder.** Nodes never hold a
GitHub credential; the hub holds exactly one, behind a policy gate. With no
token it is a **stub** that writes real artifacts locally, so local-first
still works with zero secrets. Idempotent by marker — a retry returns the
SAME issue, never a second one.

**Their `router.js` fix (K1) is unrelated to proposals and is a real bug**: the
empty-candidate fallback dropped the ownership filter, so a private key
(`userId` set, `is_shared` false) became the catch-all for every OTHER user
and for anonymous visitors whenever their own filtered set came up empty.

**The reconciled contract** — what survived from each side:

| Rule | From |
|---|---|
| A RISKY vote does **not** block; it sets `needs_human` | **mine** — theirs still blocked, which would let a 0.5B model's opinion make the project unmergeable by its own reviewers |
| `deterministic_only` (unreviewed) is accepted but demands a human | **mine** |
| `create()` allows a **patchless** proposal when there is a `body` | **theirs** — a bug report has no diff; refusing it throws away what the funnel exists to collect |
| `repo` defaults to this hive's source | **theirs** |
| `needs_human` seeded from `protected_hit` at creation | **theirs** |
| `PROTECTED_PATHS` += `node-auth.js` · `fast-scan.js` · `github-relay.js` · `proposal-funnel.js`; `PROTECTED_PREFIXES` += `.keys/` | **theirs** |

**Migration numbering — both sessions reached for 033.** Theirs keeps it
(`033_hivv_permissions_demo_flag` — a real fix: `is_demo` on
`hivv_permissions`, which 032 missed); the proposals table is `034`, the
funnel `035`. After the renumber their staged `034_hivv_proposals.sql` was
**byte-identical** to this one, so their intended numbering held and neither
side had to redo anything.

**Tests:** `api/tests/proposal-funnel.test.js` (31) +
`api/tests/key-isolation.test.js` (10).

### Tailscale is a transport, not just a firewall rule (2026-11-28)

Two halves — and the second is the easy one to get wrong.

1. **ADVERTISE.** `_tailscale_ip()` (cached 5 min, **failures cached too**
   — a box with no tailscale pays nothing, and an uncached subprocess would
   be a fork per minute on every bee for a heartbeat that runs every 60s)
   puts the address in the heartbeat `m["tailscale_ip"]` and at register.
   `orchestrator` stores it; `/api/control/nodes` and `projectForPeer`
   publish it — the two surfaces a peer actually reads to dial.
2. **CLEAR.** Sent *always*, empty string included, so the heartbeat is the
   TRUTH: a bee that logs out of tailscale clears its address instead of
   leaving every peer dialing a dead 100.x forever. (`lan_ip` is
   register-only and stays that way — a LAN address cannot go stale the way
   a routed VPN one can.)

**`_dial_ip(node)`** picks the address: VPN → LAN → registered ip. The VPN
wins **only when both ends have one**, which is the whole safety argument:
a peer 100.x is unroutable if *our* tunnel is down, so unconditional
preference would break every direct path on a box that never installed
tailscale. When ours *is* up, tailscale picks the best path itself (over the
LAN when that is faster), so preferring it never costs a same-subnet bee its
directness. Nine call sites each read `lan_ip or ip`; the dial sites now go
through this one helper, and a peer with only a VPN address is no longer
filtered out of the online set.

**Before this:** the firewall mode opened `100.64.0.0/10` and nothing
advertised or dialed a 100.x address, so an off-LAN bee still went via
RELAY. `tests/test_direct_messaging.py` pinned that as a KNOWN GAP and
asked to be told when it changed.

**The test lesson (the part worth keeping):** the old gap test matched a
LITERAL — `match.get("tailscale_ip") not in body` — and **still passed
after the implementation**, because the real code routes through
`_dial_ip()`. A helper indirection made a *designed-to-fail* test blind.
Assert the behaviour, not the spelling: the new tests call the real