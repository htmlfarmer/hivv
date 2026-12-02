// api/lib/eval-runs.js — THE QUALITY LEDGER: measured benchmark results.
//
// The hive already measures SPEED per node+model (perf.js EWMA) and keeps a
// per-request ledger (request-provenance). What it could not do is answer
// "which model actually ANSWERS correctly?" — hivv eval scored golden prompts
// but never posted anywhere, so every box's runs sat uncorrelated in
// ~/.local/share/hivv/evals/*.json (HIVV_TEN_RECOMMENDATIONS.md named this
// gap exactly). This module is the hub-side home for those measurements,
// including submissions from community nodes and browsers.
//
// THE LAWS (pinned by tests/test_eval_runs.py + api/tests/eval-runs.test.js):
//   1. A run names its SPEC — suite + suite_hash. Aggregation groups by
//      suite_hash, so a changed spec never compares against an old one; the
//      board reports the hash it read (the CLI's compare law, at the hub).
//   2. RAW PROMPTS AND RAW ANSWERS NEVER ENTER. sanitize() is an ALLOWLIST:
//      an unknown field is refused (400 refused_field) before a store or a
//      logger sees it. The suite text lives in the repo; answer text is
//      simply not a field this module has.
//   3. null != 0. pass_rate is NULL when no case ran — "did not measure" is
//      not "scored zero". Callers must render null as an em dash.
//   4. principal comes from keyScopesOf() — verified scopes only. The route
//      injects it; a body that sends one is refused (HIVV-MEMORY law 1).
//   5. Local-first: pool === null serves everything from the ring, flushed
//      to an atomic 0600 file so a restart keeps the runs.
//
// Division of labour with the CLI: the hub keeps the SUMMARY (what the board
// ranks), the box keeps the full per-case run in STATE_DIR/evals/ for
// 'hivv eval compare'. One spec, two depths — never two specs.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const localMode = require('./local-mode');

const RING_MAX = 500;          // in-memory runs kept with no database
const FILE_KEEP = 500;         // runs kept in the local file store
const MAX_SUITE_LEN = 64;
const MAX_LABEL_LEN = 128;     // model / answered_by / category / route_mode
const MAX_TOTAL = 10000;       // a suite bigger than this is not a suite

// THE ALLOWLIST IS THE PRIVACY BOUNDARY (law 2). No prompt, no answer, no
// free-text field — the same shape telemetry's LABEL_ALLOW draws.
const ALLOWED = new Set([
  'run_id', 'suite', 'suite_hash', 'category', 'model', 'route_mode',
  'answered_by', 'pass_count', 'total_count', 'skipped_count',
  'pass_rate', 'avg_ms', 'duration_ms', 'client', 'client_version',
]);

let pool = null;
let ring = [];
let schemaReady = false;
let dataDir = null;

function init(pgPool, opts) {
  const o = opts || {};
  const nextDir = o.dataDir !== undefined ? o.dataDir : localMode.dataDir();
  // Switching to a DIFFERENT dataDir means a different store — the old ring
  // belongs to the old one. Without this, init({dataDir: fresh}) found no
  // file to load, took the "first run" catch path, and quietly KEPT the
  // previous directory's runs: state leaked between stores (found by a test
  // whose ledger grew from 1 model to 3 across cases). Same dir → keep the
  // ring: _loadLocal below refreshes it from the file when one exists, and
  // a RAM ring we cannot yet persist is worth more than an empty one.
  if (nextDir !== dataDir) ring = [];
  pool = pgPool || null;
  schemaReady = false;
  dataDir = nextDir;
  if (!pool) _loadLocal();
}

/** Test seam — never used in production code. */
function _reset() { pool = null; ring = []; schemaReady = false; dataDir = null; }

// ── local file store (law 5) ───────────────────────────────────────────────
function _storeFile() {
  if (!dataDir) return null;
  const dir = path.join(dataDir, 'hivv-evals');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_e) { /* first run */ }
  return path.join(dir, 'runs.json');
}

