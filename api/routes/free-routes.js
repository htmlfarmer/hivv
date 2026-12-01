// api/routes/free-routes.js — THE FREE POOL DOORS.
//
// WHAT THIS IS
// ────────────
// The read surface for the free pools: what exists, what it costs, what it
// does with your data, how much of today's budget is left, and which pool
// actually answered.
//
// THE LAWS
// ───────
// 1. NO CREDENTIAL EVER LEAVES THIS DOOR. A pool reports "key_present":
//   true/false. The key itself is encrypted in ai_keys and stays there.
//
// 2. NO DATA, NO NUMBER. A limit we do not know is null, never 0. A pool we
//   have never reached is "unknown", never "up" and never "down".
//
// 3. THE REGISTRY IS CODE (api/lib/free-pools.js). The database holds the
//   runtime state (counters, health, discovery results). This door reads
//   BOTH and joins them.
//
// 4. WRITES ARE OPERATOR-ONLY. Probing a pool spends a real request against
//   a real quota; discovering writes rows. Both need the operator gate.
//
// 5. READ-ONLY IN THE OTHER DIRECTION. Nothing here can make the hive route
//   anywhere new — the retention gate and the quota book own that.

'use strict';

const express = require('express');
const router = express.Router();

const freePools = require('../lib/free-pools');
const freeQuota = require('../lib/free-quota');
const freeHealth = require('../lib/free-health');

let pool = null;
let aiRouter = null;
let keyScopes = null;
let isAdmin = null;

router.inject = (opts = {}) => {
    pool = opts.pool || null;
    aiRouter = opts.router || null;
    keyScopes = opts.keyScopes || null;
    isAdmin = typeof opts.isAdmin === 'function' ? opts.isAdmin : null;
};

// ── helpers ────────────────────────────────────────────────────────────────

const CONTROL_TOKEN = process.env.HIVV_CONTROL_TOKEN || '';

function _ip(req) { return req.ip || req.connection?.remoteAddress || ''; }

/**
 * Is the caller an OPERATOR? Loopback, the control token, or an admin
 * session - the same three gates the policy surface uses. A probe spends a
 * real request against a real quota and a discovery writes rows, so both
 * are operator-only.
 */
async function _operator(req) {
    if (isAdmin) {
        try { if (await isAdmin(req)) return true; } catch (e) { /* fall through */ }
    }
    const ip = _ip(req);
    if (ip.includes('127.0.0.1') || ip.includes('::1')) return true;
    const token = req.headers['x-control-token'];
    if (CONTROL_TOKEN && token) {
        const crypto = require('crypto');
        try {
            const a = Buffer.from(CONTROL_TOKEN), b = Buffer.from(String(token));
            if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
        } catch (e) { /* not an operator */ }
    }
    try {
        const { getSession, pool: db } = require('../server');
        const session = await getSession(req);
        if (session && session.userId && db) {
            const r = await db.query('SELECT role FROM users WHERE id = $1', [session.userId]);
            if (['admin', 'owner'].includes(r.rows[0] && r.rows[0].role)) return true;
        }
    } catch (e) { /* no session, no database - not an operator */ }
    return false;
}

/** Does this pool have a usable key in the hive? A BOOLEAN, never the key. */
function keyPresent(poolId) {
    if (!aiRouter) return false;
    try {
        const prov = aiRouter.providers && aiRouter.providers.get(poolId);
        if (!prov) return false;
        const keys = aiRouter.keysByProvider && aiRouter.keysByProvider.get(prov.id);
        return !!(keys && keys.length);
    } catch (e) {
        return false;
    }
}

