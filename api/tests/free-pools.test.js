// api/tests/free-pools.test.js — the HIVV FREE POOLS laws.
//
// WHY THIS FILE EXISTS
//   The free tiers were reachable but UNMANAGED: no quota model, no privacy
//   contract, no visibility. This file pins the laws that keep them safe:
//
//   law 1   the registry is complete — every pool has an endpoint, a wire
//           format, a privacy tier and a quota class
//   law 2   the registry and the key-donation allow-list cannot disagree
//   law 3   a free pool is a BUDGET — quota is monotone, and unknown is
//           NEUTRAL (never 0, never "exhausted")
//   law 4   every route mode carries a quota weight (the module contract)
//   law 5   a 429 is a MEASUREMENT — it marks the pool throttled, honours
//           Retry-After (seconds AND an HTTP-date), and never causes a tight
//           retry loop
//   law 6   a SENSITIVE payload never rides a permissive tier — and a normal
//           one still may
//   law 7   a pool with no key is never probed and never routed to
//   law 8   no data is no number — null, never 0
//   law 9   every provider's answer is translated into OpenAI shape
//   law 10  with no database the whole thing still works (local-first)
//
// Run: cd api && node --test tests/free-pools.test.js

const test = require('node:test');
const assert = require('node:assert/strict');

const freePools = require('../lib/free-pools');
const adapters = require('../lib/free-pools-adapters');
const freeQuota = require('../lib/free-quota');
const freeHealth = require('../lib/free-health');
const freeProbe = require('../lib/free-probe');
const keyDonation = require('../lib/key-donation');
const rf = require('../lib/route-factors');
const { ProviderClient, resolveChatEndpoint } = require('../lib/providers');

// ── law 1: the registry is complete ────────────────────────────────────────

