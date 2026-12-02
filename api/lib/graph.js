// api/lib/graph.js — THE KNOWLEDGE GRAPH, v1 (K5 of
// HIVV_KNOWLEDGE_OBSERVATORY_PLAN.md §9).
//
// Edges only: PostgreSQL when there is one, an in-memory ring + file when
// there is not. No graph database, no embeddings — this table is for
// EXPLANATION ("why did this answer come from node B?") and change impact,
// not for prediction (HIVV-NET already does prediction, over its own graph).
//
// ── THE LAWS ───────────────────────────────────────────────────────────────
//   1. APPEND-ONLY + IDEMPOTENT. The primary key makes re-projection safe;
//      there is no update of src/dst/relation anywhere in this file.
//   2. EVERY EDGE IS TRACEABLE. evidence_ref names the obs-event id or the
//      provenance request_id that produced it — a graph nobody can audit is
//      a rumour with indexes.
//   3. VALIDATE AT THE DOOR. Id shapes are checked per kind (like
//      obs-event): SQL cannot express "uuid for request, hostname for node",
//      and a malformed id would poison every join it touches.
//   4. NO PRINCIPAL, NO BODY, NO PROMPT. Ids and relations only — the
//      memory-value law applied to the graph.
//   5. READS ARE BOUNDED. Depth-capped BFS with a visited set: an
//      explanation that can walk the whole graph is a denial-of-service
//      wearing an interrogator's hat.
//
// ── RECORDED DEVIATION from plan §9.3 ──────────────────────────────────────
// The plan said "recursive CTEs". This file does depth-layered BFS in JS
// over indexed fetches instead — ONE implementation for the SQL and the
// local-first paths, so they cannot drift. Two implementations of one
// query is how scoreDocs' idf bug shipped: two spaces that disagreed,
// pinned to each other only by luck. The plan's actual constraint — "no
// graph database required" — holds either way.

'use strict';

const fs = require('fs');
const path = require('path');
const obsStore = require('./obs-store');

// ── vocabulary (law 3 — mirrored in migration 050, carried in FULL) ───────
const KINDS = new Set([
  'human', 'identity', 'agent', 'task', 'routing', 'node', 'model',
  'tool', 'result', 'memory', 'home', 'project', 'permission',
  'policy', 'repository', 'event', 'evidence', 'card', 'request',
  'match', 'proposal',
]);

// Per-kind id shapes. Strict where a wrong shape breaks joins; lenient
// (non-empty, no whitespace, bounded) where ids come from the world.
const ID_SHAPES = {
  node: /^[A-Za-z0-9._-]{1,64}$/,                                  // obs-event's node shape
  request: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  event: /^evt_[0-9a-f]{24}$/,
  model: /^[A-Za-z0-9._:/-]{1,160}$/,                              // qwen2.5:0.5b, all-MiniLM-L6-v2
  routing: /^[a-z][a-z0-9_]{0,40}$/,                               // route modes
  task: /^[A-Za-z0-9._:-]{1,120}$/,                                // tsk_…, a2a_…, bridge ids
};
const DEFAULT_SHAPE = /^[A-Za-z0-9._:@/-]{1,160}$/;                // no whitespace anywhere

const RELATION_SHAPE = /^[a-z][a-z0-9_]*$/;

const MAX_DEPTH = 4;          // why/impact walk cap (law 5)
const RING_MAX = 5000;        // local-first edge ring
const PROJECT_INTERVAL_MS = 60 * 1000;
const PROJECT_BATCH = 500;    // rows per projector pass

let pool = null;
let ring = [];                // local-first edges (also the write-through cache)
let schemaReady = false;
let projectorTimer = null;
let projecting = false;

function dataDir() {
  const env = process.env.HIVV_DATA_DIR;
  if (env) return env;
  const home = require('os').homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'hivv');
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'hivv');
  return path.join(home, '.local', 'share', 'hivv');
}
function graphDir() { return path.join(dataDir(), 'hivv-graph'); }
function _projectorStatePath() { return path.join(graphDir(), 'projector.json'); }
function _ringPath() { return path.join(graphDir(), 'edges.json'); }

/** Test seam — never used in production code. */
function _reset() {
  pool = null; ring = []; schemaReady = false;
  if (projectorTimer) { clearInterval(projectorTimer); projectorTimer = null; }
  projecting = false;
}