/** The health + quota of one pool, joined for the operator. */
function poolState(poolId) {
    const health = freeHealth.poolHealth(poolId);
    const quota = freeQuota.poolHeadroom(poolId);
    return {
        health: {
            status: health.status,
            ok_count: health.ok_count,
            fail_count: health.fail_count,
            count_429: health.count_429,
            ewma_latency_ms: health.ewma_latency_ms,
            last_ok_at: health.last_ok_at,
            last_verified_at: health.last_verified_at,
        },
        quota: {
            rpm: { limit: quota.rpm_limit, used: quota.rpm_used, remaining: quota.rpm_remaining },
            rpd: { limit: quota.rpd_limit, used: quota.rpd_used, remaining: quota.rpd_remaining },
            tpm: { limit: quota.tpm_limit, used: quota.tpm_used, remaining: quota.tpm_remaining },
            tpd: { limit: quota.tpd_limit, used: quota.tpd_used, remaining: quota.tpd_remaining },
            throttled_until: quota.throttled_until,
            reset: quota.reset,
        },
    };
}

/** One pool, projected for the public. */
function projectPool(p) {
    const state = poolState(p.id);
    const base = freePools.describePool(p);
    return {
        ...base,
        pricing: p.pricing || p.access,
        key_present: keyPresent(p.id),
        // WHAT A PERSON NEEDS, so the page and an agent can both answer
        // "how do I get this one?" without guessing.
        key_env: p.keyEnv || null,
        keyless: !!(p.auth && p.auth.optional),
        needs_card: p.needsCard ?? null,
        needs_phone: p.needsPhone ?? null,
        sign_up_note: p.signUpNote || null,
        quota_note: p.quotaNote || null,
        // the ONE command that adds it
        how_to_add: (p.auth && p.auth.optional)
            ? 'hivv free enable ' + p.id
            : 'hivv free add ' + p.id + '   # paste the key when prompted',
        health: state.health,
        // 'quota' is the LIVE headroom (limit/used/remaining, null when we
        // do not know); 'quota_class' is the registry's declared class. Two
        // different truths, two different names - never one name for both.
        quota: state.quota,
        quota_class: base.quota,
        quota_note: p.quotaNote || null,
    };
}

// ── the models registry ────────────────────────────────────────────────────

let schemaReady = false;

/**
 * Schema self-heal (the 034 lesson): a box that never ran migration 044
 * still serves the registry.
 */
async function ensureSchema() {
    if (!pool || schemaReady) return;
    try {
        await pool.query(`CREATE TABLE IF NOT EXISTS ai_models (
            id                 VARCHAR(220) PRIMARY KEY,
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
            updated_at         TIMESTAMPTZ  NOT NULL DEFAULT NOW()
        )`);
        await pool.query(`CREATE TABLE IF NOT EXISTS ai_model_capabilities (
            model_id    VARCHAR(220) NOT NULL REFERENCES ai_models(id) ON DELETE CASCADE,
            capability  VARCHAR(40)  NOT NULL,
            modality    VARCHAR(20)  NOT NULL DEFAULT 'text',
            PRIMARY KEY (model_id, capability, modality)
        )`);
        schemaReady = true;
    } catch (e) {
        console.warn('[FREE] schema self-heal failed:', e.message);
    }
}

/**
 * The unified model registry — the code registry plus anything DISCOVERED
 * from a provider's live catalogue.
 */
async function allModels() {
    await ensureSchema();
    const rows = freePools.allModels();
    if (!pool) return rows;
    try {
        const r = await pool.query(
            'SELECT id, provider_id, model_id, display_name, context_length, max_output_tokens,'
            + ' access_type, privacy_tier, license, source, last_verified FROM ai_models');
        const seen = new Set(rows.map(m => m.provider_id + ':' + m.id));
        for (const row of r.rows) {
            const key = row.provider_id + ':' + row.model_id;
            if (seen.has(key)) continue;
            seen.add(key);
            rows.push({
                id: row.model_id,
                provider_id: row.provider_id,
                display_name: row.display_name || row.model_id,
                context_length: row.context_length,
                max_output_tokens: row.max_output_tokens,
                tool_calling: false,
                vision: false,
                streaming: true,
                capabilities: [],
                modality: 'text',
                license: row.license,
                quality: 5,
                access_type: row.access_type,
                privacy_tier: row.privacy_tier,
                source: row.source,
                last_verified: row.last_verified,
            });
        }
    } catch (e) {
        // The table may not exist on a box that missed the migration.
        console.warn('[FREE] model registry read failed:', e.message);
    }
    return rows;
}