test('law 1: every pool declares an endpoint, a wire, a privacy tier and a quota class', () => {
    const pools = freePools.allPools();
    assert.ok(pools.length >= 14, 'the registry must carry the fourteen pools');
    for (const p of pools) {
        assert.ok(p.id && /^[a-z0-9_]+$/.test(p.id), 'pool id: ' + p.id);
        assert.ok(p.baseUrl && /^https?:\/\//.test(p.baseUrl), p.id + ' needs an http(s) baseUrl');
        assert.ok(p.chatPath && p.chatPath.startsWith('/'), p.id + ' needs a chat path');
        assert.ok(p.wire && ['openai', 'google', 'anthropic', 'cohere', 'cloudflare'].includes(p.wire),
            p.id + ' has an unknown wire format: ' + p.wire);
        assert.ok(freePools.PRIVACY_TIERS[p.privacyTier], p.id + ' has no privacy tier');
        assert.ok(p.access && ['free', 'trial', 'paid', 'local', 'donated'].includes(p.access),
            p.id + ' has no access class');
        assert.ok(p.quota && typeof p.quota === 'object', p.id + ' has no quota class');
        assert.ok(p.keyEnv, p.id + ' must name where its key comes from');
        assert.ok(p.models && p.models.length, p.id + ' declares no models');
        for (const m of p.models) {
            assert.ok(m.id, p.id + ' has a model with no id');
            assert.ok(typeof m.ctx === 'number', p.id + '/' + m.id + ' has no context length');
            assert.ok(Array.isArray(m.caps), p.id + '/' + m.id + ' has no capability list');
        }
    }
});

test('law 1: the registry ids are unique and the lookups agree', () => {
    const ids = freePools.knownPoolIds();
    assert.equal(new Set(ids).size, ids.length, 'duplicate pool ids');
    for (const id of ids) {
        const p = freePools.poolOf(id);
        assert.ok(p, 'poolOf must find ' + id);
        assert.equal(p.id, id);
        assert.equal(freePools.poolOf(id.toUpperCase()).id, id, 'the lookup is case-insensitive');
    }
    assert.equal(freePools.poolOf('nope-not-a-pool'), null, 'an unknown pool is null, never a throw');
    assert.equal(freePools.poolOf(null), null);
});

test('law 1: a chat URL is never half-built', () => {
    assert.equal(freePools.chatUrl('nope', 'x'), null, 'an unknown pool has no URL');
    assert.equal(freePools.chatUrl('groq', null), null, 'no model, no URL');
    const cf = freePools.chatUrl('cloudflare', '@cf/meta/llama-3.1-8b-instruct', { account_id: 'abc' });
    assert.ok(cf.includes('/accounts/abc/ai/run/'), 'the account id must be filled: ' + cf);
    assert.ok(cf.includes('@cf/meta/'), 'a path-shaped model id keeps its slashes: ' + cf);
    const missing = freePools.chatUrl('cloudflare', '@cf/meta/llama-3.1-8b-instruct', {});
    assert.equal(missing, null, 'an unfilled placeholder is not a URL');
});

// ── law 2: the registry and the allow-list cannot disagree ─────────────────

test('law 2: every pool is donatable (the registry IS the allow-list)', () => {
    for (const id of freePools.knownPoolIds()) {
        assert.ok(keyDonation.KNOWN_PROVIDERS.has(id), id + ' is routable but not donatable');
    }
});

test('law 2: the two new wire formats are accepted by ai_providers', () => {
    const sql = require('fs').readFileSync(
        require('path').join(__dirname, '..', 'migrations', '044_hivv_free_pools.sql'), 'utf8');
    assert.ok(sql.includes("'cohere'"), 'the api_format vocabulary must learn cohere');
    assert.ok(sql.includes("'cloudflare'"), 'the api_format vocabulary must learn cloudflare');
    // the FULL vocabulary must be carried forward (the 017/031/037 lesson)
    for (const v of ['openai', 'anthropic', 'google', 'custom']) {
        assert.ok(sql.includes("'" + v + "'"), 'the vocabulary dropped ' + v);
    }
});

// ── law 3: a free pool is a BUDGET ─────────────────────────────────────────

test('law 3: the quota factor is monotone and unknown is NEUTRAL', () => {
    assert.equal(rf.quotaFactor({}), rf.NEUTRAL, 'no data is NEUTRAL, never 0');
    assert.equal(rf.quotaFactor({ rpdUsed: 0, rpdLimit: 50 }), 1, 'an untouched pool is full');
    assert.equal(rf.quotaFactor({ rpdUsed: 50, rpdLimit: 50 }), 0, 'a spent pool is empty');
    const half = rf.quotaFactor({ rpdUsed: 25, rpdLimit: 50 });
    assert.ok(half > 0.4 && half < 0.6, 'half spent reads as half: ' + half);
    // MORE headroom is never worse: as the usage grows the factor falls
    let prev = Infinity;
    for (const used of [0, 10, 20, 30, 40, 50]) {
        const v = rf.quotaFactor({ rpdUsed: used, rpdLimit: 50 });
        assert.ok(v <= prev + 1e-9, 'the quota factor must be monotone (used=' + used + ')');
        prev = v;
    }
    // an unknown limit is unknown, not zero
    assert.equal(rf.quotaFactor({ rpdUsed: 5, rpdLimit: null }), rf.NEUTRAL);
});

test('law 3: every mode carries a quota weight', () => {
    for (const mode of Object.keys(rf.DEFAULT_WEIGHTS)) {
        const w = rf.weightsFor(mode);
        assert.ok(Number.isFinite(w.quota), mode + ' has no quota weight');
        assert.ok(w.quota >= 0, mode + ' has a negative quota weight');
    }
});

test('law 3: the daily cap weighs more than the minute cap', () => {
    // a pool with plenty of minutes left but no daily budget left must read
    // lower than one with a full daily budget and no minutes left
    const dailyGone = rf.quotaFactor({ rpdUsed: 50, rpdLimit: 50, rpmUsed: 0, rpmLimit: 30 });
    const minuteGone = rf.quotaFactor({ rpdUsed: 0, rpdLimit: 50, rpmUsed: 30, rpmLimit: 30 });
    assert.ok(dailyGone < minuteGone, 'the scarcer (daily) cap must weigh more');
});

// ── law 5: a 429 is a measurement ───────────────────────────────────────────

test('law 5: Retry-After is read as seconds AND as an HTTP-date', () => {
    assert.equal(freeQuota.parseRetryAfter('5'), 5000);
    assert.equal(freeQuota.parseRetryAfter('0'), 0);
    assert.equal(freeQuota.parseRetryAfter(null), null, 'an absent header is null');
    assert.equal(freeQuota.parseRetryAfter(''), null);
    assert.equal(freeQuota.parseRetryAfter('soon'), null, 'a nonsense header is null');
    const when = new Date(Date.now() + 30000).toUTCString();
    const parsed = freeQuota.parseRetryAfter(when);
    assert.ok(parsed > 25000 && parsed <= 31000, 'an HTTP-date is read as a delay: ' + parsed);
    assert.equal(freeQuota.parseRetryAfter(new Date(Date.now() - 1000).toUTCString()), 0,
        'a date in the past is zero, never negative');
});

test('law 5: a 429 marks the pool throttled and the window expires', () => {
    freeQuota.reset();
    assert.equal(freeQuota.isThrottled('groq', 'llama-3.3-70b-versatile'), false);
    const res = freeQuota.note429('groq', 'llama-3.3-70b-versatile', 5000);
    assert.ok(res.throttledUntil > Date.now(), 'the pool must be marked throttled');
    assert.equal(freeQuota.isThrottled('groq', 'llama-3.3-70b-versatile'), true);
    // the throttle is PER POOL AND PER MODEL: a sibling model is untouched
    assert.equal(freeQuota.isThrottled('groq', 'llama-3.1-8b-instant'), false,
        'one model 429ing must not blind its sibling');
    assert.equal(freeQuota.isThrottled('openrouter', 'llama-3.3-70b-versatile'), false,
        'one pool 429ing must not blind another');
});

test('law 5: the backoff is jittered and bounded', () => {
    for (let i = 0; i < 50; i++) {
        const ms = freeQuota.backoffMs(3);
        assert.ok(ms >= 0 && ms <= 8000, 'the backoff is bounded: ' + ms);
    }
    // and it is RANDOM - two bees must not retry on the same tick
    const seen = new Set();
    for (let i = 0; i < 20; i++) seen.add(freeQuota.backoffMs(4));
    assert.ok(seen.size > 1, 'the backoff must be jittered');
});

// ── law 6: the retention gate ───────────────────────────────────────────────

test('law 6: a sensitive payload may only ride a strict tier', () => {
    assert.equal(freePools.allowsDataClass('groq', 'public'), true, 'public rides anything');
    assert.equal(freePools.allowsDataClass('groq', 'internal'), true, 'internal rides anything');
    assert.equal(freePools.allowsDataClass('groq', 'sensitive'), false, 'opt_in may not carry a secret');
    assert.equal(freePools.allowsDataClass('pollinations', 'sensitive'), false, 'permissive may not');
    assert.equal(freePools.allowsDataClass('not-a-pool', 'sensitive'), false,
        'an unknown provider is NOT trusted with a secret');
});

test('law 6: the gate is a HARD filter in the router (both paths)', () => {
    const src = require('fs').readFileSync(
        require('path').join(__dirname, '..', 'lib', 'router.js'), 'utf8');
    const gates = src.split('freePools.allowsDataClass(').length - 1;
    assert.ok(gates >= 2,
        'the retention gate must be applied to BOTH the scored tier and the pinned provider');
});

test('law 6: no pool in the registry claims strict without saying why', () => {
    for (const p of freePools.allPools()) {
        if (p.privacyTier === 'strict') {
            assert.ok(p.privacyNote, p.id + ' claims strict without a note');
        }
    }
});

// ── law 7: a pool with no key is never probed ──────────────────────────────

test('law 7: a pool with no key is never probed', async () => {
    freeProbe.resetProbeBudget();
    const out = await freeProbe.probePool('groq', { router: null });
    assert.equal(out.probed, false, 'a pool with no key must not be probed');
    assert.ok(out.error, 'the refusal must say why');
});

test('law 7: an unknown pool is never probed', async () => {
    const out = await freeProbe.probePool('nope-not-a-pool', { router: null });
    assert.equal(out.ok, false);
    assert.equal(out.probed, false);
});

// ── law 8: no data is no number ────────────────────────────────────────────

test('law 8: an unknown limit is null, never 0', () => {
    freeQuota.reset();
    const h = freeQuota.headroom('groq', 'llama-3.3-70b-versatile');
    assert.equal(h.rpm_used, 0, 'a fresh pool HAS used zero');
    assert.equal(h.rpd_limit, 1000);
    assert.equal(h.tpm_limit, null, 'an unknown token limit is null');
    assert.equal(h.tpm_remaining, null, 'and so is its headroom');
    const unknown = freeQuota.headroom('not-a-pool', 'x');
    assert.equal(unknown.rpd_limit, null);
    assert.equal(unknown.rpd_remaining, null);
});

test('law 8: a pool we never reached is unknown, never up and never down', () => {
    freeHealth.reset();
    const h = freeHealth.poolHealth('groq');
    assert.equal(h.status, 'unknown');
    assert.equal(h.ok_count, 0);
    assert.equal(h.ewma_latency_ms, null, 'an unmeasured latency is null, not 0');
    freeHealth.noteOk('groq', 'llama-3.3-70b-versatile', 400);
    assert.equal(freeHealth.poolHealth('groq').status, 'up');
    freeHealth.note429('groq', 'llama-3.3-70b-versatile');
    freeHealth.note429('groq', 'llama-3.3-70b-versatile');
    assert.equal(freeHealth.poolHealth('groq').status, 'degraded',
        'a pool that only 429s is degraded, not down');
    freeHealth.noteFail('cerebras', 'llama-3.3-70b');
    assert.equal(freeHealth.poolHealth('cerebras').status, 'down');
});

// ── law 9: the wire translator ─────────────────────────────────────────────

test('law 9: a Cohere answer becomes an OpenAI frame', () => {
    const adapter = adapters.adapterFor('cohere');
    const parsed = adapter.parseBody({
        message: { content: [{ type: 'text', text: 'hello there' }] },
        usage: { billed_units: { input_tokens: 3, output_tokens: 5 } },
    });
    assert.equal(parsed.content, 'hello there');
    assert.equal(parsed.usage.inputTokens, 3);
    assert.equal(parsed.usage.outputTokens, 5);
    // the streaming envelope
    const streamed = adapter.parseStream(JSON.stringify({
        type: 'content-delta', delta: { message: { content: { text: 'abc' } } },
    }));
    assert.equal(streamed.content, 'abc');
});

test('law 9: a Cloudflare answer becomes an OpenAI frame', () => {
    const adapter = adapters.adapterFor('cloudflare');
    const parsed = adapter.parseBody({ success: true, result: { response: 'hi there' } });
    assert.equal(parsed.content, 'hi there');
    assert.equal(adapter.parseStream(JSON.stringify({ response: 'chunk' })).content, 'chunk');
});

test('law 9: a Google answer becomes an OpenAI frame', () => {
    const adapter = adapters.adapterFor('google');
    const parsed = adapter.parseBody({
        candidates: [{ content: { parts: [{ text: 'gemini says hi' }] } }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
    });
    assert.equal(parsed.content, 'gemini says hi');
    assert.equal(parsed.usage.inputTokens, 4);
});

test('law: the router reads the CLASS fields, not the DB columns', () => {
    // AIProvider exposes isCloud; AIKey exposes apiEndpoint. The router read
    // provider.is_cloud and key.api_endpoint - both undefined on the class -
    // so every cloud key was filed as a LOCAL key and a key's own endpoint
    // was ignored. The only symptom was a 401 from every cloud provider,
    // and no test noticed for months.
    const fs = require('node:fs');
    const path = require('node:path');
    const routerSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'router.js'), 'utf8');
    const providersSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'providers.js'), 'utf8');

    assert.ok(!/provider\.is_cloud/.test(routerSrc),
        'AIProvider exposes isCloud - reading provider.is_cloud found undefined');
    assert.ok(!/key\.api_endpoint/.test(routerSrc),
        'AIKey exposes apiEndpoint - reading key.api_endpoint found undefined');
    assert.ok(!/this\.key\.api_endpoint/.test(providersSrc),
        'AIKey exposes apiEndpoint - reading this.key.api_endpoint found undefined');

    // and the class fields exist under those names
    const { AIProvider, AIKey } = require('../lib/providers');
    assert.strictEqual(new AIProvider({ is_cloud: true }).isCloud, true);
    assert.strictEqual(new AIProvider({ is_cloud: false }).isCloud, false);
    assert.strictEqual(new AIKey({ api_endpoint: 'https://x.test/v1' }).apiEndpoint, 'https://x.test/v1');
});

