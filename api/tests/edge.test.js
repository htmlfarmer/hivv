// api/tests/edge.test.js — THE EDGE (K1.1/K1.2/K1.3 of
// HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md).
//
// Laws pinned here:
//   1. one id per request — trace, span and request_id minted ONCE, exposed
//      on req and echoed in headers;
//   2. DISTINCT metric names — the edge records http_requests_total /
//      http_request_duration_ms and NEVER the router's requests_total /
//      request_duration_ms (telemetry's SLO lookups are exact label-key
//      matches; a second emitter sharing a name would either be invisible
//      or become the series the SLO reads);
//   3. SSE durations do not pollute request latency;
//   4. ALS context: currentTraceparent() works inside a request, is null
//      outside one;
//   5. the edge never throws — a bad inbound traceparent still serves.
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');

const edge = require('../lib/edge');
const telemetry = require('../lib/telemetry');

function fakeReq(path = '/api/thing', headers = {}) {
    return { path, method: 'GET', headers, route: undefined, baseUrl: '' };
}

function fakeRes() {
    const res = new EventEmitter();
    res.statusCode = 200;
    res.writableEnded = false;
    res.headers = {};
    res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
    res.getHeader = (k) => res.headers[k.toLowerCase()];
    // Real Express sets writableEnded BEFORE 'finish' fires (end() → finish).
    res.finishOk = () => { res.writableEnded = true; res.emit('finish'); };
    return res;
}

function run(req, res) {
    return new Promise((resolve) => edge.middleware(req, res, () => resolve()));
}