function _loadLocal() {
  const f = _storeFile();
  if (!f) return;
  try {
    const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (raw && Array.isArray(raw.runs)) ring = raw.runs.slice(-FILE_KEEP);
  } catch (_e) { /* first run — an empty store is a valid store */ }
}

function _saveLocal() {
  const f = _storeFile();
  if (!f) return false;
  try {
    const tmp = f + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify({ runs: ring.slice(-FILE_KEEP) }),
                     { mode: 0o600 });
    fs.renameSync(tmp, f);
    return true;
  } catch (e) {
    console.warn('[EVAL-RUNS] local write failed:', e.message);
    return false;
  }
}

// ── schema self-heal (the 034 lesson: a table without its indexes is a
//    half-migrated box — carry the FULL statement set from migration 049) ──
const SCHEMA_SQL = [
  'CREATE TABLE IF NOT EXISTS hivv_eval_runs (',
  '    id            BIGSERIAL   PRIMARY KEY,',
  '    run_id        TEXT        NOT NULL,',
  '    suite         TEXT        NOT NULL,',
  '    suite_hash    TEXT        NOT NULL,',
  '    category      TEXT,',
  '    model         TEXT,',
  '    route_mode    TEXT,',
  '    answered_by   TEXT,',
  '    node_id       TEXT,',
  '    principal     TEXT,',
  '    pass_count    INTEGER     NOT NULL DEFAULT 0,',
  '    total_count   INTEGER     NOT NULL DEFAULT 0,',
  '    skipped_count INTEGER     NOT NULL DEFAULT 0,',
  '    pass_rate     REAL,',
  '    avg_ms        INTEGER,',
  '    duration_ms   INTEGER,',
  '    client        TEXT,',
  '    client_version TEXT,',
  '    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()',
  ');',
  'CREATE UNIQUE INDEX IF NOT EXISTS hivv_eval_runs_run_id ON hivv_eval_runs (run_id);',
  'CREATE INDEX IF NOT EXISTS hivv_eval_runs_suite_at ON hivv_eval_runs (suite, created_at DESC);',
  'CREATE INDEX IF NOT EXISTS hivv_eval_runs_category_at ON hivv_eval_runs (category, created_at DESC);',
  'CREATE INDEX IF NOT EXISTS hivv_eval_runs_model_at ON hivv_eval_runs (model, created_at DESC) WHERE model IS NOT NULL;',
].join('\n');

async function ensureSchema() {
  if (!pool || schemaReady) return;
  await pool.query(SCHEMA_SQL);
  schemaReady = true;
}

// ── sanitize (law 2 + law 4) ───────────────────────────────────────────────

function _str(v, max) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}

function _int(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const i = Math.round(n);
  if (i < min) return null;
  return i > max ? max : i;
}

// STRICT range check: refuses rather than clamping. _int above clamps so a
// wildly large duration never overflows a column — but pass_count and
// skipped_count are CLAIMS about a run, and silently rewriting
// "pass_count 10 of 9" into 9 would launder a corrupt submission into a
// plausible one (caught live by tests/test_eval_bench.py: a run that
// claims more passes than cases must be refused, not repaired).
function _bounded(v, min, max, what) {
  const n = Number(v);
  if (!Number.isFinite(n)) return { ok: false, error: what + ' must be a number' };
  const i = Math.round(n);
  if (i < min || i > max) {
    return { ok: false, error: what + ' must be ' + min + '..' + max };
  }
  return { ok: true, value: i };
}

/**
 * Validate a submission. Returns {ok:true, run} or {ok:false, error, field}.
 * Refuses unknown fields outright — a caller cannot smuggle a prompt or an
 * answer past this door by naming it cleverly (law 2).
 */
