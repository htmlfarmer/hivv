# HIVV_QUALITY_ROUTING_PLAN — measured quality enters the router

**Date:** 2026-12-02
**Closes:** `HIVV_TEN_RECOMMENDATIONS.md` P1 recommendations **#2** (blend) and **#3** (`p_wise`),
plus the observability extras that make both debuggable.
**Builds on:** `HIVV_ROUTING_PLAN.md` §2 (the `p_wise` math) and §7 (the factor vector).
**Read §7 of the routing plan before touching `_scoreTargets`** — that is the standing instruction
in the plan itself.

---

## 1. Why this exists

The benchmark (`HIVV-EVAL`, shipped 2026-12-02) can now say *which model answers correctly*.
The router still ranks on a **model-name table** — `_qualityOf()` substring-matches the model id
against `quality_weights` (`qwen3-32b` gets 8 *because of its name*) and then caps it by an
estimated parameter count. `HIVV_ROUTING_PLAN.md` §7 says so out loud:

> `quality` is still a model-name tier, and §2's `p_wise` is what replaces it.

So today the hive **reports** quality and **routes** on a guess. This plan makes the report feed
the decision.

Two recommendations, deliberately ordered:

| # | What | Size |
|---|---|---|
| **2** | `qualityFactor = tier × measured` — the eval ledger becomes a multiplier on the existing tier | small, self-contained, ships first |
| **3** | `p_wise` per §2 — a per-`(node, model, bucket)` Bayes term with passive calibration | a table, a classifier, a formula, a decay tick |

---

## 2. The decisions (and the one place we deliberately disagree with the recommendation)

### D1 — "neutral" must be 0.5, not 1.0 ⚠️

Recommendation #2 says *measured ... neutral 1.0 when absent*. **We ship 0.5 instead**, and the
reason is structural, not stylistic:

A multiplier's neutral value is its **ceiling** when the multiplier can only shrink. With
absent → 1.0 and a measured rate that can never exceed 1.0, *every unmeasured model outranks
every measured one* — a measured 90% (Wilson 0.765) loses to an unmeasured flagship at 1.0. The
measurement could then only ever **demote**, never confirm. That is precisely the inversion
`route-factors.js` law #1 exists to prevent:

> NO FACTOR is ever NaN/undefined. Every normalizer returns NEUTRAL (0.5) when the data is
> missing: **"no data" must never beat or lose to "measured".**

So `measured` is a **multiplier centred on 1.0**, built from a rate whose neutral point is 0.5:

```
measured = 1.0              when no evidence (absent, or below the evidence floor)
measured = 0.5 + wilson     when evidence exists      in [0.5, 1.5]
```

Read it as *"how should this prior be adjusted by what we have measured?"*:

| Wilson lower bound | multiplier | reading |
|---|---|---|
| no evidence | **1.00** | leave the prior alone — identical to today |
| 0.05 (measured badly) | 0.55 | demote hard |
| 0.50 (measured average) | **1.00** | average is not different from unknown — no change |
| 0.765 (measured well) | 1.265 | promote |

Two properties fall out for free:
* **absent and "measured average" are the same number** — a model scoring 50% tells us nothing
  an unmeasured model doesn't, so it shouldn't move;
* **a max-prior flagship can be demoted but not promoted** — it was already at the ceiling, so
  measurement can only confirm (no room) or punish. No candidate loses rank by being measured well.

### D2 — the rate is the WILSON LOWER BOUND, and there is an evidence floor

The board already ranks quality on the Wilson lower bound so 2/2 (0.342) can never outrank 40/45
(0.765). The router must use the **same statistic** — two different notions of "measured quality"
in one system is how a hive starts disagreeing with itself.

**Evidence floor = 6 pooled cases**, the board's own `MIN_EVAL_CASES`. Below it, `measured = 1.0`
(absent). Rationale: a 3-case run is noise, and noise must not move traffic.

### D3 — the blend is multiplicative, and that is deliberate

`qualityFactor = clamp01( tier_prior × measured )` where `tier_prior` is today's
`clamp01(0.5 + (q-5)/10)` unchanged.

* multiplicative keeps the **prior** as the cold-start story (a new flagship still starts high);
* `measured` only **adjusts** it, so an unmeasured model behaves exactly as it does today —
  the change is inert until evidence arrives (**unknown ≠ zero**);
* multiplication, not addition, because the two answer different questions: *how good is this
  family?* × *how good is it proving to be?*

### D4 — gates stay gates (non-negotiable, already law #2)

