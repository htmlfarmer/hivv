// api/routes/eval-routes.js — the benchmark's HTTP surface.
// Mounted at /api/eval by server.js (inject pattern, same as mind-routes):
//
//   const EvalRoutes = require('./routes/eval-routes');
//   EvalRoutes.inject({ pool, keyScopes: keyScopesOf });
//   app.use('/api/eval', EvalRoutes);
//
//   POST /api/eval/runs      submit a benchmark run (CLI, bee, or browser)
//   GET  /api/eval/runs      recent runs      ?suite=&category=&model=&limit=
//   GET  /api/eval/board     THE BOARD        ?days=&group_by=model|answered_by
//   GET  /api/eval/suites    what has been measured, and under which spec
//
// WHY NO POLICY GATE ON THE WRITE: a benchmark submission executes nothing
// and stores no private data — it is a measurement report, the same class as
// POST /api/hive/iq/rate and POST /api/hive/security-report, neither of
// which gates either. What it DOES carry: sanitization at the door
// (eval-runs law 2 — the allowlist refuses unknown fields), an identity
// from keyScopesOf when the caller has one (law 4 — recorded, never
// believed from the body), a per-IP limiter (a flooder can rotate a header,
// never an IP — mind-routes lesson), and run_id idempotency so a retry
// never double-counts. Gating it would mint grants for a READ-shaped act
// and teach operators to click 'allow' on measurements.
//
// PUBLIC BY CONSTRUCTION: every door is GET-only except the submit, every
// response drops `principal` (identity never rides a public read), and null
// stays null — a page must show an em dash, never a zero (law 3).

const express = require('express');
const router = express.Router();

const evalRuns = require('../lib/eval-runs');

let pool = null;
let keyScopes = null;

router.inject = (opts) => {
  const o = opts || {};
  pool = o.pool || null;
  keyScopes = o.keyScopes || null;
  evalRuns.init(pool);
};

// ── per-IP limiter (mind-routes pattern) ───────────────────────────────────
const WINDOW_MS = 60 * 1000;
const WRITE_MAX = 20;   // submissions per minute per IP
const READ_MAX = 60;    // reads per minute per IP
const buckets = new Map();

function _limited(ip, max) {
  const now = Date.now();
  const b = buckets.get(ip);
  if (!b || now - b.t >= WINDOW_MS) {
    buckets.set(ip, { t: now, n: 1 });
    return false;
  }
  b.n += 1;
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) { if (now - v.t >= WINDOW_MS) buckets.delete(k); }
  }
  return b.n > max;
}

function _ip(req) { return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown'; }

// Verified scopes only — strongest first. The raw x-visitor-id header is
// deliberately never a scope (prefs law): it is spoofable, so it can label
// a rate bucket but never own a record.
async function _principal(req) {
  if (typeof keyScopes !== 'function') return null;
  try {
    const scopes = await keyScopes(req);
    return (Array.isArray(scopes) && scopes[0]) ? scopes[0] : null;
  } catch (_e) {
    return null;
  }
}

function _publicRun(r) {
  // principal NEVER rides a public read; node_id stays (it is the
  // contributor credit the board is about).
  const out = Object.assign({}, r);
  delete out.principal;
  return out;
}

// ── POST /api/eval/runs — submit ───────────────────────────────────────────
router.post('/runs', express.json({ limit: '64kb' }), async (req, res) => {
  try {
    if (_limited(_ip(req), WRITE_MAX)) {
      return res.status(429).json({ error: 'rate_limited', retry_after_s: 60 });
    }
    const who = {
      principal: await _principal(req),
      // A bee identifies itself with the verified node pair; a browser has
      // no node. Never taken from the body.
      node_id: req.get('x-hivv-node') || null,
    };
    if (who.node_id && !req.get('x-node-secret')) who.node_id = null;

    const result = await evalRuns.submit(req.body, who);
    if (!result.ok) {
      return res.status(400).json({ error: result.error, field: result.field || null });
    }
    res.status(result.duplicate ? 200 : 201).json({
      ok: true,
      duplicate: result.duplicate,
      persisted: result.persisted,
      run_id: result.run.run_id,
      suite: result.run.suite,
      suite_hash: result.run.suite_hash,
      pass_rate: result.run.pass_rate,
      note: result.persisted
        ? 'recorded'
        : 'held in the local ring only — no database on this box',
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/eval/runs — recent, newest first ─────────────────────────────
router.get('/runs', async (req, res) => {
  try {
    if (_limited(_ip(req), READ_MAX)) {
      return res.status(429).json({ error: 'rate_limited' });
    }
    const out = await evalRuns.list({
      suite: req.query.suite || null,
      suite_hash: req.query.suite_hash || null,
      category: req.query.category || null,
      model: req.query.model || null,
      limit: req.query.limit,
    });
    res.set('Cache-Control', 'public, max-age=15');
    res.json({
      ok: out.ok,
      from: out.from || null,
      total: out.total != null ? out.total : ((out.runs && out.runs.length) || 0),
      runs: (out.runs || []).map(_publicRun),
      error: out.error || null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message, runs: [] });
  }
});

// ── GET /api/eval/board — THE MEASURED QUALITY BOARD ──────────────────────
// Every row states its evidence (runs, cases, contributors, spec hash) so a
// reader can study WHY a row won — the leaderboard.js law, applied to quality.
router.get('/board', async (req, res) => {
  try {
    if (_limited(_ip(req), READ_MAX)) {
      return res.status(429).json({ error: 'rate_limited' });
    }
    const days = Math.min(Math.max(1, parseInt(req.query.days, 10) || 30), 365);
    const groupBy = req.query.group_by === 'answered_by' ? 'answered_by' : 'model';
    const out = await evalRuns.aggregate({
      days: days,
      group_by: groupBy,
      suite: req.query.suite || null,
    });
    res.set('Cache-Control', 'public, max-age=30');
    res.json({
      ok: out.ok,
      days: out.days,
      group_by: groupBy,
      groups: out.groups || [],
      // The spec each suite was measured under — a reader comparing two
      // boards across time checks these first (law 1).
      hashes: out.hashes || {},
      note: out.note || null,
      error: out.error || null,
      source: 'hivv_eval_runs',
    });
  } catch (e) {
    res.status(500).json({ error: e.message, groups: [] });
  }
});

// ── GET /api/eval/suites — what the hive has measured, under which spec ───
router.get('/suites', async (req, res) => {
  try {
    if (_limited(_ip(req), READ_MAX)) {
      return res.status(429).json({ error: 'rate_limited' });
    }
    const out = await evalRuns.suites();
    res.set('Cache-Control', 'public, max-age=60');
    res.json({
      ok: out.ok,
      suites: out.suites || [],
      note: (out.suites && out.suites.length)
        ? null
        : 'no runs recorded yet — every suite is a candidate, none has been measured here',
      error: out.error || null,
    });
  } catch (e) {
    res.status(500).json({ error: e.message, suites: [] });
  }
});

module.exports = router;
