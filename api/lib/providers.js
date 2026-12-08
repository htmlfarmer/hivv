const https = require('https');
const { mergeToolCalls } = require('./tool-stream');
const { isVisionModel } = require('./model-kind');
// HIVV FREE POOLS — the registry, the wire adapters, the quota book.
// (api/lib/free-pools.js · free-pools-adapters.js · free-quota.js)
const freePools = require('./free-pools');
const adapters = require('./free-pools-adapters');
const freeQuota = require('./free-quota');

// The model a cloud request should ACTUALLY send. Precedence: an explicit
// model from the caller → the key's configured model → the provider's
// catalogued default. 'auto'/'*' are NOT model names — passing them through
// made every auto-routed cloud request die with a provider 404. Returns
// null only when nothing at all is configured, so the caller can say so
// instead of sending the string "auto" to an API.
function resolveModel(requested, keyModel, providerDefault) {
    const req = String(requested || '').trim();
    if (req && req.toLowerCase() !== 'auto') return req;
    const km = String(keyModel || '').trim();
    if (km && km !== '*' && km.toLowerCase() !== 'auto') return km;
    const pd = String(providerDefault || '').trim();
    return pd || null;
}

// Can this provider's DEFAULT setup accept an image request? Used to fail
// fast with an honest message rather than burning retries on a guaranteed
// 400 (deepseek-chat/groq's llama/mistral-large are text-only).
function providerVisionOk(name, model) {
    if (model && model !== 'auto') return isVisionModel(model);
    const d = PROVIDER_DEFAULTS[String(name || '').toLowerCase()];
    if (d && d.vision != null) return d.vision;
    return true;   // unknown provider → fail-open, let the API decide
}
const http = require('http');
const crypto = require('crypto');

