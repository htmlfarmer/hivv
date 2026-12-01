// api/lib/free-quota.js — THE QUOTA BOOKKEEPER.
//
// THE PROBLEM
// ───────────
// Free tiers throttle aggressively: RPM (per minute), RPD (per day), TPM and
// TPD (tokens). A provider that says 429 does NOT mean "try again in 200ms" —
// it means "this pool is out of budget for now". Retrying it in a tight loop
// is how a hive burns its whole daily allowance in ninety seconds and then
// has nothing left for the other 23 hours.
//
// THE LAWS
// ───────
// 1. THE COUNTER IS PER PROVIDER *AND* PER MODEL. Groq's TPM budget on
//    llama-3.3-70b must not blind llama-3.1-8b on the same key.
//
// 2. A 429 IS A MEASUREMENT, NOT A FAILURE. We record it, we honour
//    Retry-After, we mark the pool throttled for that window, and the router
//    moves to the NEXT candidate. We never retry a 429 in a loop.
//
// 3. NO DATA, NO NUMBER. A limit we do not know is null — never 0. A pool
//    with no known RPD has no daily headroom to report, and the scorer
//    treats that as NEUTRAL (not "exhausted", not "unlimited").
//
// 4. A DAY IS A UTC DAY. Free tiers reset at UTC midnight; a local-midnight
//    reset would let a pool's budget be spent twice.
//
// 5. BACKOFF IS JITTERED. Full jitter: the wait is random in
//    [0, min(cap, base * 2^attempt)]. Without jitter every bee in the hive
//    retries on the same tick and re-creates the thundering herd.
//
// 6. LOCAL-FIRST. With no database the whole thing runs in memory and works.
//    The database is a MIRROR for restarts, never a dependency.

'use strict';

const freePools = require('./free-pools');

// ── the in-memory state ─────────────────────────────────────────────────────
// key: providerId::modelId  (modelId '*' = the pool as a whole)
const counters = new Map();     // key -> { minute: [timestamps], day: 'YYYY-MM-DD', dayCount, dayTokens, minuteTokens, throttledUntil }
let pool = null;                // optional Postgres mirror
let limitsOverride = null;      // gateway_config override map

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// ── configuration ───────────────────────────────────────────────────────────

/**
 * Apply operator overrides for the registry's quota classes.
 * Shape: { groq: { rpm: 10, rpd: 200 }, ... }
 * An override may only LOWER a limit or fill in a missing one — a config
 * file must not be able to widen a provider's real quota.
 */
function setLimits(overrides) {
    limitsOverride = (overrides && typeof overrides === 'object') ? overrides : null;
}

function _overrideFor(providerId) {
    if (!limitsOverride) return null;
    const o = limitsOverride[providerId];
    return (o && typeof o === 'object') ? o : null;
}

/** The effective quota class for a pool: registry values, tightened by config. */
function limitsFor(providerId) {
    const p = freePools.poolOf(providerId);
    const base = (p && p.quota) || {};
    const o = _overrideFor(providerId);
    const out = {
        rpm: base.rpm ?? null,
        rpd: base.rpd ?? null,
        tpm: base.tpm ?? null,
        tpd: base.tpd ?? null,
        reset: base.reset || 'utc_day',
    };
    if (o) {
        for (const k of ['rpm', 'rpd', 'tpm', 'tpd']) {
            const v = Number(o[k]);
            if (!Number.isFinite(v) || v < 0) continue;
            if (out[k] == null || v < out[k]) out[k] = v;   // only lower, never raise
        }
    }
    return out;
}

// ── counters ────────────────────────────────────────────────────────────────

function _key(providerId, modelId) {
    return String(providerId || 'unknown') + '::' + String(modelId || '*');
}

function _state(providerId, modelId) {
    const k = _key(providerId, modelId);
    let s = counters.get(k);
    if (!s) {
        s = { minute: [], minuteTokens: 0, day: null, dayCount: 0, dayTokens: 0, throttledUntil: 0 };
        counters.set(k, s);
    }
    return s;
}

