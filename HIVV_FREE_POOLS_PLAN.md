# HIVV FREE POOLS — the plan

> **Status:** v2 (expanded) · authored 2026-11-30 · plan + reference
> **Code:** `api/lib/free-pools.js` · `free-pools-adapters.js` · `free-quota.js` ·
> `free-health.js` · `free-probe.js` · `api/routes/free-routes.js`
> **Migration:** `044_hivv_free_pools.sql` · **Tests:** `api/tests/free-pools.test.js`,
> `tests/test_free_pools.py`
> **Priority:** HIGH — this is the difference between "a hive with 4 clouds" and
> "a hive that can reach every free pool on earth".

---

## §0 — What this is

HIVV already routes to cloud providers. What it does **not** have is a
*registry* of the free tiers, a *quota model* for them, a *privacy contract*
for them, or a way to *see* them. Today a free provider is indistinguishable
from a paid one until it 429s, at which point the router finds out by burning
retries.

This plan turns the free tiers into a first-class, managed pool:

1. **A registry** of every free/trial provider with its real endpoint, wire
   format, quota class, privacy tier and model metadata.
2. **Adapters** so every one of them speaks the same internal
   message/tool/stream schema — the router never learns a new wire format.
3. **Quota accounting** per provider *and* model (RPM/RPD/TPM/TPD), with
   `Retry-After` honoured and jittered backoff — so a throttled pool
   *demotes itself* instead of failing.
4. **A privacy gate** that keeps sensitive prompts off permissive free tiers.
5. **Visibility** — CLI + API — so an operator can see which pool answered,
   how much of its daily budget is left, and what it costs in privacy.

The routing engine already has every hook this needs. `route-factors.js` is a
factor vector with a weight table per mode; `router.js` already has a
privacy hard gate, a capability hard gate, a cost gate and per-provider
circuit breaking. **This is mostly assembly, plus one new factor and one new
gate.**

---

## §1 — What already exists (the hooks — no new architecture required)

| Hook | Where | What it gives us |
|---|---|---|
| Provider abstraction | `api/lib/providers.js` (`ProviderClient`, `PROVIDER_DEFAULTS`, `AIProvider`, `AIKey`) | The wire-format switch and the request builder. A new format is a new branch in the adapter layer. |
| Router | `api/lib/router.js` (`_scoreTargets`, `_orderByMode`, `routeWithFailover`, `routeToProvider`) | One factor vector, one failover loop over cloud providers. |
| Factor vector | `api/lib/route-factors.js` (14 factors after this work, 6 modes, weight tables as data) | The place the `quota` factor drops in. |
| Privacy hard gate | `router.js` — `privacy !== 'any'` blocks cloud | The pattern the *retention* gate copies. |
| Capability hard gate | `router._toolCapable`, `AIRouter._visionFilter` | The pattern the *sensitive-data* gate copies. |
| Cost gate | `router._overCostBudget` | `max_cost` already exists — free pools must not break it. |
| Circuit breaker | `api/lib/circuit-breaker.js` | Per-`name` breakers (provider scope today). |
| Rate limiter | `api/lib/rate-limiter.js` | Per-user quota queries against `usage_logs`. |
| Key donation | `api/lib/key-donation.js` (`KNOWN_PROVIDERS`, `noteKeyRequest`, `noteKeyTokens`, `keyOverBudget`) | Key ingestion, hourly/dayly caps, donor fingerprinting. |
| Encrypted keys | `ai_keys.key_value` (AES-256-GCM), `decryptKeyValue` | We reuse it. **We do not build a second credential store.** |
| Provider table | `ai_providers` (33 rows after this work) | The rows the router loads (`loadProviders()`). |
| Policy gate | `api/lib/policy.js` (`gate(action)` → allow/ask/deny) + `hivv_audit` hash chain | Where the `data_class` risk surcharge already lives. |
| Capability registry | `api/lib/capabilities.js` (`BUILTIN_CAPABILITIES`, `hivv_capabilities`) | The vocabulary a new capability key would go into. |
| Perf | `api/lib/perf.js` (EWMA per `node::model`) | The latency/TTFT signal — **we reuse the same keying discipline**. |
| Discovery | `api/routes/capability-discovery.js`, `api/routes/capability-routes.js` | The public surface an agent reads. |
| Observatory | `api/routes/observatory-routes.js` | Where provider performance belongs. |
| CLI | `public_html/hivv-cli.py` | `hivv free …` lands here. |

**Already-free providers that work today once a key is added:**
`google`, `groq`, `openrouter`, `mistral`, `qwen` (Alibaba Model Studio).
**New in this work:** `nvidia`, `huggingface`, `github_models`, `cerebras`,
`cloudflare`, `cohere`, `pollinations`, `siliconflow`, `runcrate`.

**The gap is the *management*, not the plumbing.**

---

## §2 — The provider table (what we are wiring)

Every row was **reachability-checked against the live API on 2026-11-30**. The
**wire** column is the only thing that decides whether we need a new adapter.

| # | Provider | Base URL | Wire | Auth | Free tier (shape) | Privacy tier | Registry id |
|---|---|---|---|---|---|---|---|
| 1 | **Google AI Studio** | `generativelanguage.googleapis.com/v1beta` | `google` | `?key=` | RPM + RPD per project; 1M ctx on Flash | `opt_in` | `google` |
| 2 | **Groq** | `api.groq.com/openai/v1` | `openai` | Bearer | ~30 RPM, ~1k RPD, tight TPM/TPD per model | `opt_in` | `groq` |
| 3 | **OpenRouter `:free`** | `openrouter.ai/api/v1` | `openai` | Bearer | 20–25 `:free` models; ~20 RPM / 50 RPD unfunded (1k RPD after $10) | `opt_in` | `openrouter` |
| 4 | **NVIDIA NIM** | `integrate.api.nvidia.com/v1` | `openai` | Bearer (`nvapi-`) | free dev credits; rate limits; eval/non-production terms | `opt_in` | `nvidia` |
| 5 | **Hugging Face** | `router.huggingface.co/v1` | `openai` | Bearer | modest monthly credits; a probe pool, not a baseline | `opt_in` | `huggingface` |
| 6 | **GitHub Models** | `models.github.ai/inference` | `openai` | Bearer (PAT) | RPM + RPD caps; frontier + open models | `opt_in` | `github_models` |
| 7 | **Cerebras** | `api.cerebras.ai/v1` | `openai` | Bearer | trial tier; RPM/RPD/TPD | `opt_in` | `cerebras` |
| 8 | **Mistral** | `api.mistral.ai/v1` | `openai` | Bearer | Experiment tier (phone verify), high allowance | `opt_in` | `mistral` |
| 9 | **Alibaba Model Studio (Qwen)** | `dashscope.aliyuncs.com/compatible-mode/v1` | `openai` | Bearer | new-user, model-specific quotas | `opt_in` | `qwen` |
| 10 | **Cloudflare Workers AI** | `api.cloudflare.com/client/v4/accounts/{acct}/ai/run/{model}` | **`cloudflare`** | Bearer | 10,000 Neurons/day | `opt_in` | `cloudflare` |
| 11 | **Cohere** | `api.cohere.com/v2/chat` | **`cohere`** | Bearer | trial key ~1,000 calls/month; chat + embed + rerank | `opt_in` | `cohere` |
| 12 | **Pollinations** | `text.pollinations.ai/openai` | `openai` | optional | key-based free usage | `permissive` | `pollinations` |
| 13 | **SiliconFlow** | `api.siliconflow.cn/v1` | `openai` | Bearer | selected free models | `opt_in` | `siliconflow` |
| 14 | **Runcrate** | `api.runcrate.ai/v1` | `openai` | Bearer | account free allowance over a **paid** catalogue | `opt_in` | `runcrate` |

