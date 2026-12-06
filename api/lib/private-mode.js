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

/**
 * Is this gateway running in private (company) mode? Pure env read.
 *
 * BOTH contracts trigger enforcement (HIVV_PRIVATE_PLAN.md D9):
 *   HIVV_PRIVATE=1          — the original TODO's switch
 *   HIVV_EDITION=company    — session B's installer/privacy-mode contract
 * Neither alone is enough: B's companies/install-hivv.sh sets only the
 * edition, and an enforcement layer keyed to the other variable would be
 * silently inert on the installs it exists to protect.
 */
function isPrivate() {
    if (boolEnv('HIVV_PRIVATE', false)) return true;
    return String(process.env.HIVV_EDITION || '').trim().toLowerCase() === 'company';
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
    const out = new Set();
    const add = (h) => {
        const host = String(h || '').trim().toLowerCase().replace(/\/+$/, '');
        if (host) out.add(host);
    };
    for (const part of String(process.env.HIVV_EGRESS_ALLOW || '').split(',')) add(part);
    // A0.11 (HIVV_COMPANY_PRIVATE_TODO): the allowlist ALSO comes from a
    // FILE — $HIVV_DATA_DIR/privacy.json { "allow": ["host"] } — the
    // alternative PRIVACY.md has always documented ("editing env files to
    // allow one host is clumsy ops"). privacy-mode.resolve() read it; THIS
    // parser (and therefore the socket guard, which calls it) did not, so
    // a documented privacy.json host passed the router and then THREW
    // EgressBlockedError at the guard — a config that half-worked.
    // Read FRESH on every call: a revoke takes effect at the security
    // boundary immediately, no restart. Malformed/absent → no extras,
    // never fatal (the env half still applies).
    const dir = process.env.HIVV_DATA_DIR;
    if (dir) {
        try {
            const raw = JSON.parse(fs.readFileSync(path.join(dir, 'privacy.json'), 'utf8'));
            if (Array.isArray(raw && raw.allow)) raw.allow.forEach(add);
        } catch (_e) { /* absent, unreadable or malformed → env only */ }
    }
    return out;
}

/**
 * The bind address the gateway will listen on. Empty string → nothing was
 * asked for. Reads BOTH names for one concept (plan D8's HIVV_BIND and
 * session B's installer/HIVV_BIND_HOST) — HIVV_BIND wins if both are set.
 * Without this, a company install's `--bind` flag (which writes
 * HIVV_BIND_HOST) was silently ignored by the socket: the posture said
 * one address, listen() bound another.
 */
function bindAddress() {
    return String(process.env.HIVV_BIND || process.env.HIVV_BIND_HOST || '').trim();
}

/**
 * The address listen() will actually use: an explicit bind wins, else the
 * mode's default (loopback for private, the historical 0.0.0.0 for
 * hosted). ONE expression for the socket, the startup gate, and the
 * /api/health posture — they can never disagree again (R7 truth).
 */
