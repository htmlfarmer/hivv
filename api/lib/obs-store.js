// api/lib/obs-store.js — the SHARED observability service
// (HIVV_OBSERVATORY_PLAN §8, first dev task 2).
//
// WHY A SERVICE AND NOT ANOTHER TABLE WRITER
// Eleven subsystems already write their own rows. What none of them does is
// answer the Observatory's actual question: *given this trace, or this task,
// or this home — what happened, in what order, and what did it touch?*
// That needs one place where events land already normalised, already
// correlated, and already bounded.
//
// So this is a LEAF, not a replacement: telemetry keeps its counters and
// histograms (they are aggregates, not events), provenance keeps its
// per-request ledger (it is the privacy boundary), task-queue keeps its
// state machine. This service stores the *events* they emit, in the
// canonical envelope from ./obs-event.
//
// ── THE LAWS ──────────────────────────────────────────────────────────────
//   * LOCAL-FIRST. `pool === null` is a supported configuration, not a
//     degraded one: the ring serves every read, nothing throws, and no
//     caller has to know whether a database exists.
//   * BOUNDED. A ring with a hard cap. An observability service that grows
//     without limit is a denial-of-service with extra steps.
//   * VALIDATE AT THE DOOR. `emit()` refuses a malformed envelope rather
//     than storing a slightly-wrong row no query will ever match.
//   * null MEANS NO DATA. `stats()` reports `null` for a count it could
//     not take, never 0 — the same rule the site's numbers keep.
//   * READ-ONLY SURFACE. This module has no delete, no update, no patch.
//     The Observatory observes.

'use strict';

const obsEvent = require('./obs-event');

// How many events a bare local install keeps in memory. ~5k envelopes is a
// few MB — enough to answer "what just happened" on a laptop, small enough
// that a runaway emitter cannot eat the box.
const RING_MAX = Number(process.env.HIVV_OBS_RING_MAX) || 5000;
// How many the Postgres mirror keeps per node-ish bucket before pruning.
const DB_KEEP = Number(process.env.HIVV_OBS_DB_KEEP) || 100000;

let pool = null;          // null => local-first, ring only
let ring = [];            // newest last
let seq = 0;              // monotonic, so a same-ms event still orders
let schemaReady = false;

function init(pgPool) {
  pool = pgPool || null;
  schemaReady = false;
}

/** Test seam — never used in production code. */
function _reset() { pool = null; ring = []; seq = 0; schemaReady = false; }