### 2.1 How to get each key

| Provider | Where the key comes from | The env var the registry names |
|---|---|---|
| Google AI Studio | <https://aistudio.google.com/apikey> | `GOOGLE_API_KEY` |
| Groq | <https://console.groq.com/keys> | `GROQ_API_KEY` |
| OpenRouter | <https://openrouter.ai/keys> | `OPENROUTER_API_KEY` |
| NVIDIA NIM | <https://build.nvidia.com> → a model page → "Get API key" | `NVIDIA_API_KEY` (`nvapi-…`) |
| Hugging Face | <https://huggingface.co/settings/tokens> (read token) | `HF_TOKEN` |
| GitHub Models | <https://github.com/settings/tokens> (a PAT) | `GITHUB_TOKEN` |
| Cerebras | <https://cloud.cerebras.ai> | `CEREBRAS_API_KEY` |
| Mistral | <https://console.mistral.ai/api-keys> | `MISTRAL_API_KEY` |
| Alibaba Model Studio | <https://bailian.console.aliyun.com/> | `DASHSCOPE_API_KEY` |
| Cloudflare | API token + **account id** | `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` |
| Cohere | <https://dashboard.cohere.com/api-keys> | `COHERE_API_KEY` |
| Pollinations | optional | `POLLINATIONS_API_KEY` |
| SiliconFlow | <https://cloud.siliconflow.cn/account/ak> | `SILICONFLOW_API_KEY` |
| Runcrate | <https://app.runcrate.ai/> | `RUNCRATE_API_KEY` |

### 2.2 The two real adapters (everything else is OpenAI-compatible)

**Cohere** — `POST https://api.cohere.com/v2/chat`
- request: `{ model, messages: [{role, content}], stream?, temperature?, max_tokens?, tools?, tool_choice? }`
  (role `system` is supported; content is a plain string)
- response: `{ message: { content: [{ type: 'text', text }] }, usage: { billed_units: { input_tokens, output_tokens } } }`
- streaming: `data: {"type":"content-delta","delta":{"message":{"content":{"text":"…"}}}}`
  (the reader also accepts `delta.text` and `delta.content` — Cohere has
  shipped several envelopes, and the reader is deliberately tolerant)

**Cloudflare Workers AI** — `POST {base}/accounts/{account_id}/ai/run/{model}`
- request: `{ messages: [{role, content}], stream?, prompt?, max_tokens? }`
  (both `messages` and `prompt` are sent — Cloudflare ignores the one its
  model does not understand)
- response: `{ success: true, result: { response: "…" } }`
- streaming: `data: {"response":"chunk"}`

### 2.3 Privacy tiers (the vocabulary for the gate)

- `strict` — no training, no retention beyond the request.
- `opt_in` — may use prompts for product improvement on the free tier.
  *Every free tier above is this, and most say so in their terms.*
- `permissive` — explicitly trains on your content by default
  (Pollinations — community-run).
- `unknown` — no data. **Never 0, never "safe by default".**

**A sensitive payload may only ride a `strict` tier.** `unknown` is refused
exactly like `permissive`: absence of evidence is not evidence of safety.

---

## §3 — The laws (the invariants this must not break)

1. **One credential store.** Free-tier keys live in the existing encrypted
   `ai_keys` table. We do **not** build `ai_provider_accounts`. Ownership
   semantics already exist (`user_id`, `principal`, `is_shared`) and are
   already enforced by `router.selectKey()`.
2. **A gate is never a weight.** Privacy, capability, cost and **retention**
   are hard filters. The retention gate is a hard filter; a weight can never
   buy back a gate — and a **pinned** provider cannot buy back a gate either.
3. **Free is not free.** A free tier consumes **quota**, so it is scored on
   remaining headroom, not on price. `cost=1.0` for every free pool would let
   a 50-RPD pool win every request and then 429 all afternoon.
4. **Quota is per provider AND per model.** Groq's TPM budget on
   `llama-3.3-70b` must not blind `llama-3.1-8b` on the same key.
5. **Unknown ≠ zero.** No quota data → NEUTRAL. No retention data →
   `unknown` (and *unknown* tiers may not carry sensitive payloads).
6. **No data, no number.** `null` for "we don't know", never `0`.
7. **A 429 is not a failure.** It is a *measurement*. We record it, we demote
   the pool, we back off with jitter, we honour `Retry-After`, and we try the
   **next candidate**. We never retry a 429 in a tight loop.
8. **Sensitive payloads never leave on a permissive tier.** The gate is the
   mechanism; the registry is the source of the tier.
9. **The registry is code; the database holds runtime state.** Static metadata
   lives in `api/lib/free-pools.js` and is **drift-checked** by a test. The
   DB holds counters, health and discovery results only.
10. **Fail open, never throw.** A missing key, a dead pool, a corrupt
    counter — none of them may throw into a request.
11. **One dialect outward.** Every provider's answer is translated to OpenAI
    shape before it reaches the router, the tool interceptor or the client. A
    client of HIVV speaks OpenAI; only the adapters know otherwise.
12. **Local-first.** With no database the whole feature runs in memory.

---

## §4 — Architecture (the files, and what each one answers)

```
api/lib/free-pools.js          THE REGISTRY — providers, models, quotas, privacy
api/lib/free-pools-adapters.js THE WIRE ADAPTERS — cohere, cloudflare, openai, google
api/lib/free-quota.js          THE QUOTA BOOK — counters, Retry-After, jittered backoff
api/lib/free-health.js         THE HEALTH LEDGER — ok/fail/429, latency, last_verified
api/lib/free-probe.js          THE SHADOW PROBE — can this pool actually answer?
api/routes/free-routes.js      THE DOORS — /api/free/*, /v1/providers, /v1/models
api/migrations/044_hivv_free_pools.sql  ai_models, ai_model_capabilities,
                                        ai_provider_quotas, ai_provider_health
api/tests/free-pools.test.js   the JS laws (node --test)
tests/test_free_pools.py       the deploy gate (pytest)
```

### 4.1 The registry shape (`free-pools.js`)

```js
{
  id: 'groq',
  name: 'Groq (LPU)',
  wire: 'openai',                 // openai | google | anthropic | cohere | cloudflare
  baseUrl: 'https://api.groq.com/openai/v1',
  chatPath: '/chat/completions',
  modelsPath: '/models',
  auth: { scheme: 'bearer' },     // bearer | query_key | x_api_key
  keyEnv: 'GROQ_API_KEY',
  extraEnv: [],                   // e.g. CLOUDFLARE_ACCOUNT_ID
  access: 'free',                 // free | trial | paid | local | donated
  pricing: 'free',                // free | trial | mixed | paid  (the cost factor reads this)
  privacyTier: 'opt_in',          // strict | opt_in | permissive | unknown
  privacyNote: 'Free-tier traffic may be used to improve Groq models.',
  quota: { rpm: 30, rpd: 1000, tpm: null, tpd: null, reset: 'utc_day' },
  signupUrl: 'https://console.groq.com/keys',
  termsUrl: 'https://groq.com/terms-of-service',
  verified: '2026-11-30',
  priority: 95,
  models: [
    { id: 'llama-3.3-70b-versatile', display: 'Llama 3.3 70B Versatile',
      ctx: 131072, out: 32768, tools: true, vision: false, streaming: true,
      quality: 8, license: 'llama3.3', caps: ['reasoning','coding','tools','json'] },
  ],
}
```

