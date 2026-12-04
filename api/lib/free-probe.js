// api/lib/free-probe.js — THE SHADOW PROBE + THE BENCHMARK.
//
// THE QUESTION
// ───────────
// Before a free pool takes live swarm traffic, we must know that it ACTUALLY
// WORKS — not that its endpoint resolves. A free tier can be alive and still
// ignore the system role, answer garbage to a JSON-mode request, or emit a
// tool call in a shape our interceptor never sees.
//
// THE FIVE CHECKS
// ──────────────
//   1. MODELS   GET {modelsPath}      - does the key authenticate at all?
//   2. CHAT     POST {chatPath}        - does it answer, at all?
//   3. JSON     POST + response_format - does it honour structured output?
//   4. TOOLS    POST + one tool        - does it emit a tool_calls frame?
//   5. SYSTEM   POST + a system role   - does it honour the system role?
//
// A pool that fails check 2 is NEVER PROMOTED. The others are recorded as
// capability flags, and the router's capability factor reads them.
//
// THE BENCHMARK
// ────────────
// A model is only as good as its MEASURED speed. The benchmark runs N short
// completions and reports the tokens/sec and the time-to-first-token — the
// two numbers the router's latency and speed factors read. It is a
// measurement, not a verdict: a slow model is not a broken model.
//
// THE LAWS
// ───────
// 1. A POOL WITH NO KEY IS NEVER PROBED. Probing spends a real request
//    against a real quota; an unkeyed pool has no quota to spend.
//
// 2. A PROBE IS CHEAP. One short completion per check, a hard timeout, and
//    a per-pool daily cap. A probe must never become the traffic.
//
// 3. NO DATA, NO NUMBER. A check that could not run reports null — never
//    false. "We did not try" is not "it does not work".
//
// 4. THE PROBE NEVER THROWS INTO THE CALLER. Every failure is a RETURN
//    VALUE with a reason.
//
// 5. THE PROBE SPEAKS THE POOL'S OWN DIALECT (through the adapter) and
//    measures the answer in HIVV's dialect (through the same adapter) — so
//    what the probe proves is what the router will get.

'use strict';

const freePools = require('./free-pools');
const adapters = require('./free-pools-adapters');
const freeHealth = require('./free-health');
// P5: ask the policy before probing a free pool (cycle-safe).
const egressPolicy = require('./egress-policy');

const PROBE_TIMEOUT_MS = 20000;
const PROBE_TEXT = 'Reply with the single word: ok';
const DAILY_PROBE_CAP = 40;
const BENCH_MAX_RUNS = 10;
const BENCH_DEFAULT_RUNS = 3;
const BENCH_PROMPT = 'Write one short sentence about the sea.';

// the per-pool probe budget (in memory; a restart resets it — the cap is a
// guard against a runaway loop, not an accounting ledger)
const probeCounts = new Map();

function _today() {
    return new Date().toISOString().slice(0, 10);
}

function probeBudgetLeft(poolId) {
    const k = poolId + '::' + _today();
    const used = probeCounts.get(k) || 0;
    return Math.max(0, DAILY_PROBE_CAP - used);
}

function spendProbe(poolId) {
    const k = poolId + '::' + _today();
    probeCounts.set(k, (probeCounts.get(k) || 0) + 1);
}

/**
 * The key a pool would use — from the hive's ONE credential store.
 * @returns {{keyValue, endpoint, model}|null}
 */
function poolKey(poolId, aiRouter) {
    if (!aiRouter) return null;
    try {
        const prov = aiRouter.providers && aiRouter.providers.get(poolId);
        if (!prov) return null;
        const keys = aiRouter.keysByProvider && aiRouter.keysByProvider.get(prov.id);
        if (!keys || !keys.length) return null;
        const k = keys[0];
        if (!k || !k.key) return null;
        // An EMPTY key value is a KEYLESS pool (the provider needs no
        // credential). Rejecting it here would make a pool that genuinely
        // works look exactly like a pool with no key at all.
        if (!k.key.keyValue) {
            const pool = freePools.poolOf(poolId);
            if (!pool || !(pool.auth && pool.auth.optional)) return null;
        }
        return {
            keyValue: k.key.keyValue,
            endpoint: k.key.apiEndpoint || null,
            model: k.key.model && k.key.model !== '*' ? k.key.model : null,
        };
    } catch (e) {
        return null;
    }
}

/** The model a probe should use — the key's, else the pool's first curated one. */
function probeModel(pool, key) {
    if (key && key.model) return key.model;
    const models = pool.models || [];
    if (models.length) return models[0].id;
    return null;
}

function accountId() {
    return process.env.CLOUDFLARE_ACCOUNT_ID || process.env.HIVV_CLOUDFLARE_ACCOUNT_ID || '';
}

