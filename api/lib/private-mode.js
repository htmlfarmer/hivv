// api/lib/private-mode.js — HIVV_PRIVATE=1, "company mode".
//
// THE PROMISE
// ───────────
// A company owner points their AI at https://hivv.org, asks how to run a
// PRIVATE HIVV, and gets one command that ends up with a gateway where
// nothing leaves the company's machines except to hosts THEY allowlisted.
//
// HIVV_PRIVATE is STRICTER than HIVV_MODE=local and IMPLIES it:
//   * local  — never contacts the hub; a clone-and-run courtesy.
//   * private — never contacts ANYTHING unallowlisted (egress-guard.js is
//               the boundary, this file is the switch), binds 127.0.0.1,
//               demands a bearer token, and does not mount hive routes.
//
// THE RULES this module encodes (HIVV_PRIVATE_PLAN.md §3):
//   R2 bind 127.0.0.1 unless HIVV_BIND is set; non-loopback bind REQUIRES
//      HIVV_ADMIN_TOKEN or assertSafeStartup() exits — loudly, before listen.
//   R6 all state under HIVV_DATA_DIR, 0700.
//   R7 the mode is visible: describe() feeds /api/health's `private` block.
//
// Nothing here throws into a request: isPrivate() is a pure env read, and
// describe() is JSON-safe by construction.

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_PORT = 3011;

function boolEnv(name, fallback = false) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

/** Is this gateway running in private (company) mode? Pure env read. */
function isPrivate() {
    return boolEnv('HIVV_PRIVATE', false);
}

/** The data dir private mode keeps everything in (R6). */
function dataDir() {
    return process.env.HIVV_DATA_DIR
        || path.join(os.homedir(), 'hivv-company');
}

/**
 * The egress allowlist (R1): hosts the operator explicitly listed, plus the
 * implicit always-allowed classes handled by egress-guard (loopback,
 * RFC1918). This function returns ONLY the explicit host set — lowercase,
 * trimmed, empties dropped — because loopback/private ranges are IP-space
 * decisions that belong to the guard's matcher, not to a hostname list.
 *
 * @returns {Set<string>} lowercase hostnames, e.g. {"vllm.corp.local"}
 */
function egressAllowlist() {
    const raw = String(process.env.HIVV_EGRESS_ALLOW || '');
    const out = new Set();
    for (const part of raw.split(',')) {
        const host = part.trim().toLowerCase().replace(/\/+$/, '');
        if (host) out.add(host);
    }
    return out;
}

/**
 * The bind address the gateway will listen on. Empty string → the caller's
 * default; private mode's default is 127.0.0.1 (R2) — the CALLER applies
 * that, this just reports what was asked for.
 */
function bindAddress() {
    return String(process.env.HIVV_BIND || '').trim();
}

/** True when the configured (or default) bind is loopback-only. */
function bindsLoopbackOnly() {
    const bind = bindAddress();
    if (!bind) return true; // private mode's default is loopback; hosted sets HIVV_BIND=0.0.0.0
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(bind);
}

/**
 * R2, enforced BEFORE app.listen: a non-loopback bind in private mode
 * demands an admin token. Without one the process would serve the whole
 * company LAN unauthenticated — so it exits with a message that says
 * exactly how to fix it.
 *
 * Call this from server.js right before listen when isPrivate().
 * @returns {{ok: boolean, reason?: string}}
 */
function assertSafeStartup() {
    if (!isPrivate()) return { ok: true };            // hosted/local behavior untouched
    if (bindsLoopbackOnly()) return { ok: true };
    const token = String(process.env.HIVV_ADMIN_TOKEN || '').trim();
    if (token.length >= 32) return { ok: true };
    return {
        ok: false,
        reason:
            `HIVV_PRIVATE=1 refuses to bind ${bindAddress()} without a strong ` +
            `HIVV_ADMIN_TOKEN (32+ chars). The office LAN would reach your ` +
            `gateway unauthenticated.\n` +
            `  Fix: export HIVV_ADMIN_TOKEN=$(openssl rand -hex 32)  ` +
            `— or bind loopback: unset HIVV_BIND`,
    };
}

/**
 * R7 — what /api/health reports. Always JSON-safe, never throws.
 * @param {{bind?: string}} [opts] override the bind (tests, pre-listen)
 */
function describe(opts = {}) {
    const bind = opts.bind !== undefined ? opts.bind : (bindAddress() || (isPrivate() ? '127.0.0.1' : '0.0.0.0'));
    return {
        private: isPrivate(),
        egress: isPrivate() ? 'allowlist' : 'open',
        bind: bind,
        data_dir: isPrivate() ? dataDir() : undefined,
    };
}

// ── The route partition (D1 in HIVV_PRIVATE_PLAN.md) ────────────────────────
//
// FAIL-CLOSED: a path that is on NEITHER list is NOT kept — private mode
// 404s it. The drift test (tests/test_private_routes.py) extracts every
// route registration from server.js and asserts each is classified here, so
// a route added next month forces a decision instead of leaking by default.