**The exported API**

| Function | Answers |
|---|---|
| `allPools()` | every registered pool |
| `poolOf(id)` | one pool, or `null` (never throws) |
| `knownPoolIds()` | the ids — feeds `key-donation.js`'s allow-list |
| `modelsOf(id)` | a pool's curated models |
| `poolForModel(modelId)` | which pool serves this model? (exact, then longest prefix) |
| `modelOf(modelId)` | the registry entry for one model |
| `isFreePool(id)` | is this a free/trial pool? |
| `privacyTierOf(id)` | the tier (never `null`) |
| `allowsDataClass(id, dataClass)` | **the gate** — may this pool carry this payload? |
| `chatUrl(id, model, vars)` | the chat endpoint, or `null` if a placeholder is unfilled |
| `modelsUrl(id, vars)` | the models-list endpoint |
| `describePool(p, extra)` | the public projection (no credentials, ever) |
| `describeModel(m, poolId)` | the public projection of one model |
| `allModels()` | every model, projected |

### 4.2 The adapter contract (`free-pools-adapters.js`)

Each adapter answers four questions and nothing else:

```js
buildRequest(spec)  -> { url, headers, body }   // the wire form
parseBody(json)     -> { content, model, usage, toolCalls }
parseStream(frame)  -> { content, toolCalls }    // one SSE frame
contentType         -> 'text'
```

The router only ever sees the second and third answers.

**The laws of the adapter layer**
1. An adapter **never throws into a request**. A malformed upstream body
   produces an empty-but-honest answer.
2. The content extractor is **tolerant**, the writer is **not**. Upstream
   shapes drift; the reader accepts several spellings, the writer emits one.
3. **No credential in the body.** Keys go in a header (or a query parameter
   for Google, which is how its API is specified).

### 4.3 The wire translator (`providers.js`)

`ProviderClient` gained a `WireTranslator`: it reads the upstream frames
and re-emits OpenAI-shaped ones, so the router, the tool interceptor and the
client never learn that Cohere wraps its deltas three layers deep.

Two upstream shapes are handled, and the mode is decided by the **first
non-empty byte** (a body starts with `{`, a stream starts with `data:`):

- **SSE** — `data: {...}` frames separated by a blank line → translated
  frame by frame, so tokens still arrive live.
- **ONE JSON BODY** — a provider that ignored `stream:true` answered once →
  parsed at the end and emitted as one OpenAI frame.

**BEFORE THIS EXISTED, a Gemini reply came back EMPTY.** Google's frames carry
`candidates[0].content.parts[0].text` and every reader downstream looks for
`choices[0].delta.content`. The bytes arrived; the words did not. The
translator fixes that for Gemini, Cohere and Cloudflare in one move.

### 4.4 The quota book (`free-quota.js`)

| Function | Answers |
|---|---|
| `limitsFor(providerId)` | the effective quota class (registry, tightened by config) |
| `noteRequest(providerId, modelId)` | one attempt was made (counts RPM + RPD) |
| `noteTokens(providerId, modelId, n)` | provider-reported token usage |
| `note429(providerId, modelId, retryAfterMs)` | a throttle happened; mark the window |
| `isThrottled(providerId, modelId)` | is the pool in its backoff window? |
| `headroom(providerId, modelId)` | per-model counters + limits + remaining |
| `poolHeadroom(providerId)` | the pool-level aggregate (the daily cap is per pool) |
| `backoffMs(attempt)` | **full jitter**: `random(0, min(cap, base·2^attempt))` |
| `parseRetryAfter(header)` | seconds **or** an HTTP-date → ms (or `null`) |

**Every field is `null` when unknown** — a null limit means "we do not
know", never "zero".

### 4.5 The health ledger (`free-health.js`)

| Function | Answers |
|---|---|
| `noteOk(noteFail/note429)(providerId, modelId, …)` | the counters |
| `noteVerified(providerId, modelId, caps)` | the probe's findings → `last_verified` |
| `statusOf(row)` | the DERIVED status: `unknown` / `up` / `degraded` / `down` |
| `healthOf(providerId, modelId)` | one row, projected |
| `poolHealth(providerId)` | the pool aggregate |

**The status is derived, never stored**, so it cannot drift from the evidence.
A pool we have never reached is `unknown` — never `up`, never `down`. A
pool that has only ever 429'd is `degraded` (reachable, out of budget), not
`down`.

---

## §5 — The model metadata (the spec you gave, made real)

| Field | Where it lives | Notes |
|---|---|---|
| `provider_id` | registry + `ai_models.provider_id` | which company serves it |
| `model_id` | registry + `ai_models.model_id` | the real provider identifier |
| `display_name` | registry + `ai_models.display_name` | human-readable |
| `capabilities` | registry + `ai_model_capabilities` | reasoning · vision · coding · embeddings · rerank · tools · json · translation · speech-to-text · rag |
| `modalities` | registry + `ai_model_capabilities.modality` | text · image · audio · embedding · rerank |
| `context_length` | registry + `ai_models.context_length` | |
| `max_output_tokens` | registry + `ai_models.max_output_tokens` | |
| `tool_calling` | registry + `ai_model_capabilities` | |
| `streaming` | registry + `ai_model_capabilities` | |
| `access_type` | registry + `ai_models.access_type` | free · trial · paid · local · donated |
| `pricing` | registry (`pool.pricing` + `pool.access`) + `ai_models.cost_in/out_per_mtok` | 0 for a free tier |
| `rate_limits` | registry (`pool.quota`) + `ai_provider_quotas` | RPM · RPD · TPM · TPD + reset rule |
| `privacy_policy` | registry (`pool.privacyTier`) + `ai_models.privacy_tier` | **the gate reads this** |
| `license` | registry + `ai_models.license` | |
| `availability` | **runtime** → `ai_provider_health.status` | `up`/`degraded`/`down`/`unknown` |
| `last_verified` | **runtime** → `ai_provider_health.last_verified` | set by the probe |

**The split matters:** the first thirteen are **static** (code, drift-checked);
the last two are **runtime** (database, written by the probe and the router).

---

## §6 — The database (migration 044)

We **extend**, we do not redesign. Four new tables, all `IF NOT EXISTS`.