// `model` is the default sent when the caller passes model:'auto'/null —
// without it, an auto request reached the cloud as literally model:"auto"
// and 404'd on every provider. These mirror MODEL_CATALOG's first entry
// per provider (pinned by tests/test_chat_attachments.py so the two lists
// cannot drift). `vision` marks providers whose DEFAULT cannot accept
// images — used to fail an image request fast with an honest message
// instead of burning retries on a guaranteed 400.
const PROVIDER_DEFAULTS = {
    'openai': {
        url: 'https://api.openai.com/v1/chat/completions',
        format: 'openai',
        model: 'gpt-4o'
    },
    'anthropic': {
        url: 'https://api.anthropic.com/v1/messages',
        format: 'anthropic',
        model: 'claude-sonnet-4-20250514'
    },
    'google': {
        url: 'https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent',
        format: 'google',
        model: 'gemini-flash-lite-latest'
    },
    'minimax': {
        url: 'https://api.minimax.io/v1/chat/completions',
        format: 'openai',
        model: 'MiniMax-M3.1-Flash',
        vision: false
    },
    'mimo': {
        url: 'https://token-plan-sgp.xiaomimimo.com/v1/chat/completions',
        format: 'openai',
        model: 'mimo-v2.6-pro',
        vision: false
    },
        // XAI (Grok) — api.x.ai is OpenAI-shaped, so the dialect is openai.
    // The key prefix is "xai-", which is DISTINCTIVE: the detector can
    // ask xAI first and be done in one request.
    'xai': {
        url: 'https://api.x.ai/v1/chat/completions',
        format: 'openai',
        model: 'grok-4',
        vision: false,
    },
    // Z.AI (Zhipu, global) — the .ai host is the international one; the
    // .cn host is the Chinese one. Both are OpenAI-shaped, and both take
    // an <id>.<secret> key — a shape nothing else has.
    'z_ai': {
        url: 'https://api.z.ai/api/paas/v4/chat/completions',
        format: 'openai',
        model: 'glm-4.5',
        vision: false,
    },
    // ALIBABA (Qwen / DashScope) — the international host. The
    // compatible-mode path speaks the OpenAI dialect with a Bearer key.
    'alibaba': {
        url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        format: 'openai',
        model: 'qwen-max',
        vision: false,
    },
'mistral': {
        url: 'https://api.mistral.ai/v1/chat/completions',
        format: 'openai',
        model: 'mistral-medium-latest',
        vision: false
    },
    'groq': {
        url: 'https://api.groq.com/openai/v1/chat/completions',
        format: 'openai',
        model: 'llama-3.3-70b-versatile',
        vision: false
    },
    'deepseek': {
        url: 'https://api.deepseek.com/v1/chat/completions',
        format: 'openai',
        model: 'deepseek-chat',
        vision: false
    },
    'openrouter': {
        url: 'https://openrouter.ai/api/v1/chat/completions',
        format: 'openai',
        model: 'openrouter/auto'
    },
    'together': {
        url: 'https://api.together.xyz/v1/chat/completions',
        format: 'openai',
        model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
        vision: false
    },
    'nvidia': {
        url: 'https://integrate.api.nvidia.com/v1/chat/completions',
        format: 'openai',
        model: 'nvidia/nemotron-3.5-super-vl-120b-a12b'
    },
    'huggingface': {
        url: 'https://router.huggingface.co/v1/chat/completions',
        format: 'openai',
        model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017'
    },
    'github_models': {
        url: 'https://models.github.ai/inference/chat/completions',
        format: 'openai',
        model: 'openai/gpt-4.1'
    },
    'cerebras': {
        url: 'https://api.cerebras.ai/v1/chat/completions',
        format: 'openai',
        model: 'llama-3.3-70b'
    },
    'cloudflare': {
        url: 'https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/run/{model}',
        format: 'cloudflare',
        model: '@cf/meta/llama-3.1-8b-instruct'
    },
    'cohere': {
        url: 'https://api.cohere.com/v2/chat',
        format: 'cohere',
        model: 'command-a-03-2025'
    },
    'pollinations': {
        url: 'https://text.pollinations.ai/openai/chat/completions',
        format: 'openai',
        model: 'openai-fast'
    },
    'siliconflow': {
        url: 'https://api.siliconflow.cn/v1/chat/completions',
        format: 'openai',
        model: 'Qwen/Qwen3-8B'
    },
    'sambanova': {
        url: 'https://api.sambanova.ai/v1/chat/completions',
        format: 'openai',
        model: 'GLM-5.3',
    },
    'novita': {
        url: 'https://api.novita.ai/v3/openai/chat/completions',
        format: 'openai',
        model: 'deepseek/deepseek-v4.1-flash-1017',
    },
    'chutes': {
        url: 'https://llm.chutes.ai/v1/chat/completions',
        format: 'openai',
        model: 'Qwen/Qwen3-235B-A22B',
    },
    'deepinfra': {
        url: 'https://api.deepinfra.com/v1/openai/chat/completions',
        format: 'openai',
        model: 'meta-llama/Llama-3.3-70B-Instruct',
    },
    'nebius': {
        url: 'https://api.studio.nebius.ai/v1/chat/completions',
        format: 'openai',
        model: 'meta-llama/Llama-3.3-70B-Instruct',
    },
    'baseten': {
        url: 'https://inference.baseten.co/v1/chat/completions',
        format: 'openai',
        model: 'Qwen/Qwen3-32B',
    },
    'replicate': {
        url: 'https://api.replicate.com/v1/chat/completions',
        format: 'openai',
        model: 'meta/meta-llama-3-70b-instruct',
    },
    'scaleway': {
        url: 'https://api.scaleway.com/v1/chat/completions',
        format: 'openai',
        model: 'meta-llama-3.1-70b-instruct',
    },
    'upstage': {
        url: 'https://api.upstage.ai/v1/chat/completions',
        format: 'openai',
        model: 'solar-pro',
    },
    'fireworks': {
        url: 'https://api.fireworks.ai/inference/v1/chat/completions',
        format: 'openai',
        model: 'accounts/fireworks/models/llama-v3p3-70b-instruct',
    },
    'ai21': {
        url: 'https://api.ai21.com/studio/v1/chat/completions',
        format: 'openai',
        model: 'jamba-mini',
    },
    'zhipu': {
        url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
        format: 'openai',
        model: 'glm-4-flash',
    },
    'stepfun': {
        url: 'https://api.stepfun.com/v1/chat/completions',
        format: 'openai',
        model: 'step-3.5-flash',
    },
    'moonshot': {
        url: 'https://api.moonshot.cn/v1/chat/completions',
        format: 'openai',
        model: 'kimi-k2-0905-preview',
    },
    'vercel': {
        url: 'https://ai-gateway.vercel.sh/v1/chat/completions',
        format: 'openai',
        model: 'openai/gpt-4o-mini',
    },
    'portkey': {
        url: 'https://api.portkey.ai/v1/chat/completions',
        format: 'openai',
        model: 'gpt-4o-mini',
    },
    'ovh': {
        url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
        format: 'openai',
        model: 'meta-llama/Llama-3.3-70B-Instruct',
    },
    'runcrate': {
        url: 'https://api.runcrate.ai/v1/chat/completions',
        format: 'openai',
        model: 'Qwen/Qwen3.5-27B'
    },
    'qwen': {
        model: 'qwen-max',
        url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
        format: 'openai',
        vision: false
    },
    'lmstudio': {
        url: 'http://localhost:1234/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'ollama': {
        url: 'http://localhost:11434/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'llamacpp': {
        url: 'http://localhost:8080/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'localai': {
        url: 'http://localhost:8080/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'textgen': {
        url: 'http://localhost:5000/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'tabby': {
        url: 'http://localhost:8080/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'vllm': {
        url: 'http://localhost:8000/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'sglang': {
        url: 'http://localhost:8080/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'aphrodite': {
        url: 'http://localhost:8000/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'koboldcpp': {
        url: 'http://localhost:5000/v1/chat/completions',
        format: 'openai',
        isLocal: true
    },
    'oobabooga': {
        url: 'http://localhost:5000/v1/chat/completions',
        format: 'openai',
        isLocal: true
    }
};

function decryptKeyValue(encryptedData) {
    // An EMPTY key value is a KEYLESS provider (the registry knows which
    // pools need no credential). It must stay empty - returning null made
    // the header read "Bearer null".
    if (encryptedData === undefined || encryptedData === null) {return null;}
    if (encryptedData === '') {return '';}
    if (!encryptedData.includes(':')) {return encryptedData;}

    try {
        const parts = encryptedData.split(':');
        if (parts.length !== 3) {return encryptedData;}

        const key = process.env.HIVV_ENCRYPTION_KEY;
        if (!key) {return encryptedData;}

        const keyBuffer = Buffer.from(key, 'hex');
        if (keyBuffer.length !== 32) {return encryptedData;}

        const iv = Buffer.from(parts[0], 'hex');
        const authTag = Buffer.from(parts[1], 'hex');
        const encrypted = parts[2];

        const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
        decipher.setAuthTag(authTag);

        let decrypted = decipher.update(encrypted, 'hex', 'utf8');
        decrypted += decipher.final('utf8');

        return decrypted;
    } catch (err) {
        return encryptedData;
    }
}

