-- Migration 044: HIVV FREE POOLS — the registry, the quotas, the health.
-- Plan: HIVV_FREE_POOLS_PLAN.md §5, phases 1 and 7.
--
-- WHAT THIS IS
-- ────────────
-- The free tiers (Groq, OpenRouter :free, Google AI Studio, NVIDIA NIM,
-- Hugging Face, GitHub Models, Cerebras, Mistral, Qwen, Cloudflare Workers
-- AI, Cohere, Pollinations, SiliconFlow, Runcrate) were reachable but
-- UNMANAGED: no quota model, no privacy contract, no visibility. This
-- migration gives the platform the four tables that management needs, and
-- the provider rows that make the new pools real.
--
-- THE FOUR TABLES
-- ──────────────
--   ai_models             the universal model registry (registry + discovered)
--   ai_model_capabilities what each model can DO (reasoning·vision·tools…)
--   ai_provider_quotas    the rolling RPM/RPD/TPM/TPD counters
--   ai_provider_health    ok / fail / 429 counts, latency, last_verified
--
-- WHY A DATABASE TABLE FOR THE REGISTRY when api/lib/free-pools.js already
-- holds it? Because CODE IS THE SEED and the DATABASE IS THE QUERY SURFACE.
-- The code registry is the source of truth for STATIC metadata (endpoint,
-- wire format, quota class, privacy tier, capabilities); the table is what
-- an operator queries, what the discovery door writes into, and what a
-- future admin UI edits. The two are kept in step by a drift test
-- (tests/test_free_pools.py), and the seed below is exactly the registry.
--
-- ⚠ IDENTITY OF NUMBERS: 044 is taken once, completely. The 037/039 lesson
-- is that two sessions reach for the same number and one of them has to
-- renumber after the fact. Everything this feature needs is in THIS file.
--
-- ⚠ IDEMPOTENT THROUGHOUT. deploy.sh now ABORTS on a failing migration
-- (AGENTS.md Known Issue 6), so every statement here must be safe to
-- re-run. IF NOT EXISTS everywhere; capability rows carry ON CONFLICT DO
-- NOTHING.

-- ── 1. the universal model registry ────────────────────────────────────────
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
CREATE INDEX IF NOT EXISTS idx_ai_models_provider ON ai_models (provider_id);
CREATE INDEX IF NOT EXISTS idx_ai_models_access   ON ai_models (access_type);
CREATE INDEX IF NOT EXISTS idx_ai_models_privacy  ON ai_models (privacy_tier);

-- ── 2. what each model can DO ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS ai_model_capabilities (
    model_id    VARCHAR(220) NOT NULL REFERENCES ai_models(id) ON DELETE CASCADE,
    capability  VARCHAR(40)  NOT NULL,
    modality    VARCHAR(20)  NOT NULL DEFAULT 'text',
    PRIMARY KEY (model_id, capability, modality)
);
CREATE INDEX IF NOT EXISTS idx_ai_model_caps_cap ON ai_model_capabilities (capability);

-- ── 3. the rolling quota counters ──────────────────────────────────────────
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
CREATE INDEX IF NOT EXISTS idx_ai_provider_quotas_throttled ON ai_provider_quotas (throttled_until)
    WHERE throttled_until IS NOT NULL;

-- ── 4. the runtime health ledger ───────────────────────────────────────────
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
CREATE INDEX IF NOT EXISTS idx_ai_provider_health_status ON ai_provider_health (status);