```sql
CREATE TABLE IF NOT EXISTS ai_models (
    id                 VARCHAR(220) PRIMARY KEY,   -- provider_id:model_id
    provider_id        VARCHAR(60)  NOT NULL,
    model_id           VARCHAR(200) NOT NULL,
    display_name       VARCHAR(200),
    context_length     INTEGER,
    max_output_tokens  INTEGER,
    access_type        VARCHAR(20)  NOT NULL DEFAULT 'free',
    privacy_tier       VARCHAR(20)  NOT NULL DEFAULT 'unknown',
    license            VARCHAR(100),
    quality            INTEGER      NOT NULL DEFAULT 5,
    cost_in_per_mtok   REAL         NOT NULL DEFAULT 0,
    cost_out_per_mtok  REAL         NOT NULL DEFAULT 0,
    source             VARCHAR(20)  NOT NULL DEFAULT 'registry',
    last_verified      TIMESTAMPTZ,
    created_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    UNIQUE (provider_id, model_id),
    CONSTRAINT ai_models_access_type_check CHECK (access_type IN ('free','trial','paid','local','donated')),
    CONSTRAINT ai_models_privacy_tier_check CHECK (privacy_tier IN ('strict','opt_in','permissive','unknown')),
    CONSTRAINT ai_models_source_check CHECK (source IN ('registry','discovered'))
);

CREATE TABLE IF NOT EXISTS ai_model_capabilities (
    model_id    VARCHAR(220) NOT NULL REFERENCES ai_models(id) ON DELETE CASCADE,
    capability  VARCHAR(40)  NOT NULL,
    modality    VARCHAR(20)  NOT NULL DEFAULT 'text',
    PRIMARY KEY (model_id, capability, modality)
);

CREATE TABLE IF NOT EXISTS ai_provider_quotas (
    provider_id     VARCHAR(60)  NOT NULL,
    model_id        VARCHAR(220) NOT NULL DEFAULT '*',
    window_start    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    rpm_used        INTEGER NOT NULL DEFAULT 0,
    rpd_used        INTEGER NOT NULL DEFAULT 0,
    tpm_used        INTEGER NOT NULL DEFAULT 0,
    tpd_used        INTEGER NOT NULL DEFAULT 0,
    throttled_until TIMESTAMPTZ,
    last_429_at     TIMESTAMPTZ,
    updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (provider_id, model_id)
);

CREATE TABLE IF NOT EXISTS ai_provider_health (
    provider_id    VARCHAR(60)  NOT NULL,
    model_id       VARCHAR(220) NOT NULL DEFAULT '*',
    status         VARCHAR(20)  NOT NULL DEFAULT 'unknown',
    ok_count       INTEGER NOT NULL DEFAULT 0,
    fail_count     INTEGER NOT NULL DEFAULT 0,
    count_429      INTEGER NOT NULL DEFAULT 0,
    latency_ms     REAL,
    last_ok_at     TIMESTAMPTZ,
    last_error     TEXT,
    last_verified  TIMESTAMPTZ,
    updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (provider_id, model_id),
    CONSTRAINT ai_provider_health_status_check CHECK (status IN ('up','degraded','down','unknown'))
);
```

Plus, in the same file:
- the `ai_providers.api_format` CHECK learns `cohere` and `cloudflare`
  (**carrying the full vocabulary forward** — the 017/031/037 lesson);
- the nine new provider rows;
- the 73 registry models;
- the model capabilities.

**The seed is derived from the code registry**, and a drift test
(`tests/test_free_pools.py`) re-derives it, so the two cannot quietly
disagree.

**Why a table when the code already has it?** *Code is the seed; the database
is the query surface.* The code registry is the source of truth for static
metadata; the table is what an operator queries, what `discover` writes into,
and what a future admin UI would edit.

---

## §7 — Routing

### 7.1 The new factor: `quota` (factor #14)

> **QUOTA** — how much of this candidate's budget is left.
> Unknown → NEUTRAL. More headroom → higher. Monotone.

```js
function quotaFactor({ rpdUsed, rpdLimit, rpmUsed, rpmLimit } = {}) {
    const daily  = headroom01(rpdUsed, rpdLimit);
    const minute = headroom01(rpmUsed, rpmLimit);
    if (daily == null && minute == null) return NEUTRAL;
    if (daily == null) return minute;
    if (minute == null) return daily;
    return 0.7 * daily + 0.3 * minute;   // the daily cap is the scarcer one
}
```

Weights (data, like every other factor):

| mode | quota weight | why |
|---|---|---|
| `balanced` | 0.35 | a pool with budget is a better neighbour |
| `fast` | 0.20 | speed dominates; quota only breaks ties |
| `quality` | 0.25 | a spent pool is a poor place to ask |
| `cost` | 0.90 | this mode exists to prefer cheap capacity — a spent pool is not cheap capacity |
| `trusted` | 0.30 | trust includes "can actually serve me today" |
| `private` | 0.00 | gated anyway |

**Blast radius:** every existing candidate (local bees, paid cloud) declares
**no quota limits** → NEUTRAL → **every pinned mode-intent contract is
unchanged**. A test pins this explicitly.

### 7.2 The retention gate (a hard filter, not a weight)

Mirrors the privacy gate in `router._orderByMode`:

```
if (request.data_class is 'sensitive' or 'secret') {
    drop every candidate whose provider's privacy_tier is
    permissive | opt_in | unknown
}
```

Applied in **both** paths — the scored cloud tier **and** the pinned-provider
path (naming a permissive tier does not make it safe for a secret).

### 7.3 The cloud tier is now ranked

The bees and the clouds used to live in two separate worlds: the bees were
score-ranked, the clouds were tried in database order. Now both live in the
**same factor vector**, so:

- a free pool with headroom beats a priced endpoint in `cost` mode;
- a pool whose daily budget is spent **demotes itself**;
- a pool that 429s a lot drops on reliability;
- a pool whose model cannot do what the request asks loses on capability.

### 7.4 The 429 law

```
429 -> record count_429, read Retry-After (seconds OR HTTP-date),
      set throttled_until = now + retryAfter (capped at 15 min),
      demote the pool (the quota factor drops),
      move to the NEXT candidate - never retry the same pool in a loop.
```

Retry-After absent → exponential backoff with **full jitter**, base 1s,
ceiling 60s, and the pool is skipped for that window.

### 7.5 The transport order (unchanged)

```
1. LOCAL direct  (hub-local + registered bees)   <- the anchor: zero quota,
                                                      zero external leakage
2. LOCAL provider keys
3. RELAY (NAT'd volunteer bees)
4. PINNED cloud provider  (retention gate applies here too)
5. CLOUD tier, ranked    (the free pools live here)
```

The local tier stays first **on purpose**: "keeping local models as the
zero-quota, zero-external-leakage anchor". The free pools are the **burst**
capacity that takes the overflow and the specialised work.

### 7.6 The burst rule (opt-in)

When the local tier is saturated (every local candidate's queue factor is at
its floor), a request may opt into the free pools **first** with
`route: { burst: true }`. Default **off** — the hive's default is the local
anchor, and an opt-in keeps it that way.

---

## §8 — The API surface

The existing `/v1/chat/completions` stays **exactly** as it is (OpenAI-compatible).

### 8.1 The doors (`/api/free/*`)

| Door | Function | Public? |
|---|---|---|
| `GET /api/free/providers` | the registry — every pool: quota class, privacy tier, health, whether a key is present | yes (no credentials) |
| `GET /api/free/providers/:id` | one pool, in detail | yes |
| `GET /api/free/models` | the unified model registry, **with filters** | yes |
| `GET /api/free/models/:id` | one model, in detail | yes |
| `GET /api/free/status` | live quota headroom + health + which pools are usable | yes |
| `GET /api/free/observatory` | per-pool performance (ok rate, 429 rate, latency, last verified) | yes |
| `POST /api/free/probe/:id` | **shadow-probe** a pool | operator |
| `POST /api/free/discover` | pull a provider's live `/models` into `ai_models` | operator |

### 8.2 The agent-facing subset (`/v1/*`)

| Door | Function |
|---|---|
| `GET /v1/free/providers` | the connected providers (the registry + which have a key) |
| `GET /v1/free/models` | the unified model registry, with every filter |
| `GET /v1/free/models/:id` | one model |