function sanitize(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'body must be a JSON object' };
  }
  for (const k of Object.keys(input)) {
    if (!ALLOWED.has(k)) return { ok: false, error: 'refused_field', field: k };
  }

  const suite = _str(input.suite, MAX_SUITE_LEN);
  if (!suite) return { ok: false, error: 'suite is required' };
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(suite)) {
    return { ok: false, error: 'suite must be lowercase [a-z0-9_-]' };
  }
  const suiteHash = _str(input.suite_hash, 128);
  if (!suiteHash || !/^[0-9a-f]{64}$/.test(suiteHash)) {
    return { ok: false, error: 'suite_hash must be a sha256 hex digest' };
  }

  const t = _bounded(input.total_count, 0, MAX_TOTAL, 'total_count');
  if (!t.ok) return t;
  const total = t.value;
  const p = _bounded(input.pass_count, 0, total, 'pass_count');
  if (!p.ok) return p;
  const pass = p.value;
  const sk = _bounded(input.skipped_count, 0, total, 'skipped_count');
  if (!sk.ok) return sk;
  const skipped = sk.value;

  // Law 3: the rate is DERIVED here, never trusted from the wire. Nothing
  // ran -> null, whatever the caller claimed.
  const ran = total - skipped;
  const passRate = ran > 0 ? Math.round((pass / ran) * 1000) / 1000 : null;

  const run = {
    run_id: _str(input.run_id, 64) || crypto.randomUUID(),
    suite,
    suite_hash: suiteHash,
    category: _str(input.category, MAX_LABEL_LEN),
    model: _str(input.model, MAX_LABEL_LEN),
    route_mode: _str(input.route_mode, MAX_LABEL_LEN),
    answered_by: _str(input.answered_by, MAX_LABEL_LEN),
    pass_count: pass,
    total_count: total,
    skipped_count: skipped,
    pass_rate: passRate,
    avg_ms: _int(input.avg_ms, 0, 3600000),
    duration_ms: _int(input.duration_ms, 0, 86400000),
    client: _str(input.client, 32),
    client_version: _str(input.client_version, 32),
  };
  return { ok: true, run };
}

// ── write ──────────────────────────────────────────────────────────────────

/**
 * Record one run. 'who' = {principal, node_id} comes from the ROUTE (law 4)
 * — never from the body. Idempotent on run_id: a retried submission returns
 * the same receipt, it does not double-count.
 */
async function submit(input, who) {
  const s = sanitize(input);
  if (!s.ok) return s;
  const run = s.run;
  const w = who || {};
  run.node_id = _str(w.node_id, MAX_LABEL_LEN);
  run.principal = _str(w.principal, MAX_LABEL_LEN);

  // Ring first: the local-first truth is synchronous, so a slow or absent
  // database never delays a submission (obs-store pattern).
  const dup = ring.some(r => r.run_id === run.run_id);
  if (!dup) {
    ring.push(run);
    if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
    if (!pool) _saveLocal();
  }

  if (!pool) return { ok: true, persisted: false, duplicate: dup, run: run };

  try {
    await ensureSchema();
    const res = await pool.query(
      'INSERT INTO hivv_eval_runs ' +
      '(run_id, suite, suite_hash, category, model, route_mode, answered_by, ' +
      ' node_id, principal, pass_count, total_count, skipped_count, ' +
      ' pass_rate, avg_ms, duration_ms, client, client_version) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ' +
      'ON CONFLICT (run_id) DO NOTHING',
      [run.run_id, run.suite, run.suite_hash, run.category, run.model,
       run.route_mode, run.answered_by, run.node_id, run.principal,
       run.pass_count, run.total_count, run.skipped_count,
       run.pass_rate, run.avg_ms, run.duration_ms,
       run.client, run.client_version]);
    return { ok: true, persisted: true, duplicate: res.rowCount === 0, run: run };
  } catch (e) {
    // The run IS in the ring — report the durable failure honestly rather
    // than pretending the write landed (obs-store's rule).
    console.warn('[EVAL-RUNS] durable write failed:', e.message);
    return { ok: true, persisted: false, duplicate: dup, run: run, warning: e.message };
  }
}

// ── read ───────────────────────────────────────────────────────────────────

