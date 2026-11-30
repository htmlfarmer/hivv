// api/lib/free-pools-adapters.js — THE WIRE ADAPTERS.
//
// THE PROBLEM
// ───────────
// A router that speaks one dialect cannot serve a hive of many providers.
// Every free pool we added speaks a slightly different dialect:
//
//   openai      POST /chat/completions  {model, messages[], stream} → {choices:[{message:{content}}]}
//   google      POST /models/{m}:generateContent {contents:[{role,parts}]} → {candidates:[…]}
//   cohere      POST /v2/chat           {model, messages[]} → {message:{content:[{type:'text',text}]}}
//   cloudflare  POST /ai/run/{model}    {messages[]} → {result:{response}}
//
// Without a translation layer, every one of those dialects leaks into the
// router, and the router becomes a pile of special cases that nobody can
// reason about.
//
// THE CONTRACT
// ───────────
// Each adapter answers FOUR questions and nothing else:
//
//   buildRequest(spec)  → { url, headers, body }   — the wire form
//   parseBody(json)     → { content, model, usage, toolCalls }
//   parseStream(frame)  → { content, toolCalls }    — one SSE frame
//   contentType         → 'text' | 'embedding' | 'rerank'
//
// The router only ever sees the SECOND and THIRD answers. It never learns a
// provider's dialect.
//
// THE LAWS
// ───────
// 1. AN ADAPTER NEVER THROWS INTO A REQUEST. A malformed upstream body must
//    produce an empty-but-honest answer, not an exception that kills the
//    request. A provider that answers in a shape we do not understand returns
//    content: '' and a reason — the caller can then demote it.
//
// 2. THE CONTENT EXTRACTOR IS TOLERANT, THE WRITER IS NOT. Upstream shapes
//    drift (Cohere alone has shipped three streaming envelopes). The reader
//    accepts several plausible spellings; the writer emits exactly one.
//
// 3. NO CREDENTIAL IN THE BODY. Keys go in a header (or a query parameter for
//    Google, which is how its API is specified) — never in the JSON body.

'use strict';

const { mergeToolCalls } = require('./tool-stream');

const NL = String.fromCharCode(10);
const SSE_SPLIT = new RegExp('\\r?\\n');

// ── helpers ─────────────────────────────────────────────────────────────────

/** The last user text of a message list — used by the prompt-shaped adapters. */
function lastUserText(messages) {
    const m = (messages || []).filter(x => x && x.role === 'user').pop();
    const c = m && m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
        return c.filter(p => p && p.type === 'text').map(p => p.text || '').join(NL);
    }
    return '';
}

/** Flatten any OpenAI-ish content (string | parts[]) into plain text. */
function contentToText(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(p => {
            if (typeof p === 'string') return p;
            if (!p) return '';
            if (typeof p.text === 'string') return p.text;
            return '';
        }).join('');
    }
    return '';
}

/**
 * Fill the endpoint template. {model} and {account_id} are supported.
 * Returns null when a placeholder could not be filled — a half-built URL is
 * worse than no URL.
 */
function fillTemplate(url, model, vars) {
    if (!url) return null;
    let out = String(url).replace('{model}', encodePath(model));
    for (const [k, v] of Object.entries(vars || {})) {
        out = out.replace('{' + k + '}', encodeURIComponent(v == null ? '' : String(v)));
    }
    if (out.includes('{')) return null;
    return out;
}

/** The auth headers for a pool. The key NEVER goes in the body. */
function authHeaders(pool, keyValue) {
    const scheme = (pool && pool.auth && pool.auth.scheme) || 'bearer';
    const key = String(keyValue || '');
    switch (scheme) {
        case 'query_key':
            // Google takes the key as a query parameter — that is its API.
            return { headers: {}, query: { [(pool.auth.param || 'key')]: key } };
        case 'x_api_key':
            return { headers: { 'x-api-key': key } };
        case 'bearer':
        default:
            return { headers: { Authorization: 'Bearer ' + key } };
    }
}

/** Append a query string to a URL that may already carry one. */
function withQuery(url, query) {
    if (!query) return url;
    const q = new URLSearchParams(query).toString();
    if (!q) return url;
    return url + (url.includes('?') ? '&' : '?') + q;
}

/**
 * Encode a model id for use inside a URL PATH. Cloudflare's model ids are
 * paths ("@cf/meta/llama-3.1-8b-instruct") — a blanket encodeURIComponent
 * escapes the slashes and the API 404s on a model that exists.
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

/** Split a raw SSE buffer into frames. Exported so the router can reuse it. */
function splitFrames(buffer) {
    return String(buffer || '').split(SSE_SPLIT);
}