/** The UTC day key — the daily counters reset when it changes. */
function _dayKey(now = Date.now()) {
    return new Date(now).toISOString().slice(0, 10);
}

function _roll(s, now) {
    // minute window
    s.minute = s.minute.filter(t => now - t < MINUTE_MS);
    // day window
    const dk = _dayKey(now);
    if (s.day !== dk) {
        s.day = dk;
        s.dayCount = 0;
        s.dayTokens = 0;
    }
}

/** One request was ATTEMPTED against this pool/model. A selected key spends
 *  its budget at selection time — the same law the key-donation windows use. */
function noteRequest(providerId, modelId, tokens = 0) {
    const now = Date.now();
    const s = _state(providerId, modelId);
    _roll(s, now);
    s.minute.push(now);
    s.dayCount += 1;
    const t = Number(tokens);
    if (Number.isFinite(t) && t > 0) {
        s.minuteTokens += t;
        s.dayTokens += t;
    }
    return s;
}

/** Provider-reported token usage (added on top of the request count). */
function noteTokens(providerId, modelId, tokens) {
    const t = Number(tokens);
    if (!Number.isFinite(t) || t <= 0) return null;
    const now = Date.now();
    const s = _state(providerId, modelId);
    _roll(s, now);
    s.minuteTokens += t;
    s.dayTokens += t;
    return s;
}

/**
 * A 429 came back. Record it and mark the pool throttled.
 * @param {number|null} retryAfterMs how long the provider asked us to wait
 */
function note429(providerId, modelId, retryAfterMs = null) {
    const now = Date.now();
    const s = _state(providerId, modelId);
    _roll(s, now);
    const wait = Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(retryAfterMs, 15 * MINUTE_MS)
        : backoffMs(0);
    s.throttledUntil = Math.max(s.throttledUntil, now + wait);
    // a 429 is also a request attempt
    s.minute.push(now);
    s.dayCount += 1;
    return { throttledUntil: s.throttledUntil, wait_ms: wait };
}

/** Is this pool/model currently throttled? */
function isThrottled(providerId, modelId, now = Date.now()) {
    const s = counters.get(_key(providerId, modelId));
    if (!s) return false;
    return s.throttledUntil > now;
}

/**
 * The headroom for a pool/model.
 *
 * EVERY field is null when we have no data — a null limit means "we do not
 * know", never "zero". daily_remaining is null when the RPD limit is
 * unknown, and the scorer then reads NEUTRAL.
 */
function headroom(providerId, modelId, now = Date.now()) {
    const lim = limitsFor(providerId);
    const s = counters.get(_key(providerId, modelId));
    let minuteUsed = 0, minuteTokens = 0, dayUsed = 0, dayTokens = 0;
    if (s) {
        const c = { ...s };
        _roll(c, now);
        minuteUsed = c.minute.length;
        minuteTokens = c.minuteTokens;
        dayUsed = c.dayCount;
        dayTokens = c.dayTokens;
    }
    const remain = (limit, used) => {
        if (limit == null) return null;         // unknown limit → unknown headroom
        return Math.max(0, limit - used);
    };
    return {
        provider_id: providerId,
        model_id: modelId || '*',
        rpm_limit: lim.rpm, rpm_used: minuteUsed, rpm_remaining: remain(lim.rpm, minuteUsed),
        rpd_limit: lim.rpd, rpd_used: dayUsed, rpd_remaining: remain(lim.rpd, dayUsed),
        tpm_limit: lim.tpm, tpm_used: minuteTokens, tpm_remaining: remain(lim.tpm, minuteTokens),
        tpd_limit: lim.tpd, tpd_used: dayTokens, tpd_remaining: remain(lim.tpd, dayTokens),
        throttled_until: s && s.throttledUntil > now ? s.throttledUntil : null,
        reset: lim.reset,
        reset_at: _dayKey(now),
    };
}

