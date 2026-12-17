// api/lib/edge.js — THE EDGE: one request, one id, one measurement.
//
// K1.1 + K1.2 of HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md. Three laws live here:
//
//   LAW 5 (one correlation id): a request mints its trace context and its
//   request_id ONCE, here. Provenance rows, telemetry spans, obs-events and
//   task-queue rows all read the SAME ids — they used to be minted inline at
//   each site (three separate randomUUID()s in server.js alone), so no query
//   could ever join them.
//
//   INSTRUMENTATION: every API request gets a duration sample and a root
//   span, including the ones that die BEFORE the router (404s, 429s, policy
//   403s) — those were invisible until now.
//
//   DISTINCT METRIC NAMES: the edge records `http_requests_total` /
//   `http_request_duration_ms`, NEVER the router's `requests_total` /
//   `request_duration_ms`. telemetry's SLO lookups are EXACT label-key
//   matches (counterValue → _seriesKey), so a second emitter sharing the
//   name would either be invisible to the SLO or — worse — become the
//   series the SLO reads while the router's real numbers sit unmatched.
//   Two emitters, two names, one truth each.
//
// The AsyncLocalStorage store is the plumbing-free half: any code running
// INSIDE a request (router → relay fetch, tool loop, mcp/a2a clients) can
// ask for the current traceparent without threading a parameter through
// six call stacks. Code running in a background loop simply gets null.
//
// Nothing here may throw: an observability layer that can take a request
// down has inverted the relationship it exists to serve.

'use strict';

const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const telemetry = require('./telemetry');
const errorLog = require('./error-log');
const securityFeed = require('./security-feed');   // who is knocking (windowed)

const als = new AsyncLocalStorage();

// Paths whose requests are MEASURED (metrics + span). Static assets and
// pages still get an id, but a /css/… series per file would burn the
// shared 4000-series counter budget on things nobody graphs.
const API_PREFIXES = ['/api', '/v1', '/mcp'];

function isApiPath(p) {
    const path = String(p || '');
    return API_PREFIXES.some((pre) => path === pre || path.startsWith(pre + '/'));
}

// Segments that are identifiers collapse to ':id' so a route pattern is
// one series, not one per uuid — the cardinality budget is shared across
// ALL counters (telemetry CFG: maxSeriesPerMetric * 8 for the whole map).
const ID_SEG = /^(?:[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|(?:tsk|evt|local|agt|grt|req)_[0-9a-f]+|\d+)$/i;

/**
 * The endpoint LABEL for a request — bounded cardinality by construction:
 * the Express route pattern when one matched (/api/memory/:id), else the
 * first three path segments with id-shaped parts collapsed.
 */
function endpointLabel(req) {
    if (req.route && typeof req.route.path === 'string') {
        const base = typeof req.baseUrl === 'string' ? req.baseUrl : '';
        const joined = (base + req.route.path).replace(/\/+$/, '');
        return joined || '/';
    }
    const segs = String(req.path || '/')
        .split('/').filter(Boolean).slice(0, 3)
        .map((s) => (ID_SEG.test(s) ? ':id' : s));
    return '/' + segs.join('/');
}

/**
 * Express middleware. Mints the ids, records the measurement, seeds the
 * ALS store, and gets out of the way.
 */
function middleware(req, res, next) {
    try {
        const inbound = telemetry.parseTraceparent(req.headers && req.headers.traceparent);
        const ctx = telemetry.startContext(inbound);
        const requestId = crypto.randomUUID();

        // The three seams every other subsystem reads (K1.2).
        req.hivvTrace = ctx;
        req.hivvRequestId = requestId;
        req.hivvTraceparent = telemetry.formatTraceparent(ctx);

        try {
            res.setHeader('X-Request-Id', requestId);
            if (req.hivvTraceparent) res.setHeader('traceparent', req.hivvTraceparent);
        } catch (_e) { /* never break a response over a debug header */ }

        const wantMetrics = isApiPath(req.path);
        const started = Date.now();
        let recorded = false;

        const record = () => {
            if (recorded) return;
            recorded = true;              // 'finish' AND 'close' both fire — once
            if (!wantMetrics) return;
            try {
                const endpoint = endpointLabel(req);
                const durationMs = Date.now() - started;
                // An aborted stream (client gone) is neither a 200 nor a
                // server fault — it gets its own honest status.
                const aborted = !res.writableEnded;
                const status = aborted ? 'aborted' : String(res.statusCode);
                const isSse = String(res.getHeader('Content-Type') || '').includes('text/event-stream');

                telemetry.counter('http_requests_total', { endpoint, status });

                // THE SECURITY FEED, from the same hook — no second middleware,
                // no per-request allocation beyond the notable rows. This is the
                // only write path for HTTP rows: status + endpoint + ip, bucketed
                // per minute so a panel can show a RATE instead of a since-boot
                // total. Never throws.
                if (!aborted) {
                    securityFeed.record({
                        status: res.statusCode,
                        method: req.method,
                        endpoint,
                        ip: req.ip,
                        client: errorLog.classifyClient(
                            req.headers && req.headers['user-agent']),
                        ms: durationMs,
                    });
                }
                // A stream's lifetime is connection time, not request
                // latency — one 2-hour SSE sample would own every p95.
                if (isSse) {
                    telemetry.histogram('http_stream_duration_ms', { endpoint }, durationMs);
                } else {
                    telemetry.histogram('http_request_duration_ms', { endpoint }, durationMs);
                }

                const failed = !aborted && res.statusCode >= 500;
                telemetry.span(ctx, {
                    name: 'http.request',
                    kind: 'server',
                    status: failed ? 'error' : 'ok',
                    error_class: failed
                        ? telemetry.classifyError(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode })
                        : null,
                    attributes: { endpoint, method: req.method, status },
                });
            } catch (_e) { /* measurement must never break a response */ }
        };

        res.on('finish', record);
        res.on('close', record);

        // The store propagates through async continuations scheduled inside
        // this run — router hops, tool loops, outbound client calls.
        als.run(
            { trace_id: ctx.trace_id, span_id: ctx.span_id, request_id: requestId },
            () => next()
        );
    } catch (_e) {
        next();                            // the edge must never take a request down
    }
}

/** The current request's ids, or null when called outside a request. */
function currentContext() {
    return als.getStore() || null;
}

/** W3C traceparent for the current request (header-ready), or null. */
function currentTraceparent() {
    const store = als.getStore();
    if (!store || !store.trace_id || !store.span_id) return null;
    return `00-${store.trace_id}-${store.span_id}-01`;
}

/**
 * Build a traceparent from a bare trace id (a stored task.trace_id being
 * resumed outside any request context). The minted span is not in the local
 * ring — the remote side will create it — but the TRACE stays one story.
 */
function traceparentFor(traceId) {
    if (typeof traceId !== 'string' || !/^[0-9a-f]{32}$/i.test(traceId)) return null;
    return `00-${traceId.toLowerCase()}-${crypto.randomBytes(8).toString('hex')}-01`;
}

module.exports = {
    middleware,
    currentContext,
    currentTraceparent,
    traceparentFor,
    endpointLabel,      // exported for tests
    isApiPath,          // exported for tests
};