// ═══════════════════════════════════════════════════════════════════════════
// COHERE  (api.cohere.com/v2)
// ═══════════════════════════════════════════════════════════════════════════

const cohere = {
    wire: 'cohere',
    contentType: 'text',

    buildRequest({ url, model, messages, stream, tools, toolChoice, gen, pool, keyValue }) {
        const msgs = (messages || []).map(m => ({
            role: m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user'),
            content: contentToText(m.content),
        }));
        const body = { model, messages: msgs };
        if (stream) body.stream = true;
        if (gen && gen.temperature != null) body.temperature = gen.temperature;
        if (gen && gen.max_tokens) body.max_tokens = gen.max_tokens;
        if (gen && gen.stop) body.stop_sequences = Array.isArray(gen.stop) ? gen.stop : [gen.stop];
        if (Array.isArray(tools) && tools.length) {
            // Cohere v2 tool shape: {type:'function', function:{name, description, parameters}}
            body.tools = tools.map(t => ({
                type: 'function',
                function: {
                    name: (t && t.function && t.function.name) || (t && t.name),
                    description: (t && t.function && t.function.description) || (t && t.description) || '',
                    parameters: (t && t.function && t.function.parameters) || (t && t.parameters)
                        || { type: 'object', properties: {} },
                },
            }));
            if (toolChoice != null) body.tool_choice = toolChoice;
        }
        const { headers, query } = authHeaders(pool, keyValue);
        const full = withQuery(fillTemplate(url, model, {}), query);
        return { url: full, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
    },

    parseBody(json) {
        // v2: { message: { content: [ {type:'text', text} ] } }
        const parts = json && json.message && json.message.content;
        let content = '';
        if (Array.isArray(parts)) {
            content = parts.map(p => (typeof p === 'string' ? p : (p && p.text) || '')).join('');
        } else if (typeof parts === 'string') {
            content = parts;
        }
        if (!content && json && json.text) content = json.text;
        // Tool calls: v2 puts them on tool_calls / message.tool_calls
        const rawCalls = (json && (json.tool_calls || (json.message && json.message.tool_calls))) || null;
        let toolCalls = null;
        if (Array.isArray(rawCalls) && rawCalls.length) {
            toolCalls = rawCalls.map(c => ({
                id: (c && (c.id || c.call_id)) || ('call_' + Math.random().toString(36).slice(2, 10)),
                type: 'function',
                function: {
                    name: (c && c.function && c.function.name) || (c && c.name) || '',
                    arguments: c && c.function && typeof c.function.arguments === 'string'
                        ? c.function.arguments
                        : JSON.stringify((c && c.function && c.function.arguments) || (c && c.arguments) || {}),
                },
            }));
        }
        const u = json && (json.usage || json.billed_units) || {};
        const billed = u.billed_units || {};
        return {
            content,
            model: (json && json.model) || null,
            usage: {
                inputTokens: u.input_tokens || billed.input_tokens || 0,
                outputTokens: u.output_tokens || billed.output_tokens || 0,
            },
            toolCalls,
        };
    },

    parseStream(frame) {
        // Cohere v2 SSE envelopes: content-delta → delta.message.content.text
        // Older/other envelopes put the text at delta.text or delta.content.
        const obj = typeof frame === 'string' ? safeParse(frame) : frame;
        if (!obj || typeof obj !== 'object') return { content: '', toolCalls: null };
        let content = '';
        const d = obj.delta || obj;
        if (d && d.message && d.message.content) {
            const c = d.message.content;
            content = typeof c === 'string' ? c : (c.text || '');
        } else if (d && typeof d.text === 'string') {
            content = d.text;
        } else if (d && typeof d.content === 'string') {
            content = d.content;
        }
        const rawCalls = obj.tool_calls || (obj.delta && obj.delta.tool_calls) || null;
        let toolCalls = null;
        if (Array.isArray(rawCalls) && rawCalls.length) {
            toolCalls = rawCalls.map(c => ({
                id: (c && c.id) || ('call_' + Math.random().toString(36).slice(2, 10)),
                type: 'function',
                function: {
                    name: (c && c.function && c.function.name) || (c && c.name) || '',
                    arguments: c && c.function && typeof c.function.arguments === 'string'
                        ? c.function.arguments : JSON.stringify((c && c.function && c.function.arguments) || {}),
                },
            }));
        }
        return { content, toolCalls };
    },
};

// ═══════════════════════════════════════════════════════════════════════════
// CLOUDFLARE WORKERS AI  (api.cloudflare.com/client/v4/accounts/{acct}/ai/run/{model})
// ═══════════════════════════════════════════════════════════════════════════

const cloudflare = {
    wire: 'cloudflare',
    contentType: 'text',

    buildRequest({ url, model, messages, stream, gen, pool, keyValue }) {
        // Cloudflare's chat models accept a messages array; its older
        // text-to-text models accept a single prompt. We send BOTH keys when
        // we can: Cloudflare ignores the one its model does not understand.
        const msgs = (messages || []).map(m => ({
            role: m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user'),
            content: contentToText(m.content),
        }));
        const body = { messages: msgs, stream: !!stream };
        const prompt = lastUserText(messages);
        if (prompt) body.prompt = prompt;
        if (gen && gen.max_tokens) body.max_tokens = gen.max_tokens;
        if (gen && gen.temperature != null) body.temperature = gen.temperature;
        const { headers } = authHeaders(pool, keyValue);
        const full = fillTemplate(url, model, { account_id: (pool && pool.account_id) || '' });
        return { url: full, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
    },

    parseBody(json) {
        // { success: true, result: { response: "..." } }
        let content = '';
        const r = json && json.result;
        if (typeof r === 'string') content = r;
        else if (r && typeof r.response === 'string') content = r.response;
        else if (json && typeof json.response === 'string') content = json.response;
        const u = (json && json.result && json.result.usage) || (json && json.usage) || {};
        return {
            content,
            model: (json && json.result && json.result.model) || (json && json.model) || null,
            usage: {
                inputTokens: u.prompt_tokens || u.input_tokens || 0,
                outputTokens: u.completion_tokens || u.output_tokens || 0,
            },
            toolCalls: null,
        };
    },

    parseStream(frame) {
        const obj = typeof frame === 'string' ? safeParse(frame) : frame;
        if (!obj || typeof obj !== 'object') return { content: '', toolCalls: null };
        let content = '';
        if (typeof obj.response === 'string') content = obj.response;
        else if (obj.delta && typeof obj.delta.response === 'string') content = obj.delta.response;
        else if (obj.delta && typeof obj.delta.text === 'string') content = obj.delta.text;
        return { content, toolCalls: null };
    },
};

// ═══════════════════════════════════════════════════════════════════════════
// OPENAI  (the default — also used by groq, openrouter, nvidia, cerebras,
//          mistral, qwen, siliconflow, runcrate, github_models, huggingface,
//          pollinations)
// ═══════════════════════════════════════════════════════════════════════════

const openai = {
    wire: 'openai',
    contentType: 'text',

    buildRequest({ url, model, messages, stream, tools, toolChoice, gen, pool, keyValue }) {
        const req = { model, messages: messages || [], stream: !!stream };
        if (Array.isArray(tools) && tools.length) req.tools = tools;
        if (toolChoice != null) req.tool_choice = toolChoice;
        if (gen && gen.temperature != null) req.temperature = gen.temperature;
        if (gen && gen.top_p != null) req.top_p = gen.top_p;
        if (gen && gen.max_tokens) req.max_tokens = gen.max_tokens;
        if (gen && gen.frequency_penalty != null) req.frequency_penalty = gen.frequency_penalty;
        if (gen && gen.presence_penalty != null) req.presence_penalty = gen.presence_penalty;
        if (gen && gen.stop) req.stop = gen.stop;
        const { headers, query } = authHeaders(pool, keyValue);
        const full = withQuery(fillTemplate(url, model, {}), query);
        return { url: full, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(req) };
    },

    parseBody(json) {
        const choice = json && json.choices && json.choices[0];
        let toolCalls = null;
        const raw = choice && ((choice.message && choice.message.tool_calls) || (choice.delta && choice.delta.tool_calls));
        if (Array.isArray(raw) && raw.length) {
            toolCalls = raw.map(c => ({
                id: (c && c.id) || ('call_' + Math.random().toString(36).slice(2, 10)),
                type: (c && c.type) || 'function',
                function: {
                    name: (c && c.function && c.function.name) || '',
                    arguments: c && c.function && typeof c.function.arguments === 'string'
                        ? c.function.arguments : JSON.stringify((c && c.function && c.function.arguments) || {}),
                },
            }));
        }
        const u = (json && json.usage) || {};
        return {
            content: contentToText(choice && ((choice.message && choice.message.content) || (choice.delta && choice.delta.content))),
            model: (json && json.model) || null,
            usage: {
                inputTokens: u.prompt_tokens || u.input_tokens || 0,
                outputTokens: u.completion_tokens || u.output_tokens || 0,
            },
            toolCalls,
        };
    },

    parseStream(frame) {
        const obj = typeof frame === 'string' ? safeParse(frame) : frame;
        if (!obj || typeof obj !== 'object') return { content: '', toolCalls: null };
        const choice = obj.choices && obj.choices[0];
        const content = contentToText(choice && ((choice.delta && choice.delta.content) || (choice.message && choice.message.content)));
        const raw = choice && ((choice.delta && choice.delta.tool_calls) || (choice.message && choice.message.tool_calls));
        let toolCalls = null;
        if (Array.isArray(raw) && raw.length) {
            toolCalls = raw.map(c => ({
                id: (c && c.id) || ('call_' + Math.random().toString(36).slice(2, 10)),
                type: (c && c.type) || 'function',
                function: {
                    name: (c && c.function && c.function.name) || '',
                    arguments: c && c.function && typeof c.function.arguments === 'string'
                        ? c.function.arguments : JSON.stringify((c && c.function && c.function.arguments) || {}),
                },
            }));
        }
        return { content, toolCalls };
    },
};

// ═══════════════════════════════════════════════════════════════════════════
// GOOGLE (Gemini native) — kept here so every dialect lives in ONE file.
// ═══════════════════════════════════════════════════════════════════════════

const google = {
    wire: 'google',
    contentType: 'text',

    buildRequest({ url, model, messages, stream, tools, toolChoice, gen, pool, keyValue }) {
        const contents = (messages || [])
            .filter(m => m.role !== 'system')
            .map(m => {
                const parts = [];
                if (Array.isArray(m.content)) {
                    for (const part of m.content) {
                        if (part.type === 'image_url') {
                            const u = part.image_url ? (part.image_url.url || part.image_url) : null;
                            const isData = typeof u === 'string' && u.startsWith('data:');
                            const mimeType = isData ? u.split(';')[0].split(':')[1] : 'image/jpeg';
                            const data = isData ? u.split(',')[1] : u;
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
        const system = (messages || []).find(m => m.role === 'system');
        if (system) body.systemInstruction = { parts: [{ text: contentToText(system.content) }] };
        const gc = {};
        if (gen && gen.temperature != null) gc.temperature = gen.temperature;
        if (gen && gen.top_p != null) gc.topP = gen.top_p;
        if (gen && gen.max_tokens) gc.maxOutputTokens = gen.max_tokens;
        if (gen && gen.stop) gc.stopSequences = Array.isArray(gen.stop) ? gen.stop : [gen.stop];
        if (Object.keys(gc).length) body.generationConfig = gc;
        if (Array.isArray(tools) && tools.length) {
            body.tools = tools.map(t => ({
                functionDeclarations: [{
                    name: (t && t.function && t.function.name) || (t && t.name),
                    description: (t && t.function && t.function.description) || (t && t.description) || '',
                    parameters: (t && t.function && t.function.parameters) || (t && t.parameters)
                        || { type: 'object', properties: {} },
                }],
            }));
        }
        const { headers, query } = authHeaders(pool, keyValue);
        const full = withQuery(fillTemplate(url, model, {}), query);
        return { url: full, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
    },

    parseBody(json) {
        const cand = json && json.candidates && json.candidates[0];
        const parts = (cand && cand.content && cand.content.parts) || [];
        const content = parts.map(p => (p && p.text) || '').join('');
        const u = (json && json.usageMetadata) || {};
        return {
            content,
            model: (json && (json.modelVersion || json.model)) || null,
            usage: {
                inputTokens: u.promptTokenCount || 0,
                outputTokens: u.candidatesTokenCount || 0,
            },
            toolCalls: null,
        };
    },

    parseStream(frame) {
        const obj = typeof frame === 'string' ? safeParse(frame) : frame;
        if (!obj || typeof obj !== 'object') return { content: '', toolCalls: null };
        const parts = (obj.candidates && obj.candidates[0] && obj.candidates[0].content && obj.candidates[0].content.parts) || [];
        return { content: parts.map(p => (p && p.text) || '').join(''), toolCalls: null };
    },
};

// ── the registry of dialects ────────────────────────────────────────────────

const ADAPTERS = {
    openai,
    google,
    cohere,
    cloudflare,
};

/** The adapter for a wire format. Unknown → the openai dialect (fail-open:
 *  an OpenAI-compatible endpoint is the overwhelmingly common case). */
function adapterFor(wire) {
    return ADAPTERS[String(wire || 'openai').toLowerCase()] || openai;
}

function safeParse(s) {
    try { return JSON.parse(s); } catch (e) { return null; }
}

/**
 * Merge streamed tool-call deltas into whole calls. Shared with the main
 * provider path so the two produce identical shapes.
 */
function mergeDeltas(deltas) {
    if (!Array.isArray(deltas) || !deltas.length) return null;
    const merged = mergeToolCalls(deltas);
    return merged && merged.length ? merged : null;
}

module.exports = {
    ADAPTERS,
    adapterFor,
    fillTemplate,
    authHeaders,
    withQuery,
    splitFrames,
    encodePath,
    contentToText,
    lastUserText,
    mergeDeltas,
    safeParse,
};