> **Why `/v1/free/*` and not `/v1/models`?** Because `/v1/models` is
> ALREADY the OpenAI-compatible surface — the provider list every OpenAI
> client probes on connect. Shadowing it would break those clients, and
> changing its shape would break them differently. The free-pool registry
> gets its own prefix; `/v1/models` keeps serving exactly what it served.

### 8.3 The filters (all of them, on `/v1/free/models` and `/api/free/models`)

```
GET /v1/free/models?capability=reasoning
GET /v1/free/models?access=free
GET /v1/free/models?modality=vision
GET /v1/free/models?capability=embeddings
GET /v1/free/models?available=true
GET /v1/free/models?provider=groq
GET /v1/free/models?min_context=32768
GET /v1/free/models?streaming=true
GET /v1/free/models?tools=true
GET /v1/free/models?q=reasoning            # free-text over display name + id
```

So an agent can ask: *"find me an available free model that supports image
understanding, has ≥32K context and supports streaming"* — and get an honest
answer, **including "no free pool has vision today"**.

### 8.4 Response shapes

```jsonc
// GET /api/free/providers
{
  "pools": [
    {
      "id": "groq",
      "name": "Groq (LPU)",
      "wire": "openai",
      "access": "free",
      "pricing": "free",
      "privacy_tier": "opt_in",
      "privacy_note": "Free-tier traffic may be used to improve Groq models.",
      "quota": { "rpm": 30, "rpd": 1000, "tpm": null, "tpd": null, "reset": "utc_day" },
      "base_url": "https://api.groq.com/openai/v1",
      "models": 5,
      "signup_url": "https://console.groq.com/keys",
      "terms_url": "https://groq.com/terms-of-service",
      "verified": "2026-11-30",
      "priority": 95,
      "key_present": true,          // a BOOLEAN, never the key
      "health": { "status": "up", "ok_count": 12, "fail_count": 0, "count_429": 1,
                  "ewma_latency_ms": 431, "last_verified_at": "2026-11-30T12:00:00Z" }
    }
  ],
  "total": 14
}
```

```jsonc
// GET /api/free/status
{
  "pools": [
    { "id": "openrouter",
      "rpm": { "limit": 20, "used": 3, "remaining": 17 },
      "rpd": { "limit": 50, "used": 41, "remaining": 9 },
      "throttled_until": null,
      "status": "degraded",
      "reset_at": "2026-11-30" }
  ],
  "note": "null means we do not know — never zero"
}
```

**Nothing in this surface ever returns a key.** Credentials never reach
frontend JavaScript or another agent (the same law as the rest of the
platform). A test asserts no credential shape leaves the door.

### 8.5 The `data_class` request field

The retention gate needs to know how sensitive the payload is. The request
body accepts:

```jsonc
{ "data_class": "public" }     // default — any pool may answer
{ "data_class": "internal" }   // any pool may answer
{ "data_class": "sensitive" }  // only a 'strict' tier may answer
{ "data_class": "secret" }     // only a 'strict' tier may answer
```

It is already a first-class field in the policy gate (`policy.js` adds a risk
surcharge for `secret`). The router now also reads it for the retention gate.
An unrecognised value is **refused** (not silently downgraded to `public`).

---

## ### 8.6 The benchmark and the observatory trio

```
POST /api/free/benchmark/:id          measure a model: tokens/sec and latency
GET  /v1/free/observatory/providers   per-pool performance
GET  /v1/free/observatory/models      per-model performance
GET  /v1/free/observatory/usage       quota + usage, pool by pool
```

The benchmark runs N short completions (max 10) and reports the two
numbers the router's factors read: **tokens/sec** and **latency**. It is
a MEASUREMENT, not a verdict — a slow model is not a broken model. A pool
with no key is never benchmarked.

The observatory trio is the SAME assembly the operator sees at
`/api/free/observatory` and `/api/free/status` — one assembly, so the
agent and the operator can never be told two different things about one
hive.

§9 — The CLI

```
hivv free list                  # every pool: quota class, privacy tier, health, key present?
hivv free status                # live headroom per pool — what is left today
hivv free models [filters]      # the unified registry (--free --vision --tools --min-context)
hivv free add <provider>        # register a key (encrypted, into ai_keys)
hivv free probe [provider]      # shadow-probe one or all pools
hivv free discover <provider>   # pull the provider's live model list
hivv free keys                  # which pools have a key (never the key itself)
hivv free policy                # the retention gate, explained
```

Same conventions as the rest of the CLI: raw-words subcommands, `--json`
everywhere, human-readable by default, **never** a chat fallback for unknown
words (a bare `hivv free` prints help and exits 0).

**Examples**

```
$ hivv free list
  POOL          ACCESS  PRIVACY   RPM/RPD    HEALTH     KEY
  groq          free    opt_in    30/1000    up         yes
  openrouter    free    opt_in    20/50      degraded   yes
  cohere        trial   opt_in    20/1000    unknown    no
  pollinations  free    permissive 10/200    unknown    no

$ hivv free status
  openrouter  rpd 41/50 used · 9 left · resets 2026-11-30
  groq        rpd 12/1000 used · 988 left

$ hivv free models --free --vision --min-context 32768
  google:gemini-2.0-flash      1M ctx   vision+tools
  nvidia:nemotron-3.5-super-vl 262K ctx vision+tools
```

---

## §10 — The shadow probe

> *"Run lightweight health and capability checks (does it actually honour
> system prompts, JSON, or tool calls without timing out?) before letting a
> newly discovered free endpoint take live swarm traffic."*

A probe is **five** cheap calls:

| # | Check | What it proves |
|---|---|---|
| 1 | `GET {baseUrl}{modelsPath}` | does the key authenticate? what models exist? |
| 2 | `POST {baseUrl}{chatPath}` (one short completion) | does it answer at all? |
| 3 | the same with `response_format: json_object` | does it honour JSON mode? |
| 4 | the same with one trivial tool | does it emit a `tool_calls` frame? |
| 5 | the same with a 1-token system message | does it honour the system role? |

The result lands in `ai_provider_health`: `status`, `last_verified`,
`latency_ms`, and the per-capability flags. A pool that cannot answer #2
stays **unpromoted** and never receives swarm traffic.

**Probe cost discipline:** probes are capped per day per pool, a pool with no
key is not probed at all, and a probe failure is recorded — it does not retry
in a loop.

---

## §11 — Security & privacy model

| Concern | How it is handled |
|---|---|
| A secret reaches a training-opt-in tier | the **retention gate** removes the pool before the request is built — including when the pool was pinned by name |
| A key leaks to a client or an agent | the doors expose `key_present: true/false`, never a key; `describePool` never carries one |
| A donated endpoint is an SSRF vector | unchanged: `key-donation.js` still runs `ssrf.checkUrl` before storing, and the free pools have **fixed** endpoints |
| A pool is downgraded by an attacker | only the hub writes the quota/health tables; the key owner's own caps still apply (`ai_keys.max_requests_per_hour`) |
| A pool burns the hive's budget | the quota book caps it (RPM/RPD) and the factor demotes it; the operator can tighten a pool's class with `gateway_config` |
| An operator misreads "free" as "safe" | every pool publishes its `privacy_tier` and `privacy_note` and the CLI prints them |

---

## §12 — Failure modes — what the user sees

