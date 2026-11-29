# HIVV-MATCH — Capability Discovery (Semantic Intelligence)

**Purpose:** find the right AI, person, computer or resource for a task — without
the user knowing which home provides it.

> "Analyze satellite imagery and identify agricultural changes." → HIVV names
> geospatial + vision capacity, ranks the bees that actually hold it, and says
> WHY. Keyword matching never gets there: no home advertises the word
> "satellite" next to the word "crop".

Status: **v1 build plan** (2026-11-28). Companion to
[`HIVV_ROUTING_PLAN.md`](HIVV_ROUTING_PLAN.md) §2/§5, which planned
`capability_match(c,q)` and `hivv_route_wisdom` but never implemented either —
HIVV-MATCH is that missing layer, given its own door.

---

## 0. The five laws (what this feature must never do)

1. **Local-first.** `pool === null` is a valid configuration. The matcher runs
   with no database, no network, no model. Learning degrades to memory; the
   match itself never degrades.
2. **No raw text is stored.** Query text → SHA-256 digest + a lossy hashed
   vector (a projection, not a reversible message). Same law as
   `request-provenance.js`.
3. **Learning nudges, it never dominates.** The learned multiplier is bounded
   to `[0.80, 1.25]` — it can reorder a near-tie, never overturn clear
   semantic evidence. A bad feedback loop must not be able to break matching.
4. **Explainable or it doesn't ship.** Every score decomposes into named
   components (`semantic · lexical · ontology · learned`) and every result
   carries the matched concepts that produced it. `null` means no data, never 0.
5. **The engine can be neural, the contract cannot.** The deterministic core
   always works offline; an embedding endpoint, when present, fills the same
   slots. No npm ML dependency, ever (deploy adds no model assets).

---

## 1. Architecture — one engine, three surfaces, two layers

```
                       ┌────────────────────────────────────────────┐
  POST /api/match      │  api/lib/match.js        THE ENGINE        │
  hivv match "…"  ───► │  ├─ tokenize → concept hits (ontology)     │
  router intent    ───► │  ├─ hashed concept vectors + IDF cosine    │
                        │  ├─ learned weights (bounded multiplier)   │
                        │  └─ index: nodes · capabilities · tools    │
                        └───────────────┬────────────────────────────┘
                                        │ same slots, optional
                        ┌───────────────▼────────────────────────────┐
                        │  api/lib/embed.js   NEURAL LAYER (optional) │
                        │  ollama/llama.cpp/lmstudio probe → cosine   │
                        │  timeout-bounded, falls back silently       │
                        └────────────────────────────────────────────┘

  surfaces:  POST /api/match · POST /api/match/:id/feedback · GET /api/match/ontology
             hivv match "…" [--feedback <id> good|bad]
             route-factors `semantic` factor + dry-run `match` block
```

| Layer | File | Depends on | Runs when |
|---|---|---|---|
| Ontology | `api/lib/match-ontology.js` | nothing | always |
| Engine | `api/lib/match.js` | ontology + optional embed | always |
| Neural | `api/lib/embed.js` | a reachable embedding endpoint | probed, cached, optional |
| HTTP | `api/routes/match-routes.js` | engine (inject pattern) | always |
| Router hook | `api/lib/route-factors.js` + `router.js` | engine intent block | when intent present |

---

## 2. The ontology (`match-ontology.js`)

A curated concept taxonomy — the "capability ontology" of the brief. Hand-curated
like `TOOL_CAPS`, because a hand table is testable and a learned one isn't
(yet). ~40 concepts, each:

```js
{
  id: 'geospatial',
  label: 'Geospatial & remote sensing',
  aliases: ['satellite', 'imagery', 'remote sensing', 'gis', 'aerial',
            'crop', 'agriculture', 'ndvi', 'terrain', 'earth observation'],
  parents: ['vision'],            // hierarchy: child hit counts toward parent
  capability: ['vision'],         // registry keys this concept implies
}
```

**Resolution rules:**
- **Phrase first.** Multi-word aliases ("remote sensing") are matched as
  phrases over the normalized token stream before single tokens — so
  "satellite imagery" resolves to `geospatial` even though neither word is a
  registry key.
