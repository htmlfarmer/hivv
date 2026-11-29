// api/lib/pulse-store.js — HIVV-PULSE sampler: the durable capacity history.
// Plan: HIVV_PULSE_PLAN.md (P1).
//
// WHAT THIS IS
//   The orchestrator's healthHistory is RAM-only (24h @1-min, gone on
//   restart) and system_load_history has been frozen since 2026-09-05 — so
//   the hive has NEVER had durable per-bee CPU/mem/GPU/job history. PULSE
//   predicts capacity from exactly that, so it has to exist first. This
//   sampler persists what the hub already observes from heartbeats, one row
//   per bee per 5 minutes, plus one storage row per UTC day.
//
// THE LAWS
//   Hub-observed only — rows come from the roster THIS gateway has heard
//   heartbeats from; a bee never writes here (the honey/GUARD law).
//   Missing ≠ zero — a metric the bee did not report stays NULL; a placeholder
//   0 from registerNode is not a measurement, so a bee with no metrics payload
//   contributes no row at all.
//   Local-first — pool === null → start() is a no-op: a clone with no
//   database samples nothing and PULSE reports `absent` with the reason.
//   Never throws into the gateway — a failed tick logs once-ish and retries
//   on the next interval; the sampler is not on any request path.

'use strict';

const fs = require('fs');
const path = require('path');

const SAMPLE_MS = 5 * 60 * 1000;      // one row per live bee per 5 minutes
const PRUNE_AFTER_DAYS = 180;         // capacity history older than this is pruned
const DEFAULT_INTERVAL_MS = SAMPLE_MS;
const UPLOAD_DIR = process.env.HIVV_UPLOAD_DIR || path.join(__dirname, '..', 'data', 'uploads');
const MAX_WALK_ENTRIES = 200000;      // bounded walk for files_bytes (a runaway dir must not stall a tick)

let pool = null;
let orch = null;
let timer = null;
let lastStorageDay = null;            // UTC YYYY-MM-DD of the last storage+prune tick
let warnCount = 0;                    // failed ticks warn a few times, then go quiet

// The DDL mirrors migration 039 exactly (the ensureSchema trap runs both ways:
// a box that missed the migration still samples, and the migration stays the
// canonical record for deploy.sh to verify against pg_indexes).
const DDL = `
CREATE TABLE IF NOT EXISTS hivv_pulse_samples (
    node_id         VARCHAR(255) NOT NULL,
    ts              TIMESTAMPTZ  NOT NULL,
    cpu_pct         DOUBLE PRECISION,
    mem_pct         DOUBLE PRECISION,
    active_jobs     INTEGER,
    gpu_util_pct    DOUBLE PRECISION,
    gpu_mem_free_mb DOUBLE PRECISION,
    payload         JSONB,
    PRIMARY KEY (node_id, ts)
);
CREATE INDEX IF NOT EXISTS idx_pulse_samples_ts ON hivv_pulse_samples(ts);
CREATE TABLE IF NOT EXISTS hivv_pulse_storage (
    day         DATE PRIMARY KEY,
    db_bytes    BIGINT,
    files_bytes BIGINT,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);`;

async function ensureSchema() {
  if (!pool) return;
  await pool.query(DDL);
}

// One5-minute sample row for one bee. Returns null when there is nothing to
// measure (no metrics payload ever — the registerNode placeholder zeros are
// NOT measurements; missing ≠ zero).
function rowFor(node, ts) {
  if (!node?.node_id) return null;
  const m = node.metrics;
  if (!m || typeof m !== 'object') return null;

  const gpus = Array.isArray(node.gpus) ? node.gpus : (Array.isArray(m.gpus) ? m.gpus : []);
  const utilVals = gpus.map(g => Number(g?.util_pct)).filter(Number.isFinite);
  const freeVals = gpus
    .map(g => (Number.isFinite(Number(g?.mem_total_mb)) && Number.isFinite(Number(g?.mem_used_mb)))
      ? (Number(g.mem_total_mb) - Number(g.mem_used_mb)) : null)
    .filter(v => v !== null);

  const num = v => (Number.isFinite(Number(v)) ? Number(v) : null);

  return {
    node_id: node.node_id,
    ts: new Date(ts),
    cpu_pct: num(node.total_cpu_percent),
    mem_pct: num(node.total_mem_percent),
    active_jobs: Number.isFinite(Number(node.active_tasks)) ? Math.trunc(Number(node.active_tasks)) : null,
    gpu_util_pct: utilVals.length ? utilVals.reduce((a, b) => a + b, 0) / utilVals.length : null,
    gpu_mem_free_mb: freeVals.length ? freeVals.reduce((a, b) => a + b, 0) : null,
    payload: gpus.length ? JSON.stringify(gpus.map(g => ({
      name: g?.name ?? null,
      util_pct: Number.isFinite(Number(g?.util_pct)) ? Number(g.util_pct) : null,
      mem_total_mb: Number.isFinite(Number(g?.mem_total_mb)) ? Number(g.mem_total_mb) : null,
      mem_used_mb: Number.isFinite(Number(g?.mem_used_mb)) ? Number(g.mem_used_mb) : null,
    }))) : null,
  };
}