Measured quality is a **ranking factor**. It can never buy back a privacy or capability gate,
never override `policy.gate()`, and never appear in a decision where a hard filter already
applied. Weight tables may raise or lower its influence; they may never make it a gate.

### D5 — kill switches, because this touches every request

Two independent booleans in `gateway_config.routing`:

```jsonc
{ "measured_quality": true,   // recommendation #2 — the eval multiplier
  "wisdom": true,             // recommendation #3 — the p_wise Bayes term
  "bucket_classifier": true } // §3 — zero-call keyword buckets
```

All three default **on** once their tests are green, and each can be flipped off in one config
write with no deploy. A factor whose weight is set to 0 in a mode is also inert — weights are
already data (law #3).

---

## 3. Phase A — recommendation #2, the blend

**Scope: `api/lib/route-factors.js` + a small read of the eval ledger. Nothing else.**

### A1. The input

`computeFactors` currently receives `qualityScore` (the name tier). It gains a second input:

```js
qualityMeasured: number | null   // Wilson lower bound, or null when absent/below floor
```

**Where it comes from:** `evalRuns.aggregate({days: 30, group_by: 'model'})` already returns
pooled `pass`/`total` per model — the same aggregation the board reads. The router keeps a
**cached snapshot** (60s TTL, same pattern as `perf.js` seeding) rather than querying per
request: routing is the hot path and must not wait on the ledger.

Model-name matching reuses `model-board.js`'s `modelOf()` so a receipt
(`bee/gemma-4-E2B (direct)`), a path (`/models/qwen.gguf`) and a bare id collapse to one key —
the board and the router must never disagree about which model a string is.

### A2. The formula

```js
function qualityFactor({ qualityScore, qualityMeasured } = {}) {
  const prior = clamp01(0.5 + ((firstFinite(qualityScore) ?? 5) - 5) / 10);  // UNCHANGED
  if (qualityMeasured == null || !Number.isFinite(qualityMeasured)) return prior;  // inert
  const measured = 0.5 + clamp01(qualityMeasured);   // centred on 1.0 -> [0.5, 1.5]
  return clamp01(prior * measured);
}
```

### A3. Config

`gateway_config.routing.measured_quality` (default `true`). When false, `qualityMeasured`
is not even read — the function returns the prior, byte-identical to today.

### A4. Tests (each is a law)

| Test | Asserts |
|---|---|
| `measured absent → prior, byte-identical to today` | `qualityFactor({qualityScore: 9}) === qualityFactor({qualityScore: 9, qualityMeasured: null})` |
| `measured average == absent` | `qualityFactor({q: 5, m: 0.5}) === qualityFactor({q: 5})` — a 0.5 rate means "no information" |
| `measured well promotes, measured badly demotes` | monotone in `qualityMeasured` at fixed prior |
| `an unmeasured model never beats a measured-good one at equal prior` | the D1 inversion cannot return |
| `below the evidence floor is absent` | 5 pooled cases → prior (floor = 6, same as the board) |
| `the floor matches the board's` | route-factors imports model-board's MIN_EVAL_CASES — one number, not two |
| `the rate is Wilson, not raw` | feeding 2/2 and 40/45 yields the board's bounds, not 1.0 vs 0.889 |
| `the kill switch makes it inert` | measured_quality:false → prior for every input |
| **existing contracts stay green** | `quality mode: the better model wins when speed is equal` · `the quality tier is SIZE-aware` · every monotonicity test |

---

## 4. Phase B — recommendation #3a, the wisdom substrate

`p_wise` is a **product of five terms** (§2). Phase B builds the two that need new storage and
new code; Phase C assembles the product.

### B1. `hivv_route_wisdom` — the Bayes term

```sql
CREATE TABLE IF NOT EXISTS hivv_route_wisdom (
    node_id   TEXT NOT NULL,
    model     TEXT NOT NULL,
    bucket    TEXT NOT NULL,          -- 'chat' | 'code' | ... | '*' (unbucketed prior)
    alpha     DOUBLE PRECISION NOT NULL DEFAULT 0,   -- successes
    beta      DOUBLE PRECISION NOT NULL DEFAULT 0,   -- failures
    samples   INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (node_id, model, bucket)
);
CREATE INDEX IF NOT EXISTS hivv_route_wisdom_bucket ON hivv_route_wisdom (bucket);
```

* **Laplace-smoothed** exactly as §2 specifies: `p = (alpha+1)/(alpha+beta+2)`.
* **`bucket='*'` is the unbucketed prior** — see B4 (backfill), it is how day-1 avoids a cold start.
* Vocabularies are NOT CHECK-constrained (the 017/031 lesson): adding a bucket must not need a
  migration that carries a vocabulary forward.

### B2. `bucket(q)` — the zero-call classifier

§2 requires the skip path to know the bucket **without spending an AI call**. A pure function in
a new `api/lib/route-bucket.js`:

* ~40 ordered regexes over the *user text only* (never over tool output, never over a system
  prompt) → `chat · code · math · translate · write · vision · search · agent`
* **first match wins, and the order is the spec** — a rule that runs first owns the ambiguity
  (`write me a function` is `code`, not `write`)
* default `chat` — the honest bucket when nothing matches, never `unknown` (an unbucketed
  request still needs a Bayes term)
* `vision` is detected from the message CONTENT SHAPE (an `image_url` part), not keywords —
  the same signal `router.messagesNeedVision()` already uses
* **pure, synchronous, no I/O, no model** — it sits in the hot path
* an `X-Hivv-Bucket:` header exposes the verdict so the classifier itself is testable in the wild

### B3. Passive outcome signals (§2's calibration, no user burden)

The signals the plan chose, mapped to code that already exists:

| # | Signal | Where it fires |
|---|---|---|
| 1 | client aborted / retried the same question within 60s → previous answer **fail** | request teardown + provenance |
| 2 | failover fired after a candidate already errored → **fail** for that triple | the failover loop in `routeWithFailover` |
| 3 | Tier-2 judge agreement | **deferred** — there is no judge yet (§1 Tier 2) |
| 4 | scout `pick_index` | **deferred** — there is no scout yet (§1 Tier 1) |
| 5 | explicit 👎 | **deferred** — weight 0 until UI ships, as the plan says |

**STATUS (recorded during implementation, 2026-12-02): signals 1 and 2 are DEFERRED, and the
reason is worth keeping.**

Assessing them against the actual code turned up a problem with the plan as written:

* **Signal 2 is redundant.** "Failover fired after a candidate errored" records *transport*
  success — and the router already has a `reliability` factor (perf's ok-rate) plus
  provenance's success flag, which is also what backfill reads. Writing it into the Bayes term
  would make `p_wise` ≈ reliability with extra steps, not wisdom.
* **Signal 1 is the only bucket-level CORRECTNESS source available without a judge**, and it is
  the complex one: it needs a ring of recent answers keyed by question digest, a hook on
  response teardown to notice an abort, and a 60s retry window. That is surgery on the response
  path of the hottest code in the gateway.

So Phase B ships the **substrate only** — table, classifier, store, backfill, decay — which is
exactly what §9 already promised it would do (*"nothing changes for ranking yet; it only
records"*). Recording starts with backfill, because backfill is the one signal that exists on
day 1.

**What this means for Phase C, honestly:** with signals deferred, the Bayes term is seeded from
transport-level provenance and bucketed rows start empty (falling back to `'*'`). The
*correctness* in the product therefore comes from **Phase A's eval term** — which is why the
plan keeps it (C2) rather than assuming `bayes` alone carries the meaning. A `p_wise` built
only from transport signals would be a dressed-up reliability factor, and shipping it as
"wisdom" would be the kind of overclaim this project keeps refusing.

**Revisit when:** signal 1 (abort/retry) ships, or §1 Tier 2's judge arrives — either gives the
Bayes term something it cannot already get from provenance.

### B4. Backfill — why day-1 is not a cold start

`hivv_request_provenance` already holds per-`(node, model)` success/failure over 30 days.
It cannot be bucketed (raw prompts are never stored — only digests), so it seeds the
**`bucket='*'` prior only**:

```
alpha = successes,  beta = failures,  samples = successes + failures
```

Per-bucket wisdom then refines live as signals 1 and 2 fire. This is the whole reason
`bucket='*'` exists: **a global prior from history, specific refinement from observation.**

### B5. Decay

§2: `alpha, beta × 0.99` per flush tick (30s). Implemented in the same periodic sweep pattern as
`perf.js` flush — not on read (read-path decay would make two reads microseconds apart
disagree), and never on write. `samples` is **not** decayed: it records how much evidence ever
existed, which is what `samples < 20 ⇒ clamp toward 0.5` reads.

---

## 5. Phase C — recommendation #3b, `p_wise` assembled

### C1. The product (§2, verbatim in structure)

```js
p_wise(candidate c, request q) =
    bayes(c.node, c.model, bucket(q))      // (alpha+1)/(alpha+beta+2), ->0.5 when samples < 20
  × scout_factor(...)                      // 1.0 — no scout yet (§1 Tier 1 deferred)
  × capability_match(c, q)                 // 1.0 here — already a hard filter upstream (law #2)
  × quality_tier(c.model)                  // existing _qualityOf(), NORMALISED to 0.6..1.0
  × reliability(c)                         // existing ok-rate term
```

**Three terms are deliberately neutral in Phase C, and each says why:**
* `scout_factor = 1.0` — §1 Tier 1 (the Scout) is a separate, larger build. The term exists so
  the formula is complete and the scout slots in without a schema change.
* `capability_match = 1.0` — capabilities are a **hard upstream filter**; multiplying a factor
  that is 0 for gated-out candidates would be a gate wearing a weight's clothes (law #2).
* `quality_tier` is **normalised to 0.6..1.0** exactly as §2 specifies — it is a *prior*, and a
  prior must never zero a candidate. Note this differs from Phase A's `prior in [0.5, 1.0]`;
  see C2.

### C2. How A and C coexist (the honest bit)

Phase A's blend and Phase C's product both want to own the `quality` factor. They are not
stacked — **C replaces A's formula once wisdom exists**, because `p_wise` already contains a
tier term:

```
Phase A:  quality = clamp01( tier_prior[0.5..1] × measured )
Phase C:  quality = p_wise in [0,1]  =  bayes × tier[0.6..1] × reliability × scout × capability
```

The `measured` (eval) term does **not** disappear in C — it is the *model-level* signal while
`bayes` is the *(node, model, bucket)* signal. §2's product does not contain an eval term
because §2 predates the benchmark; we keep it as an explicit sixth factor only if measurements
show `bayes` alone under-performs. **Decision recorded here so the next session does not
silently drop it.**

### C3. Exposure (this is what makes it debuggable)

1. **`X-Hivv-Route:` header** — the sibling to `X-Hivv-Answered-By` that §0 already plans:
   `tier=0; bucket=code; p_wise=0.81; why=bayes 0.79 × tier 0.9`. One header turns every
   answer into an explanation.
2. **Dry-run `brain:` block** — `GET /api/capabilities/route/dry-run` gains per-candidate
   `p_wise` and its five factors, so a human can see the decision **before** spending a call.
   Read-only, zero risk, and it is how the classifier gets validated in the wild.
3. **`hivv route`** prints the same block — the CLI is where operators actually look.

---

## 6. Everything else that will help

| Extra | Why |
|---|---|
| **`X-Hivv-Bucket:`** on the dry-run | proves the ~40 regexes against real traffic without a model |
| **Wisdom freshness in the dry-run** (`samples`, `updated_at`) | a Bayes term nobody can see the evidence count of is a rumour with a decimal point |
| **Eval freshness beside it** (`runs`, `suite_hash`) | the router and the board must show the same spec — law 1 of the ledger |
| **A `hivv wisdom` CLI view** | `node · model · bucket · alpha · beta · samples` — operators debug with tables, not with headers |
| **Migration-number discipline** | 052 next; two sessions collided at 050 within one window — check `git log origin/main -- api/migrations` immediately before choosing |
| **Update `HIVV_ROUTING_PLAN.md` §7's forward reference** | it currently says *"§2's p_wise is what replaces it"* — once shipped, that becomes a status line, not a promise |
| **SHIPPED.md entry** | repo law; the HIVV-EVAL entry already documents the benchmark this feeds |

---

## 7. Risks and how each is contained

| Risk | Containment |
|---|---|
| A bad measurement steers traffic away from a good model | Wilson lower bound + 6-case floor + 60s cache + kill switch; a bad run demotes at most by 2× on the quality term, never to zero |
| Routing hot path slows down | wisdom/eval are **cached snapshots**, read off the request path; `bucket()` is pure regex |
| Two notions of "measured quality" (board vs router) diverge | both import the same Wilson helper and the same `MIN_EVAL_CASES`; parity test |
| The classifier mis-buckets and Bayes learns the wrong thing | `X-Hivv-Bucket` header + dry-run block make it observable; `bucket='*'` always available as fallback |
| A config flip bricks routing | three independent kill switches; every factor still bounded [0,1]; hard gates untouched |
| Migration collision with a concurrent session | check contiguity immediately before choosing 052; the 050 lesson happened twice |
| Cold start demotes everything | backfill seeds `bucket='*'` from 30 days of provenance; per-bucket starts at `samples=0 → 0.5` |

---

## 8. Test matrix

**Phase A** — `api/tests/route-factors.test.js` (extend): the nine laws in §A4, plus the
existing 45 must stay green (they pin `quality mode: the better model wins when speed is equal`
and the size-aware tier).

**Phase B** — `api/tests/route-bucket.test.js` (new): first-match-wins ordering, default
`chat`, vision-from-content-shape, no I/O, and a fixture of ~30 real prompts with expected
buckets · `api/tests/route-wisdom.test.js` (new): Laplace maths, `samples<20 → 0.5`,
decay-on-tick not on read, backfill SQL shape, signal 1 and 2 update alpha/beta correctly, a failure
cannot increase alpha.

**Phase C** — `p_wise` product maths with hand-computed expectations · the three neutral terms
stay neutral · `X-Hivv-Route` shape · dry-run `brain:` block presence and honesty (no
invented numbers) · **gate law**: a `p_wise` of 0 must not remove a candidate that passed the
capability filter.

**Cross-cutting** — a parity test that the router's Wilson and the board's Wilson agree on the
same input, and that both read the same floor constant.

---

## 9. Delivery

Three branches, each merged and gated by `scripts/deploy.sh` before the next begins — routing
is the hot path, so a defect must be caught one phase deep, not three.

1. **`quality-blend`** — Phase A (§3). Smallest, ships value alone: the benchmark starts
   steering traffic.
2. **`route-wisdom`** — Phase B (§4): table, classifier, signals, backfill, decay. Nothing
   changes for ranking yet — it only *records*, which makes it safe to land and observe.
3. **`p-wise`** — Phase C (§5): the product goes live behind `wisdom:true`, with the
   header, dry-run block and CLI view arriving in the same push so the change is explainable
   from the first request.

**Ordering rationale:** B before C means the data layer exists and has been collecting before
anything ranks on it — a Bayes term with zero rows is a 0.5 for everyone, which is inert. We
would rather ship a recording phase and have evidence waiting than switch on a term that has
nothing to say.

---

## 10. Explicitly out of scope (and where they live)

* **§1 Tier 1 (the Scout)** — a tiny hub-local model call with a 400ms budget that must land
  before the first SSE byte. Separate project; `scout_factor` is stubbed at 1.0 so it slots in.
* **§1 Tier 2 (fan-out + judge)** — signals 3 and 4 depend on it.
* **The 👎 UI** — signal 5, weight 0 until it exists (as §2 already says).
* **Changing any hard gate** — never. Privacy, capability and `policy.gate()` are untouched by
  every line in this plan.

---

## ✅ STATUS — all three phases shipped (2026-12-02)

| Phase | What | State |
|---|---|---|
| **A** (#2) | `qualityFactor = tier × measured` from the eval ledger, Wilson-bounded, 6-case floor | ✅ live — gate 2530 |
| **B** (#3a) | `hivv_route_wisdom` (052) · `route-bucket.js` classifier · Laplace + humility · backfill · decay | ✅ live — gate 2545 |
| **C** (#3b) | `p_wise` = `tier × measured × wisdom` on both scoring sites, kill switches, `pBucket` | ✅ live — gate 2550 |

**Measured live, not asserted:** `masjid/Qwen2.5-0.5B` reads **0.316** for `math`
(it scored 0/9 in the benchmark) and **0.433** for `chat` — while every unmeasured
pair reads `null` and routes exactly as it did before any of this existed.

**Two findings that changed the design after it shipped:**

1. *Provenance cannot supply wisdom.* Transport fails **0.08%** (5 of 6411), so the
   `bucket='*'` prior reads ~1.0 for everyone — honest data about the wrong question.
   `backfillFromEval()` was added so wisdom learns from **measured correctness**
   (already bucketed by suite category), which is what §2's product actually needs.
2. *Decay erased measured 0/9s within the hour.* Bucketed rows decay every 30s but
   were seeded once at boot, so a known 0/9 drifted toward neutral while `samples`
   still claimed 9. `seedAll()` now re-seeds every 10 min — the ledger is the
   authority, and a re-derivable fact is what decay should not be trusted to keep.
   Pinned by a test that runs real decay ticks and asserts the value is restored.

**Also deferred with reasoning (§B3):** outcome signals 1 and 2. Signal 2 is
transport (redundant with `reliability`); signal 1 is the only bucket-level
correctness source needing no judge, and it needs response-teardown surgery.
Consequence stated in §C2: until one of them ships, the *correctness* in this
product comes from Phase A's eval term — not from `bayes`, which would otherwise
be a dressed-up reliability factor calling itself wisdom.
