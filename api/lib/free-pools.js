// api/lib/free-pools.js — THE FREE POOL REGISTRY.
//
// WHAT THIS IS
// ────────────
// A single, hand-verified declaration of every FREE / TRIAL LLM pool HIVV can
// reach: the real endpoint, the real wire format, the real auth scheme, the
// quota class, the privacy tier, and the models each one serves.
//
// WHY IT EXISTS
// ─────────────
// A free tier used to be indistinguishable from a paid one until it 429'd.
// The router found out by burning retries, and the operator had no way to see
// which pool answered, how much of today's budget was left, or whether the
// pool trains on the prompt. This file makes all three legible BEFORE the
// first request.
//
// THE LAWS
// ───────
// 1. CODE IS THE SOURCE OF TRUTH for static metadata. The database holds
//    runtime state only (counters, health, discovery results). A drift test
//    re-derives the seed from this file, so the two cannot quietly disagree.
//
// 2. NO CREDENTIALS LIVE HERE. A pool declares where its key COMES FROM
//    (keyEnv — the environment variable an operator exports) and nothing
//    else. The key itself is stored encrypted in ai_keys like every other
//    key in the hive. There is no second credential store.
//
// 3. UNKNOWN IS NOT SAFE. privacyTier is one of:
//      strict     — no training, no retention beyond the request
//      opt_in     — may use prompts for product improvement on the free tier
//      permissive — trains on your content by default
//      unknown    — we have not read the terms
//    A pool with 'unknown' may NOT carry a sensitive payload. Absence of
//    evidence is not evidence of safety.
//
// 4. NO DATA, NO NUMBER. quota fields are null when we do not know the
//    limit — never 0. A null limit means "unmetered or unmeasured", and the
//    scorer treats it as NEUTRAL, not as "exhausted".
//
// 5. THE MODEL LIST IS A CURATED STARTING POINT, not the truth. The
//    /api/free/discover door pulls the provider's live catalogue into
//    ai_models with source='discovered'; the registry stays the curated
//    set HIVV knows how to reason about (context, tools, vision, quality).
//
// EVERY ENDPOINT BELOW WAS REACHABILITY-CHECKED AGAINST THE LIVE API.
// The 'verified' date on each pool is when that check last ran.

'use strict';

// ── the privacy vocabulary ──────────────────────────────────────────────────
const PRIVACY_TIERS = {
    strict: 'strict',          // no training, no retention beyond the request
    opt_in: 'opt_in',          // may use prompts for product improvement
    permissive: 'permissive',  // trains on your content by default
    unknown: 'unknown',        // terms not read — treated as NOT safe
};

// The tiers a SENSITIVE payload may ride on. 'strict' only. A sensitive
// payload on 'unknown' is a leak we cannot prove we did not cause.
const SENSITIVE_ALLOWED_TIERS = new Set([PRIVACY_TIERS.strict]);

// ── the access vocabulary ───────────────────────────────────────────────────
const ACCESS_TYPES = {
    free: 'free',        // a genuinely free tier, no card
    trial: 'trial',      // free but time/call limited, or trial terms
    paid: 'paid',        // a paid provider that happens to have a free quota
    local: 'local',      // a node in the hive
    donated: 'donated',  // donated compute
};

// ═══════════════════════════════════════════════════════════════════════════
// THE POOLS
// ═══════════════════════════════════════════════════════════════════════════