// Sample every LIVE bee into one batched insert. Offline bees get no row —
// their capacity is not "0", it is unmeasured (availability comes from the
// honey online_minute series, not from here).
async function sampleOnce(orchestratorRef = orch, pgPool = pool) {
  if (!pgPool || !orchestratorRef) return { sampled: 0 };
  const now = Date.now();
  const ts = Math.floor(now / SAMPLE_MS) * SAMPLE_MS;   // 5-min aligned → idempotent on overlap
  const rows = [];
  for (const node of orchestratorRef.nodes.values()) {
    if (!orchestratorRef.isLive(node, now)) continue;
    const row = rowFor(node, ts);
    if (row) rows.push(row);
  }
  if (!rows.length) return { sampled: 0 };

  const values = rows.map((_, i) =>
    `($${i * 8 + 1}, $${i * 8 + 2}, $${i * 8 + 3}, $${i * 8 + 4}, $${i * 8 + 5}, $${i * 8 + 6}, $${i * 8 + 7}, $${i * 8 + 8}::jsonb)`);
  const params = [];
  for (const r of rows) {
    params.push(r.node_id, r.ts, r.cpu_pct, r.mem_pct, r.active_jobs,
      r.gpu_util_pct, r.gpu_mem_free_mb, r.payload);
  }
  await pgPool.query(
    `INSERT INTO hivv_pulse_samples
       (node_id, ts, cpu_pct, mem_pct, active_jobs, gpu_util_pct, gpu_mem_free_mb, payload)
     VALUES ${values.join(', ')}
     ON CONFLICT (node_id, ts) DO NOTHING`,
    params);
  return { sampled: rows.length };
}

// Walk the attachment store for its byte total — bounded, no symlink chasing.
function dirBytes(dir) {
  let total = 0;
  let entries = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let names;
    try { names = fs.readdirSync(cur, { withFileTypes: true }); } catch (_e) { continue; }
    for (const d of names) {
      if (++entries > MAX_WALK_ENTRIES) return total;
      const full = path.join(cur, d.name);
      if (d.isDirectory()) stack.push(full);
      else if (d.isFile()) {
        try { total += fs.statSync(full).size; } catch (_e) { /* raced with a delete */ }
      }
    }
  }
  return total;
}

// Once per UTC day: record storage totals and prune old capacity samples.
// A trend needs its early points, so storage rows are kept whole; capacity
// samples are history like anything else and age out at 180 days.
async function dailyTick(orchestratorRef = orch, pgPool = pool) {
  if (!pgPool) return;
  const day = new Date().toISOString().slice(0, 10);
  if (day === lastStorageDay) return;
  lastStorageDay = day;

  let dbBytes = null;
  try {
    const r = await pgPool.query('SELECT pg_database_size(current_database()) AS b');
    dbBytes = Number(r.rows?.[0]?.b);
    if (!Number.isFinite(dbBytes)) dbBytes = null;
  } catch (_e) { /* size denied → NULL, never 0 */ }

  let filesBytes = null;
  try { filesBytes = dirBytes(UPLOAD_DIR); } catch (_e) { filesBytes = null; }

  if (dbBytes !== null || filesBytes !== null) {
    await pgPool.query(
      `INSERT INTO hivv_pulse_storage (day, db_bytes, files_bytes)
       VALUES ($1::date, $2, $3)
       ON CONFLICT (day) DO UPDATE SET db_bytes = EXCLUDED.db_bytes,
                                       files_bytes = EXCLUDED.files_bytes,
                                       recorded_at = NOW()`,
      [day, dbBytes, filesBytes]);
  }
  await pgPool.query(
    `DELETE FROM hivv_pulse_samples WHERE ts < NOW() - INTERVAL '${PRUNE_AFTER_DAYS} days'`);
}

async function tick() {
  try {
    await sampleOnce();
    await dailyTick();
    warnCount = 0;
  } catch (e) {
    // Not on any request path: warn a few times, then stay quiet — a dead
    // table must not spam the gateway log forever, and the gap in samples
    // reads honestly as "unmeasured" when the series is built.
    if (warnCount < 5) {
      warnCount += 1;
      console.warn(`[PULSE] sample tick failed (${warnCount}/5):`, e.message);
    }
  }
}

function start(orchestratorRef, pgPool, intervalMs = DEFAULT_INTERVAL_MS) {
  if (!pgPool) {
    console.warn('[PULSE] no database — capacity sampling disabled (local/offline mode)');
    return;
  }
  pool = pgPool;
  orch = orchestratorRef;
  lastStorageDay = null;             // a fresh start may run the daily tick immediately
  ensureSchema().catch(e => console.warn('[PULSE] ensureSchema failed:', e.message));
  timer = setInterval(tick, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  console.log(`[PULSE] capacity sampler started (every ${Math.round(intervalMs / 1000)}s, prune > ${PRUNE_AFTER_DAYS}d)`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

// Test seams — the same shape as guard.js.
function _resetForTests() {
  stop();
  pool = null;
  orch = null;
  lastStorageDay = null;
  warnCount = 0;
}

module.exports = {
  start, stop, sampleOnce, dailyTick, ensureSchema, rowFor, _resetForTests,
  // constants the tests pin
  SAMPLE_MS, PRUNE_AFTER_DAYS, UPLOAD_DIR,
};