test('law 5: a 402 with a retry hint is a THROTTLE, not a failure', async () => {
    // Pollinations does not send 429. It answers 402 with a body that says
    // "Free limit reached: 1 reply every 45 seconds per IP. Retry after 16s".
    // Treating that as a plain failure would burn three retries against a
    // pool that just said "come back in 16 seconds".
    const http = require('node:http');
    const { ProviderClient, AIProvider, AIKey } = require('../lib/providers');
    const freePools = require('../lib/free-pools');

    const server = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            res.writeHead(402, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                status: 402, success: false,
                error: {
                    code: 'FREE_LIMIT',
                    message: 'Free limit reached: 1 reply every 45 seconds per IP. Retry after 16s, or get unlimited replies with a Pollinations API key',
                },
            }));
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    try {
        const pool = freePools.poolOf('pollinations');
        const prov = new AIProvider({
            id: 1, name: 'pollinations', api_format: 'openai',
            default_endpoint: 'http://127.0.0.1:' + port + '/chat/completions',
            is_cloud: true,
        });
        // the KEY's own api_endpoint wins over the registry's - that is how
        // the fake upstream is reached at all
        const key = new AIKey({
            id: 1, key_value: '', model: 'openai-fast', priority: 50, weight: 1,
            api_endpoint: 'http://127.0.0.1:' + port + '/chat/completions',
        });
        const client = new ProviderClient(key, prov);

        const res = await client.makeRequest('openai-fast', [{ role: 'user', content: 'hi' }], null, { timeout: 10000 });
        assert.equal(res.ok, false);
        assert.equal(res.throttled, true, 'a 402 rate-limit body must be a THROTTLE');
        assert.equal(res.status, 402);
        assert.equal(res.retryAfterMs, 16000,
            'the retry hint in the body must be honoured: ' + JSON.stringify(res));

        // and the quota book must honour it
        freeQuota.reset();
        freeQuota.note429('pollinations', 'openai-fast', res.retryAfterMs);
        assert.equal(freeQuota.isThrottled('pollinations', 'openai-fast'), true);
        assert.equal(freeQuota.isThrottled('pollinations', 'other-model'), false);
    } finally {
        server.close();
    }
});