- **Hierarchy propagation.** A child hit scores the parent at 0.7 — a bee
  advertising `vision` is a plausible geospatial answer, but a bee advertising
  `geospatial` is the better one. Direction is one-way (child → parent).
- **Bidirectional registry map.** Every `hivv_capabilities` key maps to
  concept ids (`web.search → search`, `translation → translation`,
  `coding → code`, `data.memory → memory`, …). Unknown registry keys fall back
  to token-level matching — never an error.
- **Task verbs.** A small verb set ("analyze", "translate", "generate",
  "extract", "classify", "summarize", "fetch", "train"…) is resolved to the
  capability families they imply, so "identify" in the example query recruits
  `classification` even with zero noun overlap.

The ontology file exports `resolve(text) → {concepts: [{id, hits, weight}],
tokens}` and `conceptOf(capabilityKey) → id|null`. It holds **no scoring** —
scoring belongs to the engine.

---

## 3. The deterministic engine (`match.js`) — zero dependencies

### 3.1 Tokenizer
lowercase · strip punctuation · split · de-camelCase · strip a conservative
suffix set (`s`, `es`, `ing`, `ed` — guarded so `analysis` never becomes
`analy`), stopword removal (small list), phrase detection for ontology aliases.

### 3.2 Hashed concept vectors (the "small embedding" without the model)
- `DIM = 384`. Each token → one index via FNV-1a, **signed hashing**
  (second hash gives ±1) to halve collision bias. No dependencies, fully
  deterministic, same binary on every box.
- **Concept collapse:** tokens that resolve to the same ontology concept are
  projected onto the concept's canonical id before hashing — this is what makes
  "satellite imagery" ≈ "remote sensing" without a neural model.
- **Sublinear TF** (`1 + log(tf)`) × **corpus IDF** computed over the index
  (capability docs are few; IDF is cheap and keeps "the" from dominating).
- Query and documents live in the same vector space → cosine.

### 3.3 What is indexed (the "homes")
Rebuilt on a 60 s TTL (and on demand), from sources that already exist:

| Source | Doc built from |
|---|---|
| every live bee | `deriveNodeCaps(node)` + `local_models[].model` + `tools[]` + `cpu_model` + `volunteer` |
| capability registry | `registryValues()` → key + label + description |
| toolkit catalog | tool name + description (they are capabilities too) |
| hub services | `HUB_SERVICES` (TTS/STT) |

Each doc: `{kind: 'node'|'capability'|'tool', id, label, text, vector, concepts}`.

### 3.4 Score = named components, not a mystery

```
base  = 0.50·semantic + 0.28·lexical + 0.22·ontology     (sums to 1)
post  = (success + 1) / (success + fail + 2)             Beta(1,1) prior
mult  = clamp(1 + 0.25·(2·post − 1), 0.80, 1.25)         no data → post 0.5 → 1.0
score = clamp01(base × mult)
```

| Component | Meaning |
|---|---|
| `semantic` | cosine(query vec, doc vec) — hashed concept vectors, or the neural cosine when the neural layer is live (deterministic value kept as `semantic_fallback`) |
| `lexical` | IDF-weighted fraction of the query's content tokens present in the doc (exact-word evidence) |
| `ontology` | weighted Jaccard over propagated concept sets (child → parent at 0.7) |
| `learned` | Beta posterior for `(query_bucket, doc)` — reported as `posterior`; its multiplier is `mult`. No data → 0.5 → mult 1.0 (never 0: unknown ≠ measured) |

Weights are constants in one table, printed in the response — same philosophy
as the routing factor vector. `query_bucket` = the top-2 concept ids of the
query (deterministic, coarse, never text). Learning enters ONLY through the
bounded multiplier: it can reorder a near-tie, never overturn clear semantic
evidence (law 3).

**Ties break on label** (stable output, so tests and humans can compare runs).

### 3.5 The learner (the "important feature")

```
match ──► match_id ──► outcome ──► hivv_match_weights[bucket::doc]
                                      success / fail counters (cap 100, older fades)
                                      posterior = (α+1)/(α+β+2)
                                      mult = clamp(1 + 0.25·(2·post − 1), 0.80, 1.25)
```

Two doors feed the outcome:
1. **Explicit** — `POST /api/match/:id/feedback {outcome, chosen?}` (CLI:
   `hivv match --feedback <id> good|bad`).
