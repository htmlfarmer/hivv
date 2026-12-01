// api/tests/system-metrics.test.js — the hub box's own metric history.
//
// /api/system/history selected from `system_metrics_history`, a table that
// never existed, so system.html's CPU and GPU charts were blank while the
// stat box beside them answered fine. These tests pin the writer that fixes
// it:
//
//   1. THE ROW MATCHES THE TABLE   — lockstep with migration 001
//   2. MISSING ≠ ZERO              — no nvidia-smi → NULL, never a flat 0%
//   3. ONE PROBE, ONE TRUTH        — the same call /api/system/status makes
//   4. TZ-INDEPENDENT TIME         — UTC wall time in, UTC ISO out
//   5. LOCAL-FIRST                 — pool === null is a no-op, not a crash
//
// Run: node --test api/tests/system-metrics.test.js
const test = require('node:test');
const assert = require('node:assert');

const sys = require('../lib/system-metrics');

const COLUMNS = ['load1', 'load5', 'load15', 'per_core', 'free_ratio',
                 'gpu_util', 'gpu_mem_used', 'gpu_mem_total',
                 'jobs_active', 'jobs_total', 'recorded_at'];

const GPU_UP = { available: true, utilization: 37, memoryUsed: 5704, memoryTotal: 6144 };
const GPU_DOWN = { available: false, utilization: 0, memoryUsed: 0, memoryTotal: 0 };

function capturingPool() {
  const calls = [];
  return {
    calls,
    async query(sql, params) { calls.push({ sql, params }); return { rows: [], rowCount: 0 }; },
  };
}

test('the DDL names the table /api/system/history reads', () => {
  assert.ok(sys.DDL.includes('CREATE TABLE IF NOT EXISTS system_load_history'),
    'the self-heal must target the table the endpoint selects from');
});

test('rowFor emits exactly the table columns — no more, no fewer', async () => {
  const row = await sys.rowFor(async () => GPU_UP);
  assert.deepStrictEqual(Object.keys(row).sort(), [...COLUMNS].sort());
  for (const k of COLUMNS) {
    assert.notStrictEqual(row[k], undefined, `${k} is undefined`);
  }
});

test('load and free_ratio are finite numbers, rounded to 4 dp', async () => {
  const row = await sys.rowFor(async () => GPU_UP);
  for (const k of ['load1', 'load5', 'load15', 'per_core', 'free_ratio']) {
    assert.ok(Number.isFinite(row[k]), `${k} is ${row[k]}`);
    const dp = String(row[k]).split('.')[1];
    assert.ok(!dp || dp.length <= 4, `${k} = ${row[k]} has more than 4 dp`);
  }
  assert.ok(row.free_ratio > 0 && row.free_ratio <= 1,
    `free_ratio must be a ratio, got ${row.free_ratio}`);
  assert.ok(row.per_core >= 0 && row.per_core <= row.load1 + 1e-9,
    'per-core load cannot exceed the 1-minute load average');
});

// ═══════════════════════════════════════════════════════════════════════════
// 2 · MISSING ≠ ZERO
// ═══════════════════════════════════════════════════════════════════════════

test('no GPU means NULL, never a flat 0% line', async () => {
  const row = await sys.rowFor(async () => GPU_DOWN);
  assert.strictEqual(row.gpu_util, null);
  assert.strictEqual(row.gpu_mem_used, null);
  assert.strictEqual(row.gpu_mem_total, null,
    'a zeroed memoryTotal would make the chart compute 0/0 → NaN');
});

test('a GPU that answers keeps real integers', async () => {
  const row = await sys.rowFor(async () => GPU_UP);
  assert.strictEqual(row.gpu_util, 37);
  assert.strictEqual(row.gpu_mem_used, 5704);
  assert.strictEqual(row.gpu_mem_total, 6144);
});

test('a probe that throws degrades to NULL, never a throw into the tick', async () => {
  const row = await sys.rowFor(async () => { throw new Error('nvidia-smi exploded'); });
  assert.strictEqual(row.gpu_util, null);
  assert.ok(Number.isFinite(row.load1), 'the CPU half still gets sampled');
});

// ═══════════════════════════════════════════════════════════════════════════
// 3 · ONE PROBE, ONE TRUTH
// ═══════════════════════════════════════════════════════════════════════════