test('law 9: the translator emits OpenAI frames for a non-OpenAI dialect', () => {
    const { WireTranslator } = require('../lib/providers');
    const chunks = [];
    const sink = { write: (s) => chunks.push(s), end: () => {} };
    const tr = new WireTranslator('cohere', sink);
    tr.write('data: {"type":"content-delta","delta":{"message":{"content":{"text":"he"}}}}\n\n');
    tr.write('data: {"type":"content-delta","delta":{"message":{"content":{"text":"llo"}}}}\n\n');
    tr.end();
    const body = chunks.join('');
    assert.ok(body.includes('"choices"'), 'the frames must be OpenAI-shaped: ' + body);
    assert.ok(body.includes('"content":"he"'), 'the text must survive: ' + body);
    assert.ok(body.includes('[DONE]'), 'the stream must terminate: ' + body);
});

test('law 9: the translator handles a single JSON body (a provider that ignored stream)', () => {
    const { WireTranslator } = require('../lib/providers');
    const chunks = [];
    const sink = { write: (s) => chunks.push(s), end: () => {} };
    const tr = new WireTranslator('google', sink);
    tr.write(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'one shot' }] } }],
    }));
    tr.end();
    const body = chunks.join('');
    assert.ok(body.includes('one shot'), 'the body must be translated: ' + body);
    assert.ok(body.includes('[DONE]'));
});