class AIProvider {
    constructor(config) {
        this.id = config.id;
        this.name = config.name;
        this.displayName = config.display_name;
        this.format = config.api_format || 'openai';
        this.defaultEndpoint = config.default_endpoint;
        this.isCloud = config.is_cloud !== false;
        this.requiresEndpoint = config.requires_endpoint === true;
        this.supportedModels = config.supported_models || [];
    }
}

class AIKey {
    constructor(config) {
        this.id = config.id;
        this.providerId = config.provider_id;
        this.userId = config.user_id;
        this.keyName = config.key_name;
        this.keyValue = decryptKeyValue(config.key_value);
        this.apiEndpoint = config.api_endpoint;
        this.model = config.model;
        this.priority = config.priority || 50;
        this.weight = config.weight || 1;
        this.maxRequestsPerHour = config.max_requests_per_hour;
        this.maxTokensPerDay = config.max_tokens_per_day;
        // S7 — the donor's monthly ceiling and deny list (migration 053).
        // model_deny is stored comma-separated, lowercased on the way in.
        this.maxTokensPerMonth = config.max_tokens_per_month;
        this.modelDeny = String(config.model_deny || '').split(',')
            .map((s) => s.trim().toLowerCase()).filter(Boolean);
        this.usageToken = config.usage_token || null;
        this.isActive = config.is_active !== false;
        this.isShared = config.is_shared === true;
        // K2 — the OWNER BINDING. `principal` is the verified scope this key
        // answers to ('user:<id>' | 'visitor:<id>' | 'node:<id>'); NULL means
        // HIVE-WIDE (a donation).
        //
        // It was NEVER LOADED here. router.keyCandidates() has read
        // `k.key.principal` since K2 shipped — and always found undefined — so
        // every bound key without a user_id (a visitor-bound or node-bound one,
        // i.e. exactly what `hivv add --personal` creates from a bee) was
        // classified 'donated / system key' and spent HIVE-WIDE. The binding
        // was stored, indexed, documented and enforced... on a field that was
        // never populated. One line, one leak.
        this.principal = config.principal || null;
        // THE SHARE (055). How much of the OWNER's daily token spend the hive
        // may use on this key. 0 = the hive never touches it.
        this.sharePct = Number.isFinite(parseInt(config.share_pct, 10))
            ? Math.max(0, Math.min(100, parseInt(config.share_pct, 10))) : 0;
        this.shareMaxTokensPerDay = Number.isFinite(parseInt(config.share_max_tokens_per_day, 10))
            ? Math.max(0, parseInt(config.share_max_tokens_per_day, 10)) : null;
        // THE ACCESS SCOPE (056) — WHO may spend this key:
        //   owner  only the verified owner (the default, and the safe one)
        //   hive   the owner, plus the whole hive — bounded by the share
        //   list   the owner, plus EXACTLY the principals in shareTo
        // An unknown scope is the OWNER's scope: a typo must never widen a
        // key to the hive.
        const _scope = String(config.access_scope || 'owner').trim().toLowerCase();
        this.accessScope = ['owner', 'hive', 'list'].includes(_scope) ? _scope : 'owner';
        this.shareTo = String(config.share_to || '').split(',')
            .map((x) => x.trim()).filter(Boolean);
        this.costPer1kInput = parseFloat(config.cost_per_1k_input_tokens) || 0;
        this.costPer1kOutput = parseFloat(config.cost_per_1k_output_tokens) || 0;
        this.lastUsedAt = config.last_used_at;
        this.totalRequests = config.total_requests || 0;
        this.totalTokensUsed = config.total_tokens_used || 0;
        this.totalCost = parseFloat(config.total_cost) || 0;
        this.expiresAt = config.expires_at;
        this.notes = config.notes;
    }

    isExpired() {
        return this.expiresAt && new Date(this.expiresAt) < new Date();
    }

    isAvailable() {
        return this.isActive && !this.isExpired();
    }

    calculateCost(inputTokens, outputTokens) {
        return (inputTokens * this.costPer1kInput + outputTokens * this.costPer1kOutput) / 1000;
    }
}

class StreamCapture {
    constructor() {
        this.buffer = '';
        this.fullContent = '';
    }

    write(chunk) {
        this.buffer += chunk.toString();
        this.fullContent += chunk.toString();
        return true;
    }

    end(...args) {
        return;
    }

    setHeader() {
        return this;
    }

    getBuffer() {
        return this.buffer;
    }

    getContent() {
        return this.fullContent;
    }