test('one id per request: trace + request_id minted once and echoed in headers', async () => {
    telemetry.reset();
    const req = fakeReq('/api/alpha');
    const res = fakeRes();
    await run(req, res);

    assert.ok(req.hivvTrace, 'trace context attached');
    assert.match(req.hivvTrace.trace_id, /^[0-9a-f]{32}$/);
    assert.match(req.hivvRequestId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(res.headers['x-request-id'], req.hivvRequestId, 'X-Request-Id echoes the id');
    assert.match(res.headers.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);

    // K1.2: the formatted traceparent carries THIS request's trace, so a
    // downstream router span joins the same waterfall.
    const parsed = telemetry.parseTraceparent(req.hivvTraceparent);
    assert.equal(parsed.trace_id, req.hivvTrace.trace_id);
});

test('an inbound traceparent is INHERITED, not replaced', async () => {
    telemetry.reset();
    const inboundTrace = 'a'.repeat(32);
    const req = fakeReq('/api/beta', { traceparent: `00-${inboundTrace}-${'b'.repeat(16)}-01` });
    const res = fakeRes();
    await run(req, res);
    assert.equal(req.hivvTrace.trace_id, inboundTrace, 'same trace crosses the edge');
});

test('a malformed traceparent does not take the request down (law 5)', async () => {
    telemetry.reset();
    const req = fakeReq('/api/gamma', { traceparent: 'garbage-not-a-traceparent' });
    const res = fakeRes();
    await run(req, res);                       // must not throw
    assert.match(req.hivvTrace.trace_id, /^[0-9a-f]{32}$/, 'a fresh trace was minted');
});

test('DISTINCT metric names (law 2): edge never writes requests_total / request_duration_ms', async () => {
    telemetry.reset();
    const req = fakeReq('/api/delta');
    const res = fakeRes();
    await run(req, res);
    res.finishOk();

    assert.equal(telemetry.counterValue('http_requests_total', { endpoint: '/api/delta', status: '200' }), 1,
        'the edge counts its own metric');
    assert.equal(telemetry.counterValue('requests_total', { endpoint: '/api/delta' }), null,
        'the router\'s metric is untouched by the edge');
    assert.equal(telemetry.percentiles('request_duration_ms', { endpoint: '/api/delta' }), null,
        'the router\'s histogram is untouched by the edge');
    assert.ok(telemetry.percentiles('http_request_duration_ms', { endpoint: '/api/delta' }), 'own duration recorded');
});

test("'finish' and 'close' both fire → counted exactly once", async () => {
    telemetry.reset();
    const req = fakeReq('/api/once');
    const res = fakeRes();
    await run(req, res);
    res.finishOk();
    res.emit('close');
    assert.equal(telemetry.counterValue('http_requests_total', { endpoint: '/api/once', status: '200' }), 1);
});

test('an aborted request wears status "aborted", never a fake 200', async () => {
    telemetry.reset();
    const req = fakeReq('/api/abort');
    const res = fakeRes();
    await run(req, res);
    res.writableEnded = false;                 // client vanished before the end
    res.emit('close');
    assert.equal(telemetry.counterValue('http_requests_total', { endpoint: '/api/abort', status: 'aborted' }), 1);
});

test('SSE connections record stream duration, not request latency (law 3)', async () => {
    telemetry.reset();
    const req = fakeReq('/api/live/stream');
    const res = fakeRes();
    await run(req, res);
    res.headers['content-type'] = 'text/event-stream; charset=utf-8';
    res.finishOk();
    assert.ok(telemetry.percentiles('http_stream_duration_ms', { endpoint: '/api/live/stream' }),
        'stream lifetime has its own histogram');
    assert.equal(telemetry.percentiles('http_request_duration_ms', { endpoint: '/api/live/stream' }), null,
        'a 2-hour stream must not own the request p95');
});

test('static and page paths are NOT measured (the shared series budget)', async () => {
    telemetry.reset();
    const req = fakeReq('/css/command.css');
    const res = fakeRes();
    await run(req, res);
    res.finishOk();
    assert.equal(telemetry.counterValue('http_requests_total', { endpoint: '/css/command.css' }), null,
        'no series per asset');
    // …but the id still exists for debugging:
    assert.ok(req.hivvRequestId);
});

test('endpoint labels collapse id segments (bounded cardinality)', () => {
    assert.equal(
        edge.endpointLabel({ path: '/api/memory/550e8400-e29b-41d4-a716-446655440000', route: undefined }),
        '/api/memory/:id');
    assert.equal(
        edge.endpointLabel({ path: '/api/tasks/tsk_0123456789abcdef0123', route: undefined }),
        '/api/tasks/:id');
    assert.equal(
        edge.endpointLabel({ path: '/api/observatory/see', route: { path: '/see' }, baseUrl: '/api/observatory' }),
        '/api/observatory/see', 'the route pattern wins when one matched');
});

test('isApiPath draws the measurement boundary', () => {
    assert.ok(edge.isApiPath('/api/chat'));
    assert.ok(edge.isApiPath('/v1/chat/completions'));
    assert.ok(edge.isApiPath('/mcp'));
    assert.ok(!edge.isApiPath('/css/x.css'));
    assert.ok(!edge.isApiPath('/observatory/'));
});

test('currentTraceparent is null OUTSIDE a request (law 4)', () => {
    assert.equal(edge.currentTraceparent(), null);
    assert.equal(edge.currentContext(), null);
});

test('ALS context reaches code scheduled INSIDE the request', async () => {
    telemetry.reset();
    const req = fakeReq('/api/als');
    const res = fakeRes();
    let seen = null;
    await new Promise((resolve) => edge.middleware(req, res, async () => {
        await new Promise((r) => setImmediate(r));   // an async hop
        seen = edge.currentContext();
        resolve();
    }));
    assert.ok(seen, 'the store survives an async hop');
    assert.equal(seen.request_id, req.hivvRequestId);
});

test('traceparentFor builds a header from a bare stored trace id', () => {
    const tp = edge.traceparentFor('c'.repeat(32));
    assert.match(tp, /^00-c{32}-[0-9a-f]{16}-01$/);
    assert.equal(edge.traceparentFor('not-a-trace'), null, 'garbage is refused, not guessed');
    assert.equal(edge.traceparentFor(null), null);
});

test('a 500 response records an error span with a class from the taxonomy', async () => {
    telemetry.reset();
    const req = fakeReq('/api/boom');
    const res = fakeRes();
    await run(req, res);
    res.statusCode = 503;
    res.finishOk();
    assert.equal(telemetry.counterValue('http_requests_total', { endpoint: '/api/boom', status: '503' }), 1);
    const spans = telemetry.trace(req.hivvTrace.trace_id);
    const root = spans.find((s) => s.name === 'http.request');
    assert.ok(root, 'the root span exists');
    assert.equal(root.status, 'error');
    assert.ok(root.error_class, 'an error class from the closed taxonomy');
});