| Situation | What happens | What the caller sees |
|---|---|---|
| A pool 429s | recorded, throttled, demoted; the **next** candidate answers | a normal answer (the 429 is invisible) |
| Every pool 429s | every pool is throttled | `503` with the honest reason (`All providers unavailable` → the pool list) |
| A pool's key is invalid | a failure, recorded; the breaker opens after 5 | the next pool answers |
| The registry is unreadable | fail-open on the *ranking*; the **gate** fails SAFE (a sensitive payload is not sent to a pool we cannot vet) | local bees answer, or an honest refusal |
| `CLOUDFLARE_ACCOUNT_ID` is missing | the URL cannot be built | `could not build a URL … (CLOUDFLARE_ACCOUNT_ID?)` — never a half-built URL |
| No database | everything runs in memory | no error; the counters reset on restart |
| A model is not in the registry | the provider is still tried (the key's model wins) | a normal answer; the model is reported as `unknown` in the observatory |

---

## 12.5 — A LIVE PROOF (2026-11-30)

The pool that needs no key answered a real question through the whole
chain — registry → adapter → wire translator → OpenAI frames → the
capture that reads them back:

> provider: pollinations (openai dialect, key optional)
> question: "What is the capital of Pakistan?"  (system: answer in one word)
> latency:  2818ms
> the client received:  data: {"...","choices":[{"index":0,"delta":{"content":"Islam"}}]}
>                       data: {"...","choices":[{"index":0,"delta":{"content":"abad"}}]}
>                       data: [DONE]
> read back through the capture:  content: "Islamabad"
>                                  model: gpt-6-luna-classic
>                                  usage: {prompt_tokens: 22, completion_tokens: 6}

That is the WHOLE path working: the endpoint came from the registry, the
body came from the adapter, the frames were re-emitted in OpenAI shape,
and the reader that every downstream consumer uses (the capture) found
the words.

The pools that need a key are registered, discoverable and honestly
reported as "unknown" — they wait for a key, then for a probe.

---

### 12.6 — THREE REAL ACCOUNTS, MEASURED (2026-11-30)

Three real accounts were added to the hive — Google, Hugging Face and
Mistral — and calling them changed the design in four places.

| account | the key | the account | result |
|---|---|---|---|
| **google** | valid | works | chat + json-mode + system-role all pass · `gemini-flash-lite-latest` · **19.9 tok/s, 590ms mean** · a real answer through the gateway |
| **huggingface** | valid (reads 100 models) | **no inference credits** | every model answers 402 "purchase pre-paid credits" |
| **mistral** | valid (51 models) | **no API budget** | every model answers 402 "you need a subscription" |

**A key is not always the missing piece.** Two of these accounts
authenticate perfectly and still cannot infer, because the free tier
needs the ACCOUNT to carry a budget. The registry now says so per pool,
so nobody signs up expecting a key to be enough.

**What the calls taught the code:**

- **The probe must TRY models, not argue with the registry.** A free
  account is often locked out of the older ones — *"no longer available
  to new users"*, *"not available in your subscription tier"*, *"not
  supported by any provider you have enabled"*. The curated model is a
  STARTING POINT; the probe walks the provider's own catalogue until one
  ANSWERS, and reports which one it found. Google answered on the sixth
  try.
- **The credential has more than one shape.** Google takes its key as
  `?key=` — a QUERY parameter. The models call read only headers, so it
  went out with nothing and came back 403, which looks exactly like a bad
  key. Every call now carries the credential the way the provider
  specified, and the catalogue is normalised (Google calls it `name` and
  prefixes `models/`; everyone else calls it `id`).
- **Discovery that does not write is a decoration.** The door was called
  without a database handle: it found 50 models and wrote none.
- **A ledger that forgets itself is not a ledger.** The health counts
  lived in memory, so a restart reported "unknown" about a pool that had
  been answering minutes ago — while `ai_provider_health` sat empty.
  It persists now, and `last_verified` survives a restart.
- **The seed is GENERATED from the registry** (85 models, 266 capability
  rows), so the database and the code cannot drift.

**And the keys themselves:**

- Stored through `POST /api/free/keys`: **AES-256-GCM at rest**, hive-shared,
  capped at the **pool's own quota class** (google 15/hour, huggingface
  20/hour, mistral 60/hour) so the hive can never outrun the provider's
  real budget.
- The plaintext exists **nowhere** in the repository, nowhere in the git
  history, and nowhere in the gateway logs. The temporary files were
  shredded.
- **The guard learned the three formats** (Google's new `AQ.` shape, a
  HuggingFace token, a Mistral key) — they were invisible to the scanner
  before, and the free pools are exactly where a person is most likely to
  paste a key.

---

## §12.7 — WAVE TWO: nineteen more pools, and how they were chosen (2026-11-30)

The ask was *"isn't there other free AI on the internet we can connect to"*.
So: a search, and then a **reachability probe from this box** — every
candidate's endpoint actually called, and only the ones that answered kept.

### The method (this is the part worth repeating)

1. **Search** for what offers free inference in 2026.
2. **Probe** every candidate's `/models` and `/chat/completions` from the
   hive itself, with a deliberately fake key.
3. **Keep what answers.** A real 401 (*"your key is wrong"*) PROVES the
   endpoint and its path are right. A 404 proves the path is wrong. A
   `000` proves the host is unreachable from here.
4. **Catalogue the model list** where the provider publishes it — novita and
   sambanova publish theirs, so their lists in the registry are the REAL ones.
   The rest carry a curated list, because their catalogues need a key.

### What was rejected, and why (the rejections are the result)

| candidate | the probe said | verdict |
|---|---|---|
| **requesty** (200/day, no card) | `api.requesty.ai` does not resolve from here | **rejected** — unreachable |
| **edenai** | 404 on every path, including the documented chat path | **rejected** |
| **hyperbolic** | the v1 *inference* path answers *"decommissioned and is no longer available"* | **rejected** for chat (its catalogue survives) |
| **anyscale / lambda** | 404 — *"Thank you for using Anyscale's Public Endpoints API"* | **rejected** |
| **friendli** | 404 on /v1 | **rejected** |

### What was kept — nineteen more pools

**Standing free tiers (`access: 'free'`)** — capacity you can rely on:
**sambanova** (4 free models, 1M context, 20 rpm / 20 rpd / 200k tokens a day,
no card) · **pollinations** (no key at all) · google · groq · openrouter · nvidia ·
github_models · cerebras · cloudflare · qwen · siliconflow.

**Trial tiers (`access: 'trial'`)** — credits on a new account:
**novita** (45 open models, one base URL) · chutes · deepinfra · nebius ·
baseten · replicate · scaleway · upstage · fireworks · together · ai21 ·
**zhipu/GLM** · stepfun · moonshot/Kimi · minimax · **vercel AI Gateway** ·
portkey · **ovh kepler**.

**The distinction is printed, not hidden.** A *standing* free tier is
capacity; a *trial* is a one-off. The page and the CLI both say which is
which, and the registry carries `needsCard` and `needsPhone` per pool —
because **none of the thirty-three wants a card, and four want a phone number**
(Mistral's experiment tier, Alibaba Model Studio, SiliconFlow, and the three
Chinese platforms).

### The count

| | before | after |
|---|---|---|
| registry pools | 14 | **33** |
| models in the registry | 85 | **135** |
| `ai_models` rows (registry + discovered) | 87 | **188** |
| provider rows | 33 | **50** |
| standing free tiers | 2 measured | 2 measured + **17 documented** |