function init(pgPool) { pool = pgPool || null; schemaReady = false; }

// ── law 3: validate at the door ────────────────────────────────────────────

/**
 * Validate one edge. Returns {ok:true, edge} or {ok:false, error, field} —
 * never throws: a malformed edge is REFUSED, not stored slightly wrong.
 */
function validateEdge(e) {
  if (!e || typeof e !== 'object') return { ok: false, error: 'edge must be an object' };
  for (const side of ['src', 'dst']) {
    const kind = e[`${side}_kind`];
    const id = e[`${side}_id`];
    if (typeof kind !== 'string' || !KINDS.has(kind)) {
      return { ok: false, field: `${side}_kind`, error: `unknown kind ${JSON.stringify(kind)}` };
    }
    if (typeof id !== 'string' || !id) {
      return { ok: false, field: `${side}_id`, error: 'id is required' };
    }
    const shape = ID_SHAPES[kind] || DEFAULT_SHAPE;
    if (!shape.test(id)) {
      return { ok: false, field: `${side}_id`, error: `id does not match the ${kind} shape` };
    }
  }
  if (typeof e.relation !== 'string' || !RELATION_SHAPE.test(e.relation)) {
    return { ok: false, field: 'relation', error: 'relation must be lowercase [a-z0-9_]' };
  }
  if (e.evidence_ref != null && (typeof e.evidence_ref !== 'string' || e.evidence_ref.length > 200)) {
    return { ok: false, field: 'evidence_ref', error: 'evidence_ref must be a short string' };
  }
  const weight = e.weight == null ? 1 : Number(e.weight);
  if (!Number.isFinite(weight) || weight < 0 || weight > 1) {
    return { ok: false, field: 'weight', error: 'weight must be in [0,1]' };
  }
  return {
    ok: true,
    edge: {
      src_kind: e.src_kind, src_id: e.src_id,
      dst_kind: e.dst_kind, dst_id: e.dst_id,
      relation: e.relation,
      evidence_ref: e.evidence_ref || null,
      observed_at: e.observed_at || Date.now(),
      weight,
    },
  };
}

// ── append (law 1: append-only, idempotent) ────────────────────────────────

/**
 * Append validated edges. Write-through: the ring ALWAYS (local-first truth
 * and the read path), the table when there is a pool. A rejected edge is
 * reported, never silently dropped.
 *
 * @returns {{ok:true, appended:number, rejected:Array}}
 */