function filterModels(models, q) {
    const has = (v) => v != null && v !== '';
    let out = models;

    if (has(q.capability)) {
        const want = String(q.capability).toLowerCase();
        out = out.filter(m => (m.capabilities || []).map(c => String(c).toLowerCase()).includes(want)
            || (want === 'tools' && m.tool_calling)
            || (want === 'vision' && m.vision));
    }
    if (has(q.modality)) {
        const want = String(q.modality).toLowerCase();
        out = out.filter(m => String(m.modality || 'text').toLowerCase() === want);
    }
    if (has(q.access)) {
        const want = String(q.access).toLowerCase();
        out = out.filter(m => String(m.access_type || '').toLowerCase() === want);
    }
    if (has(q.provider)) {
        const want = String(q.provider).toLowerCase();
        out = out.filter(m => String(m.provider_id || '').toLowerCase() === want);
    }
    if (has(q.tools)) {
        const want = q.tools === true || q.tools === 'true' || q.tools === '1';
        out = out.filter(m => !!m.tool_calling === want);
    }
    if (has(q.streaming)) {
        const want = q.streaming === true || q.streaming === 'true' || q.streaming === '1';
        out = out.filter(m => !!m.streaming === want);
    }
    if (has(q.vision)) {
        const want = q.vision === true || q.vision === 'true' || q.vision === '1';
        out = out.filter(m => !!m.vision === want);
    }
    if (q.min_context != null && q.min_context !== '') {
        const min = parseInt(q.min_context, 10);
        if (Number.isFinite(min)) out = out.filter(m => (m.context_length || 0) >= min);
    }
    if (has(q.q)) {
        const needle = String(q.q).toLowerCase();
        out = out.filter(m => String(m.id).toLowerCase().includes(needle)
            || String(m.display_name || '').toLowerCase().includes(needle)
            || String(m.provider_id || '').toLowerCase().includes(needle));
    }
    if (q.available === true || q.available === 'true' || q.available === '1') {
        out = out.filter(m => {
            const h = freeHealth.healthOf(m.provider_id, m.id);
            return h.status === 'up';
        });
    }
    return out;
}

// ── the doors ──────────────────────────────────────────────────────────────

// GET /api/free/providers — every pool, with its quota class and health.
router.get('/providers', (req, res) => {
    const pools = freePools.allPools().map(projectPool);
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ pools, total: pools.length });
});

// GET /api/free/providers/:id — one pool, in detail.
router.get('/providers/:id', (req, res) => {
    const p = freePools.poolOf(req.params.id);
    if (!p) return res.status(404).json({ error: { message: 'unknown pool', pool: req.params.id } });
    const out = projectPool(p);
    out.models_detail = freePools.modelsOf(p.id).map(m => freePools.describeModel(m, p.id));
    res.json(out);
});

// GET /api/free/models — the unified registry, with every filter.
router.get('/models', async (req, res) => {
    const models = await allModels();
    const out = filterModels(models, req.query || {});
    const limit = Math.min(parseInt(req.query.limit, 10) || 500, 2000);
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ total: out.length, models: out.slice(0, limit) });
});

// GET /api/free/models/:id — one model.
router.get('/models/:id', async (req, res) => {
    const id = String(req.params.id || '');
    const models = await allModels();
    const found = models.find(m => m.id === id || (m.provider_id + ':' + m.id) === id);
    if (!found) return res.status(404).json({ error: { message: 'unknown model', model: id } });
    res.json(found);
});