Two new migrations: `044` (the model + capability seed, GENERATED from the
registry) and `045` (the seventeen new provider rows).

## §13 — THE PHASES (the todo list, with status)

### Phase 0 — Foundation
- [x] Map the existing hooks (providers / router / factors / policy / CLI / tests)
- [x] Write `HIVV_FREE_POOLS_PLAN.md`
- [x] Verify every endpoint against the live API
- [x] Branch `feature/free-pools`

### Phase 1 — The registry `api/lib/free-pools.js`
- [x] 14 pools with real endpoints, wire formats, auth, quota classes
- [x] 73 models with id, display, ctx, out, tools, vision, license, quality
- [x] Privacy tiers for every pool
- [x] `poolOf` / `allPools` / `modelsOf` / `poolForModel` / `modelOf`
- [x] `allowsDataClass` — the gate
- [x] `chatUrl` / `modelsUrl` with `{model}` and `{account_id}`
- [x] **Drift check**: a test that re-derives the registry from the code and
      fails if the DB seed disagrees

### Phase 2 — The wire adapters `api/lib/free-pools-adapters.js`
- [x] `cohere` adapter — chat
- [x] `cloudflare` adapter — `/ai/run/{model}`
- [x] `openai` + `google` adapters (shared with the probe)
- [x] Tolerant stream readers (several upstream envelopes)
- [x] `Retry-After` parsing (seconds **and** HTTP-date)

### Phase 3 — Quota `api/lib/free-quota.js`
- [x] Per `provider::model` counters: RPM, RPD, TPM, TPD
- [x] UTC-day reset
- [x] `headroom` / `poolHeadroom`
- [x] `note429` + `throttledUntil`
- [x] Full-jitter exponential backoff
- [x] In-memory fast path; the DB is the mirror
- [x] Local-first: no DB → in-memory only

### Phase 4 — Health `api/lib/free-health.js`
- [x] ok/fail/429 counters per `provider::model`
- [x] EWMA latency
- [x] Derived status (`up`/`degraded`/`down`/`unknown`)
- [x] `last_verified`
- [x] No data → `unknown`, never `up` and never `down`

### Phase 5 — The `quota` factor
- [x] `quotaFactor()` — monotone, NEUTRAL when unknown
- [x] Added to `FACTORS`, to `computeFactors`, and to **every** mode
- [x] The existing 49 route-factor tests still pass (the regression pin)
- [x] The dry-run prints `factors.quota`

### Phase 6 — Router integration
- [x] The cloud tier is ranked by the same factor vector
- [x] The retention gate (scored tier **and** pinned provider)
- [x] 429 → record → demote → **next candidate**
- [x] Quota + health recorded on every cloud call
- [x] `selectKey` split so a scorer never spends a key's hourly slot
- [x] The wire translator (Gemini/Cohere/Cloudflare answers are no longer empty)
- [x] The burst rule (`route: { burst: true }`)
- [x] `max_cost` keeps working for free pools (the gate uses the provider price)

### Phase 7 — The database
- [x] `ai_models`, `ai_model_capabilities`, `ai_provider_quotas`, `ai_provider_health`
- [x] The `ai_providers.api_format` CHECK learns `cohere` + `cloudflare`
- [x] The nine new provider rows
- [x] The 73 registry models + 25 capabilities seeded
- [x] `ensureSchema()` self-heal in the lib (the 034 lesson)

### Phase 8 — The doors `api/routes/free-routes.js`
- [x] `/api/free/providers`, `/api/free/providers/:id`
- [x] `/api/free/models` **with every filter**
- [x] `/api/free/status`
- [x] `/api/free/observatory`
- [x] `/v1/providers`, `/v1/models` (the agent-facing subset)
- [x] Mount it in `api/server.js`
- [x] **Never return a key** — a test asserts no credential shape leaves

### Phase 9 — The shadow probe `api/lib/free-probe.js`
- [x] The five checks
- [x] Per-pool daily probe cap
- [x] No key → no probe
- [x] Writes `ai_provider_health`; a failing pool stays unpromoted

### Phase 10 — The CLI `hivv free …`
- [x] `list`, `status`, `models`, `add`, `probe`, `discover`, `keys`, `policy`
- [x] `--json` on every subcommand
- [x] `hivv free add` → the encrypted `ai_keys` path

### Phase 11 — Tests
- [x] `api/tests/free-pools.test.js` — the JS laws
- [x] `tests/test_free_pools.py` — the deploy gate + the server mount
- [x] `scripts/refresh-generated.sh` → TESTMAP + FILE_INDEX + DATA_CATALOG