async function append(edges) {
  const list = Array.isArray(edges) ? edges : [edges];
  const accepted = [];
  const rejected = [];
  for (const e of list) {
    const v = validateEdge(e);
    if (!v.ok) rejected.push({ edge: e, error: v.error, field: v.field });
    else accepted.push(v.edge);
  }
  for (const edge of accepted) {
    // ring: skip exact duplicates (same PK) — the ring has no ON CONFLICT
    const dup = ring.some((r) => r.src_kind === edge.src_kind && r.src_id === edge.src_id
      && r.dst_kind === edge.dst_kind && r.dst_id === edge.dst_id && r.relation === edge.relation);
    if (!dup) ring.push(edge);
  }
  while (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
  _saveRing();

  if (pool && accepted.length) {
    try {
      await ensureSchema();
      for (const edge of accepted) {
        await pool.query(
          `INSERT INTO hivv_graph_edges
             (src_kind, src_id, dst_kind, dst_id, relation, evidence_ref, observed_at, weight)
           VALUES ($1,$2,$3,$4,$5,$6,to_timestamp($7/1000.0),$8)
           ON CONFLICT (src_kind, src_id, dst_kind, dst_id, relation) DO NOTHING`,
          [edge.src_kind, edge.src_id, edge.dst_kind, edge.dst_id, edge.relation,
           edge.evidence_ref, edge.observed_at, edge.weight]);
      }
    } catch (e) {
      // The edges ARE in the ring — report the durable failure honestly.
      return { ok: true, appended: accepted.length, rejected,
               persisted: false, error: String(e.message || e) };
    }
    return { ok: true, appended: accepted.length, rejected, persisted: true };
  }
  return { ok: true, appended: accepted.length, rejected, persisted: false };
}

async function ensureSchema() {
  if (!pool || schemaReady) return;
  // Idempotent, same as migration 050 — a box that never migrated still works.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS hivv_graph_edges (
      src_kind TEXT NOT NULL, src_id TEXT NOT NULL,
      dst_kind TEXT NOT NULL, dst_id TEXT NOT NULL,
      relation TEXT NOT NULL, evidence_ref TEXT,
      observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
      PRIMARY KEY (src_kind, src_id, dst_kind, dst_id, relation)
    )`);
  schemaReady = true;
}

// ── ring persistence (local-first) ─────────────────────────────────────────

function _saveRing() {
  try {
    fs.mkdirSync(graphDir(), { recursive: true });
    const tmp = _ringPath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(ring.slice(-RING_MAX)), 'utf8');
    fs.renameSync(tmp, _ringPath());
  } catch (_e) { /* a graph that cannot persist still serves reads */ }
}

function _loadRing() {
  try {
    const raw = fs.readFileSync(_ringPath(), 'utf8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) ring = parsed.slice(-RING_MAX);
  } catch (_e) { ring = []; }
}

// ── THE PROJECTOR (K5.2): events + provenance → edges ─────────────────────

/** Event kind → the edges it implies. Pure, exported for tests. */
function edgesFromEvent(ev) {
  if (!ev || !ev.kind || !ev.ids) return [];
  const out = [];
  const evid = ev.id || null;
  const taskId = ev.ids.task_id;
  const requestId = ev.ids.request_id;
  const attrs = ev.attrs || {};

  // task.claimed: task -[claimed_by]-> node(worker)
  if (ev.kind === 'task.claimed' && taskId && attrs.worker) {
    out.push({ src_kind: 'task', src_id: taskId,
               dst_kind: 'node', dst_id: String(attrs.worker),
               relation: 'claimed_by', evidence_ref: evid });
  }
  // routing.decided: request -[decided_by]-> event, event -[selected]-> node,
  // and the shortcut the WHY query wants: request -[routed_to]-> node.
  if (ev.kind === 'routing.decided' && requestId) {
    out.push({ src_kind: 'request', src_id: requestId,
               dst_kind: 'event', dst_id: ev.id,
               relation: 'decided_by', evidence_ref: evid });
    if (attrs.node) {
      out.push({ src_kind: 'event', src_id: ev.id,
                 dst_kind: 'node', dst_id: String(attrs.node),
                 relation: 'selected', evidence_ref: evid });
      out.push({ src_kind: 'request', src_id: requestId,
                 dst_kind: 'node', dst_id: String(attrs.node),
                 relation: 'routed_to', evidence_ref: evid });
    }
    if (attrs.model) {
      out.push({ src_kind: 'event', src_id: ev.id,
                 dst_kind: 'model', dst_id: String(attrs.model),
                 relation: 'used_model', evidence_ref: evid });
    }
  }
  return out;
}

/** A provenance row → its result edges. Pure, exported for tests. */
function edgesFromProvenance(row) {
  if (!row || !row.request_id) return [];
  const out = [];
  const requestId = String(row.request_id);
  if (row.answered_by_node) {
    out.push({ src_kind: 'request', src_id: requestId,
               dst_kind: 'node', dst_id: String(row.answered_by_node),
               relation: 'answered_by', evidence_ref: requestId });
  }
  if (row.model) {
    out.push({ src_kind: 'request', src_id: requestId,
               dst_kind: 'model', dst_id: String(row.model),
               relation: 'used_model', evidence_ref: requestId });
  }
  if (row.route_mode) {
    out.push({ src_kind: 'request', src_id: requestId,
               dst_kind: 'routing', dst_id: String(row.route_mode).toLowerCase(),
               relation: 'routed_in_mode', evidence_ref: requestId });
  }
  return out;
}

function _readProjectorState() {
  try {
    const s = JSON.parse(fs.readFileSync(_projectorStatePath(), 'utf8'));
    return { events_ts: Number(s.events_ts) || 0, prov_ts: Number(s.prov_ts) || 0 };
  } catch (_e) { return { events_ts: 0, prov_ts: 0 }; }
}

function _writeProjectorState(st) {
  try {
    fs.mkdirSync(graphDir(), { recursive: true });
    const tmp = _projectorStatePath() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(st), 'utf8');
    fs.renameSync(tmp, _projectorStatePath());
  } catch (_e) { /* next pass re-projects — idempotent by law 1 */ }
}

/**
 * One projection pass: new obs-events, then new provenance rows.
 * Idempotent (PK) and batched; a failure in one source never blocks the
 * other. Returns counts — the projector is a writer, so it reports.
 */
async function projectOnce() {
  if (projecting) return { ok: false, reason: 'already running' };
  projecting = true;
  try {
    const st = _readProjectorState();
    let eventEdges = 0;
    let provEdges = 0;
    let rejected = 0;

    // 1) obs-events since the watermark (ring + DB through obs-store)
    try {
      const q = await obsStore.query({ since: st.events_ts || undefined, limit: PROJECT_BATCH });
      const events = (q && q.events) || [];
      let maxTs = st.events_ts;
      const batch = [];
      for (const ev of events) {
        if (ev.ts > maxTs) maxTs = ev.ts;
        for (const e of edgesFromEvent(ev)) batch.push(e);
      }
      if (batch.length) {
        const res = await append(batch);
        eventEdges = res.appended;
        rejected += res.rejected.length;
      }
      if (maxTs > st.events_ts) st.events_ts = maxTs;
    } catch (_e) { /* events are one source; provenance still runs */ }

    // 2) provenance since the watermark (durable result facts)
    if (pool) {
      try {
        const r = await pool.query(
          `SELECT request_id, answered_by_node, model, route_mode, created_at
             FROM hivv_request_provenance
            WHERE created_at > to_timestamp($1 / 1000.0)
            ORDER BY created_at
            LIMIT ${PROJECT_BATCH}`,
          [st.prov_ts]);
        const batch = [];
        let maxTs = st.prov_ts;
        for (const row of r.rows) {
          const ts = Date.parse(row.created_at);
          if (Number.isFinite(ts) && ts > maxTs) maxTs = ts;
          for (const e of edgesFromProvenance(row)) batch.push(e);
        }
        if (batch.length) {
          const res = await append(batch);
          provEdges = res.appended;
          rejected += res.rejected.length;
        }
        if (maxTs > st.prov_ts) st.prov_ts = maxTs;
      } catch (_e) { /* provenance unavailable — events still counted */ }
    }

    _writeProjectorState(st);
    return { ok: true, event_edges: eventEdges, provenance_edges: provEdges, rejected };
  } finally {
    projecting = false;
  }
}

/** Wire the pool + start the loop (unref'd — never holds the process). */
function start(pgPool) {
  init(pgPool);
  _loadRing();
  if (projectorTimer) clearInterval(projectorTimer);
  projectorTimer = setInterval(() => {
    projectOnce().catch(() => { /* the projector must never throw into a timer */ });
  }, PROJECT_INTERVAL_MS);
  if (projectorTimer.unref) projectorTimer.unref();
  // first pass soon, not immediately — boot should not wait on the graph
  const first = setTimeout(() => {
    projectOnce().catch(() => { /* ignore */ });
  }, 5000);
  if (first.unref) first.unref();
}

// ── READS: bounded BFS (law 5) ─────────────────────────────────────────────

async function _fetchOut(kind, id) {
  if (pool) {
    try {
      await ensureSchema();
      const r = await pool.query(
        `SELECT src_kind, src_id, dst_kind, dst_id, relation, evidence_ref,
                extract(epoch from observed_at)::bigint * 1000 AS observed_at
           FROM hivv_graph_edges WHERE src_kind = $1 AND src_id = $2`,
        [kind, id]);
      return r.rows.map((x) => ({ ...x, observed_at: Number(x.observed_at) }));
    } catch (_e) { /* fall through to the ring — write-through cache */ }
  }
  return ring.filter((e) => e.src_kind === kind && e.src_id === id);
}

async function _fetchIn(kind, id) {
  if (pool) {
    try {
      await ensureSchema();
      const r = await pool.query(
        `SELECT src_kind, src_id, dst_kind, dst_id, relation, evidence_ref,
                extract(epoch from observed_at)::bigint * 1000 AS observed_at
           FROM hivv_graph_edges WHERE dst_kind = $1 AND dst_id = $2`,
        [kind, id]);
      return r.rows.map((x) => ({ ...x, observed_at: Number(x.observed_at) }));
    } catch (_e) { /* fall through */ }
  }
  return ring.filter((e) => e.dst_kind === kind && e.dst_id === id);
}

/**
 * Walk the graph from a root, depth-capped, visited-set (no cycles).
 *
 * @param {'out'|'in'} direction  out = "what did this touch" (WHY),
 *                                in  = "what touches this" (impact)
 * @returns {Promise<object>} {ok, root, direction, depth, nodes, edges, law}
 */
async function walk(direction, kind, id, opts = {}) {
  // The ROOT gets the same shape check an edge would (law 3) — a bad id
  // here would be a bad seed for every level after it.
  if (typeof kind !== 'string' || !KINDS.has(kind)) {
    return { ok: false, error: `unknown kind ${JSON.stringify(kind)}` };
  }
  const shape = ID_SHAPES[kind] || DEFAULT_SHAPE;
  if (typeof id !== 'string' || !shape.test(id)) {
    return { ok: false, error: `id does not match the ${kind} shape` };
  }
  const maxDepth = Math.max(1, Math.min(Number(opts.depth) || MAX_DEPTH, MAX_DEPTH));
  const fetch = direction === 'in' ? _fetchIn : _fetchOut;

  const seen = new Set([`${kind}:${id}`]);
  const nodes = [{ kind, id, depth: 0 }];
  const edges = [];
  let frontier = [{ kind, id }];

  for (let d = 1; d <= maxDepth && frontier.length; d++) {
    const next = [];
    for (const cur of frontier) {
      const found = await fetch(cur.kind, cur.id);
      for (const e of found) {
        const other = direction === 'in'
          ? { kind: e.src_kind, id: e.src_id }
          : { kind: e.dst_kind, id: e.dst_id };
        const key = `${other.kind}:${other.id}`;
        edges.push({
          src_kind: e.src_kind, src_id: e.src_id,
          dst_kind: e.dst_kind, dst_id: e.dst_id,
          relation: e.relation, evidence_ref: e.evidence_ref || null,
          observed_at: e.observed_at || null, depth: d,
        });
        if (seen.has(key)) continue;
        seen.add(key);
        nodes.push({ ...other, depth: d });
        next.push(other);
      }
    }
    frontier = next;
  }
  return {
    ok: true, root: { kind, id }, direction, depth: maxDepth,
    nodes, edges,
    law: 'depth-bounded walk — every edge carries its evidence_ref, so any answer here can be audited',
  };
}

/** WHY: what did this touch (outbound). */
function why(kind, id, opts) { return walk('out', kind, id, opts); }
/** IMPACT: what touches this (inbound) — change-impact, plan §10 items 1–3. */
function impact(kind, id, opts) { return walk('in', kind, id, opts); }

/** Counts by kind and relation — the graph's own vitals. */
async function stats() {
  const fromRows = (rows) => {
    const byKind = {};
    const byRelation = {};
    for (const e of rows) {
      byKind[e.src_kind] = (byKind[e.src_kind] || 0) + 1;
      byKind[e.dst_kind] = (byKind[e.dst_kind] || 0) + 1;
      byRelation[e.relation] = (byRelation[e.relation] || 0) + 1;
    }
    return { total: rows.length, by_kind: byKind, by_relation: byRelation };
  };
  if (pool) {
    try {
      await ensureSchema();
      const r = await pool.query(
        `SELECT src_kind, dst_kind, relation, count(*)::int AS n
           FROM hivv_graph_edges GROUP BY 1,2,3`);
      const byKind = {};
      const byRelation = {};
      let total = 0;
      for (const row of r.rows) {
        total += row.n;
        byKind[row.src_kind] = (byKind[row.src_kind] || 0) + row.n;
        byKind[row.dst_kind] = (byKind[row.dst_kind] || 0) + row.n;
        byRelation[row.relation] = (byRelation[row.relation] || 0) + row.n;
      }
      return { ok: true, total, by_kind: byKind, by_relation: byRelation,
               source: 'db', ring_size: ring.length };
    } catch (_e) { /* fall through to the ring */ }
  }
  return { ok: true, ...fromRows(ring), source: 'ring', ring_size: ring.length };
}

module.exports = {
  KINDS, ID_SHAPES, MAX_DEPTH,
  init, start, _reset,
  validateEdge, append, ensureSchema,
  edgesFromEvent, edgesFromProvenance, projectOnce,
  why, impact, walk, stats,
  _loadRing, _saveRing,
};