// GET /api/free/status — live quota headroom, pool by pool.
router.get('/status', (req, res) => {
    const pools = freePools.allPools().map(p => {
        const state = poolState(p.id);
        return {
            id: p.id,
            name: p.name,
            access: p.access,
            privacy_tier: p.privacy_tier,
            rpm: state.quota.rpm,
            rpd: state.quota.rpd,
            tpm: state.quota.tpm,
            tpd: state.quota.tpd,
            throttled_until: state.quota.throttled_until,
            reset: state.quota.reset,
            status: state.health.status,
            key_present: keyPresent(p.id),
        };
    });
    res.set('Cache-Control', 'no-store');
    res.json({
        pools,
        total: pools.length,
        note: 'null means we do not know — never zero; unknown status means we have never reached it',
    });
});

// GET /api/free/observatory — per-pool performance.
router.get('/observatory', (req, res) => {
    const pools = freePools.allPools().map(p => {
        const state = poolState(p.id);
        const perModel = freeHealth.all().filter(h => h.provider_id === p.id);
        return {
            id: p.id,
            name: p.name,
            status: state.health.status,
            ok_count: state.health.ok_count,
            fail_count: state.health.fail_count,
            count_429: state.health.count_429,
            ewma_latency_ms: state.health.ewma_latency_ms,
            last_ok_at: state.health.last_ok_at,
            last_verified_at: state.health.last_verified_at,
            models: perModel.length,
            rpd_remaining: state.quota.rpd.remaining,
        };
    });
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ pools, total: pools.length });
});

// POST /api/free/probe/:id — shadow-probe a pool (operator only).
router.post('/probe/:id', async (req, res) => {
    if (!await _operator(req)) {
        return res.status(403).json({ error: { message: 'operator only — probing spends a real request against a real quota' } });
    }
    const p = freePools.poolOf(req.params.id);
    if (!p) return res.status(404).json({ error: { message: 'unknown pool', pool: req.params.id } });
    let probe;
    try {
        probe = require('../lib/free-probe');
    } catch (e) {
        return res.status(501).json({ error: { message: 'the probe module is not installed yet' } });
    }
    try {
        const out = await probe.probePool(p, { router: aiRouter });
        res.json(out);
    } catch (e) {
        res.status(502).json({ error: { message: 'probe failed: ' + String(e.message || e).slice(0, 200) } });
    }
});

// ── ENABLE / DISABLE ───────────────────────────────────────────────────────
//
// A pool whose auth is OPTIONAL (the provider genuinely needs no
// credential) can be switched ON without a key. The opt-in is EXPLICIT:
// the operator says yes, because a permissive external pool must never
// start answering the hive's traffic by accident.
//
// The opt-in is stored as an ai_keys row with an EMPTY key value - the
// ONE credential store, and "empty" honestly means "no credential". The
// row also carries the pool's OWN quota class as the key's spend cap, so
// the hive can never outrun the provider's real budget even if the
// registry's numbers are optimistic.

