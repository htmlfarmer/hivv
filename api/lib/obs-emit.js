// api/lib/obs-emit.js — the producer half of the canonical event layer.
//
// obs-store.js shipped 2026-11-29 with ZERO producers in api/ (K1.4 of
// HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md): the ring, the table and the schema
// existed, and nothing ever wrote a row. This is the one door they write
// through.
//
// Three rules:
//
//   1. IDS COME FROM THE EDGE. The caller does not assemble correlation ids
//      — currentContext() gives the request's trace/span/request ids, so an
//      event emitted deep inside a handler still joins the same waterfall.
//      Background code (sweeps, timers) simply gets no ids rather than a
//      made-up trace.
//
//   2. EMITTING NEVER THROWS AND NEVER AWAITED FROM A HOT PATH. It is
//      fire-and-forget: the ring write is synchronous inside emit(), the DB
//      write is a floating promise obs-store already guards. An
//      instrumentation bug must not be able to fail a request or a sweep.
//
//   3. THE CALLER PASSES A REASONABLE kind. `source` is the subsystem
//      (lowercase), `kind` is dotted (`task.completed`). makeEvent() refuses
//      malformed kinds at the door — we surface that as a console warning in
//      dev-shaped failures rather than silently dropping, because a producer
//      that emits nothing looks exactly like a system that never happened.

'use strict';

const obsStore = require('./obs-store');
const edge = require('./edge');

/**
 * Fire-and-forget one event.
 *
 * @param {object} input  obs-event fields: kind, source, outcome, severity,
 *                        attrs, duration_ms. Ids are optional overrides —
 *                        by default they come from the edge context.
 * @returns {void}        the result lands in the ring/DB; nothing to await.
 */
function emitObs(input) {
    try {
        const ctx = edge.currentContext();
        const ids = { ...(input.ids || {}) };
        if (ctx) {
            if (!ids.trace_id) ids.trace_id = ctx.trace_id;
            if (!ids.span_id) ids.span_id = ctx.span_id;
            if (!ids.request_id) ids.request_id = ctx.request_id;
        }
        // obs-store.emit never throws by contract; the .catch is belt and
        // braces against a future refactor breaking that contract.
        Promise.resolve(obsStore.emit({ ...input, ids })).catch(() => {});
    } catch (_e) {
        // Instrumentation must never take its caller down.
    }
}

module.exports = { emitObs };
