// api/lib/system-metrics.js — THIS box's own metric history.
//
// ── WHY IT EXISTS (the bug it fixes) ───────────────────────────────────────
// `/api/system/history` selected from `system_metrics_history`, a table that
// has never existed, and swallowed the error into `{ samples: [] }` — so
// system.html's "CPU Load (last 60 samples)" and "GPU Utilization" charts
// were blank forever while `/api/system/status` right beside them answered
// perfectly well. Two panels, one page, opposite truths.
//
// The real table from migration 001 (`system_load_history`, 001:254) already
// holds EXACTLY the columns that page's JS reads — load1 / gpu_util /
// gpu_mem_used / gpu_mem_total / recorded_at — but it has had no writer
// since 2026-09-05. HIVV_PULSE_PLAN.md recorded it as dead and deliberately
// did not revive it, because PULSE needed *per-bee* capacity and this table
// has no node_id. That decision still stands: PULSE samples bees, THIS file
// samples the box the gateway runs on. They are different questions.
//
// ── THE LAWS ───────────────────────────────────────────────────────────────
//   * HUB-SIDE ONLY. os.loadavg() and nvidia-smi measure THIS machine. A bee
//     never writes here — the honey/GUARD law: a node does not report its own
//     truth into a ledger the hive believes.
//   * LOCAL-FIRST. `pool === null` → start() is a no-op, not a degraded mode.
//     A clone with no database simply has no history, and says so.
//   * missing ≠ ZERO. No nvidia-smi, or a GPU that is not there → NULL, so
//     the chart draws a gap. A flat line at 0 % would claim a measurement
//     that was never taken.
//   * MEASURED, NEVER FABRICATED. One probe, one truth: the row is built from
//     the same os/nvidia-smi calls `/api/system/status` makes, so the stat box
//     and the chart cannot disagree about the same minute.
//   * NEVER THROWS INTO THE GATEWAY. A failed tick warns a few times, then
//     goes quiet and retries on the next interval. Nothing here is on a
//     request path.
//   * TIME IS EXPLICIT. `recorded_at` is written and read back as UTC wall
//     time with a trailing Z, so the chart's clock cannot drift by the
//     difference between the Postgres session TZ and the gateway's TZ.

'use strict';

const os = require('os');
const { exec } = require('child_process');
const taskQueue = require('./task-queue');

const SAMPLE_MS = 60 * 1000;          // one row per minute
const PRUNE_AFTER_DAYS = 90;          // a chart never reads 90 days back
const GPU_CMD =
  'nvidia-smi --query-gpu=utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits';

// DDL mirrors migration 001:254 exactly — the ensureSchema trap runs BOTH
// ways: a box that missed the migration still samples, and the migration
// stays the canonical record deploy.sh verifies against pg_indexes.
const DDL = `
CREATE TABLE IF NOT EXISTS system_load_history (
    id SERIAL PRIMARY KEY,
    load1 DECIMAL(10,4),
    load5 DECIMAL(10,4),
    load15 DECIMAL(10,4),
    per_core DECIMAL(10,4),
    free_ratio DECIMAL(10,4),
    gpu_util INTEGER,
    gpu_mem_used INTEGER,
    gpu_mem_total INTEGER,
    jobs_active INTEGER DEFAULT 0,
    jobs_total INTEGER DEFAULT 0,
    recorded_at TIMESTAMP DEFAULT NOW()
);`;

let pool = null;
let timer = null;
let schemaReady = false;
let lastPruneDay = null;
let warnCount = 0;