test('law 9: an unknown dialect falls back to OpenAI (fail-open)', () => {
    assert.equal(adapters.adapterFor('not-a-dialect').wire, 'openai');
    assert.equal(adapters.adapterFor(undefined).wire, 'openai');
});

test('law 9: the endpoint resolver honours a key override first', () => {
    const url = resolveChatEndpoint({
        providerName: 'groq',
        keyEndpoint: 'https://proxy.example/v1/chat/completions',
        providerDefault: 'https://api.groq.com/openai/v1/chat/completions',
        pool: freePools.poolOf('groq'),
        model: 'llama-3.3-70b-versatile',
    });
    assert.equal(url, 'https://proxy.example/v1/chat/completions',
        "the key's own endpoint wins - it is the operator's override");
});

// ── law 10: local-first ────────────────────────────────────────────────────

test('law 10: with no database the quota book and the health ledger still work', () => {
    freeQuota.init(null);
    freeQuota.reset();
    freeQuota.noteRequest('groq', 'llama-3.3-70b-versatile');
    const h = freeQuota.headroom('groq', 'llama-3.3-70b-versatile');
    assert.equal(h.rpd_used, 1);
    assert.ok(h.rpd_remaining < h.rpd_limit);
    freeHealth.reset();
    freeHealth.noteOk('groq', 'llama-3.3-70b-versatile', 300);
    assert.equal(freeHealth.poolHealth('groq').status, 'up');
});