    parseSSE() {
        const lines = this.buffer.split('\n');
        let content = '';
        let reasoning = '';
        let model = null;
        let usage = null;
        let toolCalls = null;
        // Streamed tool calls arrive as DELTAS (choices[0].delta.tool_calls),
        // one fragment per index — the shape every real provider sends. The
        // non-streaming shape (choices[0].message.tool_calls) is the rare
        // one. Looking only at `message` meant the hub's non-streaming tool
        // loop never saw a tool call from a provider that streams them, so
        // the model asked for a tool and the hub shrugged.
        const toolDeltas = [];

        for (const line of lines) {
            if (!line.trim()) continue;
            if (line.startsWith('data: ')) {
                const data = line.slice(6).trim();
                if (data === '[DONE]') continue;
                try {
                    const parsed = JSON.parse(data);
                    const deltaContent = parsed.choices?.[0]?.delta?.content || '';
                    const msgContent = parsed.choices?.[0]?.message?.content || '';
                    content += deltaContent || msgContent || '';
                    // reasoning_content rides the SAME stream (gemma-4 thinks
                    // before it answers). Captured so a non-streaming reply can
                    // still show the reasoning when the client asked for it —
                    // it is EXCLUDED from `content` either way.
                    reasoning += parsed.choices?.[0]?.delta?.reasoning_content || '';
                    if (parsed.model) {model = parsed.model;}
                    if (parsed.usage) {usage = parsed.usage;}
                    if (parsed.choices?.[0]?.delta?.tool_calls) {
                        toolDeltas.push(...parsed.choices[0].delta.tool_calls);
                    }
                    if (parsed.choices?.[0]?.message?.tool_calls) {
                        toolCalls = parsed.choices[0].message.tool_calls;
                    }
                } catch (e) {}
            } else {
                try {
                    const parsed = JSON.parse(line);
                    const msgContent = parsed.choices?.[0]?.message?.content || '';
                    content += msgContent;
                    reasoning += parsed.choices?.[0]?.message?.reasoning_content || '';
                    if (parsed.model) {model = parsed.model;}
                    if (parsed.usage) {usage = parsed.usage;}
                    if (parsed.choices?.[0]?.delta?.tool_calls) {
                        toolDeltas.push(...parsed.choices[0].delta.tool_calls);
                    }
                    if (parsed.choices?.[0]?.message?.tool_calls) {
                        toolCalls = parsed.choices[0].message.tool_calls;
                    }
                } catch (e) {}
            }
        }

        if (toolDeltas.length) {
            const merged = mergeToolCalls(toolDeltas);
            if (merged.length) toolCalls = merged;
        }

        return { content, reasoning, model, usage, toolCalls };
    }
}

/**
 * The chat endpoint for one request.
 *
 *   1. the KEY's own api_endpoint wins — that is the operator's override
 *   2. otherwise the free-pool REGISTRY's template (it knows {account_id})
 *   3. otherwise the provider row's default_endpoint (unchanged behaviour)
 *
 * {model} is filled with a PATH-SAFE encoding: Cloudflare's model ids are
 * paths ("@cf/meta/llama-3.1-8b-instruct") and a blanket encodeURIComponent
 * escapes the slashes, so the API 404s on a model that exists.
 *
 * Returns null when a placeholder could not be filled: a half-built URL is
 * worse than no URL.
 */
// A BASE url is not a CHAT url.
//
// The provider rows carry the BASE ('https://api.minimax.io/v1'), a key's own
// api_endpoint carries whatever the operator typed (also usually a base), and
// the free-pool registry carries the FULL url. Posting to a base as-is 404s —
// and it 404s SILENTLY, inside the failover chain, so the caller never learns
// that their own key was never even asked.
//
// Found live 2026-12-04: a personal MiniMax key answered with HTTP 404
// ("404 page not found") and the hive quietly fell through to another
// provider — because the key's endpoint was a base and the chat path was
// never appended.
function _looksLikeChatUrl(u) {
    return /(\/chat\/completions|\/completions|\/messages|\/responses|:generateContent|\/generateContent)$/.test(String(u || ''));
}

// The chat path for a dialect, aware of a base that already ends in /v1
// (the Anthropic dialect would otherwise get /v1/v1/messages).
function _chatPathFor(format, base) {
    const b = String(base || '').replace(/\/+$/, '');
    if (format === 'anthropic') return /\/v1$/.test(b) ? '/messages' : '/v1/messages';
    if (format === 'google') return '/models/{model}:generateContent';
    return '/chat/completions';
}

function resolveChatEndpoint({ providerName, keyEndpoint, providerDefault, pool, model, format }) {
    let tmpl = keyEndpoint || null;
    if (!tmpl && pool) tmpl = pool.baseUrl + pool.chatPath;
    if (!tmpl) tmpl = providerDefault || null;
    if (!tmpl) return null;
    // THE CHAT PATH — appended when the url is a BASE.
    if (!_looksLikeChatUrl(tmpl)) {
        tmpl = String(tmpl).replace(/\/+$/, '') + _chatPathFor(format, tmpl);
    }
    // A REQUIRED placeholder with no value is a HALF-BUILT url: Cloudflare
    // without an account id would post to .../accounts//ai/run/... — a URL
    // that looks fine and is not. Refuse it instead.
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.HIVV_CLOUDFLARE_ACCOUNT_ID || '';
    if (String(tmpl).includes('{account_id}') && !String(accountId).trim()) return null;
    let url = String(tmpl).replace('{model}', adapters.encodePath(model));
    url = url.replace('{account_id}', encodeURIComponent(accountId));
    if (url.includes('{')) return null;   // an unfilled placeholder is not a URL
    return url;
}