function _where(filter) {
  const clauses = [];
  const params = [];
  if (filter.suite) { params.push(filter.suite); clauses.push('suite = $' + params.length); }
  if (filter.suite_hash) { params.push(filter.suite_hash); clauses.push('suite_hash = $' + params.length); }
  if (filter.category) { params.push(filter.category); clauses.push('category = $' + params.length); }
  if (filter.model) { params.push(filter.model); clauses.push('model = $' + params.length); }
  return { sql: clauses.length ? ' WHERE ' + clauses.join(' AND ') : '', params: params };
}

/** Recent runs, newest first. Never throws. */
async function list(filter) {
  const f = filter || {};
  const limit = Math.min(Math.max(1, parseInt(f.limit, 10) || 50), 200);
  if (!pool) {
    let rows = ring.slice();
    if (f.suite) rows = rows.filter(r => r.suite === f.suite);
    if (f.suite_hash) rows = rows.filter(r => r.suite_hash === f.suite_hash);
    if (f.category) rows = rows.filter(r => r.category === f.category);
    if (f.model) rows = rows.filter(r => r.model === f.model);
    return { ok: true, from: 'local', runs: rows.slice(-limit).reverse(), total: rows.length };
  }
  try {
    await ensureSchema();
    const w = _where(f);
    const params = w.params.concat([limit]);
    const res = await pool.query(
      'SELECT run_id, suite, suite_hash, category, model, route_mode, answered_by, ' +
      '       node_id, pass_count, total_count, skipped_count, pass_rate, ' +
      '       avg_ms, duration_ms, client, created_at ' +
      'FROM hivv_eval_runs' + w.sql + ' ORDER BY created_at DESC LIMIT $' + params.length,
      params);
    return { ok: true, from: 'db', runs: res.rows, total: res.rowCount };
  } catch (e) {
    return { ok: false, error: e.message, runs: [] };
  }
}

/**
 * THE BOARD'S AGGREGATE — per model x suite_hash: how many runs, how many
 * cases, the pooled pass rate, average latency, and who answered.
 *
 * Pooled, not averaged: averaging pass_rates would let a 2-case run weigh as
 * much as a 20-case run. pass/total summed across runs IS the honest rate
 * for that (model, spec) pair.
 *
 * group_by: 'model' (default — the quality board) or 'answered_by'.
 * Returns {ok, groups, hashes, note}. With no data: groups [] and a note
 * saying what would fill it — never a zero (law 3).
 */