router.post('/enable/:id', async (req, res) => {
    if (!await _operator(req)) {
        return res.status(403).json({ error: { message: 'operator only — enabling a pool changes where the hive traffic goes' } });
    }
    const p = freePools.poolOf(req.params.id);
    if (!p) return res.status(404).json({ error: { message: 'unknown pool', pool: req.params.id } });
    if (!(p.auth && p.auth.optional)) {
        return res.status(400).json({
            error: { message: p.id + ' needs a key — use hivv free add ' + p.id },
            needs_key: true,
            signup_url: p.signupUrl || null,
        });
    }
    if (!pool) {
        return res.status(503).json({ error: { message: 'no database — a keyless pool cannot be registered' } });
    }
    const prov = await pool.query('SELECT id FROM ai_providers WHERE name = $1', [p.id]);
    if (!prov.rows.length) {
        return res.status(503).json({ error: { message: 'the provider row is missing — is migration 044 applied?' } });
    }
    const rpm = (p.quota && p.quota.rpm) || 60;
    const rpd = (p.quota && p.quota.rpd) || 500;
    const cap = await pool.query(
        'SELECT id FROM ai_keys WHERE provider_id = $1 AND key_name = $2',
        [prov.rows[0].id, 'keyless']);
    if (cap.rows.length) {
        await pool.query(
            'UPDATE ai_keys SET is_active = TRUE, model = $1, max_requests_per_hour = $2,'
            + ' max_tokens_per_day = $3, notes = $4 WHERE id = $5',
            ['*', rpm, rpd * 500, 'keyless - this provider does not require a key', cap.rows[0].id]);
    } else {
        await pool.query(
            'INSERT INTO ai_keys (provider_id, key_name, key_value, model, is_active, is_shared,'
            + ' max_requests_per_hour, max_tokens_per_day, notes)'
            + ' VALUES ($1, $2, $3, $4, TRUE, TRUE, $5, $6, $7)',
            [prov.rows[0].id, 'keyless', '', '*', rpm, rpd * 500,
             'keyless - this provider does not require a key']);
    }
    try { if (aiRouter && aiRouter.loadKeys) await aiRouter.loadKeys(); } catch (e) { /* reload is best-effort */ }
    res.json({
        ok: true, pool: p.id, keyless: true, enabled: true,
        quota_class: { rpm, rpd },
        note: 'the pool answers non-sensitive traffic only — its privacy tier is ' + p.privacyTier,
    });
});

router.post('/disable/:id', async (req, res) => {
    if (!await _operator(req)) {
        return res.status(403).json({ error: { message: 'operator only — disabling a pool changes where the hive traffic goes' } });
    }
    const p = freePools.poolOf(req.params.id);
    if (!p) return res.status(404).json({ error: { message: 'unknown pool', pool: req.params.id } });
    if (!pool) {
        return res.status(503).json({ error: { message: 'no database' } });
    }
    const prov = await pool.query('SELECT id FROM ai_providers WHERE name = $1', [p.id]);
    if (!prov.rows.length) return res.json({ ok: true, pool: p.id, enabled: false });
    const r = await pool.query(
        'UPDATE ai_keys SET is_active = FALSE WHERE provider_id = $1 AND key_name = $2',
        [prov.rows[0].id, 'keyless']);
    try { if (aiRouter && aiRouter.loadKeys) await aiRouter.loadKeys(); } catch (e) { /* reload is best-effort */ }
    res.json({ ok: true, pool: p.id, enabled: false, deactivated: r.rowCount });
});