// ── THE WIRE TRANSLATOR ─────────────────────────────────────────────────────
//
// A client of HIVV speaks ONE dialect: OpenAI. Upstream, a free pool speaks
// whatever its company chose. This translator is the boundary — it reads the
// upstream frames and re-emits OpenAI-shaped ones, so the router, the tool
// interceptor and the client never learn that Cohere wraps its deltas three
// layers deep.
//
// Two upstream shapes exist and BOTH are handled:
//   · SSE           — "data: {...}" frames separated by a blank line
//   · ONE JSON BODY — a provider that ignored stream:true answered once
//
// The mode is decided by the FIRST non-empty byte: a body starts with '{',
// a stream starts with "data:". Guessing later would corrupt a pretty-
// printed JSON body, which is exactly the bug this class exists to prevent.
//
// BEFORE THIS EXISTED, a Gemini reply came back EMPTY: Google's frames carry
// candidates[0].content.parts[0].text, and every reader downstream looks for
// choices[0].delta.content. The bytes arrived; the words did not.
class WireTranslator {
    constructor(format, res) {
        this.format = format;
        this.res = res;
        this.adapter = adapters.adapterFor(format);
        this.buf = '';
        this.mode = null;          // null | 'sse' | 'body'
        this.sentDone = false;
        this.sentContent = false;
        this.usage = null;
        this.model = null;
        this.toolCalls = [];
    }

    write(chunk) {
        const text = chunk.toString();
        if (this.mode === null) {
            const t = text.trimStart();
            if (!t) return;                       // still whitespace — wait
            this.mode = t.startsWith('data:') ? 'sse' : 'body';
        }
        if (this.mode === 'body') { this.buf += text; return; }
        // SSE mode
        this.buf += text;
        const frames = this.buf.split('\n\n');
        this.buf = frames.pop() || '';            // keep the partial frame
        for (const f of frames) this._frame(f);
    }

    _frame(raw) {
        const line = String(raw || '').trim();
        if (!line) return;
        if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (!payload) return;
            if (payload === '[DONE]') { this._done(); return; }
            let parsed;
            try { parsed = JSON.parse(payload); } catch (e) { return; }
            this._emit(this.adapter.parseStream(parsed));
            return;
        }
        // A bare JSON line (some providers answer one object per line)
        let parsed;
        try { parsed = JSON.parse(line); } catch (e) { return; }
        this._emit(this.adapter.parseBody(parsed));
    }

    _emit(parsed) {
        if (!parsed) return;
        if (parsed.model) this.model = parsed.model;
        if (parsed.usage) this.usage = parsed.usage;
        if (parsed.toolCalls && parsed.toolCalls.length) {
            this.toolCalls.push(...parsed.toolCalls);
        }
        const content = parsed.content || '';
        if (!content) return;
        this.sentContent = true;
        this.res.write('data: ' + JSON.stringify({
            choices: [{ index: 0, delta: { content } }]
        }) + '\n\n');
    }

    _done() {
        if (this.sentDone) return;
        this.sentDone = true;
        this.res.write('data: [DONE]\n\n');
    }

    end() {
        if (this.mode === 'body') {
            let parsed = null;
            try { parsed = JSON.parse(this.buf); } catch (e) { parsed = null; }
            if (parsed) this._emit(this.adapter.parseBody(parsed));
        } else if (this.mode === 'sse' && this.buf.trim()) {
            this._frame(this.buf);
            this.buf = '';
        }
        this._done();
        this.res.end();
    }
}

// Can this provider's dialect be handled by the translator? The OpenAI
// dialect needs no translation at all — it is already the target shape.
function needsTranslation(format) {
    return String(format || 'openai').toLowerCase() !== 'openai';
}

class ProviderClient {
    constructor(key, provider) {
        this.key = key;
        this.provider = provider;
    }