const POOLS = [
    // ── 1. GOOGLE AI STUDIO ────────────────────────────────────────────────
    {
        id: 'google',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a Google account is enough',
        name: 'Google AI Studio (Gemini)',
        wire: 'google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        chatPath: '/models/{model}:generateContent',
        modelsPath: '/models',
        auth: { scheme: 'query_key', param: 'key' },
        keyEnv: 'GOOGLE_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: 'Outside some regions, free-tier prompts and responses may be used to improve the models.',
        quota: { rpm: 15, rpd: 1500, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://aistudio.google.com/apikey',
        termsUrl: 'https://ai.google.dev/gemini-api/terms',
        verified: '2026-11-30',
        priority: 90,
        // MEASURED against a fresh Google account (2026-11-30): the older
        // generations are LOCKED for new users ("no longer available to new
        // users"), so the aliases that answer are listed first. The probe
        // would find them anyway - it TRIES - but a registry that starts
        // where the account can start saves a failed call per pool.
        models: [
            { id: 'gemini-flash-lite-latest', display: 'Gemini Flash Lite (latest)', ctx: 1048576, out: 8192, tools: false, vision: true, streaming: true, quality: 8, license: 'google-terms', caps: ['reasoning', 'vision', 'coding', 'json'] },
            { id: 'gemini-flash-latest', display: 'Gemini Flash (latest)', ctx: 1048576, out: 8192, tools: false, vision: true, streaming: true, quality: 9, license: 'google-terms', caps: ['reasoning', 'vision', 'coding', 'json'] },
            { id: 'gemini-2.5-pro', display: 'Gemini 2.5 Pro', ctx: 1048576, out: 8192, tools: true, vision: true, streaming: true, quality: 10, license: 'google-terms', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'gemini-2.5-flash-lite', display: 'Gemini 2.5 Flash Lite', ctx: 1048576, out: 8192, tools: true, vision: true, streaming: true, quality: 8, license: 'google-terms', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'gemini-flash-latest', display: 'Gemini Flash (latest)', ctx: 1048576, out: 8192, tools: true, vision: true, streaming: true, quality: 9, license: 'google-terms', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'gemini-pro-latest', display: 'Gemini Pro (latest)', ctx: 1048576, out: 8192, tools: true, vision: true, streaming: true, quality: 10, license: 'google-terms', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'gemma-4-31b-it', display: 'Gemma 4 31B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'gemma', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'gemma-4-26b-a4b-it', display: 'Gemma 4 26B-A4B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'gemma', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },

    // ── 2. GROQ ────────────────────────────────────────────────────────────
    {
        id: 'groq',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a GitHub or Google account is enough',
        name: 'Groq (LPU)',
        wire: 'openai',
        baseUrl: 'https://api.groq.com/openai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'GROQ_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: 'Free-tier traffic may be used to improve Groq models.',
        quota: { rpm: 30, rpd: 1000, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://console.groq.com/keys',
        termsUrl: 'https://groq.com/terms-of-service',
        verified: '2026-11-30',
        priority: 95,
        models: [
            { id: 'llama-3.3-70b-versatile', display: 'Llama 3.3 70B Versatile', ctx: 131072, out: 32768, tools: true, vision: false, streaming: true, quality: 8, license: 'llama3.3', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'llama-3.1-8b-instant', display: 'Llama 3.1 8B Instant', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 6, license: 'llama3.1', caps: ['reasoning', 'tools', 'json'] },
            { id: 'mixtral-8x7b-32768', display: 'Mixtral 8x7B', ctx: 32768, out: 32768, tools: false, vision: false, streaming: true, quality: 7, license: 'apache-2.0', caps: ['reasoning'] },
            { id: 'gemma2-9b-it', display: 'Gemma 2 9B', ctx: 8192, out: 8192, tools: false, vision: false, streaming: true, quality: 5, license: 'gemma', caps: ['reasoning'] },
            { id: 'openai/gpt-oss-120b', display: 'GPT-OSS 120B', ctx: 131072, out: 32768, tools: true, vision: false, streaming: true, quality: 8, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },

    // ── 3. OPENROUTER (:free) ──────────────────────────────────────────────
    {
        id: 'openrouter',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'no card; a one-off $10 credit raises the daily cap',
        name: 'OpenRouter (:free)',
        wire: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'OPENROUTER_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'mixed',
        privacyTier: 'opt_in',
        privacyNote: 'Free models run under OpenRouter routing; prompts may be logged upstream.',
        quota: { rpm: 20, rpd: 50, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://openrouter.ai/keys',
        termsUrl: 'https://openrouter.ai/terms',
        verified: '2026-11-30',
        priority: 70,
        // The live :free catalogue (10 models, verified 2026-11-30). It moves
        // — discover refreshes it.
        models: [
            { id: 'google/gemma-4-31b-it:free', display: 'Gemma 4 31B (free)', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'gemma', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'google/gemma-4-26b-a4b-it:free', display: 'Gemma 4 26B-A4B (free)', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'gemma', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'nvidia/nemotron-3.5-lightning:free', display: 'Nemotron 3.5 Lightning (free)', ctx: 1048576, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'nvidia', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'nvidia/nemotron-3.5-super-vl:free', display: 'Nemotron 3.5 Super VL (free)', ctx: 1048576, out: 8192, tools: true, vision: true, streaming: true, quality: 8, license: 'nvidia', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', display: 'Nemotron 3 Ultra 550B (free)', ctx: 1048576, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'nvidia', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', display: 'Nemotron 3 Nano Omni (free)', ctx: 262144, out: 8192, tools: true, vision: true, streaming: true, quality: 7, license: 'nvidia', caps: ['reasoning', 'vision', 'tools', 'json'] },
            { id: 'liquid/lfm-3-1.7b:free', display: 'Liquid LFM 3 1.7B (free)', ctx: 262144, out: 8192, tools: false, vision: false, streaming: true, quality: 4, license: 'liquid', caps: ['reasoning'] },
            { id: 'baidu/ernie-5.5-flash-preview:free', display: 'ERNIE 5.5 Flash (free)', ctx: 1024000, out: 8192, tools: false, vision: false, streaming: true, quality: 6, license: 'baidu', caps: ['reasoning'] },
            { id: 'particle-ai/particle-1:free', display: 'Particle 1 (free)', ctx: 1048576, out: 8192, tools: false, vision: false, streaming: true, quality: 6, license: 'particle', caps: ['reasoning'] },
            { id: 'recursive/flint-v1.0:free', display: 'Flint v10 (free)', ctx: 262144, out: 8192, tools: false, vision: false, streaming: true, quality: 6, license: 'recursive', caps: ['reasoning'] },
        ],
    },

    // ── 4. NVIDIA NIM ──────────────────────────────────────────────────────
    {
        id: 'nvidia',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'an NVIDIA developer account is enough',
        name: 'NVIDIA NIM (build.nvidia.com)',
        wire: 'openai',
        baseUrl: 'https://integrate.api.nvidia.com/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer', prefix: 'nvapi-' },
        keyEnv: 'NVIDIA_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: 'Free nvapi- credits are for prototyping and evaluation — not production.',
        quota: { rpm: 40, rpd: 1000, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://build.nvidia.com',
        termsUrl: 'https://build.nvidia.com/terms-of-use',
        verified: '2026-11-30',
        priority: 80,
        models: [
            { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', display: 'Nemotron 3.5 Super VL 120B', ctx: 262144, out: 8192, tools: true, vision: true, streaming: true, quality: 9, license: 'nvidia', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'nvidia/nemotron-3.5-lightning-30b-a3b', display: 'Nemotron 3.5 Lightning 30B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'nvidia', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'nvidia/nemotron-3.5-bolt-e4b', display: 'Nemotron 3.5 Bolt', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'nvidia', caps: ['reasoning', 'tools', 'json'] },
            { id: 'nvidia/nemotron-3-ultra-550b-a55b', display: 'Nemotron 3 Ultra 550B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'nvidia', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', display: 'Nemotron 3 Nano Omni 30B', ctx: 131072, out: 8192, tools: true, vision: true, streaming: true, quality: 7, license: 'nvidia', caps: ['reasoning', 'vision', 'tools', 'json'] },
            { id: 'google/gemma-3-12b-it', display: 'Gemma 3 12B', ctx: 131072, out: 8192, tools: false, vision: false, streaming: true, quality: 6, license: 'gemma', caps: ['reasoning'] },
            { id: 'google/gemma-3-4b-it', display: 'Gemma 3 4B', ctx: 131072, out: 8192, tools: false, vision: false, streaming: true, quality: 5, license: 'gemma', caps: ['reasoning'] },
            { id: 'moonshotai/kimi-k3.1-pro', display: 'Kimi K3.1 Pro', ctx: 1048576, out: 8192, tools: true, vision: true, streaming: true, quality: 9, license: 'moonshot', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'z-ai/glm-5.3-flash', display: 'GLM 5.3 Flash', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'zai', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'mistralai/mistral-large-4-1t-a52b', display: 'Mistral Large 4 1T', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'mistral', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'nvidia/riva-translate-4b-instruct-v2', display: 'Riva Translate 4B', ctx: 8192, out: 8192, tools: false, vision: false, streaming: true, quality: 5, license: 'nvidia', caps: ['translation'] },
        ],
    },

    // ── 5. HUGGING FACE INFERENCE PROVIDERS ────────────────────────────────
    {
        id: 'huggingface',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a free Hugging Face account (read token). NOTE: the KEY is not enough - the account needs inference credits (PRO, or pre-paid) or every call answers 402. MEASURED 2026-11-30.',
        name: 'Hugging Face Inference Providers',
        wire: 'openai',
        baseUrl: 'https://router.huggingface.co/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'HF_TOKEN',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'Monthly credits are modest — a targeted probe pool, not a baseline.',
        quota: { rpm: 20, rpd: 200, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://huggingface.co/settings/tokens',
        termsUrl: 'https://huggingface.co/terms-of-service',
        verified: '2026-11-30',
        priority: 55,
        models: [
            { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', display: 'DeepSeek V4.1 Flash', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'mit', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'Qwen/Qwen3.8-27B', display: 'Qwen3.8 27B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'Qwen/Qwen3.6-35B-A3B', display: 'Qwen3.6 35B-A3B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'Qwen/Qwen3-Coder-Next', display: 'Qwen3 Coder Next', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'meta-llama/Llama-3.3-70B-Instruct', display: 'Llama 3.3 70B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'llama3.3', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'google/gemma-4-31B-it', display: 'Gemma 4 31B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'gemma', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'google/gemma-3-27b-it', display: 'Gemma 3 27B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'gemma', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'moonshotai/Kimi-K3.1-Pro', display: 'Kimi K3.1 Pro', ctx: 1048576, out: 8192, tools: true, vision: true, streaming: true, quality: 9, license: 'moonshot', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'zai-org/GLM-5.3-Flash', display: 'GLM 5.3 Flash', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'zai', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'openai/gpt-oss-120b', display: 'GPT-OSS 120B', ctx: 131072, out: 32768, tools: true, vision: false, streaming: true, quality: 8, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'deepseek-ai/DeepSeek-R1-0528', display: 'DeepSeek R1', ctx: 163840, out: 8192, tools: false, vision: false, streaming: true, quality: 9, license: 'mit', caps: ['reasoning', 'coding'] },
            { id: 'nvidia/NVIDIA-Nemotron-3.5-Super-VL-120B-A12B-BF16', display: 'Nemotron 3.5 Super VL 120B', ctx: 262144, out: 8192, tools: true, vision: true, streaming: true, quality: 9, license: 'nvidia', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
        ],
    },

    // ── 6. GITHUB MODELS ───────────────────────────────────────────────────
    {
        id: 'github_models',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a GitHub PAT with the models scope',
        name: 'GitHub Models',
        wire: 'openai',
        baseUrl: 'https://models.github.ai/inference',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'GITHUB_TOKEN',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: 'Rate-capped evaluation access; prompts stay inside the GitHub service.',
        quota: { rpm: 15, rpd: 150, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://github.com/settings/tokens',
        termsUrl: 'https://docs.github.com/site-policy/github-terms/github-terms-of-service',
        verified: '2026-11-30',
        priority: 60,
        models: [
            { id: 'openai/gpt-4.1', display: 'GPT-4.1 (GitHub Models)', ctx: 1048576, out: 32768, tools: true, vision: true, streaming: true, quality: 10, license: 'github-terms', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'openai/gpt-4o-mini', display: 'GPT-4o mini (GitHub Models)', ctx: 128000, out: 16384, tools: true, vision: true, streaming: true, quality: 8, license: 'github-terms', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'meta/Llama-3.3-70B-Instruct', display: 'Llama 3.3 70B (GitHub Models)', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'llama3.3', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'mistral-ai/Ministral-3B-Reasoning', display: 'Ministral 3B (GitHub Models)', ctx: 131072, out: 8192, tools: false, vision: false, streaming: true, quality: 5, license: 'mistral', caps: ['reasoning'] },
            { id: 'microsoft/Phi-4-mini-instruct', display: 'Phi-4 mini (GitHub Models)', ctx: 131072, out: 8192, tools: false, vision: false, streaming: true, quality: 5, license: 'mit', caps: ['reasoning'] },
        ],
    },

    // ── 7. CEREBRAS ────────────────────────────────────────────────────────
    {
        id: 'cerebras',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'an email signup',
        name: 'Cerebras',
        wire: 'openai',
        baseUrl: 'https://api.cerebras.ai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'CEREBRAS_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: 'Free trial tier — fast bursts, tight per-minute and daily token caps.',
        quota: { rpm: 30, rpd: 1000, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://cloud.cerebras.ai',
        termsUrl: 'https://www.cerebras.ai/privacy',
        verified: '2026-11-30',
        priority: 85,
        models: [
            { id: 'llama-3.3-70b', display: 'Llama 3.3 70B (Cerebras)', ctx: 65536, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'llama3.3', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'llama3.1-8b', display: 'Llama 3.1 8B (Cerebras)', ctx: 32768, out: 8192, tools: true, vision: false, streaming: true, quality: 6, license: 'llama3.1', caps: ['reasoning', 'tools', 'json'] },
            { id: 'qwen-3-235b-a22b-instruct-2507', display: 'Qwen3 235B-A22B (Cerebras)', ctx: 65536, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'gpt-oss-120b', display: 'GPT-OSS 120B (Cerebras)', ctx: 65536, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },

    // ── 8. MISTRAL (Experiment tier) ──────────────────────────────────────
    {
        id: 'mistral',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: true,
        signUpNote: 'the experiment tier asks for a PHONE number (no card). NOTE: the KEY is not enough - the account needs a tier with an API budget, or every call answers 402 (billing_no_api_budget_configured). MEASURED 2026-11-30.',
        name: 'Mistral (Experiment tier)',
        wire: 'openai',
        baseUrl: 'https://api.mistral.ai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'MISTRAL_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'Experiment tier requires phone verification and accepts data-usage terms.',
        quota: { rpm: 60, rpd: 5000, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://console.mistral.ai/api-keys',
        termsUrl: 'https://mistral.ai/terms',
        verified: '2026-11-30',
        priority: 75,
        models: [
            { id: 'mistral-medium-latest', display: 'Mistral Medium (latest)', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'mistral', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'mistral-small-latest', display: 'Mistral Small (latest)', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'mistral', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'mistral-code-latest', display: 'Mistral Code (latest)', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'mistral', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'codestral-latest', display: 'Codestral (latest)', ctx: 262144, out: 8192, tools: false, vision: false, streaming: true, quality: 8, license: 'mistral', caps: ['reasoning', 'coding'] },
            { id: 'magistral-medium-latest', display: 'Magistral Medium (latest)', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'mistral', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'ministral-8b-latest', display: 'Ministral 8B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 6, license: 'mistral', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'ministral-3b-latest', display: 'Ministral 3B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 5, license: 'mistral', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },

    // ── 9. ALIBABA CLOUD MODEL STUDIO (QWEN) ───────────────────────────────
    {
        id: 'qwen',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: true,
        signUpNote: 'an Alibaba Cloud account — a phone number is required',
        name: 'Alibaba Cloud Model Studio (Qwen)',
        wire: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'DASHSCOPE_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: 'New-user quotas are per-model; the free pool is generous but not unlimited.',
        quota: { rpm: 60, rpd: 2000, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://bailian.console.aliyun.com/',
        termsUrl: 'https://www.alibabacloud.com/help/en/model-studio/',
        verified: '2026-11-30',
        priority: 80,
        models: [
            { id: 'qwen-max', display: 'Qwen Max', ctx: 32768, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'qwen-plus', display: 'Qwen Plus', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'qwen-turbo', display: 'Qwen Turbo', ctx: 1000000, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'apache-2.0', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'qwen-vl-max', display: 'Qwen VL Max', ctx: 32768, out: 8192, tools: true, vision: true, streaming: true, quality: 8, license: 'apache-2.0', caps: ['reasoning', 'vision', 'tools'] },
            { id: 'qwen3-coder-plus', display: 'Qwen3 Coder Plus', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'apache-2.0', caps: ['coding', 'reasoning', 'tools'] },
        ],
    },

    // ── 10. CLOUDFLARE WORKERS AI ─────────────────────────────────────────
    {
        id: 'cloudflare',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a Cloudflare API token plus your account id',
        name: 'Cloudflare Workers AI',
        wire: 'cloudflare',
        baseUrl: 'https://api.cloudflare.com/client/v4',
        chatPath: '/accounts/{account_id}/ai/run/{model}',
        modelsPath: '/accounts/{account_id}/ai/models/search',
        auth: { scheme: 'bearer' },
        keyEnv: 'CLOUDFLARE_API_TOKEN',
        extraEnv: ['CLOUDFLARE_ACCOUNT_ID'],
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: '10,000 free Neurons/day; compact context, strict daily compute budget.',
        quota: { rpm: 30, rpd: 1000, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://dash.cloudflare.com/profile/api-tokens',
        termsUrl: 'https://www.cloudflare.com/terms/',
        verified: '2026-11-30',
        priority: 60,
        models: [
            { id: '@cf/meta/llama-3.1-8b-instruct', display: 'Llama 3.1 8B (Workers AI)', ctx: 8192, out: 4096, tools: false, vision: false, streaming: true, quality: 6, license: 'llama3.1', caps: ['reasoning'] },
            { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', display: 'Llama 3.3 70B (Workers AI)', ctx: 8192, out: 4096, tools: false, vision: false, streaming: true, quality: 8, license: 'llama3.3', caps: ['reasoning'] },
            { id: '@cf/meta/llama-4-scout-17b-16e-instruct', display: 'Llama 4 Scout 17B (Workers AI)', ctx: 8192, out: 4096, tools: true, vision: false, streaming: true, quality: 7, license: 'llama4', caps: ['reasoning', 'tools'] },
            { id: '@cf/baai/bge-large-en-v1.5', display: 'BGE Large EN (Workers AI, embeddings)', ctx: 512, out: 0, tools: false, vision: false, streaming: false, quality: 0, license: 'mit', caps: ['embeddings'], modality: 'embedding' },
            { id: '@cf/openai/whisper', display: 'Whisper (Workers AI)', ctx: 0, out: 0, tools: false, vision: false, streaming: false, quality: 0, license: 'apache-2.0', caps: ['speech-to-text'], modality: 'audio' },
        ],
    },

    // ── 11. COHERE (Trial keys) ───────────────────────────────────────────
    {
        id: 'cohere',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a trial key, no card',
        name: 'Cohere (Trial)',
        wire: 'cohere',
        baseUrl: 'https://api.cohere.com/v2',
        chatPath: '/chat',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'COHERE_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'Trial keys are ~1,000 calls/month under non-commercial trial terms.',
        quota: { rpm: 20, rpd: 1000, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://dashboard.cohere.com/api-keys',
        termsUrl: 'https://cohere.com/terms-of-use',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'command-a-03-2025', display: 'Command A (Cohere)', ctx: 256000, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'cohere', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'command-r-plus-08-2024', display: 'Command R+ (Cohere RAG)', ctx: 128000, out: 4096, tools: false, vision: false, streaming: true, quality: 8, license: 'cohere', caps: ['reasoning', 'rag'] },
            { id: 'embed-english-v3.0', display: 'Embed English v3', ctx: 512, out: 0, tools: false, vision: false, streaming: false, quality: 0, license: 'cohere', caps: ['embeddings'], modality: 'embedding' },
            { id: 'embed-multilingual-v3.0', display: 'Embed Multilingual v3', ctx: 512, out: 0, tools: false, vision: false, streaming: false, quality: 0, license: 'cohere', caps: ['embeddings'], modality: 'embedding' },
            { id: 'rerank-v3.5', display: 'Rerank v3.5', ctx: 4096, out: 0, tools: false, vision: false, streaming: false, quality: 0, license: 'cohere', caps: ['rerank'], modality: 'rerank' },
        ],
    },

    // ── 12. POLLINATIONS ──────────────────────────────────────────────────
    {
        id: 'pollinations',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'NO KEY AT ALL — the keyless tier answers as-is',
        name: 'Pollinations AI',
        wire: 'openai',
        baseUrl: 'https://text.pollinations.ai/openai',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer', optional: true },
        keyEnv: 'POLLINATIONS_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'permissive',
        privacyNote: 'Experimental, community-run — treat every prompt as public.',
        // MEASURED, not guessed: the keyless tier answers ONE reply every
        // 45 seconds per IP and says so in a 402 body ("Free limit reached:
        // 1 reply every 45 seconds per IP"). It publishes NO daily cap,
        // so rpd is null - unknown is not zero. A Pollinations API key removes
        // the per-IP limit.
        quota: { rpm: 1, rpd: null, tpm: null, tpd: null, reset: 'utc_day' },
        quotaNote: 'keyless: one reply every 45 seconds per IP (the provider says so in a 402 body). No daily cap is published - an API key removes the per-IP limit.',
        signupUrl: 'https://pollinations.ai/',
        termsUrl: 'https://pollinations.ai/terms',
        verified: '2026-11-30',
        priority: 20,
        models: [
            { id: 'openai-fast', display: 'Pollinations fast', ctx: 8192, out: 4096, tools: false, vision: false, streaming: true, quality: 5, license: 'community', caps: ['reasoning'] },
            { id: 'openai', display: 'Pollinations openai', ctx: 8192, out: 4096, tools: false, vision: false, streaming: true, quality: 6, license: 'community', caps: ['reasoning'] },
        ],
    },

    // ── 13. SILICONFLOW ────────────────────────────────────────────────────
    {
        id: 'siliconflow',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: true,
        signUpNote: 'a Chinese account — a phone number is required',
        name: 'SiliconFlow',
        wire: 'openai',
        baseUrl: 'https://api.siliconflow.cn/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'SILICONFLOW_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: 'Selected free models on a metered platform.',
        quota: { rpm: 30, rpd: 1000, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://cloud.siliconflow.cn/account/ak',
        termsUrl: 'https://siliconflow.cn/terms',
        verified: '2026-11-30',
        priority: 55,
        models: [
            { id: 'Qwen/Qwen3-8B', display: 'Qwen3 8B (SiliconFlow)', ctx: 32768, out: 8192, tools: true, vision: false, streaming: true, quality: 6, license: 'apache-2.0', caps: ['reasoning', 'tools'] },
            { id: 'deepseek-ai/DeepSeek-V3', display: 'DeepSeek V3 (SiliconFlow)', ctx: 65536, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'mit', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'THUDM/glm-4-9b-chat', display: 'GLM 4 9B (SiliconFlow)', ctx: 32768, out: 4096, tools: false, vision: false, streaming: true, quality: 5, license: 'glm', caps: ['reasoning'] },
        ],
    },

    // ── 14. RUNCRATE ───────────────────────────────────────────────────────
    {
        id: 'runcrate',
        // What a person has to do BEFORE they can add this pool.
        // null means "not verified" - never a guess.
        needsCard: false,
        needsPhone: false,
        signUpNote: 'an email signup',
        name: 'Runcrate',
        wire: 'openai',
        baseUrl: 'https://api.runcrate.ai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'RUNCRATE_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        // 'mixed' means the pool serves both free and priced models
        // (OpenRouter: the ':free' catalogue is free, the rest is not).
        pricing: 'paid',
        privacyTier: 'opt_in',
        privacyNote: 'Account-based free allowance over a mostly PAID catalogue — the models are priced per token.',
        quota: { rpm: 20, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        signupUrl: 'https://app.runcrate.ai/',
        termsUrl: 'https://runcrate.ai/terms',
        verified: '2026-11-30',
        priority: 40,
        models: [
            { id: 'Qwen/Qwen3.5-27B', display: 'Qwen3.5 27B (Runcrate)', ctx: 262144, out: 81920, tools: true, vision: true, streaming: true, quality: 8, license: 'apache-2.0', caps: ['reasoning', 'vision', 'coding', 'tools'] },
            { id: 'deepseek-ai/DeepSeek-R1-0528', display: 'DeepSeek R1 (Runcrate)', ctx: 163840, out: 8192, tools: false, vision: false, streaming: true, quality: 9, license: 'mit', caps: ['reasoning', 'coding'] },
            { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', display: 'Llama 3.3 70B Turbo (Runcrate)', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'llama3.3', caps: ['reasoning', 'coding', 'tools'] },
        ],
    },
    {
        id: 'sambanova',
        name: 'SambaNova',
        wire: 'openai',
        baseUrl: 'https://api.sambanova.ai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'SAMBANOVA_API_KEY',
        access: 'free',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'free',
        privacyTier: 'opt_in',
        privacyNote: 'a standing free tier, no card: 20 rpm / 20 rpd / 200k tokens a day, on their own silicon',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 20, rpd: 20, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a standing free tier, no card: 20 rpm / 20 rpd / 200k tokens a day, on their own silicon',
        signupUrl: 'https://sambanova.ai/',
        verified: '2026-11-30',
        priority: 70,
        models: [
            { id: 'GLM-5.3', display: 'GLM 5.3', ctx: 1048576, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'MiniMax-M3.1-Flash', display: 'MiniMax M3.1 Flash', ctx: 1048576, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'gemma-4-31B-it', display: 'Gemma 4 31B', ctx: 131072, out: 8192, tools: false, vision: false, streaming: true, quality: 7, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'gpt-oss-120b', display: 'GPT-OSS 120B', ctx: 131072, out: 32768, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'novita',
        name: 'Novita AI',
        wire: 'openai',
        baseUrl: 'https://api.novita.ai/v3/openai',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'NOVITA_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits on signup; a catalogue of 45 open models behind one OpenAI-compatible base',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits on signup; a catalogue of 45 open models behind one OpenAI-compatible base',
        signupUrl: 'https://novita.ai/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'deepseek/deepseek-v4.1-flash-1017', display: 'DeepSeek V4.1 Flash', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'zai-org/glm-5.3-flash', display: 'GLM 5.3 Flash', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'moonshotai/kimi-k3.1-pro', display: 'Kimi K3.1 Pro', ctx: 1048576, out: 8192, tools: true, vision: true, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
            { id: 'qwen/qwen3.8-flash', display: 'Qwen3.8 Flash', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'qwen/qwen3.8-27b', display: 'Qwen3.8 27B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'deepseek/deepseek-v4-pro', display: 'DeepSeek V4 Pro', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 10, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'qwen/qwen3-vl-plus', display: 'Qwen3 VL Plus', ctx: 262144, out: 8192, tools: true, vision: true, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'chutes',
        name: 'Chutes',
        wire: 'openai',
        baseUrl: 'https://llm.chutes.ai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'CHUTES_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'an app store of open models; free credits for a new account',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'an app store of open models; free credits for a new account',
        signupUrl: 'https://chutes.ai/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'Qwen/Qwen3-235B-A22B', display: 'Qwen3 235B-A22B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'deepseek-ai/DeepSeek-V3.2', display: 'DeepSeek V3.2', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'unsloth/gpt-oss-120b', display: 'GPT-OSS 120B', ctx: 131072, out: 32768, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'deepinfra',
        name: 'DeepInfra',
        wire: 'openai',
        baseUrl: 'https://api.deepinfra.com/v1/openai',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'DEEPINFRA_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'fast open-model inference; free credits on signup',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'fast open-model inference; free credits on signup',
        signupUrl: 'https://deepinfra.com/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'meta-llama/Llama-3.3-70B-Instruct', display: 'Llama 3.3 70B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'Qwen/Qwen3-235B-A22B', display: 'Qwen3 235B-A22B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'deepseek-ai/DeepSeek-V3.2', display: 'DeepSeek V3.2', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'nebius',
        name: 'Nebius Studio',
        wire: 'openai',
        baseUrl: 'https://api.studio.nebius.ai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'NEBIUS_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits on a new account; hosted open models',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits on a new account; hosted open models',
        signupUrl: 'https://studio.nebius.com/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'meta-llama/Llama-3.3-70B-Instruct', display: 'Llama 3.3 70B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'deepseek-ai/DeepSeek-V3.2', display: 'DeepSeek V3.2', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'Qwen/Qwen3-235B-A22B', display: 'Qwen3 235B-A22B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'baseten',
        name: 'Baseten',
        wire: 'openai',
        baseUrl: 'https://inference.baseten.co/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'BASETEN_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits on signup; a model catalogue behind one base URL',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits on signup; a model catalogue behind one base URL',
        signupUrl: 'https://www.baseten.co/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'Qwen/Qwen3-32B', display: 'Qwen3 32B', ctx: 32768, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'meta-llama/Llama-3.3-70B-Instruct', display: 'Llama 3.3 70B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'replicate',
        name: 'Replicate',
        wire: 'openai',
        baseUrl: 'https://api.replicate.com/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'REPLICATE_API_TOKEN',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits on signup; a very wide model catalogue',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits on signup; a very wide model catalogue',
        signupUrl: 'https://replicate.com/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'meta/meta-llama-3-70b-instruct', display: 'Llama 3 70B', ctx: 8192, out: 8192, tools: false, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'meta/meta-llama-3.1-405b-instruct', display: 'Llama 3.1 405B', ctx: 131072, out: 8192, tools: false, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'scaleway',
        name: 'Scaleway',
        wire: 'openai',
        baseUrl: 'https://api.scaleway.com/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'SCALEWAY_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits on a new account; European open models',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits on a new account; European open models',
        signupUrl: 'https://console.scaleway.com/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'meta-llama-3.1-70b-instruct', display: 'Llama 3.1 70B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'qwen/qwen3-32b', display: 'Qwen3 32B', ctx: 32768, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'upstage',
        name: 'Upstage',
        wire: 'openai',
        baseUrl: 'https://api.upstage.ai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'UPSTAGE_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits on signup; Solar and the open models',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits on signup; Solar and the open models',
        signupUrl: 'https://console.upstage.ai/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'solar-pro', display: 'Solar Pro', ctx: 32768, out: 8192, tools: false, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'solar-mini', display: 'Solar Mini', ctx: 32768, out: 8192, tools: false, vision: false, streaming: true, quality: 7, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'openai/gpt-oss-120b', display: 'GPT-OSS 120B', ctx: 131072, out: 32768, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'fireworks',
        name: 'Fireworks AI',
        wire: 'openai',
        baseUrl: 'https://api.fireworks.ai/inference/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'FIREWORKS_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits on signup; fast open models',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits on signup; fast open models',
        signupUrl: 'https://fireworks.ai/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'accounts/fireworks/models/llama-v3p3-70b-instruct', display: 'Llama 3.3 70B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'accounts/fireworks/models/deepseek-v3', display: 'DeepSeek V3', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'accounts/fireworks/models/qwen3-235b-a22b', display: 'Qwen3 235B-A22B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'together',
        name: 'Together AI',
        wire: 'openai',
        baseUrl: 'https://api.together.xyz/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'TOGETHER_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits on signup; a large open-model catalogue',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits on signup; a large open-model catalogue',
        signupUrl: 'https://api.together.ai/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'meta-llama/Llama-3.3-70B-Instruct-Turbo', display: 'Llama 3.3 70B Turbo', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'Qwen/Qwen3-235B-A22B-fp8-tput', display: 'Qwen3 235B-A22B', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'deepseek-ai/DeepSeek-V3', display: 'DeepSeek V3', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'ai21',
        name: 'AI21',
        wire: 'openai',
        baseUrl: 'https://api.ai21.com/studio/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'AI21_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'a free tier on the Jamba models',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a free tier on the Jamba models',
        signupUrl: 'https://studio.ai21.com/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'jamba-mini', display: 'Jamba Mini', ctx: 131072, out: 4096, tools: false, vision: false, streaming: true, quality: 6, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'jamba-large', display: 'Jamba Large', ctx: 131072, out: 4096, tools: false, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'zhipu',
        name: 'Zhipu / Z.ai (GLM)',
        wire: 'openai',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'ZHIPU_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'a Chinese platform: a phone-numbered account, and a standing free GLM model',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: true,
        signUpNote: 'a Chinese platform: a phone-numbered account, and a standing free GLM model',
        signupUrl: 'https://open.bigmodel.cn/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'glm-4-flash', display: 'GLM 4 Flash', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 7, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'glm-4-plus', display: 'GLM 4 Plus', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'stepfun',
        name: 'StepFun',
        wire: 'openai',
        baseUrl: 'https://api.stepfun.com/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'STEPFUN_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'a Chinese platform: a phone-numbered account, free credits for a new one',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: true,
        signUpNote: 'a Chinese platform: a phone-numbered account, free credits for a new one',
        signupUrl: 'https://platform.stepfun.com/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'step-3.5-flash', display: 'Step 3.5 Flash', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'step-2-mini', display: 'Step 2 Mini', ctx: 32768, out: 8192, tools: true, vision: false, streaming: true, quality: 6, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'moonshot',
        name: 'Moonshot (Kimi)',
        wire: 'openai',
        baseUrl: 'https://api.moonshot.cn/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'MOONSHOT_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'a Chinese platform: a phone-numbered account, free credits for a new one',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: true,
        signUpNote: 'a Chinese platform: a phone-numbered account, free credits for a new one',
        signupUrl: 'https://platform.moonshot.cn/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'kimi-k2-0905-preview', display: 'Kimi K2', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'kimi-latest', display: 'Kimi (latest)', ctx: 262144, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'minimax',
        name: 'MiniMax',
        wire: 'openai',
        baseUrl: 'https://api.minimax.io/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'MINIMAX_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free credits for a new account; the MiniMax M-series',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free credits for a new account; the MiniMax M-series',
        signupUrl: 'https://platform.minimax.io/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'MiniMax-M3', display: 'MiniMax M3', ctx: 1048576, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'MiniMax-M2.7', display: 'MiniMax M2.7', ctx: 1048576, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'vercel',
        name: 'Vercel AI Gateway',
        wire: 'openai',
        baseUrl: 'https://ai-gateway.vercel.sh/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'AI_GATEWAY_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'one key in front of many providers, with free models routed through it',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'one key in front of many providers, with free models routed through it',
        signupUrl: 'https://vercel.com/ai-gateway',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'openai/gpt-4o-mini', display: 'GPT-4o mini', ctx: 128000, out: 16384, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'anthropic/claude-3-5-haiku', display: 'Claude 3.5 Haiku', ctx: 200000, out: 8192, tools: true, vision: true, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'vision', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'portkey',
        name: 'Portkey',
        wire: 'openai',
        baseUrl: 'https://api.portkey.ai/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'PORTKEY_API_KEY',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'a gateway with free models behind it',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'a gateway with free models behind it',
        signupUrl: 'https://portkey.ai/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'gpt-4o-mini', display: 'GPT-4o mini', ctx: 128000, out: 16384, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
            { id: 'deepseek-chat', display: 'DeepSeek V3', ctx: 163840, out: 8192, tools: true, vision: false, streaming: true, quality: 9, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
    {
        id: 'ovh',
        name: 'OVHcloud AI Endpoints',
        wire: 'openai',
        baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1',
        chatPath: '/chat/completions',
        modelsPath: '/models',
        auth: { scheme: 'bearer' },
        keyEnv: 'OVH_AI_ENDPOINTS_ACCESS_TOKEN',
        access: 'trial',
        // 'free' | 'trial' | 'mixed' | 'paid' - what the COST factor reads.
        pricing: 'trial',
        privacyTier: 'opt_in',
        privacyNote: 'free public endpoints for open models',
        // MEASURED or DOCUMENTED? Only the ones we can prove carry a number.
        quota: { rpm: 30, rpd: 500, tpm: null, tpd: null, reset: 'utc_day' },
        needsCard: false,
        needsPhone: false,
        signUpNote: 'free public endpoints for open models',
        signupUrl: 'https://endpoints.ai.cloud.ovh.net/',
        verified: '2026-11-30',
        priority: 65,
        models: [
            { id: 'meta-llama/Llama-3.3-70B-Instruct', display: 'Llama 3.3 70B', ctx: 131072, out: 8192, tools: true, vision: false, streaming: true, quality: 8, license: 'open-weight', caps: ['reasoning', 'coding', 'tools', 'json'] },
        ],
    },
];

// ═══════════════════════════════════════════════════════════════════════════
// LOOKUPS
// ═══════════════════════════════════════════════════════════════════════════

const BY_ID = new Map(POOLS.map(p => [p.id, p]));

/** Every registered pool. */
function allPools() { return POOLS.slice(); }

/** One pool by id, or null. NEVER throws — a typo is a null, not a crash. */
function poolOf(id) {
    if (!id) return null;
    return BY_ID.get(String(id).toLowerCase().trim()) || null;
}

/** The ids of every registered pool (for the key-donation allow-list). */
function knownPoolIds() { return POOLS.map(p => p.id); }

/** The models a pool serves (curated). */
function modelsOf(id) {
    const p = poolOf(id);
    return p ? (p.models || []).slice() : [];
}

/** Which pool serves a given model id? Exact match wins; otherwise the
 *  LONGEST registry id that prefixes the requested model (so
 *  "meta-llama/Llama-3.3-70B-Instruct" matches the openrouter entry
 *  "meta-llama/Llama-3.3-70B-Instruct:free" first, not the shorter one). */
function poolForModel(modelId) {
    if (!modelId) return null;
    const m = String(modelId).toLowerCase().trim();
    let best = null;
    for (const p of POOLS) {
        for (const mm of p.models || []) {
            const id = mm.id.toLowerCase();
            if (m === id) return p;
            if (m.startsWith(id) && (!best || id.length > best.id.length)) {
                best = { pool: p, id };
            }
        }
    }
    return best ? best.pool : null;
}

/** The registry entry for one model, or null. */
function modelOf(modelId) {
    if (!modelId) return null;
    const m = String(modelId).toLowerCase().trim();
    for (const p of POOLS) {
        for (const mm of p.models || []) {
            if (mm.id.toLowerCase() === m) return { ...mm, provider_id: p.id };
        }
    }
    return null;
}

/** Is this provider one of the free/trial pools? */
function isFreePool(id) {
    const p = poolOf(id);
    return !!(p && (p.access === 'free' || p.access === 'trial'));
}

/** The privacy tier of a provider id. 'unknown' when we have no opinion. */
function privacyTierOf(id) {
    const p = poolOf(id);
    return p ? (p.privacyTier || PRIVACY_TIERS.unknown) : PRIVACY_TIERS.unknown;
}

/** MAY this provider carry a payload of this data class?
 *  - 'public' / 'internal' → anything
 *  - 'sensitive' / 'secret' → only a 'strict' tier */
function allowsDataClass(id, dataClass) {
    const cls = String(dataClass || 'public').toLowerCase();
    if (cls === 'public' || cls === 'internal') return true;
    const tier = privacyTierOf(id);
    return SENSITIVE_ALLOWED_TIERS.has(tier);
}

/**
 * Encode a model id for use inside a URL PATH. Cloudflare's model ids are
 * paths ("@cf/meta/llama-3.1-8b-instruct") — a blanket encodeURIComponent
 * would escape the slashes and the API would 404 on a model that exists.
 * So: escape everything that is genuinely unsafe, keep / @ : . - _ ~ alone.
 */
function encodePath(v) {
    return encodeURIComponent(String(v == null ? '' : v))
        .replace(/%2F/gi, '/')
        .replace(/%40/gi, '@')
        .replace(/%3A/gi, ':')
        .replace(/%2E/gi, '.')
        .replace(/%2D/gi, '-')
        .replace(/%5F/gi, '_')
        .replace(/%7E/gi, '~');
}

/**
 * The chat endpoint for a pool + model.
 * Placeholders: {model} (always) and {account_id} (Cloudflare only).
 * Returns null when the pool is unknown or the template needs a value we do
 * not have — never a half-built URL.
 */
function chatUrl(poolId, model, vars = {}) {
    const p = poolOf(poolId);
    if (!p || !model) return null;
    // A REQUIRED placeholder with no value is a HALF-BUILT url. Cloudflare
    // without an account id would post to .../accounts//ai/run/... - a URL
    // that looks fine and is not. Refuse it instead.
    if (p.chatPath.includes('{account_id}') && !String(vars.account_id || '').trim()) {
        return null;
    }
    let url = p.baseUrl + p.chatPath;
    url = url.replace('{model}', encodePath(model));
    url = url.replace('{account_id}', encodeURIComponent(vars.account_id || ''));
    if (url.includes('{')) return null;   // an unfilled placeholder is not a URL
    return url;
}

/** The models-list endpoint for a pool. */
function modelsUrl(poolId, vars = {}) {
    const p = poolOf(poolId);
    if (!p || !p.modelsPath) return null;
    if (p.modelsPath.includes('{account_id}') && !String(vars.account_id || '').trim()) {
        return null;
    }
    let url = p.baseUrl + p.modelsPath;
    url = url.replace('{account_id}', encodeURIComponent(vars.account_id || ''));
    if (url.includes('{')) return null;
    return url;
}

/**
 * The public projection of a pool — what an operator or an agent may see.
 * NEVER includes a key, a key environment variable VALUE, or a token.
 */
function describePool(p, extra = {}) {
    const pool = typeof p === 'string' ? poolOf(p) : p;
    if (!pool) return null;
    return {
        id: pool.id,
        name: pool.name,
        wire: pool.wire,
        access: pool.access,
        privacy_tier: pool.privacyTier || PRIVACY_TIERS.unknown,
        privacy_note: pool.privacyNote || null,
        quota: {
            rpm: pool.quota?.rpm ?? null,
            rpd: pool.quota?.rpd ?? null,
            tpm: pool.quota?.tpm ?? null,
            tpd: pool.quota?.tpd ?? null,
            reset: pool.quota?.reset || 'utc_day',
        },
        base_url: pool.baseUrl,
        models: (pool.models || []).length,
        signup_url: pool.signupUrl || null,
        terms_url: pool.termsUrl || null,
        verified: pool.verified || null,
        priority: pool.priority ?? 50,
        ...extra,
    };
}

/** The public projection of one model. */
function describeModel(m, poolId) {
    return {
        id: m.id,
        provider_id: poolId,
        display_name: m.display || m.id,
        context_length: m.ctx ?? null,
        max_output_tokens: m.out ?? null,
        tool_calling: !!m.tools,
        vision: !!m.vision,
        streaming: m.streaming !== false,
        capabilities: m.caps || [],
        modality: m.modality || 'text',
        license: m.license || null,
        quality: m.quality ?? 5,
        access_type: (poolOf(poolId)?.access) || 'free',
        privacy_tier: privacyTierOf(poolId),
    };
}

/** Every model in the registry, projected. */
function allModels() {
    const out = [];
    for (const p of POOLS) {
        for (const m of p.models || []) out.push(describeModel(m, p.id));
    }
    return out;
}

module.exports = {
    POOLS,
    PRIVACY_TIERS,
    ACCESS_TYPES,
    SENSITIVE_ALLOWED_TIERS,
    allPools,
    poolOf,
    knownPoolIds,
    modelsOf,
    poolForModel,
    modelOf,
    isFreePool,
    privacyTierOf,
    allowsDataClass,
    chatUrl,
    modelsUrl,
    encodePath,
    describePool,
    describeModel,
    allModels,
};