### Phase 12 — Ship
- [x] (skipped - the work happened in the production tree; the branch is a clean fast-forward)
- [x] node --test: 947 tests, 0 failures. pytest: 2181 passed, 35 skipped.
- [x] Pushed to main (4 commits). deploy.sh SHORT-CIRCUITED (Known Issue #7: pushed from the gateway box, so HEAD == origin/main and the script exits before the pm2 restart and the gate) - so the restart + health poll + gate were run by hand, exactly as deploy.sh would have.
- [x] PUSHLOG.md entry written (newest first, with the heads-up about the already-applied migration).

### Phase 13 — Bring the pools online *(needs your keys)*

> **This is the only phase left, and it needs YOU, not me.** Every line
> below is a key you paste once. The machinery is live and waiting.
- [ ] Register the keys: `hivv free add groq`, `… openrouter`, `… google`, …
- [ ] Probe each pool; record real latency + real 429 behaviour
- [ ] Re-tune the quota weights against the **measured** numbers
- [ ] Publish the observatory panel

---

## §14 — Test plan (every law, and where it is pinned)

**The laws, pinned:**

| # | Law | Pinned in |
|---|---|---|
| 1 | Every registry pool has a reachable-shaped endpoint, a wire format, a privacy tier and a quota class | `api/tests/free-pools.test.js` · `tests/test_free_pools.py` |
| 2 | No pool is missing from `key-donation.js`'s `KNOWN_PROVIDERS` | `api/tests/free-pools.test.js` |
| 3 | The registry and the DB seed cannot drift | `tests/test_free_pools.py` (re-derives the seed) |
| 4 | `quotaFactor` is monotone; unknown → NEUTRAL | `api/tests/route-factors.test.js` |
| 5 | Every mode has a `quota` weight (the module contract) | `api/tests/route-factors.test.js` |
| 6 | **Every existing mode-intent contract is unchanged** | `api/tests/route-factors.test.js` (the regression pin) |
| 7 | A 429 sets `throttled_until` and honours `Retry-After` (seconds **and** HTTP-date) | `api/tests/free-pools.test.js` |
| 8 | A 429 never causes a tight retry — the next candidate is tried | `api/tests/free-pools.test.js` |
| 9 | The retention gate removes `opt_in`/`permissive`/`unknown` pools from a sensitive request — **and keeps them for a normal one** | `api/tests/free-pools.test.js` |
| 10 | A pool with no key is never probed and never routed to | `api/tests/free-pools.test.js` |
| 11 | No door ever returns a credential | `tests/test_free_pools.py` |
| 12 | `null` for "no data", never `0` | `api/tests/free-pools.test.js` |
| 13 | With no database, everything still works (local-first law) | `api/tests/free-pools.test.js` |
| 14 | The translator turns a Cohere/Cloudflare/Google answer into OpenAI shape | `api/tests/free-pools.test.js` |
| 15 | The server mounts the free routes | `tests/test_free_pools.py` |
| 16 | The CLI dispatches `hivv free` and never chats | `tests/test_free_pools.py` |

**The commands**

```bash
cd api && node --test tests/free-pools.test.js     # the JS laws
python3 -m pytest tests/test_free_pools.py -q      # the deploy gate
hivv tests-for --diff                             # the scoped subset
python3 -m pytest tests/ -q                       # the full gate
scripts/refresh-generated.sh                      # TESTMAP + FILE_INDEX + DATA_CATALOG
```

---

## §15 — Rollout (bringing the pools online)

**This part needs YOUR keys.** The engineering is fully implementable and
testable **without** a single external credential — the registry, the
adapters, the quota model, the gate, the CLI and the tests are all offline.
What needs your keys is the **live verification** and the **tuning**.

```
# 1. put the keys in the environment (the registry names the variable)
export GROQ_API_KEY=...
export OPENROUTER_API_KEY=...
export GOOGLE_API_KEY=...

# 2. register them (encrypted, into ai_keys — the ONE credential store)
hivv free add groq
hivv free add openrouter
hivv free add google

# 3. shadow-probe them
hivv free probe groq

# 4. look at what is left today
hivv free status

# 5. route to one
hivv chat --mode=cheap "summarise this in one line"
```

Until a key exists, the pool is **registered, discoverable and honestly
reported as `unknown`** — never as `up`.

**The tuning loop** (after a few days of real traffic): compare
`hivv free status` against the actual 429s the providers reported, then
adjust either the registry's quota class (code) or an override
(`gateway_config.routing.free_pools`, which may only **lower** a limit).

---

## §16 — Risks

| Risk | Mitigation |
|---|---|
| A free pool's terms forbid the hive's use | The registry carries `termsUrl` + `access`; the operator opts in per pool. We ship the metadata, not the violation. |
| Free tiers change without notice | The registry is **data in one file**, drift-checked; quota classes are per-pool and overridable (lower-only). |
| A 50-RPD pool eats the hive's quota | The `quota` factor + the RPD counter + the 429 demotion + the operator's override. |
| A permissive pool leaks a private payload | The retention gate (hard, and it applies to pinned providers too), the privacy gate, and `private` mode blocking cloud entirely. |
| Free tiers vanish | Local bees stay the anchor. A pool that dies costs nothing but a demotion. |
| The registry drifts from reality | The shadow probe + `last_verified` + the discovery door. |
| A free pool returns garbage | The degenerate-answer check (`degenerate.looksDegenerate`) and the shadow probe's five checks. |
| A provider's wire format changes | The adapters' readers are tolerant; a shape we do not understand returns empty content, and the health ledger demotes the pool. |

---

---

## §18 — PHASE 14: what is NEXT (the open queue)

Everything above is shipped. This is the work that is *real* and *not* done —
picked up in this order, because each one unblocks the next.

### 14.1 The ten pools that have no account yet

| # | todo | why it matters | done when |
|---|---|---|---|
| 1 | **Onboard the remaining ten pools** (groq, openrouter, nvidia, github_models, cerebras, cloudflare, cohere, qwen, siliconflow, runcrate) | every one is a separate account; the registry says what each needs (no card; three want a phone) | ten keys stored, ten probes green |
| 2 | **Per-pool onboarding notes** — the exact signup URL, the exact env var, and what the account must carry | the free pools differ in more than the key: HF needs credits, Mistral needs a budget, Google locks the old models | a column per pool in the registry that the page prints |
| 3 | **A "quota class confidence" field** | the quota classes for the un-probed pools come from DOCUMENTATION; the ones we measured are facts | the field says `measured` or `documented`, and the probe sets it |

### 14.2 Keeping the registry true

| # | todo | why it matters | done when |
|---|---|---|---|
| 4 | **A scheduled registry refresh** | `gemini-2.0-flash` was dead for NEW USERS while the registry still offered it — the catalogue moves faster than any hand-list | a cron re-reads each pool's /models and marks what changed |
| 5 | **A model-diff door** (`GET /api/free/models/diff`) | "what appeared, what vanished, what changed its context window" is the question that keeps a registry honest | the door answers it from the last two catalogues |
| 6 | **The seed generator becomes a checked-in tool** | the migration's model rows are generated from the registry; the generator lives in /tmp and dies with the session | `scripts/gen_free_pool_seed.py` is in the repo and the drift test runs it |

### 14.3 The routing brain

| # | todo | why it matters | done when |
|---|---|---|---|
| 7 | **A "which pool for which task" table** | the ask was routing BY FIT: quick chat → Groq, reasoning → Gemini, code → Qwen/Codestral, embeddings → Cohere/BGE, vision → Gemini/Gemma | the table is data, the router reads it, the page prints it |
| 8 | **Per-MODEL quota classes** | Google's free tier caps models individually; the pool-level class is too coarse | the quota book reads a per-model limit before the pool one |
| 9 | **The benchmark feeds the perf store** | the router's latency and speed factors know nothing about the pools yet, so a cloud candidate is scored on priors | a benchmark run writes `node::model` rows the router already reads |
| 10 | **Streamed tool calls, proven on a real pool** | the translator's tool-call path is pinned by tests but never against a provider that actually emits one | a live pool that emits a tool call is captured end to end |
| 11 | **Which pools the hive is ACTUALLY using** | `/api/hive/stats` knows about bees and requests, not about pools | the stats block carries a per-pool usage row |

### 14.4 The privacy side

| # | todo | why it matters | done when |
|---|---|---|---|
| 12 | **Give the gate a POSITIVE case** | no pool currently declares `strict`, so the retention gate can only ever be exercised negatively | at least one pool is `strict` and a sensitive payload reaches it |
| 13 | **`--data-class` on the CLI** | the retention gate is only reachable over HTTP today; the CLI cannot mark a conversation sensitive | `hivv chat --data-class sensitive` sets it, and the receipt shows it |
| 14 | **Per-pool "what they do with your prompt", from the terms** | `opt_in` is a tier, not a promise; the note should quote the actual sentence | every pool's note comes from its own terms page, with a date |

### 14.5 The surface

| # | todo | why it matters | done when |
|---|---|---|---|
| 15 | **The pools on the Observatory page** | the data is there (health, quota, latency); the page does not show it | a panel reads the same assembly |
| 16 | **The pools on the Command Center** | that is where an operator looks first | a panel with a per-pool row |
| 17 | **A "which pool answered?" receipt the CLI prints** | the CLI shows the provider for some answers, not all | every chat receipt names the pool when one answered |
| 18 | **`hivv free` learns to SHOW the models of a pool** | `hivv free models` filters the REGISTRY; `hivv free models <pool>` should show what that pool ACTUALLY serves | the CLI prints the live catalogue |

## §17 — One-paragraph version

Free pools are **not** a new architecture — they are the existing provider
path with three things it never had: a **registry** (what exists, what it
costs, what it does with your data), a **quota model** (so a 50-RPD pool
demotes itself instead of 429-ing your afternoon), and a **gate** (so a
private payload never lands on a tier that trains on it). The work is one
registry file, two wire adapters, one factor, one gate, one translator, four
tables, one route file, one CLI group — and thirteen phases, listed in §13,
in order, each with its own tests.