-- ── 5. the two new wire formats ────────────────────────────────────────────
-- Cohere (api.cohere.com/v2) and Cloudflare Workers AI
-- (api.cloudflare.com/client/v4/accounts/{acct}/ai/run/{model}) do not speak
-- the OpenAI dialect, so they need their own api_format — that is what
-- api/lib/free-pools-adapters.js keys off.
--
-- ⚠ CARRY THE FULL VOCABULARY FORWARD. An open vocabulary is how 'warn'
-- and 'warning' become two series that never join (the 017/031/037 lesson).
-- The list below is the old one PLUS the two new values — nothing dropped.
ALTER TABLE ai_providers DROP CONSTRAINT IF EXISTS ai_providers_api_format_check;
ALTER TABLE ai_providers ADD CONSTRAINT ai_providers_api_format_check CHECK (api_format IN (
    'openai', 'anthropic', 'google', 'custom', 'cohere', 'cloudflare'
));

-- ── 6. the new provider rows ───────────────────────────────────────────────
-- The pools that were NOT already rows in ai_providers. The ones that were
-- (google, groq, openrouter, mistral, qwen) keep their existing rows.
--
-- default_endpoint carries the FULL chat template with {model}, because the
-- router substitutes it per request. Cloudflare additionally needs
-- {account_id}, which the gateway fills from CLOUDFLARE_ACCOUNT_ID.
--
-- cost_in/out_per_mtok are 0: these are FREE tiers. The paid price of the
-- same company stays on its own row — a free tier and a paid tier are
-- different products, and the cost factor must see the free one as free.
INSERT INTO ai_providers (name, display_name, api_format, default_endpoint, is_cloud, requires_endpoint, is_active, cost_in_per_mtok, cost_out_per_mtok)
VALUES
    ('nvidia',         'NVIDIA NIM',            'openai',    'https://integrate.api.nvidia.com/v1/chat/completions', TRUE, FALSE, TRUE, 0, 0),
    ('huggingface',    'Hugging Face',          'openai',    'https://router.huggingface.co/v1/chat/completions',     TRUE, FALSE, TRUE, 0, 0),
    ('github_models',  'GitHub Models',         'openai',    'https://models.github.ai/inference/chat/completions',     TRUE, FALSE, TRUE, 0, 0),
    ('cerebras',       'Cerebras',              'openai',    'https://api.cerebras.ai/v1/chat/completions',            TRUE, FALSE, TRUE, 0, 0),
    ('cloudflare',     'Cloudflare Workers AI', 'cloudflare','https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{model}', TRUE, FALSE, TRUE, 0, 0),
    ('cohere',         'Cohere',                'cohere',    'https://api.cohere.com/v2/chat',                        TRUE, FALSE, TRUE, 0, 0),
    ('pollinations',   'Pollinations AI',       'openai',    'https://text.pollinations.ai/openai/chat/completions',  TRUE, FALSE, TRUE, 0, 0),
    ('siliconflow',    'SiliconFlow',           'openai',    'https://api.siliconflow.cn/v1/chat/completions',        TRUE, FALSE, TRUE, 0, 0),
    ('runcrate',       'Runcrate',              'openai',    'https://api.runcrate.ai/v1/chat/completions',           TRUE, FALSE, TRUE, 0, 0)
ON CONFLICT (name) DO NOTHING;

