# HIVV-PULSE — Predictive Intelligence

> **Plan written:** 2026-11-29 · **Status:** ◐ (P1–P4 shipped 2026-11-29 · P5+P6 shipped 2026-11-29 (second pass) · cron installed) · legend: ☐ not started · ◐ in progress · ☑ done
> **Priority:** HIGH · **Architecture:** seasonal/statistical floor (stdlib) + TCN (torch, optional) + small GRU (lightweight deployments)
> **Decision record:** hub model = **TCN** (dilated causal convs), chosen over a temporal transformer for
> data volume (~1,500–2,000 hourly points per node) · v1 ships **scheduling + reporting only** — no
> routing factor until a later phase, and then weight 0 like `affinity`.

**Purpose: predict what the network will need before it needs it.**

A distributed network must understand its own changing capacity. PULSE answers six questions
about the near future of the hive:

1. **Which homes are likely to be online** — and when (Home A lights up at 6 PM, Home B has spare GPU overnight).
2. **Available CPU and GPU capacity** — per bee, per hour.
3. **Expected task demand** — how much work the hub will see.
4. **Network congestion** — queueing and cross-hive latency, as an index.
5. **Likely task completion times** — per bee, with bands.
6. **Storage requirements** — where the bytes are heading.

Companion plans: [`HIVV_NN_PLAN.md`](HIVV_NN_PLAN.md) **NN-13** is the slot this fills
("temporal model over time … predicts load, feeding routing and capacity" — planned 2026, not
built) · [`HIVV_NET_PLAN.md`](HIVV_NET_PLAN.md) is the pipeline this copies (Python trains,
Node scores, JSON artifacts, fail-open loader, refresh receipts) ·
[`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) §7 carries capacity as an *instantaneous*
factor from the current heartbeat — PULSE is the historical/temporal half of the same question.

---

## §0 What already exists (build on it, don't fork it)

Inventory taken from the live database and source, 2026-11-29 (read-only).

| Substrate | Depth | What PULSE takes from it |
|---|---|---|
| **`hivv_honey_events` kind=`online_minute`** | **250,083 rows / 65 days**, per-node per-minute, `idx (node_id, created_at DESC)` (migration `007:26`) | **The availability label.** Hub-minted from heartbeat truth by the honey sweep (`honey.js:108`) — a bee cannot write its own liveness. Prediction #1 trains **on day one**. |
| **`usage_logs`** | **56,446 rows / 84 days** — `created_at`, tokens, `latency_ms`, `tokens_per_sec` (`001:104`) | **The demand label** (#3). Read template already exists: `GET /api/hive/timeline` buckets it by minute/hour/day (`honey-routes.js:753`). |
| **`hivv_request_provenance`** | **5,500 rows / 12 days** — `duration_ms`, `ttfb_ms`, `queue_ms`, `rtt_ms`, `answered_by_node`, `transport` (`018:19`) | **Completion times (#5) and congestion (#4)** per bee per hour. |
| **`hivv_bridge_attempts`** | **2,417 rows / 7 days** — `created_at`, `latency_ms`, `ok` (`023:37`) | Cross-hive latency component of #4. |
| **`hivv_provenance_daily`** | 24 rows — `p95_duration_ms` per day×endpoint (`018:162`) | Cheap sanity series for #5. |
| **`system_load_history`** | 37,223 rows but **dead since 2026-09-05** — no writer anywhere in the repo (`001:254`) | Historical hub load only. **Not revived**: it has no `node_id` (hub-self) and is frozen; PULSE samples per bee instead (P1). |
| **orchestrator `healthHistory`** | **RAM only** — 1440 points = 24 h @ 1-min per bee, `orchestrator.js:124,1302`, read at `GET /api/control/nodes/:id` | The **only** per-bee CPU/mem/jobs series — and it dies on restart. P1 makes it durable. |
| **`hivv_model_perf`** | 25 rows, one EWMA per node×model×via, overwritten on flush (`perf.js:45`) | **Not a series** — current speed only. PULSE reads it as a *feature*, never as history. |
| **telemetry series ring** | RAM only — 240 points × 15 s = exactly 1 h (`telemetry.js:81`) | Too short to learn from; useful only as a live sanity check. |
| `usage_aggregates_hourly` / `_daily` | **0 rows — the writer never runs** (`001:358` function only) | Not built on. PULSE buckets its own series. |
| `hivv_telemetry_spans`, `hivv_relay_jobs`, `hivv_task_queue` | 0 / dead / 15 rows | Nothing to learn from yet. |
| `hivv_incidents` | 485 rows with `detected_at` | Event annotations (optional context flag, later). |

**A second PULSE landed on main while this was being built (2026-11-28,
`b9be432`)** — `scripts/pulse/pulse.py` + `tests/test_pulse.py`: the v0
**presence benchmark** (logreg vs persistence vs climatology on the same
`online_minute` data, temporal 80/20). Its finding is kept, not duplicated:
**persistence wins at 1-hour-ahead** (acc 0.942 vs logreg 0.916 vs climatology
0.700) — "it is online now, so it will be online in an hour". That is exactly
the horizon where "now" is informative; PULSE v1 answers the horizon where it
is NOT (6 PM tomorrow, next Tuesday overnight), where hour-of-week profiles and
the dated forecast are the only tools — and v1's demand/congestion/storage
targets were never in v0's scope. Complementary, zero file collisions
(`ml/hivv_pulse/` vs `scripts/pulse/`); both ship.

**What did NOT exist when this plan was written:** any forecasting code
anywhere. Exhaustive search for
`forecast|predict|pulse|demand` across `api/`, `ml/`, `scripts/` found only HIVV-NET's
*structural* link prediction, `HIVV_NN_PLAN.md` NN-13 (planned, unbuilt), and instantaneous
capacity in routing. **PULSE is the first temporal model in the repo.**

**Local-first consequence:** PULSE's inputs are database history. A clone with **no PostgreSQL**
has no history → the loader reports `absent` with the reason, the API answers honestly, nothing
breaks. (HIVV-NET could build a roster-only graph; PULSE cannot invent time-series from a roster —
absence is the truthful answer.) Torch is **never** required: the statistical floor is stdlib-only.

---

## §1 The question it answers

> *HIVV notices that Home A usually becomes available at 6 PM and Home B has spare GPU capacity
> overnight. It can recommend scheduling nonurgent work accordingly.*

That sentence is the acceptance test for P4. Concretely, PULSE serves:

- **`GET /api/pulse/forecast`** — the six targets for the next 24–168 h, every number with a band.
- **`GET /api/pulse/schedule`** — ranked *windows* to run nonurgent work, each with p10/p50/p90
  confidence, or an explicit **no confident window** refusal.
- **`hivv pulse [status|forecast|schedule]`** — the same through the CLI.
- **`GET /api/pulse/status`** — state of the model (loaded/absent + reason + refresh receipt).

Every prediction is **advisory**. PULSE never authorizes, gates, or routes in v1 — see §6.

### The six targets, and when each becomes honest

| # | Target | Source | First honest forecast |
|---|---|---|---|
| 1 | homes online | `hivv_honey_events online_minute` (65 d) | **Day one** |
| 2 | CPU/GPU capacity | `hivv_pulse_samples` (new, P1) | Absent until **~2 weeks** collected — reported as `collecting since <date>` until then |
| 3 | task demand | `usage_logs` (84 d) | **Day one** |
| 4 | congestion index | provenance `queue_ms`/`rtt_ms` + bridge `latency_ms` (7–12 d) | Day one, **thin** — bands stay wide until ~4 weeks |
| 5 | task completion | provenance `duration_ms` per node (12 d) | Day one with **shrinkage** toward the global profile; thin cells → null |
| 6 | storage | `hivv_pulse_storage` (new, daily, P1) | Absent until **~2 weeks** of daily points (Holt needs a trend) |

---

## §2 The series — schema and data laws

### `series.json` (written by `ml/build_series.py`, atomic tmp+rename)

```
schema: "hivv-pulse.series.v1"
generated_at_ms, start_ms, hours, bucket: "1h"
sources: { honey_events: N, usage_logs: N, provenance: N, samples: N, bridge: N, storage: N }
observed: [bool × hours]          ← the dark-hour flag (law 2)
nodes: {
  "<node_id>": {
    first_seen_ms, roster: bool,
    online:     [0..1 | null × hours],   ← minutes_online/60, null before first_seen
    capacity:   { cpu_pct: [...], mem_pct: [...], jobs: [...] } | null,
    completion: { p50_ms: [...], p95_ms: [...], n: [...] } | null
  }
}
global: {
  demand:   { requests: [...], tokens: [...] },
  congestion: { queue_p95_ms: [...], rtt_p95_ms: [...], bridge_p95_ms: [...] },
  storage:  { days: [...], db_bytes: [...], files_bytes: [...] }   ← daily cadence, own array
}
series_hash: sha256(canonical JSON minus generated_at_ms)
```

Bucketing is **UTC epoch hours** — never local time, never DST-adjusted mid-series (a forecast
names its timezone: `timezone: "UTC"` travels with every artifact; §10 risk 8).

### The data laws (executable — each has a test in `tests/test_hivv_pulse.py`)

1. **Hub observes, bees claim nothing.** Availability labels come only from honey `online_minute`
   events the hub's own sweep minted (`honey.js` — heartbeat-truth law). A bee's self-reported
   `status` never enters the series. Same three-axis law as GUARD: prediction is downstream of
   observation, never of claim.
2. **A dark hour is UNKNOWN, not zero.** If *no* source recorded *anything* in an hour (no honey
   events, no requests, no provenance, no samples), the hub itself was almost certainly down —
   every value for that hour is `null`. A hub outage must never teach the model "the hive is
   offline at 3 AM".
3. **Missing ≠ zero.** Before a bee's `first_seen` → `null`. During a dark hour → `null`. An
   observed hour where the bee registered but earned no online-minutes → `0` (that is a real
   measurement of absence). `null` propagates through training as a mask; it is never imputed to 0.
4. **Time only flows forward.** Train/validate/test is a **temporal** split (oldest 70% /
   next 10% / newest 20%) — never a shuffle. Features at time *t* read only data ≤ *t*: no
   centered rolling windows, no future lags. (The HIVV-NET `h2_pairs` law, applied to time.)
5. **Determinism.** The same inputs produce a byte-identical `series_hash` (timestamps of
   *generation* excluded, contents included) — the staleness anchor for export, exactly like
   `graph_hash` in HIVV-NET.
6. **Min-sample or null.** An hour-of-week availability cell with fewer than 3 observed weeks →
   `null`; a completion cell whose pooled `n < 5` → `null`. No history → no number, ever.
7. **NaN/Inf refused at the door.** Any non-finite value in a source row aborts the build with
   `[series] REFUSED: …` on stderr + exit 1 (never a traceback, never a silently-skipped row).
8. **No principal, no prompt.** The series carries counts and metrics only — no visitor ids, no
   principals, no payloads. Mirrors the provenance digest law; PULSE's privacy boundary is
   "there is nothing sensitive in the file", not "the file is protected".

---

## §3 Architecture

**Two tiers, one pipeline — a floor and a ceiling.** The statistical floor is always built
(stdlib-only, works on a clone with no torch); the TCN is optional and must *earn* its place
by beating the floor (§4). Lightweight deployments get a small GRU later (P5).

```
                     ┌─────────────── Python (trains, optional torch) ───────────────┐
  live DB ──────────►│ ml/build_series.py ──► series.json (hashed, atomic)            │
  (honey, usage,     │        │                                                     │
   provenance,       │        ├─► ml/pulse_train.py ──► baselines.json + metrics     │
   samples, storage) │        │        │   (stdlib: Beta profiles · Holt-Winters ·    │
                     │        │        │    shrinkage · Holt trend)                  │
                     │        │        └─► [torch] TCN ──► weights.json  ONLY if     │
                     │        │                          it beats the floor         │
                     │        └─► ml/pulse_export.py ──► profiles.json              │
                     │                                     weights.json  (optional) │
                     │                                     manifest.json  (LAST)    │
                     │        ml/pulse_refresh.py ──► refresh.json (always)         │
                     └───────────────────────────────────────────────────────────────┘
                                          │  $HIVV_DATA_DIR/hivv-pulse/*.json  (sha256)
                     ┌────────────────────▼──────── Node (scores, never trains) ─────┐
                     │ api/lib/hivv-pulse.js  — fail-open loader, no torch, no deps   │
                     │   state()    → loaded | absent (+reason) | stale              │
                     │   forecast() → the six targets + bands (dated, expires)        │
                     │   profile()  → typical-week parameters (slow-decay, 30 d)      │
                     │   schedule() → ranked windows or an explicit refusal          │
                     │ api/routes/pulse-routes.js → GET /api/pulse/{status,forecast,schedule} │
                     │ public_html/hivv-cli.py    → hivv pulse …                     │
                     └───────────────────────────────────────────────────────────────┘
```

### The floor (P2, stdlib-only — what ships first)

| Target | Method |
|---|---|
| #1 online | **Hour-of-week Beta profile** per bee: `p = (online_minutes + 1) / (60 + 2)` per cell (Laplace), Wilson band, `n ≥ 3` weeks else null. Answers "Home A at 18:00 Thursday" directly. |
| #3 demand | **Holt-Winters additive (period 24)** + **seasonal-naive** (same hour last week) as the mandatory floor; the better holdout performer becomes the baseline. Nulls masked (law 3). |
| #4 congestion | Composite index (normalized blend of `queue_p95`, `rtt_p95`, `bridge_p95` — an **index**, not a physical quantity, and labelled as such) → same HW machinery. |
| #5 completion | Global hour-of-week p50 profile × **per-bee shrinkage multiplier** (bees have ~230 requests spread over 168 cells — pooling with shrinkage is the honest answer; small cells → null). |
| #6 storage | **Holt linear trend** on daily `db_bytes + files_bytes` with a residual band. Storage is a *trend* question — a transformer for two parameters would be theater. |
| #2 capacity | Hour-of-week profile over `hivv_pulse_samples` — **absent until samples exist** (P1), reported `collecting since <date>`. |

### The ceiling (P3): a TCN, hand-rolled in pure torch

- **Trunk:** causal dilated convs, kernel 3, dilations `1,2,4,8,16,32,64` → receptive field
  **255 hours ≈ 10.6 days** (covers the full 168-hour week plus margin), 32 channels, ReLU,
  residual blocks, causal padding (no future leakage by construction — law 4).
- **Inputs:** past-255h lag windows of the target series (masked at nulls), hour-of-week
  sin/cos, day-of-week sin/cos, and an 8-dim learned bee embedding for per-bee heads.
- **Heads (multi-task, shared trunk):** #1 online → sigmoid **BCE**; #2/#3/#4/#5 → three logits
  each (**pinball/quantile loss** at λ = 0.1 / 0.5 / 0.9 → p10/p50/p90). #6 stays Holt.
- **Why not a transformer (recorded decision):** at ~1,500–2,000 hourly points per bee, attention
  has far more parameters than signal; the TCN's dilation schedule *is* the inductive bias for
  weekly seasonality, trains in seconds on CPU, and is hand-rolled in ~150 lines the way the
  GraphSAGE trunk was — no attention-debugging surface. A transformer can be A/B'd later behind
  the same trainer interface without touching the pipeline.

### The lightweight tier (P5): a small GRU for bees

Hidden size ≤ 16, trained on node-agnostic features (a bee's own lags + calendar), exported as
**`gru.json`** weights and inferred with **pure-stdlib arithmetic** — in `hivv-cli.py` on the bee
and in `hivv-pulse.js` on the hub, parity-pinned < 2e-3 exactly like HIVV-NET's tower. Purpose:
a bee predicts **its own** next-24h availability/capacity **with the hub unreachable** (local-first
law). The bee keeps a small hourly ring in its own state dir (new, one append per hour from the
existing heartbeat loop). Training happens where torch exists; inference never needs it.

---

## §4 Training strategy

- **Temporal split 70/10/20** (law 4): oldest 70% train · next 10% early-stop validation ·
  newest 20% held-out test. Never shuffled. Dark hours are masked out of every loss.
- **The beat-the-floor law.** The floor's holdout error is computed first (seasonal-naive and
  Holt-Winters, better of the two). The TCN's test error must be **≤ 0.98 × floor** (a real 2%
  margin, not a rounding win) or `ml/pulse_export.py` **refuses `weights.json`** and ships the
  baseline artifact alone, recording `tcn_rejected: {mae, floor_mae, at}` in the manifest. A model
  that cannot beat "same hour last week" does not get to call itself a model.
- **Metrics, by target:** #1 Brier score (vs the Beta profile's Brier); #3/#4/#5 MAE **and**
  pinball loss at the three quantiles; #2 MAE on capacity; #6 MAE vs seasonal-delta naive.
  The manifest carries all of them, floor and ceiling side by side — `hivv pulse status` prints
  both so an operator can see what the TCN actually bought.
- **Synthetic canary:** `--synthetic` generates a hive with a planted 6-PM-availability pattern
  and weekly demand seasonality; training must recover the pattern (holdout Brier ≪ constant
  prior) — the same `--synthetic` escape hatch HIVV-NET uses, so tests never need the live DB.

### §4.1 Measured (2026-11-29, first honest numbers) ☑

| target | floor (winner · test MAE) | TCN test MAE | verdict |
|---|---|---|---|
| demand requests | seasonal_naive_168 · **40.589** | **33.287** | **TCN PASSES** (18% better) → serves |
| demand tokens | seasonal_naive_168 · **52,234** | **34,666** | **TCN PASSES** (34% better) → serves |
| congestion | holt · 0.202 (naive cannot fit) | — | skipped: span 148h < LAGS+24 — honest, not a crash |
| storage | holt trend (14d minimum) | n/a (non-goal) | collecting — no samples until the sampler's first days |

Series: 2,014→2,017 hours (84 days) · 24 bees · ~1,676 observed / ~338 dark
hours · availability calibration MSE 0.027 (n=2,779) · completion p50 MAE
~599ms (n=128) · refresh loop 51.6s end-to-end with the TCN (build 0.7 ·
train 40.5 · export 10.4). A perfectly periodic synthetic gives the floor a
ZERO error and the gate honestly refuses to contest it ("floor error is zero —
nothing to beat") — pinned by test.

---

## §5 Runtime — Python trains, Node scores

- **Three isolated subprocesses**, transactional by construction (the P7 law from HIVV-NET):
  `build_series.py` → `pulse_train.py` → `pulse_export.py`. `series.json` swaps **before**
  training (dead train → export sees a hash it cannot match → refuses, old artifacts intact);
  export writes **`manifest.json` LAST** (crash mid-swap → sha256 mismatch → loader `absent`,
  never a mismatched pair served as valid).
- **`ml/pulse_refresh.py`** runs the loop, **never raises for a stage failure**, and always
  writes `refresh.json` (stage timings, error, hashes, metrics). `--check` = exit-code watchdog
  (0 fresh · 1 stale/absent/failed; an **unreadable receipt counts as failed** — garbage never
  reads as fine).
- **Cron shape (documented intent, same as HIVV-NET — not wired into `deploy.sh`):**
  `23 */6 * * * cd <repo> && python3 ml/pulse_refresh.py >> logs/hivv-pulse-refresh.log 2>&1`
  (every 6 h keeps the **dated forecast** ≤ 6 h old; it expires honestly at 36 h).
- **Loader laws** (`api/lib/hivv-pulse.js`, a sibling of `hivv-net.js`): module cache · 30 s
  rate-limited retry · schema check · **sha256 verify** against the manifest · **two horizons** —
  parameters (`profiles.json`) valid **30 days**, the dated forecast block valid **36 hours** ·
  every failure funnels through `fail(reason)` → `state: "absent"` **with the reason** · never
  throws into a request path. `reset()` for tests.
- **Two horizons, two truths.** After 36 h the *dated* forecast is gone (`forecast()` → `null`,
  reason `expired — run ml/pulse_refresh.py`) but the *typical week* profile still answers
  "when is Home A usually online" — a stale forecast must never masquerade as a fresh one, and a
  dead forecast must not take the profile down with it.

---

## §6 Surfaces — and the laws they keep

| Endpoint / command | Answers |
|---|---|
| `GET /api/pulse/status` | `state · model (seasonal_baseline\|tcn) · trained_at · age · series_hash · metrics (floor vs ceiling) · refresh receipt` |
| `GET /api/pulse/forecast?horizon=24\|168[&node=…]` | The six targets with p10/p50/p90 (or Wilson band), `timezone: "UTC"`, `generated_at`, `valid_until`. |
| `GET /api/pulse/schedule?horizon=48h&duration_min=60&gpu=0..1[&node=…]` | Ranked windows: `{start, end, expected_online, free_cpu_pct, congestion_index, completion_p50_ms, confidence: {p10,p50,p90}}` — or `{refusal: "no_confident_window", bands}`. |
| `hivv pulse [status \| forecast [--node N] [--horizon H] \| schedule [--duration-min M] [--horizon H]] [--json]` | The same three, human-readable by default. |
| `GET /api/capabilities/route/dry-run` → `routing.hivv_pulse` | **State only** (like `routing.hivv_net`): `state · model · trained_at · forecast_valid_until`. No factor, no weight in v1. |

### The LAW (enforced by tests, not by convention)

| Law | Meaning |
|---|---|
| **Prediction ≠ authorization** | PULSE never gates, never routes, never mints or reads a grant. `policy.gate()` reads nothing from PULSE — the same three-axis law as GUARD/honey (GUARD = belief, honey = contribution, PULSE = foresight, policy = the only door). |
| **No data → absent, never 0** | Missing profile cell → `null`; expired forecast → refusal with reason; no history at all → `state: absent` + reason. "No data" and "measured zero" are different truths (the telemetry SLO law, applied to the future). |
| **Bands or nothing** | Every forecast number ships with a band (p10/p90 or Wilson). A point estimate without a band is refused by the export schema. |
| **A window without confidence is a coin flip wearing a suit** | `schedule` refuses (`no_confident_window`) when even the top window's p10 falls below one expected-online bee — it never returns a ranked guess as if it were a plan. |
| **Beat the floor or fall back** | §4 — enforced by export, pinned by test. |
| **Fail-open** | The loader never throws into a request; an absent model degrades to an honest refusal, never to a crash and never to a fabricated number. |
| **Manifest last, sha256** | Transactionality by construction — the HIVV-NET export law, byte-for-byte in spirit. |
| **UTC only** | Epoch-hour buckets; every response carries `timezone: "UTC"`. |

---

## §7 Files (all new except two surgical diffs)

```
HIVV_PULSE_PLAN.md                    ← this file
api/migrations/040_hivv_pulse.sql     ← hivv_pulse_samples (per-bee, 5-min, 180-d prune)
                                        hivv_pulse_storage (daily db+files bytes)
api/lib/pulse-store.js                ← the sampler: hooks the existing 60-min recorder
                                        (orchestrator startHistoryRecorder) → batch INSERT
                                        every 5th tick + daily storage row + throttled prune
ml/build_series.py                    ← CLI shim → ml/hivv_pulse/series.py
ml/pulse_train.py                     ← CLI shim → ml/hivv_pulse/train.py   (floor + optional TCN)
ml/pulse_export.py                    ← CLI shim → ml/hivv_pulse/export.py
ml/pulse_refresh.py                   ← CLI shim → ml/hivv_pulse/refresh.py (--check watchdog)
ml/hivv_pulse/                             ← package: series.py baselines.py tcn.py train.py
                                        export.py refresh.py synth.py gru.py (P5)
api/lib/hivv-pulse.js                 ← fail-open loader (sibling of hivv-net.js)
api/routes/pulse-routes.js            ← /api/pulse/{status,forecast,schedule}
public_html/hivv-cli.py               ← cmd_pulse (+ COMMANDS entry — surgical diff)
api/lib/router.js                     ← routePreview: attach routing.hivv_pulse state (surgical diff, P6)
tests/test_hivv_pulse.py              ← data laws, floor math, temporal split, export, refresh
api/tests/pulse.test.js               ← loader fail-open matrix, schedule honesty, dry-run block
```

Naming note: `ml/train.py` / `ml/export.py` / `ml/refresh.py` belong to HIVV-NET — PULSE's shims
are `pulse_`-prefixed (except `build_series.py`, whose NAT counterpart is `build_snapshot.py`).

---

## §8 Phases

### P1 — The series (foundation) ☑ (2026-11-29)
Migration 040 · `pulse-store.js` sampler (5-min per-bee capacity + daily storage + 180-d prune) ·
`ml/build_series.py` with all SQL aggregations best-effort per table (missing table → warning +
null block, the `_QUERIES` pattern) and laws 1–3, 5, 7, 8 enforced at build time.
**Done when:** `series.json` builds from the live DB twice with identical `series_hash`; the
dark-hour and before-first-seen laws are tested; the sampler writes and prunes rows; a missing
table shrinks the series instead of aborting it. **Effort: M.**

### P2 — The baseline, end to end (ships the value) ☑ (2026-11-29)
`baselines.py` (Beta profiles · Holt-Winters · shrinkage · Holt trend) · `pulse_train.py` ·
`pulse_export.py` (profiles + manifest last + sha256 + band-required schema) ·
`pulse_refresh.py` (receipts + `--check`) · `hivv-pulse.js` loader · `/api/pulse/{status,forecast}`
· `hivv pulse`. **Done when:** with **torch absent**, a clone answers *"when is Home A usually
online?"* from real data; a DB-less clone reports `absent` with the reason; an expired forecast
refuses while the profile still answers. **Effort: L.**

### P3 — The TCN ☑ (2026-11-29)

**Scope note (decided while building):** the TCN covers the GLOBAL series
(demand requests · demand tokens · congestion) — the per-bee online head from
§3's multi-task sketch was deferred, because the floor's Beta availability
cells already answer the per-bee question well and the global series are where
a learned ceiling earns its keep. **There is no weights.json**: unlike
HIVV-NET (whose JS runs the tower), PULSE's loader only ever serves
MATERIALIZED paths — Python rolls the TCN out at export, so the checkpoint
(`tcn_*.pt`, state dir) never needs JS inference, and the artifact that ships
is exactly the model the gate validated (train+val fit, test-gated).
`tcn.py` + `train.py` ceiling · temporal 70/10/20 · synthetic canary · **beat-the-floor gate** in
export · metrics floor-vs-ceiling in manifest and `hivv pulse status`.
**Done when:** a run that beats the floor exports `weights.json`; one that does not records
`tcn_rejected` and still ships a valid baseline artifact; all torch tests skip cleanly without
torch. **Effort: M.**

### P4 — The scheduler (the Home A/B acceptance test) ☑ (2026-11-29)
`GET /api/pulse/schedule` + `hivv pulse schedule` · window scoring from profiles + dated
forecast · bands propagated to the window · `no_confident_window` refusal · expiry refusal.
**Done when:** on real data the recommender surfaces *"Home A–likely window 18:00–21:00"*-class
findings, and a wide-band scenario returns the refusal rather than a ranked guess. **Effort: M.**

### P5 — Lightweight GRU (bees that predict themselves) ☑ (2026-11-29)

**Shipped as planned, with one recorded deviation.** `ml/hivv_pulse/gru.py`
trains a hand-rolled GRU (gate order z,r,n is OURS so the stdlib port runs
literally the same equations; node-agnostic — every bee feeds its own lags)
into **`gru.json`** (real size ~12 KB, hard-refused above 50 KB), with
per-horizon p10/p90 rollout bands baked into the artifact so the bee's
OFFLINE answer still has a band. The agent writes **`pulse-ring.json`** —
one row per UTC hour, recorded BEFORE the heartbeat send (offline ≠ down),
corrupt-tolerant, 90-day cap. **`hivv pulse self`** answers from local ring
+ cached model with the hub unreachable (the done-when, pinned by a
subprocess test with `HIVV_HUB` on a dead port); no cache + no hub → an
honest refusal naming the exact command. Served by `GET /api/pulse/gru`
so a bee caches it once.

**Deviation (recorded):** the plan's JS port in `hivv-pulse.js` was NOT
built — the hub has no consumer (it serves materialized floor/TCN paths and
never rolls a GRU forward), and parity against the torch reference is the
harder direction anyway: **Python-stdlib ↔ torch pinned < 2e-3**, exactly
HIVV-NET's tower-parity law applied to time.
Bee-side hourly ring · `ml/hivv_pulse/gru.py` train → `gru.json` · stdlib inference in `hivv-cli.py`
and `hivv-pulse.js` · Python↔torch parity < 2e-3 · works with the hub unreachable.
**Done when:** a bee forecasts its own next-24h availability offline from a < 50 KB artifact.
**Effort: M.**

### P6 — Wiring & records ☑ (2026-11-29)

`routing.hivv_pulse` rides `routePreview` as **state only** (loaded/absent +
reason; `hivv route` prints it, amber on a failed refresh) — asserted with
*"no pulse factor and no pulse weight anywhere"* in
`api/tests/hivv-net-factor.test.js`. Records: AGENTS section, SHIPPED entry,
plan marks. **Cron INSTALLED** (the operator step the plan kept as intent):
`23 */6 * * *` → `logs/hivv-pulse-refresh.log`.
`routing.hivv_pulse` state block in routePreview + `hivv route` printout (state only) ·
cron line documented · AGENTS.md section · `docs/SHIPPED.md` entry · TESTMAP refresh.
**Done when:** `hivv route` shows pulse state; `scripts/refresh-generated.sh` is green.
**Effort: S.**

---

## §9 Non-goals (v1)

- **No routing factor** — not even at weight 0 until a later phase explicitly adds it (decision
  record above). v1 is reporting + scheduling.
- **No transformer** — recorded decision (§3); A/B later behind the same trainer.
- **No per-request real-time prediction** — PULSE forecasts *windows and weeks*, not the next
  request's latency (that is `perf.js`'s instantaneous job).
- **No bee-side training in v1** — bees infer (P5), the hub trains.
- **No UI panel** — Command Center integration is a follow-up; the API/CLI are the surfaces.
- **No revival of `system_load_history`** — dead, hub-self, frozen; superseded by P1's per-bee samples.
- **Congestion stays an index** — a normalized blend, honestly labelled; never presented as a
  physical latency prediction.
- **No incident/event modelling** — `hivv_incidents` is available as future context, unused now.

---

## §10 Risks

| # | Risk | Mitigation |
|---|---|---|
| 1 | Thin per-bee history (12 d of provenance ≈ 230 rows/bee) → overconfident completion numbers | Shrinkage toward global · law 6 min-sample nulls · bands stay wide and the API shows them |
| 2 | Dark-hour law misclassifies "hub down" vs "all bees down at once" | Conservative: all-silent → null for everything (law 2); a genuinely idle hive still has *some* signal most hours; documented as a heuristic with a test |
| 3 | Capacity/storage labels don't exist for ~2 weeks after P1 | Honest `absent: collecting since <date>` — never a stub number; profiles fill in as samples accrue |
| 4 | TCN overfits small data and ships nonsense | Beat-the-floor gate (§4) + synthetic canary + temporal split; rejection is a *normal outcome*, recorded not hidden |
| 5 | Sampler write volume on the hub | 5-min cadence (not 1-min), batched single transaction, 180-day prune throttled to daily, insert skipped entirely when `pool` is null |
| 6 | Migration 040 lands wrong (the `ensureSchema()` trap, Known Issues 6) | `deploy.sh` now **aborts** on migration failure (PR #33, 2026-11-29); still verify `pg_indexes` for both tables after first deploy |
| 7 | Scheduler uses an expired forecast | Expiry refusal (§5) — `schedule` inherits `forecast()`'s horizon check; stale-as-fresh is the one failure mode that would make PULSE *worse* than nothing |
| 8 | DST / timezone drift | UTC epoch buckets only; response carries `timezone: "UTC"`; no local-time bucketing anywhere |
| 9 | `hivv-cli.py` growth | `cmd_pulse` stays a thin HTTP client — all logic hub-side, all testable in `api/tests` |
| 10 | Privacy: series reveals bee schedules | Law 8 — counts and metrics only, no principals/prompts; the artifact contains nothing a network graph could not already show |

---

## §11 Tests

**`tests/test_hivv_pulse.py`** (stdlib runs always; torch tests skip cleanly — the `needs_torch`
discipline from `test_hivv_net.py`):
- **Laws:** dark-hour nulls · missing ≠ zero · before-first-seen null · determinism of
  `series_hash` · NaN/Inf refusal · min-sample → null · no principal/prompt columns (AST scan).
- **Floor math:** Beta profile hand-computed · Wilson band monotonicity · Holt-Winters on
  synthetic seasonality beats naive on holdout · shrinkage pulls a 3-row bee toward global ·
  Holt storage trend hand-check · **no-leak canary** (feature at *t* built from a series truncated
  at *t* must equal the full-series feature at *t*).
- **Export:** manifest written LAST (spy on the rename) · sha256 mismatch refused ·
  **beat-the-floor gate** (a deliberately-bad TCN records `tcn_rejected`, baseline still ships) ·
  point-estimate-without-band refused by schema.
- **Refresh:** failure still writes a receipt · `--check` exit codes (fresh/stale/absent/failed) ·
  unreadable receipt = failed.
- **Import surface:** AST walk — `ml/hivv_pulse/**` imports stdlib ∪ {torch, numpy} only.
- **Synthetic canary:** planted 6-PM pattern recovered (torch-gated).
- **P5:** Python↔JS GRU parity < 2e-3 (torch + node gated).

**`api/tests/pulse.test.js`** (`node:test`, fixture artifacts like `hivv-net-factor.test.js`):
- Loader fail-open matrix: absent · stale · tampered sha · wrong schema · expired-dated-vs-live-
  profile (the two-horizon law) · corrupt receipt → `{ok:null, unreadable}` · never-throw.
- Hand-computed profile math in JS (Beta + Wilson against fixture counts).
- `schedule` honesty: wide bands → `no_confident_window` · expired forecast → refusal ·
  no data → absent, **never a fabricated window**.
- `/api/pulse/status` carries metrics floor-vs-ceiling; dry-run carries `routing.hivv_pulse`.

**Process:** add files → `scripts/refresh-generated.sh` (TESTMAP/FILE_INDEX are frozen artifacts
and `tests/test_testmap.py` fails byte-for-byte if they drift) → `hivv tests-for --diff` for the
targeted set → one green `python3 -m pytest tests/ -q` → push → `scripts/deploy.sh`.