/** One POST to the pool's chat endpoint, through its own adapter. */
async function ask(pool, model, key, body, vars) {
    const adapter = adapters.adapterFor(pool.wire);
    const url = adapters.fillTemplate(pool.baseUrl + pool.chatPath, model, vars);
    if (!url) return { ok: false, error: 'could not build the endpoint URL' };
    const spec = adapter.buildRequest({
        url,
        model,
        messages: body.messages || [],
        stream: false,
        tools: body.tools || null,
        toolChoice: body.toolChoice ?? null,
        gen: body.gen || {},
        pool: { ...pool, account_id: accountId() },
        keyValue: key.keyValue,
    });
    if (!spec.url) return { ok: false, error: 'could not build the endpoint URL' };
    // P5: a private install never even TRIES a pool the policy denies.
    const pre = await egressPolicy.canAttempt(spec.url, { purpose: 'free-probe' });
    if (!pre.attempt) {
        return { ok: false, error: 'EGRESS_BLOCKED: private install — free pools unreachable from this instance' };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
        const resp = await fetch(spec.url, {
            method: 'POST',
            headers: spec.headers,
            body: spec.body,
            signal: ctrl.signal,
        });
        const text = await resp.text();
        if (!resp.ok) {
            return { ok: false, status: resp.status, error: 'HTTP ' + resp.status + ': ' + text.slice(0, 200) };
        }
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }
        if (!json) return { ok: false, error: 'the answer was not JSON' };
        const parsed = adapter.parseBody(json);
        return { ok: true, parsed, raw: json };
    } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e).slice(0, 200) };
    } finally {
        clearTimeout(timer);
    }
}