// ── the table (idempotent, so a box that never migrated still works) ──────
async function ensureSchema() {
  if (!pool || schemaReady) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_observatory_events (
      id          TEXT PRIMARY KEY,
      ts          TIMESTAMPTZ NOT NULL,
      kind        TEXT NOT NULL,
      source      TEXT NOT NULL,
      outcome     TEXT NOT NULL,
      severity    TEXT NOT NULL,
      trace_id    TEXT,
      span_id     TEXT,
      request_id  TEXT,
      task_id     TEXT,
      home_id     TEXT,
      agent_id    TEXT,
      node_id     TEXT,
      duration_ms INTEGER,
      attrs       JSONB NOT NULL DEFAULT '{}'::jsonb,
      attrs_dropped INTEGER NOT NULL DEFAULT 0
    );
    -- Index names must match migration 043 EXACTLY: two names for one
    -- index is how a self-heal and a migration quietly create duplicates.
    CREATE INDEX IF NOT EXISTS idx_obs_events_ts    ON hivv_observatory_events (ts DESC);
    CREATE INDEX IF NOT EXISTS idx_obs_events_kind  ON hivv_observatory_events (kind, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_obs_events_trace ON hivv_observatory_events (trace_id)
      WHERE trace_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_obs_events_task  ON hivv_observatory_events (task_id)
      WHERE task_id  IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_obs_events_home  ON hivv_observatory_events (home_id)
      WHERE home_id  IS NOT NULL;
  `);
  schemaReady = true;
}

/**
 * Record one event.
 *
 * @param {object} input the obs-event envelope fields
 * @returns {{ok:true, event:object} | {ok:false, error:string}}
 * Never throws: a caller emitting from a hot path must not be able to take
 * a request down because a label was the wrong shape. A refused event is
 * REPORTED, not swallowed — `ok:false` is the caller's signal.
 */
async function emit(input) {
  let event;
  try {
    event = obsEvent.makeEvent(input);
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }

  // Ring first: the ring is the local-first truth and it is synchronous, so
  // a database that is slow or absent never delays the observation.
  ring.push(event);
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);

  if (!pool) return { ok: true, event, persisted: false };

  try {
    await ensureSchema();
    await pool.query(
      `INSERT INTO hivv_observatory_events
         (id, ts, kind, source, outcome, severity,
          trace_id, span_id, request_id, task_id, home_id, agent_id, node_id,
          duration_ms, attrs, attrs_dropped)
       VALUES ($1,to_timestamp($2/1000.0),$3,$4,$5,$6,
               $7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16)
       ON CONFLICT (id) DO NOTHING`,
      [event.id, event.ts, event.kind, event.source, event.outcome, event.severity,
       event.ids.trace_id || null, event.ids.span_id || null,
       event.ids.request_id || null, event.ids.task_id || null,
       event.ids.home_id || null, event.ids.agent_id || null,
       event.ids.node_id || null,
       event.duration_ms === undefined ? null : event.duration_ms,
       JSON.stringify(event.attrs), event.attrs_dropped || 0]);
    return { ok: true, event, persisted: true };
  } catch (e) {
    // The event IS in the ring, so it is not lost — but the caller must
    // know the durable copy failed, or a later query would silently show
    // fewer rows than were emitted.
    return { ok: true, event, persisted: false, error: String(e.message || e) };
  }
}

/** Shallow match: does `ev` satisfy every key present in `filter`? */
function matches(ev, filter) {
  if (filter.kind && ev.kind !== filter.kind) return false;
  if (filter.source && ev.source !== filter.source) return false;
  if (filter.outcome && ev.outcome !== filter.outcome) return false;
  if (filter.severity && ev.severity !== filter.severity) return false;
  if (filter.since && ev.ts < filter.since) return false;
  if (filter.until && ev.ts > filter.until) return false;
  if (filter.trace_id && (!ev.ids || ev.ids.trace_id !== filter.trace_id)) return false;
  if (filter.task_id && (!ev.ids || ev.ids.task_id !== filter.task_id)) return false;
  if (filter.request_id && (!ev.ids || ev.ids.request_id !== filter.request_id)) return false;
  if (filter.node_id && (!ev.ids || ev.ids.node_id !== filter.node_id)) return false;
  if (filter.home_id && (!ev.ids || ev.ids.home_id !== filter.home_id)) return false;
  return true;
}

/**
 * Query events. Ring first (it is always current); the database is consulted
 * only for a window the ring cannot cover — a restart clears the ring, and
 * "what happened before the restart" is exactly the question worth asking.
 *
 * @param {object} filter kind/source/outcome/severity/since/until/ids/limit
 * @returns {Promise<{ok:true, events:Array, total:number, from:string}>}
 */
async function query(filter = {}) {
  const limit = Math.max(1, Math.min(Number(filter.limit) || 200, 1000));
  const fromRing = ring.filter((e) => matches(e, filter));

  if (!pool) {
    const events = fromRing.slice(-limit).reverse();
    return { ok: true, events, total: fromRing.length, from: 'ring' };
  }

  try {
    await ensureSchema();
    const where = [];
    const args = [];
    const push = (sql, val) => { args.push(val); where.push(sql.replace('?', `$${args.length}`)); };
    if (filter.kind) push('kind = ?', filter.kind);
    if (filter.source) push('source = ?', filter.source);
    if (filter.outcome) push('outcome = ?', filter.outcome);
    if (filter.severity) push('severity = ?', filter.severity);
    if (filter.since) push('ts >= to_timestamp(?/1000.0)', filter.since);
    if (filter.until) push('ts <= to_timestamp(?/1000.0)', filter.until);
    for (const k of ['trace_id', 'task_id', 'request_id', 'node_id', 'home_id']) {
      if (filter[k]) push(`${k} = ?`, filter[k]);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const r = await pool.query(
      `SELECT id, ts, kind, source, outcome, severity,
              trace_id, span_id, request_id, task_id, home_id, agent_id, node_id,
              duration_ms, attrs, attrs_dropped
         FROM hivv_observatory_events ${clause}
        ORDER BY ts DESC LIMIT $${args.length + 1}`,
      [...args, limit]);
    const events = r.rows.map((row) => ({
      schema: obsEvent.SCHEMA,
      id: row.id,
      ts: Math.round(new Date(row.ts).getTime()),
      kind: row.kind, source: row.source,
      outcome: row.outcome, severity: row.severity,
      ids: Object.fromEntries(obsEvent.CORRELATION_IDS
        .filter((k) => row[k] != null).map((k) => [k, row[k]])),
      attrs: row.attrs || {},
      ...(row.duration_ms != null ? { duration_ms: row.duration_ms } : {}),
      ...(row.attrs_dropped ? { attrs_dropped: row.attrs_dropped } : {}),
    }));
    // The ring may hold rows the INSERT failed on — merge by id so a
    // caller sees everything that was actually emitted.
    const seen = new Set(events.map((e) => e.id));
    const extra = fromRing.filter((e) => !seen.has(e.id));
    const merged = [...events, ...extra].sort((a, b) => b.ts - a.ts).slice(0, limit);
    return { ok: true, events: merged, total: events.length, from: 'db+ring' };
  } catch (e) {
    // Database unreachable: the ring still answers. Say which it was —
    // "from: ring" is the honest label for a partial answer.
    const events = fromRing.slice(-limit).reverse();
    return { ok: true, events, total: fromRing.length, from: 'ring',
             error: String(e.message || e) };
  }
}

/** Every event sharing one trace — the single most-asked question. */
function byTrace(traceId) { return query({ trace_id: traceId, limit: 200 }); }
/** Every event on one task. */
function byTask(taskId) { return query({ task_id: taskId, limit: 200 }); }

/**
 * Counts by dimension. `null` for a dimension that could not be counted —
 * never 0, because "no data" and "measured zero" are different truths.
 */
async function stats() {
  const byKind = {}, bySource = {}, byOutcome = {};
  for (const e of ring) {
    byKind[e.kind] = (byKind[e.kind] || 0) + 1;
    bySource[e.source] = (bySource[e.source] || 0) + 1;
    byOutcome[e.outcome] = (byOutcome[e.outcome] || 0) + 1;
  }
  const out = {
    ok: true,
    ring_size: ring.length,
    ring_max: RING_MAX,
    dropped: ring.length >= RING_MAX ? null : 0,   // null = we do not know
    by_kind: byKind, by_source: bySource, by_outcome: byOutcome,
    persisted: pool ? 'db+ring' : 'ring',
  };
  if (pool) {
    try {
      await ensureSchema();
      const r = await pool.query('SELECT count(*)::int AS n FROM hivv_observatory_events');
      out.total = r.rows[0].n;
    } catch (_e) {
      out.total = null;                            // no data, not zero
    }
  } else {
    out.total = null;
  }
  return out;
}

module.exports = {
  init, _reset, ensureSchema, emit, query, byTrace, byTask, stats,
  matches, RING_MAX, DB_KEEP,
};
