// api/lib/free-health.js — THE HEALTH LEDGER.
//
// WHAT IT ANSWERS
// ───────────────
// For every free pool and model:
//   · is it up, degraded, or down?
//   · how often did it answer?
//   · how often did it say 429?
//   · how fast is it (EWMA latency)?
//   · when did we last hear from it?
//
// THE LAWS
// ───────
// 1. NO DATA IS NOT HEALTH. A pool we have never reached is 'unknown' —
//    never 'up' and never 'down'. A pool that has only ever 429'd is
//    'degraded' (it is reachable, it is just out of budget) — not 'down'.
//
// 2. THE KEY IS PROVIDER *AND* MODEL, exactly like the perf store and the
//    quota counters. One model failing must not paint its siblings.
//
// 3. THE STATUS IS DERIVED, NEVER STORED. It is a function of the counters,
//    so it cannot drift from the evidence.
//
// 4. LOCAL-FIRST. No database → the ledger runs in memory.

'use strict';

const EWMA_ALPHA = 0.3;

// key: providerId::modelId
const rows = new Map();

function _key(providerId, modelId) {
    return String(providerId || 'unknown') + '::' + String(modelId || '*');
}

function _row(providerId, modelId) {
    const k = _key(providerId, modelId);
    let r = rows.get(k);
    if (!r) {
        r = {
            provider_id: providerId, model_id: modelId || '*',
            ok: 0, fail: 0, count429: 0,
            latencyMs: null, ewmaLatencyMs: null,
            lastOkAt: null, lastErrorAt: null, lastError: null,
            lastVerifiedAt: null, verifiedModels: {},
        };
        rows.set(k, r);
    }
    return r;
}

/** A successful call. */
function noteOk(providerId, modelId, latencyMs = null) {
    const r = _row(providerId, modelId);
    r.ok += 1;
    r.lastOkAt = Date.now();
    r.dirty = true;
    const lat = Number(latencyMs);
    if (Number.isFinite(lat) && lat > 0) {
        r.latencyMs = lat;
        r.ewmaLatencyMs = r.ewmaLatencyMs == null ? lat : (EWMA_ALPHA * lat) + ((1 - EWMA_ALPHA) * r.ewmaLatencyMs);
    }
    return r;
}

/** A failed call (any error that is not a 429). */
function noteFail(providerId, modelId, error = null) {
    const r = _row(providerId, modelId);
    r.fail += 1;
    r.lastErrorAt = Date.now();
    r.dirty = true;
    if (error) r.lastError = String(error).slice(0, 300);
    return r;
}

/** A 429 — a throttle, not an outage. */
function note429(providerId, modelId) {
    const r = _row(providerId, modelId);
    r.count429 += 1;
    r.lastErrorAt = Date.now();
    r.dirty = true;
    r.lastError = '429 throttled';
    return r;
}

/**
 * A shadow-probe ran. This is what sets 'last_verified'.
 * @param {object} caps the probe's findings: {chat, json, tools, system}
 */
function noteVerified(providerId, modelId, caps = {}) {
    const r = _row(providerId, modelId);
    r.lastVerifiedAt = Date.now();
    r.dirty = true;
    r.verifiedModels = { ...(r.verifiedModels || {}), ...caps };
    if (caps.chat === false) {
        r.fail += 1;
        r.lastError = caps.error || 'probe: no answer';
        r.lastErrorAt = Date.now();
    } else {
        r.ok += 1;
        r.lastOkAt = Date.now();
    }
    return r;
}

/**
 * The derived status.
 *   unknown   — we have never reached it
 *   down      — it failed and never worked (or every attempt failed)
 *   degraded  — it works, but often enough is throttled or failing
 *   up        — it answers
 */
function statusOf(r) {
    if (!r) return 'unknown';
    const attempts = r.ok + r.fail + r.count429;
    if (attempts === 0) return 'unknown';
    if (r.ok === 0) return r.count429 > 0 ? 'degraded' : 'down';
    const throttleRate = r.count429 / attempts;
    const failRate = r.fail / attempts;
    if (throttleRate >= 0.5 || failRate >= 0.5) return 'degraded';
    return 'up';
}

/** The health of one pool/model. */
function healthOf(providerId, modelId) {
    const r = rows.get(_key(providerId, modelId));
    if (!r) {
        return {
            provider_id: providerId, model_id: modelId || '*',
            status: 'unknown', ok_count: 0, fail_count: 0, count_429: 0,
            latency_ms: null, ewma_latency_ms: null,
            last_ok_at: null, last_error_at: null, last_error: null,
            last_verified_at: null, verified: null,
        };
    }
    return {
        provider_id: r.provider_id, model_id: r.model_id,
        status: statusOf(r),
        ok_count: r.ok, fail_count: r.fail, count_429: r.count429,
        latency_ms: r.latencyMs, ewma_latency_ms: r.ewmaLatencyMs,
        last_ok_at: r.lastOkAt, last_error_at: r.lastErrorAt,
        last_error: r.lastError,
        last_verified_at: r.lastVerifiedAt,
        verified: r.lastVerifiedAt ? (r.verifiedModels || null) : null,
    };
}

/**
 * The health of a POOL — the aggregate over every model we have used, plus
 * the pool-level record (model '*').
 */