// POST /api/free/keys — register a pool key in ONE call (operator only).
//
// An agent that finds the registry should be able to add a pool without
// hunting for a CLI. The body is { provider, api_key, model? }. The key is
// encrypted into ai_keys (the ONE credential store) and the pool's own quota
// class becomes the key's spend cap, so the hive can never outrun the
// provider's real budget.
router.post('/keys', async (req, res) => {
    if (!await _operator(req)) {
        return res.status(403).json({ error: { message: 'operator only — adding a key changes where the hive traffic goes' } });
    }
    const body = req.body || {};
    const p = freePools.poolOf(body.provider);
    if (!p) {
        return res.status(404).json({
            error: { message: 'unknown pool' },
            pools: freePools.knownPoolIds(),
        });
    }
    if (p.auth && p.auth.optional) {
        return res.status(400).json({
            error: { message: p.id + ' needs no key — use POST /api/free/enable/' + p.id },
            keyless: true,
        });
    }
    const raw = String(body.api_key || '').trim();
    if (!raw || raw.length < 8) {
        return res.status(400).json({ error: { message: 'api_key required (8+ characters)' } });
    }
    if (!pool) {
        return res.status(503).json({ error: { message: 'no database — a key cannot be registered' } });
    }
    const prov = await pool.query('SELECT id FROM ai_providers WHERE name = $1', [p.id]);
    if (!prov.rows.length) {
        return res.status(503).json({ error: { message: 'the provider row is missing — is migration 044 applied?' } });
    }
    const { encryptKey } = require('../lib/crypto-utils');
    const rpm = (p.quota && p.quota.rpm) || 60;
    const rpd = (p.quota && p.quota.rpd) || 500;
    const cap = await pool.query(
        'SELECT id FROM ai_keys WHERE provider_id = $1 AND key_name = $2',
        [prov.rows[0].id, 'free-pool']);
    const values = [
        prov.rows[0].id, 'free-pool', encryptKey(raw),
        body.model || '*', rpm, rpd * 500,
        'added via POST /api/free/keys',
    ];
    if (cap.rows.length) {
        await pool.query(
            'UPDATE ai_keys SET key_value = $1, model = $2, max_requests_per_hour = $3,'
            + ' max_tokens_per_day = $4, is_active = TRUE, is_shared = TRUE, notes = $5'
            + ' WHERE id = $6',
            [values[2], values[3], values[4], values[5], values[6], cap.rows[0].id]);
    } else {
        await pool.query(
            'INSERT INTO ai_keys (provider_id, key_name, key_value, model, is_active, is_shared,'
            + ' max_requests_per_hour, max_tokens_per_day, notes)'
            + ' VALUES ($1, $2, $3, $4, TRUE, TRUE, $5, $6, $7)',
            values);
    }
    try { if (aiRouter && aiRouter.loadKeys) await aiRouter.loadKeys(); } catch (e) { /* reload is best-effort */ }
    res.json({
        ok: true, provider: p.id, model: body.model || '*',
        spend_cap: { requests_per_hour: rpm, tokens_per_day: rpd * 500 },
        note: 'the key is encrypted at rest and never returned by any door',
    });
});

// POST /api/free/benchmark/:id — measure a model (operator only).
// Reports the two numbers the router's factors read: tokens/sec and latency.
router.post('/benchmark/:id', async (req, res) => {
    if (!await _operator(req)) {
        return res.status(403).json({ error: { message: 'operator only — a benchmark spends real requests against a real quota' } });
    }
    let probe;
    try {
        probe = require('../lib/free-probe');
    } catch (e) {
        return res.status(501).json({ error: { message: 'the probe module is not installed yet' } });
    }
    const p = freePools.poolOf(req.params.id);
    if (!p) return res.status(404).json({ error: { message: 'unknown pool', pool: req.params.id } });
    const body = req.body || {};
    try {
        const out = await probe.benchmarkModel(p, body.model || null, {
            router: aiRouter,
            runs: body.runs,
        });
        res.json(out);
    } catch (e) {
        res.status(502).json({ error: { message: 'benchmark failed: ' + String(e.message || e).slice(0, 200) } });
    }
});

// POST /api/free/discover — pull a provider's live catalogue (operator only).
router.post('/discover', async (req, res) => {
    if (!await _operator(req)) {
        return res.status(403).json({ error: { message: 'operator only — discovery writes rows' } });
    }
    let probe;
    try {
        probe = require('../lib/free-probe');
    } catch (e) {
        return res.status(501).json({ error: { message: 'the probe module is not installed yet' } });
    }
    const which = req.body && req.body.provider;
    const p = which ? freePools.poolOf(which) : null;
    if (which && !p) return res.status(404).json({ error: { message: 'unknown pool', pool: which } });
    const targets = p ? [p] : freePools.allPools();
    const out = [];
    for (const t of targets) {
        try {
            out.push(await probe.discoverModels(t, { router: aiRouter, db: pool }));
        } catch (e) {
            out.push({ pool: t.id, ok: false, error: String(e.message || e).slice(0, 200) });
        }
    }
    res.json({ results: out, total: out.length });
});

// ── the agent-facing subset (mounted at /v1) ──────────────────────────────
//
// An agent that lands on HIVV should be able to ASK what is available, with
// the same filters the platform uses internally. These two doors are the
// machine-readable contract.

const v1router = express.Router();