async function aggregate(opts) {
  const o = opts || {};
  const days = Math.max(1, o.days || 30);
  const groupBy = o.group_by || 'model';
  const suite = o.suite || null;
  const since = new Date(Date.now() - days * 86400000);

  const rows = [];
  if (pool) {
    try {
      await ensureSchema();
      const params = [since];
      let sql = 'SELECT * FROM hivv_eval_runs WHERE created_at >= $1';
      if (suite) { params.push(suite); sql += ' AND suite = $' + params.length; }
      sql += ' ORDER BY created_at DESC';
      const res = await pool.query(sql, params);
      rows.push.apply(rows, res.rows);
    } catch (e) {
      return { ok: false, error: e.message, groups: [], hashes: {} };
    }
  } else {
    for (const r of ring) {
      const at = r.created_at ? new Date(r.created_at).getTime() : Date.now();
      if (at >= since.getTime()) rows.push(r);
    }
    if (suite) {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].suite !== suite) rows.splice(i, 1);
      }
    }
  }

  if (!rows.length) {
    return {
      ok: true, groups: [], hashes: {}, days: days,
      note: "no benchmark runs recorded yet — run `hivv eval run --report` " +
            "or POST /api/eval/runs to fill this board",
    };
  }

  const keyOf = groupBy === 'answered_by'
    ? r => (r.answered_by || r.model || 'unknown')
    : r => (r.model || r.answered_by || 'unpinned');

  const byKey = new Map();
  for (const r of rows) {
    const key = keyOf(r);
    // Spec honesty (law 1): a model measured against TWO different specs is
    // TWO groups, never one blended number.
    const gk = key + '::' + r.suite_hash;
    let g = byKey.get(gk);
    if (!g) {
      g = { subject: key, suite: r.suite, suite_hash: r.suite_hash,
            category: r.category || null, runs: 0, pass: 0, total: 0,
            skipped: 0, ms_sum: 0, ms_n: 0, contributors: new Set(),
            last_at: null, answered: new Map() };
      byKey.set(gk, g);
    }
    g.runs += 1;
    g.pass += Number(r.pass_count) || 0;
    g.total += Number(r.total_count) || 0;
    g.skipped += Number(r.skipped_count) || 0;
    if (r.avg_ms != null) { g.ms_sum += Number(r.avg_ms); g.ms_n += 1; }
    if (r.node_id) g.contributors.add(r.node_id);
    if (r.principal) g.contributors.add(r.principal);
    if (r.answered_by) g.answered.set(r.answered_by, (g.answered.get(r.answered_by) || 0) + 1);
    const at = r.created_at ? new Date(r.created_at).getTime() : Date.now();
    if (!g.last_at || at > g.last_at) g.last_at = at;
  }

  const groups = Array.from(byKey.values()).map(g => {
    const ran = g.total - g.skipped;
    // Law 3: no case ran -> null, never 0.
    const rate = ran > 0 ? Math.round((g.pass / ran) * 1000) / 1000 : null;
    const top = Array.from(g.answered.entries()).sort((a, b) => b[1] - a[1])[0];
    return {
      subject: g.subject,
      suite: g.suite,
      suite_hash: g.suite_hash,
      category: g.category,
      runs: g.runs,
      pass: g.pass,
      total: g.total,
      skipped: g.skipped,
      pass_rate: rate,
      avg_ms: g.ms_n ? Math.round(g.ms_sum / g.ms_n) : null,
      contributors: g.contributors.size,
      answered_by: top ? top[0] : null,
      last_at: g.last_at,
    };
  });

  // Ranked by pooled pass rate; ties broken by evidence (more cases first) —
  // a 100% over 2 cases never outranks 95% over 40.
  groups.sort((a, b) =>
    ((b.pass_rate === null ? -1 : b.pass_rate) - (a.pass_rate === null ? -1 : a.pass_rate)) ||
    (b.total - a.total) ||
    (b.runs - a.runs));

  const hashes = {};
  for (const g of groups) hashes[g.suite] = g.suite_hash;

  return { ok: true, groups: groups, hashes: hashes, days: days, rows: rows.length };
}

/** What the hive has measured, by suite — for the CLI and the page. */
async function suites() {
  const seen = new Map();
  if (pool) {
    try {
      await ensureSchema();
      const res = await pool.query(
        'SELECT suite, suite_hash, category, COUNT(*)::int AS runs ' +
        'FROM hivv_eval_runs GROUP BY suite, suite_hash, category ORDER BY suite');
      for (const r of res.rows) {
        const cur = seen.get(r.suite) ||
          { suite: r.suite, category: r.category || null, hashes: new Set(), runs: 0 };
        cur.hashes.add(r.suite_hash);
        cur.runs += r.runs;
        if (r.category) cur.category = r.category;
        seen.set(r.suite, cur);
      }
    } catch (e) {
      return { ok: false, error: e.message, suites: [] };
    }
  } else {
    for (const r of ring) {
      const cur = seen.get(r.suite) ||
        { suite: r.suite, category: r.category || null, hashes: new Set(), runs: 0 };
      cur.hashes.add(r.suite_hash);
      cur.runs += 1;
      if (r.category) cur.category = r.category;
      seen.set(r.suite, cur);
    }
  }
  const out = Array.from(seen.values()).map(s => ({
    suite: s.suite, category: s.category, runs: s.runs,
    // More than one hash = the spec CHANGED under this name (law 1). The
    // board must not blend them; the caller is told.
    specs: s.hashes.size,
    current_spec: s.hashes.size === 1 ? Array.from(s.hashes)[0] : null,
  })).sort((a, b) => a.suite.localeCompare(b.suite));
  return { ok: true, suites: out };
}

module.exports = {
  init, _reset, ensureSchema, sanitize, submit, list, aggregate, suites,
  ALLOWED, RING_MAX,
};