-- ── 7. the registry models, seeded from the code registry ───────────────────
-- The rows below are the api/lib/free-pools.js registry. A drift test
-- (tests/test_free_pools.py) re-derives this list from the code and fails
-- when the two disagree — so this section can never rot in silence.
INSERT INTO ai_models (id, provider_id, model_id, display_name, context_length, max_output_tokens, access_type, privacy_tier, license, quality, source)
VALUES
    ('google:gemini-2.0-flash',            'google',         'gemini-2.0-flash',            'Gemini 2.0 Flash',            1048576, 8192,  'free', 'opt_in', 'google-terms', 8, 'registry'),
    ('google:gemini-2.0-flash-lite',       'google',         'gemini-2.0-flash-lite',       'Gemini 2.0 Flash Lite',       1048576, 8192,  'free', 'opt_in', 'google-terms', 7, 'registry'),
    ('google:gemini-1.5-flash',            'google',         'gemini-1.5-flash',            'Gemini 1.5 Flash',            1048576, 8192,  'free', 'opt_in', 'google-terms', 7, 'registry'),
    ('google:gemini-1.5-pro',              'google',         'gemini-1.5-pro',              'Gemini 1.5 Pro',              2097152, 8192,  'free', 'opt_in', 'google-terms', 10,'registry'),
    ('groq:llama-3.3-70b-versatile',       'groq',           'llama-3.3-70b-versatile',     'Llama 3.3 70B Versatile',     131072,  32768, 'free', 'opt_in', 'llama3.3',    8, 'registry'),
    ('groq:llama-3.1-8b-instant',          'groq',           'llama-3.1-8b-instant',        'Llama 3.1 8B Instant',        131072,  8192,  'free', 'opt_in', 'llama3.1',    6, 'registry'),
    ('groq:mixtral-8x7b-32768',            'groq',           'mixtral-8x7b-32768',          'Mixtral 8x7B',                32768,   32768, 'free', 'opt_in', 'apache-2.0',  7, 'registry'),
    ('groq:gemma2-9b-it',                  'groq',           'gemma2-9b-it',                'Gemma 2 9B',                  8192,    8192,  'free', 'opt_in', 'gemma',       5, 'registry'),
    ('groq:openai/gpt-oss-120b',           'groq',           'openai/gpt-oss-120b',         'GPT-OSS 120B',                131072,  32768, 'free', 'opt_in', 'apache-2.0',  8, 'registry'),
    ('openrouter:google/gemma-4-31b-it:free',            'openrouter', 'google/gemma-4-31b-it:free',            'Gemma 4 31B (free)',            262144, 8192, 'free', 'opt_in', 'gemma',      7, 'registry'),
    ('openrouter:google/gemma-4-26b-a4b-it:free',        'openrouter', 'google/gemma-4-26b-a4b-it:free',        'Gemma 4 26B-A4B (free)',        262144, 8192, 'free', 'opt_in', 'gemma',      7, 'registry'),
    ('openrouter:nvidia/nemotron-3.5-lightning:free',    'openrouter', 'nvidia/nemotron-3.5-lightning:free',    'Nemotron 3.5 Lightning (free)', 1048576, 8192,'free', 'opt_in', 'nvidia',     8, 'registry'),
    ('openrouter:nvidia/nemotron-3.5-super-vl:free',      'openrouter', 'nvidia/nemotron-3.5-super-vl:free',      'Nemotron 3.5 Super VL (free)',   1048576, 8192,'free', 'opt_in', 'nvidia',     8, 'registry'),
    ('openrouter:nvidia/nemotron-3-ultra-550b-a55b:free','openrouter', 'nvidia/nemotron-3-ultra-550b-a55b:free','Nemotron 3 Ultra 550B (free)',   1048576, 8192,'free', 'opt_in', 'nvidia',     9, 'registry'),
    ('openrouter:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', 'openrouter', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', 'Nemotron 3 Nano Omni (free)', 262144, 8192,'free','opt_in','nvidia', 7,'registry'),
    ('openrouter:liquid/lfm-3-1.7b:free',                'openrouter', 'liquid/lfm-3-1.7b:free',                'Liquid LFM 3 1.7B (free)',       262144, 8192, 'free', 'opt_in', 'liquid',     4, 'registry'),
    ('openrouter:baidu/ernie-5.5-flash-preview:free',    'openrouter', 'baidu/ernie-5.5-flash-preview:free',    'ERNIE 5.5 Flash (free)',        1024000, 8192, 'free', 'opt_in', 'baidu',      6, 'registry'),
    ('openrouter:particle-ai/particle-1:free',           'openrouter', 'particle-ai/particle-1:free',           'Particle 1 (free)',             1048576, 8192, 'free', 'opt_in', 'particle',   6, 'registry'),
    ('openrouter:recursive/flint-v1.0:free',             'openrouter', 'recursive/flint-v1.0:free',             'Flint v10 (free)',              262144,  8192, 'free', 'opt_in', 'recursive',  6, 'registry'),
    ('nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b', 'nvidia', 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'Nemotron 3.5 Super VL 120B', 262144, 8192, 'free', 'opt_in', 'nvidia', 9, 'registry'),
    ('nvidia:nvidia/nemotron-3.5-lightning-30b-a3b', 'nvidia', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'Nemotron 3.5 Lightning 30B', 262144, 8192, 'free', 'opt_in', 'nvidia', 8, 'registry'),
    ('nvidia:nvidia/nemotron-3.5-bolt-e4b',          'nvidia', 'nvidia/nemotron-3.5-bolt-e4b',          'Nemotron 3.5 Bolt',        131072, 8192, 'free', 'opt_in', 'nvidia', 7, 'registry'),
    ('nvidia:nvidia/nemotron-3-ultra-550b-a55b',      'nvidia', 'nvidia/nemotron-3-ultra-550b-a55b',      'Nemotron 3 Ultra 550B',     262144, 8192, 'free', 'opt_in', 'nvidia', 9, 'registry'),
    ('nvidia:nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'nvidia', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'Nemotron 3 Nano Omni 30B', 131072, 8192, 'free', 'opt_in', 'nvidia', 7, 'registry'),
    ('nvidia:google/gemma-3-12b-it',                  'nvidia', 'google/gemma-3-12b-it',                  'Gemma 3 12B',              131072, 8192, 'free', 'opt_in', 'gemma',  6, 'registry'),
    ('nvidia:google/gemma-3-4b-it',                   'nvidia', 'google/gemma-3-4b-it',                   'Gemma 3 4B',               131072, 8192, 'free', 'opt_in', 'gemma',  5, 'registry'),
    ('nvidia:moonshotai/kimi-k3.1-pro',               'nvidia', 'moonshotai/kimi-k3.1-pro',               'Kimi K3.1 Pro',            1048576, 8192, 'free', 'opt_in', 'moonshot', 9, 'registry'),
    ('nvidia:z-ai/glm-5.3-flash',                     'nvidia', 'z-ai/glm-5.3-flash',                     'GLM 5.3 Flash',            131072, 8192, 'free', 'opt_in', 'zai',     8, 'registry'),
    ('nvidia:mistralai/mistral-large-4-1t-a52b',      'nvidia', 'mistralai/mistral-large-4-1t-a52b',      'Mistral Large 4 1T',       131072, 8192, 'free', 'opt_in', 'mistral', 9, 'registry'),
    ('nvidia:nvidia/riva-translate-4b-instruct-v2',   'nvidia', 'nvidia/riva-translate-4b-instruct-v2',   'Riva Translate 4B',         8192, 8192, 'free', 'opt_in', 'nvidia', 5, 'registry'),
    ('huggingface:deepseek-ai/DeepSeek-V3-0324',      'huggingface', 'deepseek-ai/DeepSeek-V3-0324',      'DeepSeek V3 (HF router)',      163840, 8192, 'trial', 'opt_in', 'mit',        9, 'registry'),
    ('huggingface:Qwen/Qwen3-235B-A22B-Instruct-2507','huggingface', 'Qwen/Qwen3-235B-A22B-Instruct-2507','Qwen3 235B-A22B (HF router)', 262144, 8192, 'trial', 'opt_in', 'apache-2.0', 9, 'registry'),
    ('huggingface:meta-llama/Llama-3.3-70B-Instruct', 'huggingface', 'meta-llama/Llama-3.3-70B-Instruct', 'Llama 3.3 70B (HF router)',    131072, 8192, 'trial', 'opt_in', 'llama3.3',   8, 'registry'),
    ('huggingface:google/gemma-3-27b-it',             'huggingface', 'google/gemma-3-27b-it',             'Gemma 3 27B (HF router)',      131072, 8192, 'trial', 'opt_in', 'gemma',      7, 'registry'),
    ('huggingface:BAAI/bge-m3',                       'huggingface', 'BAAI/bge-m3',                       'BGE-M3 (HF router, embeddings)',8192,   0,    'trial', 'opt_in', 'mit',         0, 'registry'),
    ('huggingface:openai/whisper-large-v3',           'huggingface', 'openai/whisper-large-v3',           'Whisper Large v3 (HF router)', 0,      0,    'trial', 'opt_in', 'apache-2.0', 0, 'registry'),
    ('github_models:openai/gpt-4.1',                  'github_models', 'openai/gpt-4.1',                  'GPT-4.1 (GitHub Models)',      1048576, 32768,'free', 'opt_in', 'github-terms', 10,'registry'),
    ('github_models:openai/gpt-4o-mini',              'github_models', 'openai/gpt-4o-mini',              'GPT-4o mini (GitHub Models)',  128000, 16384,'free', 'opt_in', 'github-terms', 8, 'registry'),
    ('github_models:meta/Llama-3.3-70B-Instruct',     'github_models', 'meta/Llama-3.3-70B-Instruct',     'Llama 3.3 70B (GitHub Models)',131072, 8192, 'free', 'opt_in', 'llama3.3',    8, 'registry'),
    ('github_models:mistral-ai/Ministral-3B-Reasoning','github_models','mistral-ai/Ministral-3B-Reasoning','Ministral 3B (GitHub Models)',131072, 8192, 'free','opt_in','mistral',  5, 'registry'),
    ('github_models:microsoft/Phi-4-mini-instruct',   'github_models', 'microsoft/Phi-4-mini-instruct',   'Phi-4 mini (GitHub Models)',  131072, 8192, 'free', 'opt_in', 'mit',         5, 'registry'),
    ('cerebras:llama3.1-8b',                          'cerebras', 'llama3.1-8b',                          'Llama 3.1 8B (Cerebras)',      32768,  8192, 'free', 'opt_in', 'llama3.1',  6, 'registry'),
    ('cerebras:llama-3.3-70b',                        'cerebras', 'llama-3.3-70b',                        'Llama 3.3 70B (Cerebras)',     65536,  8192, 'free', 'opt_in', 'llama3.3',  8, 'registry'),
    ('cerebras:qwen-3-235b-a22b-instruct-2507',       'cerebras', 'qwen-3-235b-a22b-instruct-2507',       'Qwen3 235B-A22B (Cerebras)',   65536,  8192, 'free', 'opt_in', 'apache-2.0',9, 'registry'),
    ('cerebras:gpt-oss-120b',                         'cerebras', 'gpt-oss-120b',                         'GPT-OSS 120B (Cerebras)',      65536,  8192, 'free', 'opt_in', 'apache-2.0',8, 'registry'),
    ('mistral:mistral-large-latest',                  'mistral', 'mistral-large-latest',                  'Mistral Large (latest)',      131072, 8192, 'trial', 'opt_in', 'mistral',    9, 'registry'),
    ('mistral:mistral-small-latest',                  'mistral', 'mistral-small-latest',                  'Mistral Small (latest)',      131072, 8192, 'trial', 'opt_in', 'mistral',    7, 'registry'),
    ('mistral:codestral-latest',                      'mistral', 'codestral-latest',                      'Codestral (latest)',          262144, 8192, 'trial', 'opt_in', 'mistral',    8, 'registry'),
    ('mistral:ministral-8b-latest',                   'mistral', 'ministral-8b-latest',                   'Ministral 8B',                131072, 8192, 'trial', 'opt_in', 'mistral',    6, 'registry'),
    ('mistral:pixtral-12b-latest',                    'mistral', 'pixtral-12b-latest',                    'Pixtral 12B',                 131072, 8192, 'trial', 'opt_in', 'mistral',    6, 'registry'),
    ('qwen:qwen-max',                                 'qwen', 'qwen-max',                                 'Qwen Max',                    32768,  8192, 'free', 'opt_in', 'apache-2.0',9, 'registry'),
    ('qwen:qwen-plus',                                'qwen', 'qwen-plus',                                'Qwen Plus',                   131072, 8192, 'free', 'opt_in', 'apache-2.0',8, 'registry'),
    ('qwen:qwen-turbo',                               'qwen', 'qwen-turbo',                               'Qwen Turbo',                  1000000,8192, 'free', 'opt_in', 'apache-2.0',7, 'registry'),
    ('qwen:qwen-vl-max',                              'qwen', 'qwen-vl-max',                              'Qwen VL Max',                 32768,  8192, 'free', 'opt_in', 'apache-2.0',8, 'registry'),
    ('qwen:qwen3-coder-plus',                         'qwen', 'qwen3-coder-plus',                         'Qwen3 Coder Plus',            131072, 8192, 'free', 'opt_in', 'apache-2.0',9, 'registry'),
    ('cloudflare:@cf/meta/llama-3.1-8b-instruct',     'cloudflare', '@cf/meta/llama-3.1-8b-instruct',     'Llama 3.1 8B (Workers AI)',    8192, 4096, 'free', 'opt_in', 'llama3.1',  6, 'registry'),
    ('cloudflare:@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'cloudflare', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', 'Llama 3.3 70B (Workers AI)', 8192, 4096, 'free', 'opt_in', 'llama3.3', 8, 'registry'),
    ('cloudflare:@cf/meta/llama-4-scout-17b-16e-instruct', 'cloudflare', '@cf/meta/llama-4-scout-17b-16e-instruct', 'Llama 4 Scout 17B (Workers AI)', 8192, 4096, 'free', 'opt_in', 'llama4', 7, 'registry'),
    ('cloudflare:@cf/baai/bge-large-en-v1.5',         'cloudflare', '@cf/baai/bge-large-en-v1.5',         'BGE Large EN (Workers AI, embeddings)', 512, 0, 'free', 'opt_in', 'mit', 0, 'registry'),
    ('cloudflare:@cf/openai/whisper',                 'cloudflare', '@cf/openai/whisper',                 'Whisper (Workers AI)',        0,     0,    'free', 'opt_in', 'apache-2.0',0, 'registry'),
    ('cohere:command-a-03-2025',                      'cohere', 'command-a-03-2025',                      'Command A (Cohere)',          256000, 8192, 'trial', 'opt_in', 'cohere',   9, 'registry'),
    ('cohere:command-r-plus-08-2024',                 'cohere', 'command-r-plus-08-2024',                 'Command R+ (Cohere RAG)',     128000, 4096, 'trial', 'opt_in', 'cohere',   8, 'registry'),
    ('cohere:embed-english-v3.0',                     'cohere', 'embed-english-v3.0',                     'Embed English v3',            512,    0,    'trial', 'opt_in', 'cohere',   0, 'registry'),
    ('cohere:embed-multilingual-v3.0',                'cohere', 'embed-multilingual-v3.0',                'Embed Multilingual v3',       512,    0,    'trial', 'opt_in', 'cohere',   0, 'registry'),
    ('cohere:rerank-v3.5',                            'cohere', 'rerank-v3.5',                            'Rerank v3.5',                 4096,   0,    'trial', 'opt_in', 'cohere',   0, 'registry'),
    ('pollinations:openai-fast',                      'pollinations', 'openai-fast',                      'Pollinations fast',            8192, 4096, 'free', 'permissive', 'community', 5, 'registry'),
    ('pollinations:openai',                           'pollinations', 'openai',                           'Pollinations openai',         8192, 4096, 'free', 'permissive', 'community', 6, 'registry'),
    ('siliconflow:Qwen/Qwen3-8B',                     'siliconflow', 'Qwen/Qwen3-8B',                     'Qwen3 8B (SiliconFlow)',      32768, 8192, 'free', 'opt_in', 'apache-2.0', 6, 'registry'),
    ('siliconflow:deepseek-ai/DeepSeek-V3',           'siliconflow', 'deepseek-ai/DeepSeek-V3',           'DeepSeek V3 (SiliconFlow)',   65536, 8192, 'free', 'opt_in', 'mit',        9, 'registry'),
    ('siliconflow:THUDM/glm-4-9b-chat',               'siliconflow', 'THUDM/glm-4-9b-chat',               'GLM 4 9B (SiliconFlow)',      32768, 4096, 'free', 'opt_in', 'glm',        5, 'registry'),
    ('runcrate:Qwen/Qwen3.5-27B',                     'runcrate', 'Qwen/Qwen3.5-27B',                     'Qwen3.5 27B (Runcrate)',      262144, 81920,'trial', 'opt_in', 'apache-2.0', 8, 'registry'),
    ('runcrate:deepseek-ai/DeepSeek-R1-0528',         'runcrate', 'deepseek-ai/DeepSeek-R1-0528',         'DeepSeek R1 (Runcrate)',      163840, 8192, 'trial', 'opt_in', 'mit',        9, 'registry'),
    ('runcrate:meta-llama/Llama-3.3-70B-Instruct-Turbo','runcrate', 'meta-llama/Llama-3.3-70B-Instruct-Turbo','Llama 3.3 70B Turbo (Runcrate)',131072,8192,'trial','opt_in','llama3.3', 8, 'registry')
ON CONFLICT (id) DO NOTHING;

-- ── 8. the capabilities of those models ─────────────────────────────────────
INSERT INTO ai_model_capabilities (model_id, capability, modality)
VALUES
    ('google:gemini-2.0-flash', 'vision', 'image'),
    ('google:gemini-2.0-flash', 'tools', 'text'),
    ('google:gemini-1.5-pro', 'vision', 'image'),
    ('google:gemini-1.5-pro', 'tools', 'text'),
    ('groq:llama-3.3-70b-versatile', 'tools', 'text'),
    ('groq:openai/gpt-oss-120b', 'tools', 'text'),
    ('openrouter:nvidia/nemotron-3.5-super-vl:free', 'vision', 'image'),
    ('openrouter:nvidia/nemotron-3.5-super-vl:free', 'tools', 'text'),
    ('nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b', 'vision', 'image'),
    ('nvidia:nvidia/nemotron-3.5-super-vl-120b-a12b', 'tools', 'text'),
    ('nvidia:moonshotai/kimi-k3.1-pro', 'vision', 'image'),
    ('nvidia:moonshotai/kimi-k3.1-pro', 'tools', 'text'),
    ('github_models:openai/gpt-4.1', 'vision', 'image'),
    ('github_models:openai/gpt-4.1', 'tools', 'text'),
    ('github_models:openai/gpt-4o-mini', 'vision', 'image'),
    ('cohere:command-a-03-2025', 'tools', 'text'),
    ('cohere:embed-english-v3.0', 'embeddings', 'embedding'),
    ('cohere:embed-multilingual-v3.0', 'embeddings', 'embedding'),
    ('cohere:rerank-v3.5', 'rerank', 'rerank'),
    ('huggingface:BAAI/bge-m3', 'embeddings', 'embedding'),
    ('huggingface:openai/whisper-large-v3', 'speech-to-text', 'audio'),
    ('cloudflare:@cf/baai/bge-large-en-v1.5', 'embeddings', 'embedding'),
    ('cloudflare:@cf/openai/whisper', 'speech-to-text', 'audio'),
    ('mistral:pixtral-12b-latest', 'vision', 'image'),
    ('qwen:qwen-vl-max', 'vision', 'image')
ON CONFLICT (model_id, capability, modality) DO NOTHING;