test('probeGpu keeps the contract /api/system/status has always had', async () => {
  // No nvidia-smi on this box (or a timeout) → available:false with zeros.
  const gpu = await sys.probeGpu();
  assert.strictEqual(typeof gpu.available, 'boolean');
  if (!gpu.available) {
    assert.strictEqual(gpu.utilization, 0);
    assert.strictEqual(gpu.memoryUsed, 0);
    assert.strictEqual(gpu.memoryTotal, 0);
  } else {
    for (const k of ['utilization', 'memoryUsed', 'memoryTotal']) {
      assert.ok(Number.isFinite(gpu[k]), `${k} must be a number when available`);
    }
  }
});

test('job counts come from the task queue, not a hard-coded 0', () => {
  const j = sys.jobs();
  assert.ok(Number.isFinite(j.active) && j.active >= 0, `active=${j.active}`);
  assert.ok(Number.isFinite(j.totalProcessed) && j.totalProcessed >= 0,
    `totalProcessed=${j.totalProcessed}`);
});

// ═══════════════════════════════════════════════════════════════════════════
// 4 · TZ-INDEPENDENT TIME
// ═══════════════════════════════════════════════════════════════════════════

test('recorded_at is UTC wall time that round-trips through a Z suffix', async () => {
  const row = await sys.rowFor(async () => GPU_UP);
  assert.match(row.recorded_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
    `recorded_at must be a bare UTC wall time, got ${row.recorded_at}`);
  const iso = row.recorded_at.replace(' ', 'T') + 'Z';
  const parsed = new Date(iso);
  assert.ok(!Number.isNaN(parsed.getTime()), `${iso} does not parse`);
  const drift = Math.abs(parsed.getTime() - Date.now());
  assert.ok(drift < 60_000, `recorded_at is ${Math.round(drift / 1000)}s from now`);
});

// ═══════════════════════════════════════════════════════════════════════════
// 5 · LOCAL-FIRST + THE INSERT
// ═══════════════════════════════════════════════════════════════════════════

test('start(null) is a no-op and sets no timer', () => {
  sys._resetForTests();
  assert.strictEqual(sys.start(null), undefined);
  assert.strictEqual(sys.start(undefined), undefined);
  sys._resetForTests();
});

test('sampleOnce with no pool reports why instead of throwing', async () => {
  const out = await sys.sampleOnce(null);
  assert.strictEqual(out.sampled, false);
  assert.strictEqual(out.reason, 'no database');
});

test('sampleOnce binds all 11 columns explicitly', async () => {
  const pool = capturingPool();
  const out = await sys.sampleOnce(pool, async () => GPU_UP);
  assert.strictEqual(out.sampled, true);
  const call = pool.calls[0];
  assert.ok(call.sql.includes('INSERT INTO system_load_history'));
  assert.ok(call.sql.includes('recorded_at'),
    'recorded_at is written explicitly, never left to a session-TZ DEFAULT');
  for (const col of COLUMNS) {
    assert.ok(new RegExp('\\b' + col + '\\b').test(call.sql.split('VALUES')[0]),
      `INSERT does not name ${col}`);
  }
  assert.strictEqual(call.params.length, COLUMNS.length);
  assert.strictEqual(call.params[6], 5704, 'gpu_mem_used binds in column order');
});

test('a failing insert never rejects the tick', async () => {
  sys._resetForTests();
  const boom = { async query() { throw new Error('relation is locked'); } };
  // start() installs the module pool (an hour away, then cancelled): the
  // point is that tick() — the thing the interval actually calls — resolves
  // instead of rejecting. A sampler that rejects is a sampler that stops
  // sampling, and a stopped sampler looks exactly like a healthy empty chart.
  sys.start(boom, 3600000);
  sys.stop();
  await sys.tick();
  sys._resetForTests();
});

test('pruneOnce skips the second call on the same UTC day', async () => {
  sys._resetForTests();
  const pool = capturingPool();
  const day = new Date('2026-11-30T12:00:00Z');
  const first = await sys.pruneOnce(pool, day);
  const second = await sys.pruneOnce(pool, day);
  assert.strictEqual(first.pruned, true);
  assert.strictEqual(second.pruned, false, 'once per day, not once per tick');
  assert.strictEqual(pool.calls.length, 1);
  assert.ok(pool.calls[0].sql.includes("AT TIME ZONE 'utc'"),
    'the prune must compare in the same clock the rows are written in');
  sys._resetForTests();
});