function poolHealth(providerId) {
    const own = healthOf(providerId, '*');
    let ok = own.ok_count, fail = own.fail_count, c429 = own.count_429;
    let lat = null, ewma = null, lastOk = own.last_ok_at, lastErr = own.last_error_at;
    let lastVerified = own.last_verified_at;
    for (const [k, r] of rows) {
        if (!k.startsWith(providerId + '::')) continue;
        if (r.model_id === '*') continue;
        ok += r.ok; fail += r.fail; c429 += r.count429;
        if (r.ewmaLatencyMs != null) ewma = ewma == null ? r.ewmaLatencyMs : (ewma + r.ewmaLatencyMs) / 2;
        if (r.lastOkAt && (!lastOk || r.lastOkAt > lastOk)) lastOk = r.lastOkAt;
        if (r.lastErrorAt && (!lastErr || r.lastErrorAt > lastErr)) lastErr = r.lastErrorAt;
        if (r.lastVerifiedAt && (!lastVerified || r.lastVerifiedAt > lastVerified)) lastVerified = r.lastVerifiedAt;
    }
    const attempts = ok + fail + c429;
    let status = 'unknown';
    if (attempts > 0) {
        if (ok === 0) status = c429 > 0 ? 'degraded' : 'down';
        else if (c429 / attempts >= 0.5 || fail / attempts >= 0.5) status = 'degraded';
        else status = 'up';
    }
    return {
        provider_id: providerId,
        status, ok_count: ok, fail_count: fail, count_429: c429,
        ewma_latency_ms: ewma,
        last_ok_at: lastOk, last_error_at: lastErr,
        last_verified_at: lastVerified,
    };
}

/** Every pool/model we know about. */
function all() {
    const out = [];
    for (const [k, r] of rows) out.push(healthOf(r.provider_id, r.model_id));
    return out;
}

/** Forget everything (tests / operator reset). */
function reset() { rows.clear(); }

// ── the durable mirror ─────────────────────────────────────────────────────
//
// The ledger is hot-path state (every call updates it), so it lives in
// memory; but 'last_verified' and the ok/fail/429 COUNTS are exactly what
// the table ai_provider_health is for - and a ledger that forgets itself on
// every restart reports 'unknown' about a pool that was answering five
// minutes ago.
//
// So: memory for the hot path, the table for the truth, flushed on a timer
// and on demand. Local-first: with no database the ledger still works, it
// just does not survive a restart.
let pool = null;
let flushTimer = null;
let dirty = false;

function init(pgPool) {
    pool = pgPool;
    if (!pool) return;
    load().catch((e) => console.warn('[HEALTH] load failed:', e.message));
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = setInterval(() => { flush(); }, 60000);
    if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();
}

async function load() {
    if (!pool) return;
    try {
        const r = await pool.query(
            'SELECT provider_id, model_id, status, ok_count, fail_count, count_429,'
            + ' latency_ms, last_ok_at, last_error, last_verified FROM ai_provider_health');
        for (const row of r.rows) {
            const s = _row(row.provider_id, row.model_id);
            s.ok = Number(row.ok_count) || 0;
            s.fail = Number(row.fail_count) || 0;
            s.count429 = Number(row.count_429) || 0;
            s.latencyMs = row.latency_ms == null ? null : Number(row.latency_ms);
            s.ewmaLatencyMs = s.latencyMs;
            s.lastOkAt = row.last_ok_at ? new Date(row.last_ok_at).getTime() : null;
            s.lastError = row.last_error || null;
            s.lastVerifiedAt = row.last_verified ? new Date(row.last_verified).getTime() : null;
            s.verifiedModels = s.verifiedModels || {};
        }
    } catch (e) {
        console.warn('[HEALTH] the mirror is unavailable:', e.message);
    }
}

async function flush() {
    if (!pool) return;
    for (const [k, r] of rows) {
        if (!r.dirty) continue;
        try {
            await pool.query(
                'INSERT INTO ai_provider_health (provider_id, model_id, status, ok_count,'
                + ' fail_count, count_429, latency_ms, last_ok_at, last_error, last_verified, updated_at)'
                + ' VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())'
                + ' ON CONFLICT (provider_id, model_id) DO UPDATE SET'
                + ' status = EXCLUDED.status, ok_count = EXCLUDED.ok_count,'
                + ' fail_count = EXCLUDED.fail_count, count_429 = EXCLUDED.count_429,'
                + ' latency_ms = EXCLUDED.latency_ms, last_ok_at = EXCLUDED.last_ok_at,'
                + ' last_error = EXCLUDED.last_error, last_verified = EXCLUDED.last_verified,'
                + ' updated_at = NOW()',
                [r.provider_id, r.model_id, statusOf(r), r.ok, r.fail, r.count429,
                 r.ewmaLatencyMs, r.lastOkAt ? new Date(r.lastOkAt) : null,
                 r.lastError, r.lastVerifiedAt ? new Date(r.lastVerifiedAt) : null]);
            r.dirty = false;
        } catch (e) {
            console.warn('[HEALTH] flush failed:', e.message);
        }
    }
}

module.exports = {
    init,
    load,
    flush,
    noteOk,
    noteFail,
    note429,
    noteVerified,
    statusOf,
    healthOf,
    poolHealth,
    all,
    reset,
};
