// api/routes/guard-routes.js — HIVV-GUARD's read & dismiss surface.
// Plan: HIVV_GUARD_PLAN.md. Anomaly posture is OPERATOR data: detail routes
// require localhost / control token / admin session (same idiom as
// control-routes). `/overview?view=public` returns aggregates only — bands
// and counts, never node ids — for a future public dashboard strip.
//
// THE LAW rides along in every payload: trust is intelligence, never
// authorization. The policy gate is the only door.

'use strict';

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

let guard = null;
let orch = null;

function inject(orchestrator, guardLib) {
  orch = orchestrator;
  guard = guardLib;
}

function _loadControlToken() {
  if (process.env.HIVV_CONTROL_TOKEN) return process.env.HIVV_CONTROL_TOKEN;
  try {
    const fs = require('fs');
    const path = require('path');
    const t = fs.readFileSync(path.join(__dirname, '..', '.control-token'), 'utf8').trim();
    return t || '';
  } catch (_e) { return ''; }
}
const CONTROL_TOKEN = _loadControlToken();

// The operator check as a VALUE, so a public door can TELL a caller whether
// the gated door would open — the caller asks once, gets 200, and never fires
// a request that can only 401 (console law: a failing request that serves no
// purpose is noise, not graceful degradation).
async function isOperator(req) {
  const ip = req.ip || req.connection?.remoteAddress || '';
  if (ip.includes('127.0.0.1') || ip.includes('::1') || ip.includes('localhost')) return true;
  const token = req.headers['x-control-token'] || req.query?.token;
  if (CONTROL_TOKEN && token) {
    try {
      const a = Buffer.from(CONTROL_TOKEN);
      const b = Buffer.from(token);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
    } catch (_e) { /* fall through */ }
  }
  if (req.session?.userId) {
    try {
      const { pool } = require('../server');
      if (pool) {
        const r = await pool.query('SELECT role FROM users WHERE id = $1', [req.session.userId]);
        if (['admin', 'owner'].includes(r.rows[0]?.role)) return true;
      }
    } catch (_e) { /* fall through */ }
  }
  return false;
}

async function requireOperator(req, res, next) {
  if (await isOperator(req)) return next();
  return res.status(401).json({ error: 'Unauthorized — operator access required (localhost, X-Control-Token, or admin session)' });
}

// A bee can be named or id'd — `hivv guard node yalla` should just work.
function resolveNodeId(ref) {
  if (!ref || !orch?.nodes) return ref;
  if (orch.nodes.has(ref)) return ref;
  for (const n of orch.nodes.values()) {
    if (n && (n.name === ref || String(n.name || '').toLowerCase() === String(ref).toLowerCase())) {
      return n.node_id;
    }
  }
  return ref;
}

// ---- GET /api/guard/overview ----------------------------------------------
// operator (default): full picture incl. worst bees.
// view=public: bands + signal counts only (no node ids).
router.get('/overview', async (req, res) => {
  try {
    const data = await guard.overview();
    if (!data.ok) return res.status(503).json(data);
    if (req.query.view === 'public') {
      // `operator` rides the door that already answers everyone, so the panel
      // learns whether to ask for the full picture WITHOUT probing it first.
      return res.json({ ok: true, operator: await isOperator(req),
        bands: data.bands, active_signals: data.active_signals, law: data.law });
    }
    return requireOperator(req, res, () => res.json(data));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- GET /api/guard/export -----------------------------------------------
// The ae-deep TRAINING DATA: per-bee observation windows (Phase 3A). This is
// per-bee behavioural telemetry — operator-only, never public.
router.get('/export', requireOperator, async (req, res) => {
  try {
    const min = parseInt(req.query.min, 10);
    res.json(guard.exportWindows({ minVectors: Number.isFinite(min) && min >= 10 ? min : undefined }));
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- GET /api/guard/node/:id ----------------------------------------------
router.get('/node/:id', requireOperator, async (req, res) => {
  try {
    const data = await guard.nodeReport(resolveNodeId(req.params.id));
    if (!data.ok) return res.status(503).json(data);
    res.json(data);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- GET /api/guard/signals -----------------------------------------------
router.get('/signals', requireOperator, async (req, res) => {
  try {
    const data = await guard.listSignals({
      nodeId: req.query.node_id ? resolveNodeId(req.query.node_id) : null,
      kind: req.query.kind || null,
      state: req.query.state || 'active',
      limit: req.query.limit,
    });
    if (!data.ok) return res.status(503).json(data);
    res.json(data);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- GET /api/guard/dismiss-stats ----------------------------------------
// K2.2: per-detector outcome rates — dismissed vs detected was never counted,
// so detector quality was unmeasurable. Operator-only (it names kinds and
// counts per detector; bands stay public, detail does not). The payload
// carries the law line: a DISMISS RATE is not a false-positive rate.
router.get('/dismiss-stats', requireOperator, async (req, res) => {
  try {
    const data = await guard.dismissStats({ days: Number(req.query.days) || 30 });
    if (!data.ok) return res.status(503).json(data);
    res.json(data);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ---- POST /api/guard/signals/:id/dismiss ----------------------------------
// An operator looking at a signal and saying "this bee is fine" — trust
// recovers immediately (dismissal never touches the policy gate).
router.post('/signals/:id/dismiss', requireOperator, async (req, res) => {
  try {
    const by = req.session?.userId ? `user:${req.session.userId}` : 'operator';
    const data = await guard.dismissSignal(req.params.id, by);
    if (!data.ok) return res.status(404).json(data);
    res.json(data);
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

module.exports = router;
module.exports.inject = inject;