/**
 * The aggregate headroom of a POOL (across every model we have used).
 * The daily cap is per pool in most free tiers, so the pool-level view is
 * what the router should demote on.
 */
function poolHeadroom(providerId, now = Date.now()) {
    const lim = limitsFor(providerId);
    let minuteUsed = 0, dayUsed = 0, dayTokens = 0, throttledUntil = 0;
    for (const [k, s] of counters) {
        if (!k.startsWith(providerId + '::')) continue;
        const c = { ...s };
        _roll(c, now);
        minuteUsed += c.minute.length;
        dayUsed += c.dayCount;
        dayTokens += c.dayTokens;
        if (c.throttledUntil > throttledUntil) throttledUntil = c.throttledUntil;
    }
    const remain = (limit, used) => (limit == null ? null : Math.max(0, limit - used));
    return {
        provider_id: providerId,
        rpm_limit: lim.rpm, rpm_used: minuteUsed, rpm_remaining: remain(lim.rpm, minuteUsed),
        rpd_limit: lim.rpd, rpd_used: dayUsed, rpd_remaining: remain(lim.rpd, dayUsed),
        tpm_limit: lim.tpm, tpm_used: dayTokens, tpm_remaining: remain(lim.tpm, dayTokens),
        tpd_limit: lim.tpd, tpd_used: dayTokens, tpd_remaining: remain(lim.tpd, dayTokens),
        throttled_until: throttledUntil > now ? throttledUntil : null,
        reset: lim.reset,
    };
}

// ── backoff ─────────────────────────────────────────────────────────────────

/**
 * Full-jitter exponential backoff.
 *   wait = random(0, min(cap, base * 2^attempt))
 * The randomness is the point: every bee in the hive must not retry on the
 * same tick.
 */
function backoffMs(attempt = 0, base = 1000, cap = 60000) {
    const a = Math.max(0, Math.floor(Number(attempt) || 0));
    const ceiling = Math.min(cap, base * Math.pow(2, a));
    return Math.floor(Math.random() * ceiling);
}

/**
 * Parse a Retry-After header. It is either a DELTA-SECONDS integer or an
 * HTTP-DATE. Returns milliseconds, or null when the header is absent or
 * nonsense (the caller then uses the jittered backoff).
 */
function parseRetryAfter(headerValue, now = Date.now()) {
    if (headerValue == null) return null;
    const raw = String(headerValue).trim();
    if (!raw) return null;
    if (/^[0-9]+$/.test(raw)) {
        const secs = parseInt(raw, 10);
        if (!Number.isFinite(secs) || secs < 0) return null;
        return secs * 1000;
    }
    const when = Date.parse(raw);
    if (!Number.isFinite(when)) return null;
    const delta = when - now;
    return delta > 0 ? delta : 0;
}

/**
 * Parse a retry hint out of a provider's ERROR BODY.
 *
 * Some free tiers do not send a Retry-After header at all - they say it in
 * the message: "Free limit reached: 1 reply every 45 seconds per IP. Retry
 * after 16s, or get unlimited replies with an API key". Honouring that is
 * the difference between backing off and hammering.
 *
 * @returns {number|null} milliseconds, or null when there is no hint
 */
function parseRetryHint(bodyText) {
    if (!bodyText) return null;
    const text = String(bodyText);
    // "retry after 16s" / "retry after 16 seconds" / "retry in 16s"
    let m = text.match(/retry(?:\s|_)?(?:after|in)\s*~?\s*(\d{1,5})\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)/i);
    if (m) {
        const n = parseInt(m[1], 10);
        if (Number.isFinite(n)) {
            const unit = m[2].toLowerCase();
            if (unit.startsWith('ms')) return n;
            if (unit.startsWith('m')) return n * 60000;
            return n * 1000;
        }
    }
    // "1 reply every 45 seconds" -> the period IS the wait
    m = text.match(/every\s+(\d{1,5})\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)/i);
    if (m) {
        const n = parseInt(m[1], 10);
        if (Number.isFinite(n)) {
            const unit = m[2].toLowerCase();
            if (unit.startsWith('ms')) return n;
            if (unit.startsWith('m')) return n * 60000;
            return n * 1000;
        }
    }
    return null;
}

