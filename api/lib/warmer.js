// api/lib/warmer.js — keep the prefix cache warm, so a slow bee is not slow.
//
// THE PROBLEM (measured 2026-12-01, against yalla's llama-server)
//
//     one 2195-token prompt, cold: 83.0s
//     the same prompt, warm:        0.4s
//
// Same bee, same rate (~26 t/s) — the only difference is that a warm KV cache
// means 2 of the 2195 tokens need processing instead of all of them. The flat
// 15s cap meant the cache never got a chance to warm on a slow bee, so it was
// cold forever: the cap was not measuring yalla, it was creating the yalla it
// measured.
//
// WHAT THIS DOES
//
// Every minute it offers each bee's endpoint the SAME prefix real traffic
// sends (hub-prompt.js — one builder, because the cache matches on tokens and
// a slightly different prefix evicts rather than warms), records what came
// back as a PREFIX MEASUREMENT, and moves on.
//
// THE THREE RULES THAT KEEP IT HONEST
//
//   1. A warm-up is an OBSERVATION, not a delivery. It never touches
//      routed_requests, ok, err or latency (see perf.record's probe mode) —
//      otherwise a bee that answers probes but fails real prompts would look
//      reliable, and a 4-token generation would price itself against a real
//      one. Only the prefix numbers move: cache_hit and prompt t/s.
//   2. Only warm a pair that has been QUIET. A bee that just served is
//      already warm — that is the whole point — and touching it again only
//      risks occupying the slot a real request is about to want (yalla runs
//      a single slot).
//   3. Bounded: a couple per cycle, one in flight per endpoint, and the clock
//      starts on ATTEMPT so a failing endpoint is retried every few minutes
//      rather than hammered every minute.

const perf = require('./perf');
const hubPrompt = require('./hub-prompt');
const AIRouter = require('./router');
// P5: ask before the boot-time warm cycle dials anything (cycle-safe —
// egress-policy requires neither warmer nor router).
const egressPolicy = require('./egress-policy');

const CHECK_MS = 60 * 1000;
const WARM_INTERVAL_MS = 10 * 60 * 1000;   // do not re-warm what was warmed recently
const QUIET_MS = 60 * 1000;                // ...or what real traffic just warmed
const WARM_TIMEOUT_MS = 90 * 1000;         // nobody is waiting; a cold pass may take a minute
const MAX_PER_CYCLE = 2;

let timer = null;
let routerRef = null;
const lastAttempt = new Map();   // endpoint url -> ms
const inFlight = new Set();

function _quiet(router, ep) {
    // A bee that served a moment ago has the prefix in cache already.
    try {
        const node = router._nodeForTarget(ep);
        const at = node && node.last_served_at;
        return !at || (Date.now() - at) > QUIET_MS;
    } catch (_e) {
        return true;   // unknown → eligible; the interval still bounds it
    }
}

async function warmOne(ep) {
    const url = ep.url;
    if (inFlight.has(url)) return false;
    // P5: a private install never even TRIES a destination the policy
    // denies — quiet skip (no socket, no EgressBlockedError in the logs),
    // and lastAttempt still backs the interval off so we do not spin.
    const pre = await egressPolicy.canAttempt(url, { purpose: 'warm' });
    if (!pre.attempt) {
        lastAttempt.set(url, Date.now());
        return false;
    }
    inFlight.add(url);
    const t0 = Date.now();
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: ep.model || 'local',
                messages: hubPrompt.warmMessages(),
                max_tokens: 4,
                stream: false,
            }),
            signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
        });
        if (!res.ok) return false;
        const data = await res.json();
        const usage = data && data.usage ? data.usage : {};
        const timings = data && data.timings ? data.timings : {};
        const promptTokens = Number(usage.prompt_tokens) || 0;
        if (!promptTokens) return false;
        const details = usage.prompt_tokens_details || {};
        // The SAME key the router scores under — a measurement recorded under a
        // label the router never looks up is a measurement nobody reads.
        perf.record({
            node: routerRef._routeLabel(ep),
            model: AIRouter._prettyModel(ep.model || 'local'),
            via: 'direct',
            probe: true,
            promptTokens,
            cachedTokens: Number(details.cached_tokens) || 0,
            promptTps: Number(timings.prompt_per_second) || 0,
        });
        return true;
    } catch (_e) {
        return false;   // a warm-up failing is not an incident; it just retries
    } finally {
        inFlight.delete(url);
        lastAttempt.set(url, Date.now());
        try {
            console.log('[WARM] ' + (routerRef._routeLabel(ep) || url) +
                        ' ' + (Date.now() - t0) + 'ms');
        } catch (_e) { /* logging must never break a warm-up */ }
    }
}

async function warmOnce() {
    if (!routerRef || !routerRef.getAllEndpoints) return 0;
    let eps;
    try { eps = routerRef.getAllEndpoints() || []; } catch (_e) { return 0; }
    const now = Date.now();
    const due = eps.filter(function (ep) {
        if (!ep || !ep.url || inFlight.has(ep.url)) return false;
        const at = lastAttempt.get(ep.url) || 0;
        if (now - at < WARM_INTERVAL_MS) return false;
        return _quiet(routerRef, ep);
    });
    // Most overdue first, a couple at a time — a gateway boot must not wake
    // every bee on the network in the same second.
    due.sort(function (a, b) {
        return (lastAttempt.get(a.url) || 0) - (lastAttempt.get(b.url) || 0);
    });
    let n = 0;
    for (const ep of due.slice(0, MAX_PER_CYCLE)) {
        if (await warmOne(ep)) n++;
    }
    return n;
}

function start(router, opts) {
    const o = opts || {};
    routerRef = router;
    if (timer) clearInterval(timer);
    if (o.checkMs === 0) return { stop: function () {} };   // tests / opt-out
    timer = setInterval(function () {
        warmOnce().catch(function () { /* never throw out of a timer */ });
    }, o.checkMs || CHECK_MS);
    // unref: this must never be the reason a test process (or a shutting-down
    // gateway) stays alive. The HTTP server keeps production open on its own.
    if (timer && timer.unref) timer.unref();
    // First pass shortly after boot — that is when every cache is cold, and
    // it is the only moment this work is expensive.
    const first = setTimeout(function () { warmOnce().catch(function () {}); },
                              o.initialDelayMs || 5000);
    if (first && first.unref) first.unref();
    return { stop: stop };
}

function stop() {
    if (timer) clearInterval(timer);
    timer = null;
}

module.exports = { start, stop, warmOnce, warmMessages: hubPrompt.warmMessages,
                    CHECK_MS, WARM_INTERVAL_MS, QUIET_MS, WARM_TIMEOUT_MS };