2. **Automatic** — the caller passes `match_id` onward (`X-Hivv-Match-Id`
   header or body field on `/api/chat` / `/v1/chat/completions`); provenance
   already records `success`, and a hook after `record()` settles the match:
   answered → `success`, error/denied → `failure`. Opt-in, zero cost when
   unused.

Store: Postgres (`hivv_match_log`, `hivv_match_weights`) or in-memory Maps
when `pool === null` — same abstraction style as `telemetry.js`.

Decay: counters are capped (a stale 1000/0 from a year ago must not outrank
fresh 8/9); when updating, old counts shrink toward 1/1 (e.g. multiply by 0.99
per update beyond the first 50). v1: simple cap + decay, documented.

---

## 4. The neural layer (`embed.js`) — optional, silent, bounded

- **Probe** (cached 10 min, re-probe on failure): `HIVV_MATCH_EMBED_URL` env →
  `127.0.0.1:11434/api/embed` (ollama) → `127.0.0.1:8080/v1/embeddings`
  (llama.cpp) → `127.0.0.1:1234/v1/embeddings` (lmstudio). Model chosen by
  `EMBED_MODEL_RE` from `model-kind.js` (the fleet already knows
  `nomic-embed-text`).
- When live: docs embedded at index build, query embedded at match, cosine
  becomes the `semantic` component (deterministic value kept in `explain` as
  `semantic_fallback`).
- **Hard rules:** 1.5 s total budget, one retry never, failure ⇒ that request
  answers from the deterministic core with `engine: 'deterministic'` in the
  receipt. A matcher that blocks a request because an embedder hiccupped is a
  worse matcher than no matcher.
- v2 (not this build): hive-distributed embeddings via `/v1/embeddings`
  (already roadmap'd), cross-encoder rerank on the top-10.

---

## 5. Surfaces

### 5.1 HTTP — `api/routes/match-routes.js` (inject pattern, mounted at `/api`)

| Door | Shape |
|---|---|
| `POST /api/match` | `{query, top_k?, kinds?, mode?}` → `{match_id, engine, query_digest, concepts[], results[{kind,id,label,score,components,why[],learned?}], routing_hint?, ms}` — gated `local.computation` (read-only, allow-tier), `X-Hivv-Policy` receipt |
| `POST /api/match/:id/feedback` | `{outcome:'success'\|'failure', chosen?}` → `{ok, weight_key, posterior}` — 404 unknown id, writes only the caller's row |
| `GET /api/match/ontology` | the concept table (labels, aliases, parents) — public, cacheable |
| `GET /api/match/log` | operator-gated (control token / admin), recent matches + outcomes — the "is it learning?" door |

No raw query is echoed back into logs; the response returns what the caller
already sent (their own text is theirs), but **storage keeps digest only**.

### 5.2 CLI — `hivv match`

```
$ hivv match "analyze satellite imagery and identify agricultural changes"
HIVV-MATCH · engine=deterministic · 41ms · match_id=7c1f…
concepts: geospatial · vision · classification

  #  WHO                 KIND        SCORE  WHY
  1  yalla               node        0.81   geospatial · vision · gpu
  2  translation-bee     node        0.64   vision · classification
  3  vision (capability) capability  0.58   registry · toolkit
  …
$ hivv match --feedback 7c1f… good      # closes the loop
```

Dispatch: `cmd_match` + `COMMANDS["match"]` + `sub.add_parser("match", …)` —
the existing table pattern, no new machinery.

### 5.3 Router hook — the `semantic` factor

- `route-factors.js`: new factor `semantic` (in `[0,1]`, **NEUTRAL 0.5 when no
  intent**), added to `FACTORS`, all six `DEFAULT_WEIGHTS` rows, and
  `computeFactors` — the module's own contract ("anything added here must
  appear in DEFAULT_WEIGHTS for every mode, in computeFactors, and in the
  factor tests"). Small weight (never enough to break a mode-intent contract:
  `fast` still means lowest TTFT).
- `router.js`: when the request carries intent (dry-run `q=`/`intent=`, or a
  chat body `intent`), the engine scores each candidate → passed as
  `semantic` into `computeFactors` at the existing `_scoreTargets` call site.
  **No intent ⇒ neutral ⇒ zero behaviour change** — routing without intent is
  byte-for-byte the router we have today.