// ── the database mirror (optional) ──────────────────────────────────────────

const FLUSH_SQL = 'INSERT INTO ai_provider_quotas '
    + '(provider_id, model_id, window_start, rpm_used, rpd_used, tpm_used, tpd_used, updated_at) '
    + 'VALUES ($1, $2, NOW(), $3, $4, $5, $6, NOW()) '
    + 'ON CONFLICT (provider_id, model_id) DO UPDATE SET '
    + 'rpm_used = EXCLUDED.rpm_used, rpd_used = EXCLUDED.rpd_used, '
    + 'tpm_used = EXCLUDED.tpm_used, tpd_used = EXCLUDED.tpd_used, '
    + 'window_start = EXCLUDED.window_start, updated_at = NOW()';

let flushTimer = null;

/**
 * Schema self-heal (the 034 lesson: a lib that creates its own TABLE makes
 * the migration's CREATE TABLE a silent no-op — and its CREATE INDEX and
 * INSERT never run). A box that never ran migration 044 still works.
 */
async function ensureSchema() {
    if (!pool) return;
    await pool.query(`CREATE TABLE IF NOT EXISTS ai_provider_quotas (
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
    )`);
}

function init(pgPool) {
    pool = pgPool;
    if (!pool) {
        console.warn('[QUOTA] no database - free-pool quotas run in memory only');
        return;
    }
    ensureSchema()
        .then(() => seed())
        .catch(e => console.warn('[QUOTA] schema/seed failed:', e.message));
    // The mirror is flushed on a timer, like the perf store: the COUNTERS
    // live in memory (the hot path) and the database keeps the shape
    // across a restart.
    if (flushTimer) clearInterval(flushTimer);
    flushTimer = setInterval(() => { flush(); }, 60000);
    if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();
}

async function seed() {
    if (!pool) return;
    try {
        const r = await pool.query(
            'SELECT provider_id, model_id, rpm_used, rpd_used, tpm_used, tpd_used FROM ai_provider_quotas');
        for (const row of r.rows) {
            const s = _state(row.provider_id, row.model_id);
            s.minute = [];                 // a minute window never survives a restart
            s.minuteTokens = Number(row.tpm_used) || 0;
            s.dayCount = Number(row.rpd_used) || 0;
            s.dayTokens = Number(row.tpd_used) || 0;
            s.day = _dayKey();
        }
    } catch (e) {
        // The table may not exist yet (a box that missed the migration).
        console.warn('[QUOTA] quota mirror unavailable:', e.message);
    }
}

/** Flush the counters to the mirror. Fire-and-forget; never throws. */
async function flush() {
    if (!pool) return;
    try {
        for (const [k, s] of counters) {
            const idx = k.indexOf('::');
            const providerId = k.slice(0, idx);
            const modelId = k.slice(idx + 2);
            await pool.query(FLUSH_SQL,
                [providerId, modelId, s.minute.length, s.dayCount, s.minuteTokens, s.dayTokens]);
        }
    } catch (e) {
        console.warn('[QUOTA] flush failed:', e.message);
    }
}

/** Forget everything (tests / operator reset). */
function reset() {
    counters.clear();
}

module.exports = {
    MINUTE_MS,
    ensureSchema,
    DAY_MS,
    init,
    setLimits,
    limitsFor,
    noteRequest,
    noteTokens,
    note429,
    isThrottled,
    headroom,
    poolHeadroom,
    backoffMs,
    parseRetryAfter,
    parseRetryHint,
    flush,
    seed,
    reset,
    _key,
};