function effectiveBind() {
    const asked = bindAddress();
    if (asked) return asked;
    return isPrivate() ? '127.0.0.1' : '0.0.0.0';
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
    const bind = opts.bind !== undefined ? opts.bind : effectiveBind();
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
//
// All 148 unique registrations in server.js were classified on 2026-12-02
// (the original TODO guessed ~15 — C1). Three classes:
//   KEEP    — mounted; data behind bearer auth (D7)
//   DROP    — 404 {"error":"disabled_in_private_mode"}
//   NEUTRAL — mount points of pass-through middleware/routers; their
//             children classify themselves (see PRIVATE_NEUTRAL)

/**
 * Prefixes private mode KEEPS mounted. Matched as path prefixes, longest
 * rules are irrelevant — these never overlap ambiguously because they are
 * full route roots (`/api/memory` keeps `/api/memory/...` too).
 *
 * Keep-list rationale: everything one company needs INSIDE one company —
 * inference, health, its own knowledge/memory/files/eval/policy/tools,
 * local diagnostics, the local inference engine, and the static site
 * (serving files is not contacting anyone) — and nothing that talks to,
 * registers with, or advertises to the hive.
 */
const PRIVATE_KEEP = [
    // ── the target experience (R3/R7) ──
    '/',                    // static site — express.static serves it BEFORE this gate
    '/api/health',          // liveness + posture (R7); auth-exempt so verify works pre-token
    '/api/privacy',         // session B's posture doors — auth-exempt (their CLI sends no token)
    '/api/company',         // session B's manifest — auth-exempt
    '/api/private',         // private-mode doors (verify/status/token/…)
    '/v1/chat/completions', // OpenAI-compatible inference — the whole point
    '/v1/chat/stream',      // streaming alias
    '/v1/models',           // OpenAI-compatible model list
    '/api/chat',            // chat alias + /api/chat/continue
    // ── one company's own data and tools ──
    '/api/memory',          // the record layer — file-backed when pool=null (law 5)
    '/api/mind',            // knowledge cards — file-backed when pool=null (law 4)
    '/api/match',           // local semantic discovery (mounted via app.use('/api', MatchRoutes))
    '/api/files',           // chat attachments, stored locally (R6)
    '/api/eval',            // quality runs against YOUR models
    '/api/policy',          // the ONLY door — a company still wants its gate + audit
    '/api/scan',            // deterministic fast-scan, zero network
    '/api/tools',           // toolkit catalog/invoke; egress-guard blocks the networky half (P2)
    '/api/capabilities',    // local capability truth + route dry-run
    '/api/sandbox',         // isolated code exec — docker --network=none jail, policy-gated
    // ── local diagnostics (operator, bearer-gated) ──
    '/api/system',          // THIS box's telemetry (load/cpus/mem) — os.*, no egress
    '/api/errors',          // LOCAL error log (error-log.js has no remote sink — C4)
    '/api/providers',       // local DB provider list — names only, never keys
    '/api/models',          // hardcoded MODEL_CATALOG (no secrets) — CLI/UI compat
    '/api/config',          // apiVersion/frontendVersion/features — harmless
    '/api/version',         // gateway version — harmless
    '/api/admin',           // operator panel (keys/users/stats) — bearer + localhost admin
    // ── voice proxies: loopback ONLY (127.0.0.1:3013 — verified, not external) ──
    '/api/tts',
    '/api/stt',
    '/v1/audio',
    // ── local inference engine ──
    '/omni',                // the LOCAL VRAM engine (omni-engine) + /omni/stats
    // ── static page rewrites: the files are served by express.static anyway,
    //    so dropping the pretty URL would be security theater (nav breaks) ──
    '/docs',                // API docs (api.html) — B's W3 adds the warnings
    '/dashboard',
    '/status',
    '/account',
    '/connect',
    // A4.7 — the Q4 decision, made: MCP is KEPT on a company install.
    // It was dropped for "its tools reference the hive", but a local-only
    // node needs MCP to be useful at all (A4.7's whole ask), and the
    // protections are already there rather than hoped for:
    //   · the private bearer gate does NOT apply (path is /mcp, not /api/*)
    //     — so MCP carries its OWN auth: no key = anonymous visitor tier
    //     (works with no database), a key with no backend = honest 503,
    //   · every tool call runs through policy.gate — strict refuses the
    //     hive-shaped tools and allows the local ones,
    //   · the default bind is loopback, so the door is not on the LAN.
    // A tool that needs the hub FAILS with a reason; it never silently
    // substitutes a cloud call. Revisit if a future MCP version needs an
    // unauthenticated write path.
    '/mcp',
    // A4.8 — the same decision for A2A: the door is KEPT so two agents on
    // this box (or on the company network) can exchange tasks WITHOUT
    // hivv.org. Its auth is the same shape as MCP's: a Bearer key resolves
    // to a principal, no key is the anonymous visitor tier — rate-limited
    // and policy-gated, never unauthenticated-and-unchecked. The cards are
    // discovery for it; /.well-known/* are static (served before this gate
    // anyway) and /agent-card.json is the routed one that was 404ing.
    '/api/a2a',
    '/agent-card.json',
    '/.well-known/agent-card.json',
    '/.well-known/agent.json',
];

/**
 * The human-readable complement: prefixes private mode does NOT mount.
 * NOT consulted at runtime (absence from PRIVATE_KEEP already 404s) — it
 * exists so the drift test and humans can see the full partition, and so
 * "is X dropped?" has one answer to grep.
 */
const PRIVATE_DROP = [
    // ── the hive core (R5: no registration, heartbeat, relay, donation) ──
    '/api/agents',        // hive agent registry + inbox
    // '/api/a2a' is NOT dropped: see PRIVATE_KEEP (A4.8, same call as A4.7).
    '/api/activity',      // hive activity feed
    '/api/bridge',        // hive-to-hive bridge
    '/api/coding',        // dispatches jobs to coder BEES
    '/api/code',          // same, second door
    '/api/control',       // node control plane
    '/api/dashboard',     // the public fleet dashboard
    '/api/free',          // free-pool probing (sends your IP to ~30 vendors)
    '/api/github',        // contributor sync (api.github.com)
    '/api/graph',         // relationship graph of hive demos
    '/api/hivv',          // honey/stats/live-stats — hive contribution ledger
    '/api/hive',          // leaderboard, goal, perf, share-cards
    '/api/live',          // SSE wire of hive requests
    '/api/lyrz',          // lyric toy, hive-backed
    '/api/observatory',   // the hive observatory corridor
    '/api/proposals',     // self-modification pipeline against the PUBLIC repo
    '/api/relay',         // NAT relay job queue — hive work through YOUR machine (F5)
    '/api/pulse',         // predictive intel over hive capacity
    '/api/route',         // dial shim → direct-to-BEE data plane
    '/api/suggestions',   // public suggestion box
    '/api/tips',          // tipping
    '/api/nodes',         // THE node registry — register/heartbeat/dispatch (R5)
    '/api/collaboration', // bee↔bee collaboration edges (track page)
    '/api/identity',      // hive identity/trust
    '/api/guard',         // bee trust monitoring — no bees here to guard
    '/api/party',         // hive party signup
    '/api/stream',        // orch task distribution → nodes (never runs here)
    '/api/think',         // orch inference tasks → nodes (local path is /omni + /v1)
    // ── the F6/F8 leaks and public-site machinery ──
    '/api/keys',          // POST /api/keys/donate — a company key must never be donated (F6)
    '/api/ip-info',       // fetches https://ipapi.co — the leak nobody listed (C4)
    '/api/local-ip',      // node-registration helper (x-api-key, LAN IP for peers)
    '/api/public',        // public landing-page status doors
    '/api/visitor',       // anonymous-visitor identity machinery (cookie, write-only)
    '/api/problems',      // public problems board
    '/api/feedback',      // public feedback board
    '/api/query',         // dead stub — always returns {rows:[]}
    '/api/partner',       // integration surface for OTHER websites
    '/api/telemetry',     // includes /observe (bees push TO the hub) — hive ingress
    '/api/tile',          // homepage tiles (graph PNGs for the public site)
    // ── session/DB doors: dead without DB sessions in M1 (C3) — A2 promotes them ──
    '/api/auth',          // register/login — createSession() needs a DB, would 500
    '/api/prefs',         // per-user prefs — session-based
    '/api/usage',         // usage stats — requireAuth session → 401 always in M1
    '/api/quota',         // public-site visitor quota
    '/api/user',          // user API keys (session+CSRF) — M1 tokens are CLI file-backed (P4)
    '/api/database',      // schema browser — M1 has no DB (503); A2 company-Postgres revives it
    '/api/provenance',    // request ledger — operator-gated, DB-shaped; A2 revives
    // ── novelty / hive social pages ──
    '/api/purpose',       // purpose page data
    '/api/music',         // novelty page
    '/api/dog',           // novelty page
    '/api/earth',         // novelty page
    '/bee',               // public bee profiles (/bee/v1, /bee/:username …)
    // A2A cards moved to PRIVATE_KEEP (A4.8) — they are discovery for a
    // door we now keep; listing them as dropped while keeping the door
    // would be a partition that lies about itself.
    // ── federation + discovery surfaces ──
    '/v1/capabilities',   // publishes the TOOL catalog to the hive-shaped world
    '/v1/free',           // free-pool discovery under /v1
    // '/mcp' is NOT dropped: see PRIVATE_KEEP (A4.7, the Q4 decision).
    '/veil',              // the founder's Easter egg — harmless, but not company software
];

/**
 * Mount points of pass-through middleware and router containers — neither
 * doors nor data. `app.use('/api/', apiLimiter)`, `app.use('/api',
 * MatchRoutes)`, `app.use('/v1', freeV1Router)` register THESE paths, but
 * the doors they contain live at their own paths and classify themselves
 * (`/api/mind` → KEEP, `/v1/free/providers` → DROP via `/v1/free`).
 * The runtime gate never reads this list (isKeptPath is KEEP-only,
 * fail-closed) — it exists so the drift test can tell a container mount
 * from an unclassified door. Exact match after trailing-slash
 * normalization ('/api/' → '/api').
 */
const PRIVATE_NEUTRAL = [
    '/api',   // container: limiters + MatchRoutes + MindRoutes + tile-routes
    '/v1',    // container: the free-pools v1router (its /v1/free/* children are DROP)
];

/**
 * Is this request path kept mounted in private mode?
 * FAIL-CLOSED: unknown paths are NOT kept.
 * @param {string} p pathname (e.g. req.path or req.url.split('?')[0])
 */
function isKeptPath(p) {
    const path = String(p || '/');
    for (const prefix of PRIVATE_KEEP) {
        if (prefix === '/') {
            // Exact only — as a prefix, '/' would match every path.
            if (path === '/') return true;
            continue;
        }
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
    effectiveBind,
    bindsLoopbackOnly,
    assertSafeStartup,
    describe,
    isKeptPath,
    PRIVATE_KEEP,
    PRIVATE_DROP,
    PRIVATE_NEUTRAL,
    DEFAULT_PORT,
};