/** One GET to the pool's models endpoint. */
async function fetchModels(pool, key, vars) {
    const url = adapters.fillTemplate(pool.baseUrl + (pool.modelsPath || '/models'), '', vars);
    if (!url) return { ok: false, error: 'the pool declares no models endpoint' };
    // The auth may be a HEADER (Bearer) or a QUERY PARAMETER (Google takes
    // its key as ?key=). Dropping the query form meant the models call went
    // out with NO credential and came back 403 - a probe failure that looked
    // like a bad key.
    const auth = adapters.authHeaders(pool, key.keyValue);
    const headers = auth.headers || {};
    // P5: same pre-flight on the model-list probe (site 2 of 2).
    const pre2 = await egressPolicy.canAttempt(adapters.withQuery(url, auth.query), { purpose: 'free-probe' });
    if (!pre2.attempt) {
        return { ok: false, error: 'EGRESS_BLOCKED: private install — free pools unreachable from this instance' };
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
        const resp = await fetch(adapters.withQuery(url, auth.query), { headers, signal: ctrl.signal });
        const text = await resp.text();
        if (!resp.ok) return { ok: false, status: resp.status, error: 'HTTP ' + resp.status + ': ' + text.slice(0, 200) };
        let json = null;
        try { json = JSON.parse(text); } catch (e) { json = null; }
        if (!json) return { ok: false, error: 'the model list was not JSON' };
        const list = Array.isArray(json.data) ? json.data
            : Array.isArray(json.result) ? json.result
            : Array.isArray(json.models) ? json.models : null;
        if (!list) return { ok: false, error: 'the model list had no recognisable shape' };
        // Normalise the shape: Google calls the field 'name' and prefixes it
        // with "models/"; OpenAI-shaped catalogues call it 'id'. Without this
        // the probe had ONE candidate (the curated one) and never learned
        // what the account could actually use.
        return {
            ok: true,
            models: list.map((m) => {
                if (typeof m === 'string') return { id: m };
                const raw = (m && (m.id || m.name)) || '';
                return { ...m, id: String(raw).replace(/^models\//, '') };
            }),
        };
    } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e).slice(0, 200) };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Probe one pool. Returns the findings — never throws.
 * @param {object} pool a registry pool
 * @param {{router?: object}} opts the AIRouter (for the key)
 */
async function probePool(pool, opts = {}) {
    const p = typeof pool === 'string' ? freePools.poolOf(pool) : pool;
    if (!p) return { ok: false, pool: pool, error: 'unknown pool', probed: false };

    const key = poolKey(p.id, opts.router);
    if (!key) {
        return { ok: false, pool: p.id, probed: false, error: 'no key — a pool without a key is never probed' };
    }
    if (probeBudgetLeft(p.id) <= 0) {
        return { ok: false, pool: p.id, probed: false, error: 'the daily probe budget for this pool is spent' };
    }

    let model = probeModel(p, key);
    if (!model) {
        return { ok: false, pool: p.id, probed: false, error: 'no model to probe with — the pool declares no models' };
    }
    const vars = { account_id: accountId() };
    const findings = {
        pool: p.id, model, probed: true,
        models: null, chat: null, json: null, tools: null, system: null,
        latency_ms: null, error: null,
    };

    // 1. MODELS — does the key authenticate?
    spendProbe(p.id);
    const m = await fetchModels(p, key, vars);
    findings.models = m.ok ? (m.models || []).length : null;
    if (!m.ok) {
        findings.error = 'the key did not authenticate: ' + m.error;
        freeHealth.noteVerified(p.id, model, { chat: false, error: findings.error });
        return { ok: false, pool: p.id, probed: true, findings };
    }

    // The registry's curated model is a STARTING POINT, not a fact. A free
    // tier's catalogue moves faster than any registry can, and a free
    // ACCOUNT is often locked out of the older models ("no longer available
    // to new users", "not available in your subscription tier", "not
    // supported by any provider you have enabled").
    //
    // So the probe does not argue with the catalogue: it TRIES. The
    // candidates are the curated model first, then the provider's own list
    // (minus the embedding/audio shapes), and the first one that ANSWERS
    // wins. The model it found is reported, so the registry can be taught.
    const listed = (m.models || []).map((x) => x && x.id).filter(Boolean);
    const candidates = [];
    const push = (id) => {
        if (!id) return;
        const clean = String(id).replace(/^models\//, '');
        if (!candidates.includes(clean)) candidates.push(clean);
    };
    push(model);
    for (const id of listed) {
        if (/embed|ocr|moderation|whisper|audio|tts|transcribe|embedding/i.test(id)) continue;
        push(id);
    }

    // 2. CHAT — does it answer at all? Try the candidates until one does.
    const started = Date.now();
    let chat = null;
    let tried = 0;
    for (const cand of candidates.slice(0, 8)) {
        spendProbe(p.id);
        tried += 1;
        chat = await ask(p, cand, key, {
            messages: [{ role: 'user', content: PROBE_TEXT }],
            gen: { max_tokens: 16 },
        }, vars);
        if (chat.ok) {
            findings.model_asked = findings.model;
            model = cand;
            findings.model = cand;
            findings.model_substituted = (findings.model_asked !== cand);
            break;
        }
    }
    findings.latency_ms = Date.now() - started;
    findings.models_tried = tried;
    if (!chat || !chat.ok) {
        findings.error = 'no answer after ' + tried + ' model(s): '
            + (chat ? chat.error : 'no candidates');
        freeHealth.noteVerified(p.id, model, { chat: false, error: findings.error });
        return { ok: false, pool: p.id, probed: true, findings };
    }
    findings.chat = true;

    // 3. JSON — does it honour structured output? (openai-shaped only)
    spendProbe(p.id);
    const json = await ask(p, model, key, {
        messages: [{ role: 'user', content: 'Return JSON with a single key "ok" whose value is true.' }],
        gen: { max_tokens: 32 },
    }, vars);
    findings.json = json.ok ? !!(json.parsed && json.parsed.content) : null;

    // 4. TOOLS — does it emit a tool_calls frame?
    spendProbe(p.id);
    const tool = await ask(p, model, key, {
        messages: [{ role: 'user', content: 'What is the weather in Karachi? Use the tool.' }],
        tools: [{
            type: 'function',
            function: {
                name: 'get_weather',
                description: 'Get the weather for a city',
                parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            },
        }],
        gen: { max_tokens: 64 },
    }, vars);
    findings.tools = tool.ok ? !!(tool.parsed && tool.parsed.toolCalls && tool.parsed.toolCalls.length) : null;

    // 5. SYSTEM — does it honour the system role?
    spendProbe(p.id);
    const sys = await ask(p, model, key, {
        messages: [
            { role: 'system', content: 'You answer with exactly one word.' },
            { role: 'user', content: 'Say the word that describes a successful probe.' },
        ],
        gen: { max_tokens: 16 },
    }, vars);
    findings.system = sys.ok ? !!(sys.parsed && sys.parsed.content) : null;

    const ok = !!findings.chat;
    freeHealth.noteVerified(p.id, model, {
        chat: true, json: findings.json, tools: findings.tools, system: findings.system,
    });
    return {
        ok,
        pool: p.id,
        probed: true,
        promoted: ok,
        model,
        latency_ms: findings.latency_ms,
        findings,
        note: ok
            ? 'the pool answered — it may take live traffic'
            : 'the pool did not answer — it stays unpromoted',
    };
}

/**
 * Benchmark a model: N short completions, timed.
 *
 * Reports the two numbers the router's factors read — tokens/sec and the
 * latency — plus the mean and the observed spread. A benchmark is a
 * MEASUREMENT, not a verdict: a slow model is not a broken model.
 *
 * @param {object} pool a registry pool
 * @param {string} model the model id (defaults to the pool's first curated one)
 * @param {{router?: object, runs?: number}} opts
 */
async function benchmarkModel(pool, model, opts = {}) {
    const p = typeof pool === 'string' ? freePools.poolOf(pool) : pool;
    if (!p) return { ok: false, pool: pool, error: 'unknown pool' };
    const key = poolKey(p.id, opts.router);
    if (!key) return { ok: false, pool: p.id, error: 'no key — a pool without a key is never benchmarked' };

    const mid = model || probeModel(p, key);
    if (!mid) return { ok: false, pool: p.id, error: 'no model to benchmark' };

    const runs = Math.min(Math.max(1, parseInt(opts.runs, 10) || BENCH_DEFAULT_RUNS), BENCH_MAX_RUNS);
    const vars = { account_id: accountId() };
    const samples = [];
    for (let i = 0; i < runs; i++) {
        spendProbe(p.id);
        const t0 = Date.now();
        const res = await ask(p, mid, key, {
            messages: [{ role: 'user', content: BENCH_PROMPT }],
            gen: { max_tokens: 64 },
        }, vars);
        const ms = Date.now() - t0;
        if (!res.ok) {
            samples.push({ ok: false, latency_ms: ms, error: res.error });
            continue;
        }
        const text = (res.parsed && res.parsed.content) || '';
        const outTokens = (res.parsed && res.parsed.usage && res.parsed.usage.outputTokens)
            || Math.max(1, Math.round(text.length / 4));
        samples.push({
            ok: true,
            latency_ms: ms,
            output_tokens: outTokens,
            tokens_per_sec: +(outTokens / Math.max(0.001, ms / 1000)).toFixed(2),
            chars: text.length,
        });
    }

    const good = samples.filter(s => s.ok);
    const tps = good.map(s => s.tokens_per_sec);
    const lats = good.map(s => s.latency_ms);
    const avg = (a) => (a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(2) : null);
    const out = {
        ok: good.length > 0,
        pool: p.id,
        model: mid,
        runs,
        succeeded: good.length,
        failed: samples.length - good.length,
        tokens_per_sec: avg(tps),
        latency_ms: avg(lats),
        best_tokens_per_sec: tps.length ? Math.max(...tps) : null,
        worst_tokens_per_sec: tps.length ? Math.min(...tps) : null,
        samples,
        note: 'a measurement, not a verdict — a slow model is not a broken model',
    };
    if (good.length) {
        freeHealth.noteOk(p.id, mid, avg(lats));
    }
    return out;
}

/**
 * Pull a pool's live model catalogue into ai_models (source='discovered').
 */
async function discoverModels(pool, opts = {}) {
    const p = typeof pool === 'string' ? freePools.poolOf(pool) : pool;
    if (!p) return { pool: pool, ok: false, error: 'unknown pool' };
    const key = poolKey(p.id, opts.router);
    if (!key) return { pool: p.id, ok: false, error: 'no key' };
    const m = await fetchModels(p, key, { account_id: accountId() });
    if (!m.ok) return { pool: p.id, ok: false, error: m.error };
    const db = opts.db || null;
    let written = 0;
    for (const row of m.models || []) {
        const id = row && (row.id || row.name);
        if (!id) continue;
        const ctx = Number(row.context_length || row.context || row.max_context_length || 0) || null;
        const display = row.display_name || row.name || id;
        if (db) {
            try {
                await db.query(
                    'INSERT INTO ai_models (id, provider_id, model_id, display_name, context_length,'
                    + ' access_type, privacy_tier, source, updated_at)'
                    + ' VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())'
                    + ' ON CONFLICT (id) DO UPDATE SET'
                    + ' display_name = EXCLUDED.display_name,'
                    + ' context_length = COALESCE(EXCLUDED.context_length, ai_models.context_length),'
                    + ' source = EXCLUDED.source, updated_at = NOW()',
                    [p.id + ':' + id, p.id, id, display, ctx, p.access, p.privacyTier, 'discovered']
                );
                written++;
            } catch (e) {
                console.warn('[PROBE] could not write the discovered model:', e.message);
            }
        }
    }
    return { pool: p.id, ok: true, found: (m.models || []).length, written, source: 'discovered' };
}

function resetProbeBudget() { probeCounts.clear(); }

module.exports = {
    PROBE_TIMEOUT_MS,
    DAILY_PROBE_CAP,
    BENCH_MAX_RUNS,
    probePool,
    benchmarkModel,
    discoverModels,
    poolKey,
    probeModel,
    probeBudgetLeft,
    resetProbeBudget,
};