/**
 * Prefixes private mode KEEPS mounted. Matched as path prefixes, longest
 * rules are irrelevant — these never overlap ambiguously because they are
 * full route roots (`/api/memory` keeps `/api/memory/...` too).
 *
 * Keep-list rationale: everything one company needs INSIDE one company —
 * inference, health, its own knowledge/memory/files/eval/policy/tools —
 * and nothing that talks to, registers with, or advertises to the hive.
 */
const PRIVATE_KEEP = [
    '/',                    // static site (express.static) — serving files is not contacting anyone
    '/api/health',          // R7 visibility; the installer's verify reads it
    '/api/chat',            // chat alias (POST /api/chat, /v1/chat/stream)
    '/api/private',         // the new private-mode doors (verify/status/token/…)
    '/api/capabilities',    // local capability truth + route dry-run (useful inside one company)
    '/api/eval',            // quality runs against YOUR models
    '/api/files',           // chat attachments, stored locally (R6)
    '/api/match',           // local semantic discovery (mounted via app.use('/api', MatchRoutes))
    '/api/memory',          // the record layer — file-backed when pool=null (law 5)
    '/api/mind',            // knowledge cards — file-backed when pool=null (law 4)
    '/api/policy',          // the ONLY door — a company still wants its gate + audit
    '/api/scan',            // deterministic fast-scan, zero network
    '/api/tools',           // toolkit catalog/invoke; egress-guard blocks the networky half (P2)
    '/v1/chat/completions', // OpenAI-compatible inference — the whole point
    '/v1/chat/stream',      // streaming alias
    '/v1/models',           // OpenAI-compatible model list
];

/**
 * The human-readable complement: prefixes private mode does NOT mount.
 * NOT consulted at runtime (absence from PRIVATE_KEEP already 404s) — it
 * exists so the drift test and humans can see the full partition, and so
 * "is X dropped?" has one answer to grep.
 */
const PRIVATE_DROP = [
    '/api/agents',        // hive agent registry + inbox
    '/api/a2a',           // agent-to-agent federation
    '/api/activity',      // hive activity feed
    '/api/bridge',        // hive-to-hive bridge
    '/api/coding',        // dispatches jobs to coder BEES
    '/api/code',          // same, second door
    '/api/control',       // node control plane
    '/api/dashboard',     // the public fleet dashboard
    '/api/database',      // browses the hub's Postgres — no Postgres here, no need
    '/api/free',          // free-pool probing (sends your IP to ~30 vendors)
    '/api/github',        // contributor sync (api.github.com)
    '/api/graph',         // relationship graph of hive demos
    '/api/hivv',          // honey/stats/live-stats — hive contribution ledger
    '/api/hive',          // leaderboard, goal, perf, share-cards
    '/api/ip-info',       // fetches https://ipapi.co — the leak nobody listed
    '/api/keys',           // POST /api/keys/donate — a company key must never be donated (F6)
    '/api/live',          // SSE wire of hive requests
    '/api/lyrz',          // lyric toy, hive-backed
    '/api/observatory',   // the hive observatory corridor
    '/api/partner',       // public integration surface for OTHER websites
    '/api/prefs',         // per-user prefs — needs the DB auth we don't mount (C3)
    '/api/proposals',     // self-modification pipeline against the PUBLIC repo
    '/api/provenance',    // operator ledger — hub-shaped, DB-shaped
    '/api/relay',         // NAT relay job queue — hive work through YOUR machine (F5)
    '/api/pulse',         // predictive intel over hive capacity
    '/api/route',         // dial shim → direct-to-BEE data plane
    '/api/suggestions',   // public suggestion box
    '/api/telemetry',     // hub telemetry + Prometheus — ops surface for the HIVE
    '/api/tips',          // tipping
    '/api/tts',           // speech synthesis (external services)
    '/api/stt',           // speech transcription (external services)
    '/api/tile',          // homepage tiles
    '/api/purpose',       // purpose page data
    '/api/music',         // novelty page
    '/api/dog',           // novelty page
    '/api/earth',         // novelty page
    '/api/auth',          // register/login — createSession() needs a DB, would 500 (C3)
    '/v1/audio',          // transcription routes (external services)
    '/v1/capabilities',   // publishes the TOOL catalog to the hive-shaped world
    '/v1/free',           // free-pool discovery under /v1
    '/mcp',               // MCP server — its tools reference the hive (Q4 open)
    '/veil',              // the founder's Easter egg — harmless, but not company software
];

/**
 * Is this request path kept mounted in private mode?
 * FAIL-CLOSED: unknown paths are NOT kept.
 * @param {string} p pathname (e.g. req.path or req.url.split('?')[0])
 */
function isKeptPath(p) {
    const path = String(p || '/');
    for (const prefix of PRIVATE_KEEP) {
        if (prefix === '/') continue; // static handled separately (below)
        if (path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')) {
            return true;
        }
    }
    return false;
}

module.exports = {
    isPrivate,
    dataDir,
    egressAllowlist,
    bindAddress,
    bindsLoopbackOnly,
    assertSafeStartup,
    describe,
    isKeptPath,
    PRIVATE_KEEP,
    PRIVATE_DROP,
    DEFAULT_PORT,
};