- `routePreview` response gains a `match` block: `{query_digest, concepts,
  engine, per-candidate semantic scores}` — so `hivv route` can print WHY.
- **Gates stay gates.** `semantic` only ranks candidates that already passed
  the privacy/tool/capability hard filters — a semantic score can never buy
  back a gate (same law as every other factor).

### 5.4 Advertisement
One entry in `capability-discovery.js` `HIVV_TOOLS` so any HTTP client that
probes `/v1/capabilities` learns the matcher exists (name, endpoint, cost
`free`, tier `compute`).

---

## 6. Schema — migration `037_hivv_match.sql`

```sql
CREATE TABLE IF NOT EXISTS hivv_match_log (
    match_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    query_digest  TEXT NOT NULL,          -- sha256, never the text
    query_len     INT  NOT NULL DEFAULT 0,
    vector        REAL[],                 -- 384-dim lossy projection
    concepts      TEXT[] NOT NULL DEFAULT '{}',
    results       JSONB NOT NULL DEFAULT '[]',
    engine        TEXT NOT NULL DEFAULT 'deterministic',
    principal     TEXT,
    outcome       TEXT NOT NULL DEFAULT 'pending',   -- pending|success|failure
    outcome_source TEXT,                              -- feedback|provenance
    chosen        TEXT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS hivv_match_log_created ON hivv_match_log (created_at DESC);
CREATE INDEX IF NOT EXISTS hivv_match_log_outcome ON hivv_match_log (outcome)
    WHERE outcome = 'pending';

CREATE TABLE IF NOT EXISTS hivv_match_weights (
    key        TEXT PRIMARY KEY,          -- '<bucket>::<doc>'
    success    INT NOT NULL DEFAULT 0,
    fail       INT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE hivv_request_provenance
    ADD COLUMN IF NOT EXISTS match_id TEXT;   -- the automatic learning link
```

Idempotent throughout (Known Issue 6: a migration that fails only *warns* — and
`ensureSchema`-style self-creation must not strand indexes). The engine also
`ensureSchema()`s on first write so a box where the migration never ran still
works (indexes hand-verified after deploy, per AGENTS.md).

---

## 7. Tests

| Suite | What it pins |
|---|---|
| `api/tests/match.test.js` (new, pure unit) | tokenizer edge cases · FNV determinism + signed hashing · cosine bounds · **the satellite-imagery query resolves to geospatial+vision and ranks a geospatial bee first** · phrase-before-token · hierarchy 0.7 propagation · unknown registry key never throws · learned multiplier clamped to [0.80,1.25] · unknown weight = 0.5 not 0 · feedback updates posterior · decay/cap · **digest-only storage (no raw text in any store write)** · local-first (pool null) full path · embed failure falls back |
| `api/tests/route-factors.test.js` (extend) | `semantic` in FACTORS + all six weight rows · neutral-0.5 default · monotone in semantic · mode-intent contracts still hold (fast→lowest TTFT etc.) |
| `tests/test_cli_parser.py` (extend) | `match` dispatches to `cmd_match` |
| `tests/test_testmap.py` (regen) | `python3 tests/gen_testmap.py` after adding files — freshness is enforced |

Gate: `python3 -m pytest tests/ -q` (one green run before push — deploy's own
gate + rollback are the rest).

---

## 8. Build order

1. plan (this file) → 2. migration 037 → 3. ontology → 4. engine →
5. embed layer → 6. routes + wiring → 7. router hook → 8. CLI →
9. advertisement → 10. tests + TESTMAP → 11. one green run, push the branch.

## 9. Explicitly out of scope for v1 (v2 queue)

- Cross-encoder reranker over the top-10 (needs the neural layer proven first).
- Hive-distributed embeddings (`/v1/embeddings` roadmap item) — a bee's
  embedder serving the hub's queries.
- Auto-learning of ontology aliases from feedback (contrastive learning on the
  match log — the data table for it is being built now).
- pgvector / vector index (384-dim brute force over a few hundred docs is
  microseconds; an index would be cargo cult).
- MCP `match` tool + toolkit entry (one catalog entry away, deliberate hold).