function _round(v, dp = 4) {
  if (!Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

// The GPU probe, moved here from server.js so the stat box and the history
// row are literally the same call. Contract unchanged from the original
// checkGpu(): available:false with zeros when nvidia-smi is missing, times
// out, or prints something unparseable — /api/system/status has always shown
// 0 % on that path and must keep doing so.
function probeGpu() {
  return new Promise((resolve) => {
    exec(GPU_CMD, { timeout: 3000 }, (err, stdout) => {
      if (err) {
        resolve({ available: false, utilization: 0, memoryUsed: 0, memoryTotal: 0 });
        return;
      }
      const parts = String(stdout).trim().split(',').map(s => parseFloat(s.trim()));
      if (parts.some(v => !Number.isFinite(v))) {
        // "N/A" or an empty cell is NOT a measurement of zero.
        resolve({ available: false, utilization: 0, memoryUsed: 0, memoryTotal: 0 });
        return;
      }
      resolve({
        available: true,
        utilization: parts[0],
        memoryUsed: parts[1],
        memoryTotal: parts[2],
      });
    });
  });
}

// Job counts are measured from the queue the gateway already keeps in
// memory — not the placeholder 0/0 that /api/system/status used to publish.
function jobs() {
  try {
    const s = taskQueue.stats();
    return { active: Number(s.running) || 0, totalProcessed: Number(s.terminal) || 0 };
  } catch (_e) {
    return { active: 0, totalProcessed: 0 };
  }
}

async function ensureSchema(pgPool = pool) {
  if (!pgPool || schemaReady) return;
  await pgPool.query(DDL);
  schemaReady = true;
}

/** Build ONE sample row. Pure — no I/O beyond os + the injected GPU probe. */
async function rowFor(getGpu = probeGpu) {
  const load = os.loadavg();
  const cores = os.cpus().length || 1;
  const totalMem = os.totalmem();
  // A broken probe costs the GPU columns, not the whole sample — the CPU
  // half of this minute is still worth having.
  let gpu = null;
  try { gpu = await getGpu(); } catch (_e) { gpu = null; }
  const q = jobs();
  const usable = gpu && gpu.available === true;
  return {
    load1: _round(load[0]),
    load5: _round(load[1]),
    load15: _round(load[2]),
    per_core: _round(load[0] / cores),
    free_ratio: totalMem > 0 ? _round(os.freemem() / totalMem) : null,
    gpu_util: usable ? Math.round(gpu.utilization) : null,
    gpu_mem_used: usable ? Math.round(gpu.memoryUsed) : null,
    gpu_mem_total: usable ? Math.round(gpu.memoryTotal) : null,
    jobs_active: q.active,
    jobs_total: q.totalProcessed,
    // UTC wall time, written explicitly so read-back is TZ-independent.
    recorded_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
}

async function sampleOnce(pgPool = pool, getGpu = probeGpu) {
  if (!pgPool) return { sampled: false, reason: 'no database' };
  const r = await rowFor(getGpu);
  await pgPool.query(
    `INSERT INTO system_load_history
       (load1, load5, load15, per_core, free_ratio,
        gpu_util, gpu_mem_used, gpu_mem_total, jobs_active, jobs_total, recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::timestamp)`,
    [r.load1, r.load5, r.load15, r.per_core, r.free_ratio,
     r.gpu_util, r.gpu_mem_used, r.gpu_mem_total, r.jobs_active, r.jobs_total,
     r.recorded_at]);
  return { sampled: true, row: r };
}

// Once per UTC day: age out history the chart will never read. `now() at
// time zone 'utc'` matches how the rows are written above — comparing a UTC
// wall-time column against a session-local NOW() would prune 8 h off.
async function pruneOnce(pgPool = pool, now = new Date()) {
  if (!pgPool) return { pruned: false };
  const day = now.toISOString().slice(0, 10);
  if (day === lastPruneDay) return { pruned: false };
  lastPruneDay = day;
  const r = await pgPool.query(
    `DELETE FROM system_load_history
      WHERE recorded_at < ((now() AT TIME ZONE 'utc') - INTERVAL '${PRUNE_AFTER_DAYS} days')::timestamp`);
  return { pruned: true, rows: r.rowCount || 0 };
}

async function tick() {
  try {
    await sampleOnce();
    await pruneOnce();
    warnCount = 0;
  } catch (e) {
    // A sampler that shouts on every tick is a log-filler, not a signal.
    warnCount++;
    if (warnCount <= 3 || warnCount % 60 === 0) {
      console.warn('[SYSMET] sample failed:', e.message);
    }
  }
}

function start(pgPool, intervalMs = SAMPLE_MS) {
  if (!pgPool) {
    console.warn('[SYSMET] no database — hub metric history disabled (local/offline mode)');
    return;
  }
  pool = pgPool;
  schemaReady = false;
  lastPruneDay = null;
  ensureSchema().catch(e => console.warn('[SYSMET] ensureSchema failed:', e.message));
  timer = setInterval(tick, intervalMs);
  if (timer && typeof timer.unref === 'function') timer.unref();
  console.log(`[SYSMET] hub metric sampler started (every ${Math.round(intervalMs / 1000)}s, prune > ${PRUNE_AFTER_DAYS}d)`);
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

// Test seams — the same shape as guard.js / pulse-store.js.
function _resetForTests() {
  stop();
  pool = null;
  schemaReady = false;
  lastPruneDay = null;
  warnCount = 0;
}

module.exports = {
  start, stop, tick, sampleOnce, pruneOnce, ensureSchema, rowFor, probeGpu, jobs,
  _resetForTests,
  SAMPLE_MS, PRUNE_AFTER_DAYS, DDL,
};