    buildRequestBody(model, messages, stream = true, tools = null, gen = {}, toolChoice = null, flags = {}) {
        const noStreamOptions = !!(flags && flags.noStreamOptions);
        const format = this.provider.format || 'openai';

        if (format === 'anthropic') {
            const system = messages.find(m => m.role === 'system')?.content || '';
            let conv = messages.filter(m => m.role !== 'system');
            // Convert OpenAI image_url content to Anthropic image format
            conv = conv.map(m => {
                if (!Array.isArray(m.content)) return m;
                return {
                    ...m,
                    content: m.content.map(part => {
                        if (part.type === 'image_url') {
                            const url = part.image_url?.url || part.image_url;
                            const isData = typeof url === 'string' && url.startsWith('data:');
                            const mediaType = isData ? url.split(';')[0].split(':')[1] : 'image/jpeg';
                            const data = isData ? url.split(',')[1] : url;
                            return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
                        }
                        return part;
                    })
                };
            });
            const body = {
                model: model || this.key.model,
                system,
                messages: conv,
                max_tokens: gen.max_tokens || 4096,
                stream
            };
            if (gen.temperature != null) body.temperature = gen.temperature;
            if (gen.top_p != null) body.top_p = gen.top_p;
            if (gen.stop) body.stop_sequences = Array.isArray(gen.stop) ? gen.stop : [gen.stop];
            return { body: JSON.stringify(body), format };
        }

        if (format === 'google') {
            const contents = messages
                .filter(m => m.role !== 'system')
                .map(m => {
                    const parts = [];
                    if (Array.isArray(m.content)) {
                        for (const part of m.content) {
                            if (part.type === 'image_url') {
                                const url = part.image_url?.url || part.image_url;
                                const isData = typeof url === 'string' && url.startsWith('data:');
                                const mimeType = isData ? url.split(';')[0].split(':')[1] : 'image/jpeg';
                                const data = isData ? url.split(',')[1] : url;
                                parts.push({ inlineData: { mimeType, data } });
                            } else if (part.type === 'text') {
                                parts.push({ text: part.text });
                            }
                        }
                    } else {
                        parts.push({ text: m.content || '' });
                    }
                    return { role: m.role === 'assistant' ? 'model' : 'user', parts };
                });
            const body = { contents };
            const system = messages.find(m => m.role === 'system')?.content;
            if (system) { body.systemInstruction = { parts: [{ text: system }] }; }
            const genConfig = {};
            if (gen.temperature != null) genConfig.temperature = gen.temperature;
            if (gen.top_p != null) genConfig.topP = gen.top_p;
            if (gen.max_tokens) genConfig.maxOutputTokens = gen.max_tokens;
            if (gen.stop) genConfig.stopSequences = Array.isArray(gen.stop) ? gen.stop : [gen.stop];
            if (Object.keys(genConfig).length) body.generationConfig = genConfig;
            return { body: JSON.stringify(body), format };
        }

        // OpenAI-compatible format (default) — handles multimodal content arrays as-is
        const req = { model: model || this.key.model, messages, stream };
        // ASK FOR THE USAGE. Without this the provider sends its usage as
        // null in every frame and the real number only in the last one IF the
        // client asked for it — so a streamed reply's SIZE was counted as the
        // number of content deltas (1, 2, 3…), which made the owner's daily
        // token total meaningless and the share's base (2% of YOUR daily
        // tokens) meaningless with it.
        if (stream && !noStreamOptions) {
            req.stream_options = { include_usage: true };
        }
        if (tools) { req.tools = tools; }
        if (toolChoice != null) { req.tool_choice = toolChoice; }
        if (gen.temperature != null) req.temperature = gen.temperature;
        if (gen.top_p != null) req.top_p = gen.top_p;
        if (gen.max_tokens) req.max_tokens = gen.max_tokens;
        if (gen.frequency_penalty != null) req.frequency_penalty = gen.frequency_penalty;
        if (gen.presence_penalty != null) req.presence_penalty = gen.presence_penalty;
        if (gen.stop) req.stop = gen.stop;
        return {
            body: JSON.stringify(req),
            format: 'openai'
        };
    }

    buildHeaders(apiKey, format) {
        const headers = { 'Content-Type': 'application/json' };

        if (format === 'anthropic') {
            headers['x-api-key'] = apiKey;
            headers['anthropic-version'] = '2023-06-01';
        } else if (format === 'google') {
        } else {
            headers.Authorization = `Bearer ${  apiKey}`;
        }

        return headers;
    }