// NOTE: the paths are /free/providers and /free/models (the router is
// mounted at /v1). '/v1/models' is ALREADY the OpenAI-compatible surface
// (the provider list every OpenAI client probes) — it must not be shadowed,
// and it must not change shape for the clients that already read it.
v1router.get('/free/providers', (req, res) => {
    const pools = freePools.allPools().map(p => ({
        id: p.id,
        name: p.name,
        access: p.access,
        pricing: p.pricing || p.access,
        privacy_tier: p.privacyTier || 'unknown',
        privacy_note: p.privacyNote || null,
        base_url: p.baseUrl,
        quota: {
            rpm: p.quota?.rpm ?? null,
            rpd: p.quota?.rpd ?? null,
            tpm: p.quota?.tpm ?? null,
            tpd: p.quota?.tpd ?? null,
        },
        models: (p.models || []).length,
        available: keyPresent(p.id),
        signup_url: p.signupUrl || null,
        terms_url: p.termsUrl || null,
    }));
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ object: 'list', total: pools.length, data: pools });
});

v1router.get('/free/models', async (req, res) => {
    const models = await allModels();
    const out = filterModels(models, req.query || {});
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ object: 'list', total: out.length, data: out });
});

v1router.get('/free/models/:id', async (req, res) => {
    const id = String(req.params.id || '');
    const models = await allModels();
    const found = models.find(m => m.id === id || (m.provider_id + ':' + m.id) === id);
    if (!found) return res.status(404).json({ error: { message: 'unknown model', model: id } });
    res.json(found);
});


// ── the observatory trio (the agent-facing performance view) ───────────────
//
//   /v1/free/observatory/providers - per-pool performance
//   /v1/free/observatory/models    - per-model performance
//   /v1/free/observatory/usage     - quota + usage
//
// The same numbers the operator sees at /api/free/observatory and
// /api/free/status — one assembly, so the agent and the operator can
// never be told two different things.

v1router.get('/free/observatory/providers', (req, res) => {
    const pools = freePools.allPools().map(p => {
        const state = poolState(p.id);
        return {
            id: p.id, name: p.name, access: p.access,
            privacy_tier: p.privacyTier || 'unknown',
            status: state.health.status,
            ok_count: state.health.ok_count,
            fail_count: state.health.fail_count,
            count_429: state.health.count_429,
            ewma_latency_ms: state.health.ewma_latency_ms,
            last_ok_at: state.health.last_ok_at,
            last_verified_at: state.health.last_verified_at,
            rpd_remaining: state.quota.rpd.remaining,
        };
    });
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ object: 'list', total: pools.length, data: pools });
});

v1router.get('/free/observatory/models', (req, res) => {
    const rows = freeHealth.all().map(h => ({
        provider_id: h.provider_id,
        model_id: h.model_id,
        status: h.status,
        ok_count: h.ok_count,
        fail_count: h.fail_count,
        count_429: h.count_429,
        ewma_latency_ms: h.ewma_latency_ms,
        last_ok_at: h.last_ok_at,
        last_verified_at: h.last_verified_at,
    }));
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ object: 'list', total: rows.length, data: rows });
});

v1router.get('/free/observatory/usage', (req, res) => {
    const pools = freePools.allPools().map(p => {
        const state = poolState(p.id);
        return {
            id: p.id,
            rpm: state.quota.rpm,
            rpd: state.quota.rpd,
            tpm: state.quota.tpm,
            tpd: state.quota.tpd,
            throttled_until: state.quota.throttled_until,
            reset: state.quota.reset,
        };
    });
    res.set('Cache-Control', 'no-store');
    res.json({
        object: 'list', total: pools.length, data: pools,
        note: 'null means we do not know — never zero; unknown status means we have never reached it',
    });
});

module.exports = router;
module.exports.router = router;
module.exports.v1router = v1router;
module.exports.allModels = allModels;
module.exports.filterModels = filterModels;
module.exports.projectPool = projectPool;