test('law 8: the LIVE headroom and the DECLARED class are two names', () => {
    // 'quota' is what is left RIGHT NOW; 'quota_class' is what the registry
    // declares. One name for both truths would let a reader mistake a
    // declared 1500 for a measured 1500 — and only one of them moves.
    const src = require('fs').readFileSync(
        require('path').join(__dirname, '..', 'routes', 'free-routes.js'), 'utf8');
    assert.ok(src.includes('quota: state.quota'), 'the live headroom is quota');
    assert.ok(src.includes('quota_class: base.quota'), 'the declared class is quota_class');
});

test('law 10: the pool projection never carries a credential', () => {
    for (const p of freePools.allPools()) {
        const d = freePools.describePool(p);
        const text = JSON.stringify(d);
        // a SIGNUP url may say 'apikey' - that is a link to a key page, not a
        // key. What must never appear is a credential FIELD or a value.
        assert.ok(!/"(api[_-]?key|key[_-]?value|secret|token|password|bearer)"\s*:/i.test(text),
            p.id + ' leaks a credential field: ' + text);
        assert.ok(!/Bearer [A-Za-z0-9._-]{8,}/.test(text),
            p.id + ' leaks a bearer token: ' + text);
        assert.ok(!/[A-Fa-f0-9]{40,}/.test(text),
            p.id + ' leaks a long hex secret: ' + text);
        assert.equal(d.key_env, undefined, 'the projection must not name the key variable');
        assert.equal(d.keyEnv, undefined, 'the projection must not name the key variable');
    }
});