    async makeRequest(model, messages, streamToRes = null, options = {}) {
        const startTime = Date.now();
        const providerName = String(this.provider.name || '').toLowerCase();
        const effModel = resolveModel(model, this.key.model, PROVIDER_DEFAULTS[providerName]?.model);
        if (!effModel) {
            return { ok: false, error: `no model configured for provider '${this.provider.name}' — pass model=<id>`, status: 0 };
        }
        if (options.vision && !providerVisionOk(this.provider.name, effModel)) {
            return { ok: false, visionBlocked: true, status: 400,
                error: `'${this.provider.name}' cannot view images (its model '${effModel}' is text-only) — detach the image or pick Auto, OpenAI, Anthropic or Google` };
        }

        const wire = String(this.provider.format || 'openai').toLowerCase();
        const pool = freePools.poolOf(this.provider.name);
        const adapter = adapters.adapterFor(wire);

        // ── the endpoint ───────────────────────────────────────────────────
        // A free pool's endpoint comes from the REGISTRY (it knows the
        // {account_id} placeholder Cloudflare needs, and the {model} slot);
        // a key's own api_endpoint still wins — that is the operator's
        // override, and it must keep winning.
        const endpoint = resolveChatEndpoint({
            providerName: this.provider.name,
            // The DIALECT decides the chat path (openai vs anthropic vs google).
            format: this.provider.format || 'openai',
            // AIKey exposes it as apiEndpoint (camelCase). Reading
            // api_endpoint found undefined, so a key's OWN endpoint was
            // ignored and every request went to the provider row's default -
            // which is exactly what the donation route promises it will NOT
            // do ("the endpoint lives on the KEY").
            keyEndpoint: this.key.apiEndpoint,
            providerDefault: this.provider.defaultEndpoint,
            pool,
            model: effModel,
        });
        if (!endpoint) {
            return { ok: false, error: `No endpoint configured for provider '${this.provider.name}'`, status: 0 };
        }

        // ── the body and the headers ───────────────────────────────────────
        let body, headers, format = wire;
        if (wire === 'cohere' || wire === 'cloudflare') {
            const spec = adapter.buildRequest({
                url: endpoint,
                model: effModel,
                messages,
                stream: !!streamToRes,
                tools: options.tools || null,
                toolChoice: options.toolChoice ?? null,
                gen: options.gen || {},
                pool: pool ? { ...pool, account_id: process.env.CLOUDFLARE_ACCOUNT_ID || process.env.HIVV_CLOUDFLARE_ACCOUNT_ID || '' } : null,
                keyValue: this.key.keyValue,
            });
            if (!spec.url) {
                return { ok: false, status: 0,
                    error: `could not build a URL for '${this.provider.name}' — a template value is missing (CLOUDFLARE_ACCOUNT_ID?)` };
            }
            body = spec.body;
            headers = spec.headers;
        } else {
            const built = this.buildRequestBody(effModel, messages, !!streamToRes, options.tools || null, options.gen || {}, options.toolChoice ?? null);
            body = built.body;
            format = built.format;
            headers = this.buildHeaders(this.key.keyValue, format);
        }

        let url;
        try {
            if (format === 'google') {
                url = new URL(`${endpoint}?key=${this.key.keyValue}`);
            } else {
                url = new URL(endpoint);
            }
        } catch (e) {
            return { ok: false, error: `Invalid URL: ${e.message}`, status: 0 };
        }

        const proto = url.protocol === 'https:' ? https : http;
        const timeout = options.timeout || 120000;

        return new Promise((resolve) => {
            // The request is a FUNCTION of its body, so it can be re-sent once
            // without the stream_options field (a provider that does not know
            // it answers 400 - and a 400 is not a reason to lose the reply).
            let retriedWithoutStreamOptions = false;
            const send = (bodyText) => {
            const req = proto.request({
                hostname: url.hostname,
                port: url.port || (url.protocol === 'https:' ? 443 : 80),
                path: url.pathname + url.search,
                method: 'POST',
                headers: { ...headers, 'Content-Length': Buffer.byteLength(bodyText) }
            }, (response) => {
                const latency = Date.now() - startTime;

                // A THROTTLE IS A MEASUREMENT, NOT A FAILURE. The free tiers
                // throttle hard; the answer is "this pool is out of budget",
                // and the caller needs to back off correctly.
                //
                // NOT EVERY FREE TIER SAYS 429. Pollinations answers 402 with
                // {"error":{"code":"FREE_LIMIT","message":"Free limit reached:
                // 1 reply every 45 seconds per IP. Retry after 16s"}}. Treating
                // that as a plain failure would burn three retries against a
                // pool that just said "come back in 16 seconds" - which is
                // exactly the hammering loop the quota book exists to prevent.
                const THROTTLE_STATUSES = new Set([402, 429]);
                if (THROTTLE_STATUSES.has(response.statusCode)) {
                    let errBody = '';
                    response.on('data', c => errBody += c);
                    response.on('end', () => {
                        let retryAfterMs = freeQuota.parseRetryAfter(response.headers['retry-after']);
                        if (retryAfterMs == null) retryAfterMs = freeQuota.parseRetryHint(errBody);
                        resolve({ ok: false, throttled: true, status: response.statusCode,
                            retryAfterMs,
                            error: `HTTP ${response.statusCode} (rate limited): ${errBody.slice(0, 200)}`,
                            latency });
                    });
                    return;
                }

                if (response.statusCode !== 200) {
                    let errBody = '';
                    response.on('data', c => errBody += c);
                    response.on('end', () => {
                        const error = `HTTP ${response.statusCode}: ${errBody.slice(0, 300)}`;
                        // A PROVIDER THAT DOES NOT KNOW stream_options. Ask
                        // again without it - the usage is a nicety, the reply
                        // is the job, and a provider that 400s on a field we
                        // added must not cost the caller its answer.
                        if (!retriedWithoutStreamOptions && /stream_options/i.test(errBody)) {
                            retriedWithoutStreamOptions = true;
                            let without = body;
                            try {
                                const parsed = JSON.parse(body);
                                delete parsed.stream_options;
                                without = JSON.stringify(parsed);
                            } catch (_e) { /* not JSON - send it as it is */ }
                            send(without);
                            return;
                        }
                        console.log(`Provider ${this.provider.name} error: ${error}`);
                        resolve({ ok: false, error, status: response.statusCode, latency });
                    });
                    return;
                }

                if (streamToRes) {
                    streamToRes.setHeader('X-AI-Provider', this.provider.name);
                    streamToRes.setHeader('X-AI-Key-Id', String(this.key.id));
                    streamToRes.setHeader('Content-Type', 'text/event-stream');
                    streamToRes.setHeader('Cache-Control', 'no-cache');
                    streamToRes.setHeader('Connection', 'keep-alive');

                    // A NON-OPENAI DIALECT IS TRANSLATED ON THE WAY OUT, so the
                    // client (and the tool interceptor, and the capture that
                    // parses the reply back) only ever sees OpenAI frames.
                    if (needsTranslation(format)) {
                        const tr = new WireTranslator(format, streamToRes);
                        response.on('data', chunk => tr.write(chunk));
                        response.on('end', () => {
                            try { tr.end(); } catch (e) { /* the socket is already gone */ }
                            resolve({ ok: true, latency: Date.now() - startTime,
                                totalTokens: Math.max(0, Math.round((tr.chars || 0) / 4)),
                                provider: this.provider.name });
                        });
                        response.on('error', e => {
                            try { tr.end(); } catch (_e) { /* ignore */ }
                            resolve({ ok: false, error: e.message, latency: Date.now() - startTime });
                        });
                        return;
                    }

                    // THE USAGE, FROM THE STREAM.
                    //
                    // A stream that ends without its usage is a stream that
                    // costs nothing to know about — and that is exactly what
                    // happened: the hub talks to a cloud provider through a
                    // CAPTURE (not the socket), so the cloud took the
                    // STREAMING branch, which reported only a rough delta
                    // count and NO usage at all. The owner's tokens were
                    // therefore counted as ZERO, the share's base ("2% of YOUR
                    // daily tokens") was therefore always zero, and the hive's
                    // share could never open — no matter how much the owner
                    // spent.
                    //
                    // Most OpenAI-compatible providers put the usage block in
                    // the LAST frame (and null in the ones before it). So the
                    // usage is KEPT as it arrives, and the last real one wins.
                    let streamTokens = 0;
                    let streamUsage = null;
                    // THE BUFFER. A TCP read can end in the MIDDLE of an SSE
                    // frame — and the usage block is the frame we most want.
                    // Parsing each chunk on its own therefore found nothing
                    // half the time, and the reply's size fell back to the
                    // delta count. The buffer keeps the incomplete tail and
                    // only the COMPLETE frames are parsed.
                    let streamBuf = '';
                    response.on('data', chunk => {
                        streamToRes.write(chunk);
                        const text = chunk.toString();
                        const m = text.match(/"content":\s*"[^"]+"/g);
                        if (m) {streamTokens += m.length;}
                        streamBuf += text;
                        const frames = streamBuf.split('data: ');
                        // The LAST part has no terminator yet — keep it.
                        streamBuf = frames.pop();
                        for (const part of frames) {
                            const payload = part.trim();
                            if (!payload || payload === '[DONE]') {continue;}
                            if (payload.startsWith('event:')) {continue;}
                            if (payload.startsWith(':')) {continue;}
                            try {
                                const frame = JSON.parse(payload);
                                if (frame && frame.usage && frame.usage.total_tokens) {
                                    streamUsage = frame.usage;
                                }
                            } catch (_e) { /* a half-frame is not a failure */ }
                        }
                    });
                    response.on('end', () => {
                        streamToRes.end();
                        const usage = streamUsage
                            ? {
                                inputTokens: streamUsage.prompt_tokens || 0,
                                outputTokens: streamUsage.completion_tokens || 0,
                                totalTokens: streamUsage.total_tokens
                                    || ((streamUsage.prompt_tokens || 0) + (streamUsage.completion_tokens || 0)),
                            }
                            : { inputTokens: 0, outputTokens: 0, totalTokens: streamTokens };
                        resolve({ ok: true, latency, totalTokens: usage.totalTokens, usage });
                    });
                    response.on('error', e => resolve({ ok: false, error: e.message, latency }));
                } else {
                    let data = '';
                    response.on('data', c => data += c);
                    response.on('end', () => {
                        if (needsTranslation(format)) {
                            // One JSON body in the provider's dialect → the
                            // OpenAI shape every reader downstream expects.
                            let parsed = null;
                            try { parsed = adapter.parseBody(JSON.parse(data)); } catch (e) { parsed = null; }
                            if (!parsed) {
                                resolve({ ok: false, error: `could not parse the ${format} response`, latency, data });
                                return;
                            }
                            resolve({
                                ok: true, latency,
                                data: {
                                    model: parsed.model || effModel,
                                    choices: [{
                                        index: 0,
                                        message: {
                                            role: 'assistant',
                                            content: parsed.content,
                                            ...(parsed.toolCalls && parsed.toolCalls.length ? { tool_calls: parsed.toolCalls } : {})
                                        },
                                        finish_reason: (parsed.toolCalls && parsed.toolCalls.length) ? 'tool_calls' : 'stop'
                                    }],
                                    usage: {
                                        prompt_tokens: parsed.usage.inputTokens,
                                        completion_tokens: parsed.usage.outputTokens,
                                        total_tokens: parsed.usage.inputTokens + parsed.usage.outputTokens
                                    }
                                },
                                usage: parsed.usage
                            });
                            return;
                        }
                        try {
                            const parsed = JSON.parse(data);
                            const usage = parsed.usage || {};
                            resolve({
                                ok: true,
                                data: parsed,
                                latency,
                                usage: {
                                    inputTokens: usage.prompt_tokens || 0,
                                    outputTokens: usage.completion_tokens || 0
                                }
                            });
                        } catch (e) {
                            resolve({ ok: false, error: `Parse error: ${e.message}`, latency, data });
                        }
                    });
                    response.on('error', e => resolve({ ok: false, error: e.message, latency }));
                }
            });

            req.on('error', e => resolve({ ok: false, error: e.message, latency: Date.now() - startTime }));
            req.setTimeout(timeout, () => { req.destroy(); resolve({ ok: false, error: 'timeout', latency: timeout }); });

            req.write(bodyText);
            req.end();
            };
            send(body);
        });
    }

}

module.exports = {
    AIProvider,
    AIKey,
    ProviderClient,
    StreamCapture,
    PROVIDER_DEFAULTS,
    resolveModel,
    providerVisionOk,
    resolveChatEndpoint,
    WireTranslator,
    needsTranslation
};
